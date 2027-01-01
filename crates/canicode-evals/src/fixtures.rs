#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{Context, Result, bail};
use regex::Regex;
use serde::de::DeserializeOwned;

/// Returns the default fixtures root shipped inside `crates/canicode-evals/fixtures`.
pub fn default_fixtures_root() -> PathBuf {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures");
    if manifest_dir.is_dir() {
        return manifest_dir;
    }
    let cwd_fallback = PathBuf::from("crates/canicode-evals/fixtures");
    if cwd_fallback.is_dir() {
        return cwd_fallback;
    }
    manifest_dir
}

/// Resolves `--baseline <file-or-dir>` cleanly: if `path` is a directory, resolves
/// `default_filename` (or falls back to `results.jsonl` / `results.json` / `results.ndjson`).
pub fn resolve_baseline_file(path: &Path, default_filename: &str) -> Result<PathBuf> {
    if path.is_file() {
        return Ok(path.to_path_buf());
    }
    if path.is_dir() {
        let preferred = path.join(default_filename);
        if preferred.is_file() {
            return Ok(preferred);
        }
        for candidate in ["results.jsonl", "results.json", "results.ndjson"] {
            let p = path.join(candidate);
            if p.is_file() {
                return Ok(p);
            }
        }
        bail!(
            "baseline directory {} does not contain {default_filename}",
            path.display()
        );
    }
    bail!("baseline path does not exist: {}", path.display())
}

/// Loads an NDJSON file into typed records, reporting 1-based line numbers on parse errors.
pub fn read_ndjson<T: DeserializeOwned>(path: &Path) -> Result<Vec<T>> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read NDJSON file {}", path.display()))?;
    parse_ndjson_str(&raw, path)
}

/// Parses NDJSON text into typed records.
pub fn parse_ndjson_str<T: DeserializeOwned>(raw: &str, source: &Path) -> Result<Vec<T>> {
    let mut rows = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let item: T = serde_json::from_str(trimmed).with_context(|| {
            format!("invalid JSON in {} at line {}", source.display(), idx + 1)
        })?;
        rows.push(item);
    }
    Ok(rows)
}

fn secret_or_pii_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(account_uuid|device_id|account_hmac|chatgpt-account|-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|/data/nvme\d+/|/home/can\b|/Users/can\b)",
        )
        .expect("valid leak regex")
    })
}

fn is_explicit_synthetic_token(matched: &str) -> bool {
    let upper = matched.to_ascii_uppercase();
    (matched.starts_with("sk-proj-") || matched.starts_with("ghp_"))
        && (upper.contains("FAKE") || upper.contains("EXAMPLE") || upper.contains("DUMMY"))
}

/// Scans text for personal data, machine-specific paths, or live credentials.
pub fn scan_for_leaks(text: &str, label: &str) -> Result<()> {
    for m in secret_or_pii_regex().find_iter(text) {
        if is_explicit_synthetic_token(m.as_str()) {
            continue;
        }
        let start = m.start().saturating_sub(40);
        let end = (m.end() + 40).min(text.len());
        let snippet = &text[start..end];
        bail!(
            "sanitization violation in {label}: matched {:?} near {:?}",
            m.as_str(),
            snippet
        );
    }
    Ok(())
}

/// Scans every file inside `fixtures_root` (NDJSON and JSON) for personal data or credentials.
pub fn verify_fixtures_sanitized(fixtures_root: &Path) -> Result<usize> {
    let mut files_checked = 0usize;
    let mut stack = vec![fixtures_root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if !dir.exists() {
            continue;
        }
        let mut entries: Vec<PathBuf> = fs::read_dir(&dir)
            .with_context(|| format!("failed to list {}", dir.display()))?
            .filter_map(|e| e.ok().map(|entry| entry.path()))
            .collect();
        entries.sort();
        for path in entries {
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
            if matches!(ext, "ndjson" | "jsonl" | "json" | "md" | "txt") {
                let text = fs::read_to_string(&path)
                    .with_context(|| format!("failed to read {}", path.display()))?;
                scan_for_leaks(&text, &path.display().to_string())?;
                files_checked += 1;
            }
        }
    }
    Ok(files_checked)
}
