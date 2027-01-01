use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspacePackage {
    pub name: String,
    pub dir: String,
    pub has_test: bool,
    pub deps: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CiOutputs {
    pub typecheck: bool,
    pub build: bool,
    pub test: bool,
    pub test_packages: String,
    pub test_web: bool,
    pub test_server: bool,
    pub rust: bool,
    pub release_smoke: bool,
    pub mobile_native: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decision {
    pub affected: Vec<String>,
    pub outputs: CiOutputs,
    pub runs_everything_files: Vec<String>,
}

impl CiOutputs {
    pub fn format_github_outputs(&self) -> String {
        [
            format!("typecheck={}", self.typecheck),
            format!("build={}", self.build),
            format!("test={}", self.test),
            format!("test_packages={}", self.test_packages),
            format!("test_web={}", self.test_web),
            format!("test_server={}", self.test_server),
            format!("rust={}", self.rust),
            format!("release_smoke={}", self.release_smoke),
            format!("mobile_native={}", self.mobile_native),
        ]
        .join("\n")
    }
}

#[derive(Debug, Deserialize)]
struct PackageManifest {
    name: String,
    #[serde(default)]
    scripts: HashMap<String, String>,
    #[serde(default)]
    dependencies: HashMap<String, serde_json::Value>,
    #[serde(rename = "devDependencies", default)]
    dev_dependencies: HashMap<String, serde_json::Value>,
    #[serde(rename = "peerDependencies", default)]
    peer_dependencies: HashMap<String, serde_json::Value>,
}

fn build_only_deps(pkg: &str) -> &'static [&'static str] {
    match pkg {
        "t3" => &["@t3tools/web"],
        _ => &[],
    }
}

fn test_only_deps() -> &'static [(&'static str, &'static [&'static str])] {
    &[
        ("@t3tools/evals", &["t3"]),
        ("@t3tools/provider-pi", &["@t3tools/client-runtime"]),
        (
            "@t3tools/scripts",
            &["@canicode/desktop", "@t3tools/mobile", "@t3tools/web", "t3"],
        ),
    ]
}

fn own_test_job(pkg: &str) -> bool {
    matches!(pkg, "t3" | "@t3tools/web" | "@t3tools/monorepo")
}

pub fn read_workspace(root: &Path) -> Result<Vec<WorkspacePackage>> {
    let mut patterns = vec!["apps/mobile-nitro".to_string()];
    let workspace_yaml = root.join("pnpm-workspace.yaml");
    if workspace_yaml.exists() {
        let content = fs::read_to_string(&workspace_yaml)
            .with_context(|| format!("failed to read {}", workspace_yaml.display()))?;
        let entry_re = Regex::new(r#"^\s+-\s+["']?([^"'\s]+)"#).expect("valid regex");
        let mut in_packages = false;
        for line in content.lines() {
            if line.chars().next().is_some_and(|c| !c.is_whitespace()) {
                in_packages = line.starts_with("packages:");
            }
            if in_packages && let Some(caps) = entry_re.captures(line) {
                patterns.push(caps[1].to_string());
            }
        }
    }

    let mut dirs = Vec::new();
    for pattern in patterns {
        if let Some(parent) = pattern.strip_suffix("/*") {
            let parent_path = root.join(parent);
            if parent_path.is_dir() {
                let mut children: Vec<String> = fs::read_dir(&parent_path)
                    .with_context(|| format!("failed to read {}", parent_path.display()))?
                    .filter_map(|entry| entry.ok())
                    .filter_map(|entry| entry.file_name().into_string().ok())
                    .map(|name| format!("{parent}/{name}"))
                    .collect();
                children.sort();
                dirs.extend(children);
            }
        } else {
            dirs.push(pattern);
        }
    }

    let mut packages = Vec::new();
    for dir in dirs {
        let manifest_path = root.join(&dir).join("package.json");
        if !manifest_path.exists() {
            continue;
        }
        let raw = fs::read_to_string(&manifest_path)
            .with_context(|| format!("failed to read {}", manifest_path.display()))?;
        let manifest: PackageManifest = serde_json::from_str(&raw)
            .with_context(|| format!("failed to parse {}", manifest_path.display()))?;
        let mut merged_deps = HashMap::new();
        for (k, v) in manifest.dependencies {
            merged_deps.insert(k, v);
        }
        for (k, v) in manifest.dev_dependencies {
            merged_deps.insert(k, v);
        }
        for (k, v) in manifest.peer_dependencies {
            merged_deps.insert(k, v);
        }
        let excluded = build_only_deps(&manifest.name);
        let mut deps: Vec<String> = merged_deps
            .into_iter()
            .filter(|(dep, val)| {
                val.as_str().is_some_and(|s| s.starts_with("workspace:"))
                    && !excluded.contains(&dep.as_str())
            })
            .map(|(dep, _)| dep)
            .collect();
        deps.sort();
        packages.push(WorkspacePackage {
            name: manifest.name,
            dir,
            has_test: manifest.scripts.get("test").is_some_and(|s| !s.is_empty()),
            deps,
        });
    }

    Ok(packages)
}

fn is_inert(file: &str) -> bool {
    let patterns = [
        Regex::new(r"^docs/").unwrap(),
        Regex::new(r"^\.(agents|cursor|vscode|devcontainer|repos)/").unwrap(),
        Regex::new(r"^[^/]+\.md$").unwrap(),
        Regex::new(r"^LICENSE$").unwrap(),
    ];
    patterns.iter().any(|re| re.is_match(file))
}

fn runs_everything(file: &str) -> bool {
    let patterns = [
        Regex::new(
            r"^packages/shared/src/(HostProcess|testing/(longTempDir|providerEnv|gitEnv|gitRepositoryEnv))\.ts$",
        )
        .unwrap(),
        Regex::new(r"^apps/mobile/deps/").unwrap(),
    ];
    patterns.iter().any(|re| re.is_match(file))
}

fn extra_owners(file: &str) -> Vec<&'static str> {
    let rules: &[(&str, &[&str])] = &[
        (
            r"^scripts/lib/",
            &["@canicode/desktop", "@t3tools/mobile", "@t3tools/web", "t3"],
        ),
        (r"^native/browser-secret/", &["@canicode/desktop"]),
        (r"^native/kde-snap-shot/", &["@canicode/desktop"]),
        (
            r"^native/libghostty-vt/",
            &["@t3tools/web", "@t3tools/mobile-nitro"],
        ),
        (r"^docs/user/t3-connect-troubleshooting\.md$", &["t3"]),
        (r"^apps/mobile/gt\.config\.json$", &["@t3tools/mobile-nitro"]),
        (
            r"^apps/mobile/src/i18n/translations/",
            &["@t3tools/mobile-nitro"],
        ),
        (r"^apps/mobile/assets/", &["@t3tools/mobile-nitro"]),
        (
            r"^apps/mobile/src/features/(browser/preview-stream|devices/device-stream)\.browser\.ts$",
            &["@t3tools/mobile-nitro"],
        ),
        (
            r"^apps/mobile/modules/(t3-highlights|t3-terminal)/",
            &["@t3tools/mobile-nitro"],
        ),
        (
            r"^apps/mobile/modules/t3-preview-tunnel/ios/T3SocksListener\.swift$",
            &["@t3tools/mobile-nitro"],
        ),
    ];
    let mut out = Vec::new();
    for (pattern, owners) in rules {
        if Regex::new(pattern).unwrap().is_match(file) {
            out.extend_from_slice(owners);
        }
    }
    out
}

fn is_rust_path(file: &str) -> bool {
    let re = Regex::new(
        r"^(?:crates/|native/(?:canicode-native|resource-monitor|kde-snap-shot|hyprland-snap-shot)/|apps/desktop/src-tauri/|Cargo\.(?:toml|lock)$)",
    )
    .unwrap();
    re.is_match(file)
}

fn is_mobile_native(file: &str) -> bool {
    let re = Regex::new(
        r"^apps/mobile/.*\.(swift|kt|kts)$|^apps/mobile/(\.swiftlint\.yml|detekt\.yml|\.editorconfig|Brewfile)$|^scripts/mobile-native-static-check\.ts$|^package\.json$|^\.github/workflows/ci\.yml$|^\.github/scripts/ci-changes\.cjs$|^\.github/actions/ci-changes/",
    )
    .unwrap();
    re.is_match(file)
}

/// Returns `Some(vec![])` for inert files, `None` for unknown files that require every job.
fn owners_of(file: &str, packages: &[WorkspacePackage]) -> Option<Vec<String>> {
    let extra: Vec<String> = extra_owners(file).into_iter().map(str::to_string).collect();
    if is_inert(file) {
        return Some(extra);
    }
    if Path::new(file)
        .file_name()
        .and_then(|n| n.to_str())
        == Some("package.json")
    {
        return None;
    }
    if runs_everything(file) {
        return None;
    }

    let owner = packages
        .iter()
        .filter(|pkg| file.starts_with(&format!("{}/", pkg.dir)))
        .max_by_key(|pkg| pkg.dir.len());
    if let Some(pkg) = owner {
        let mut res = vec![pkg.name.clone()];
        res.extend(extra);
        return Some(res);
    }
    if !extra.is_empty() {
        return Some(extra);
    }
    None
}

pub fn decide(files: Option<&[String]>, packages: &[WorkspacePackage], full: bool) -> Decision {
    let all: BTreeSet<String> = packages.iter().map(|pkg| pkg.name.clone()).collect();
    let mut affected: BTreeSet<String> = BTreeSet::new();
    let mut everything = full || files.is_none();
    let mut rust = false;
    let mut runs_everything_files = Vec::new();

    if let Some(files) = files {
        for file in files {
            if is_rust_path(file) {
                rust = true;
            }
            match owners_of(file, packages) {
                None => {
                    everything = true;
                    runs_everything_files.push(file.clone());
                }
                Some(owners) => {
                    for owner in owners {
                        affected.insert(owner);
                    }
                }
            }
        }
    }

    let scripts_changed;
    if everything {
        affected = all;
        scripts_changed = true;
    } else {
        let mut grew = true;
        while grew {
            grew = false;
            for pkg in packages {
                if !affected.contains(&pkg.name) && pkg.deps.iter().any(|dep| affected.contains(dep))
                {
                    affected.insert(pkg.name.clone());
                    grew = true;
                }
            }
        }
        scripts_changed = affected.contains("@t3tools/scripts");
        for (name, deps) in test_only_deps() {
            if deps.iter().any(|dep| affected.contains(*dep)) {
                affected.insert((*name).to_string());
            }
        }
    }

    let tested: Vec<&WorkspacePackage> = packages
        .iter()
        .filter(|pkg| pkg.has_test && !own_test_job(&pkg.name) && affected.contains(&pkg.name))
        .collect();

    let has = |name: &str| affected.contains(name);
    let outputs = CiOutputs {
        typecheck: !affected.is_empty(),
        build: has("@canicode/desktop") || has("t3") || has("@t3tools/web"),
        test: !tested.is_empty(),
        test_packages: if everything {
            String::new()
        } else {
            tested
                .iter()
                .map(|pkg| pkg.name.as_str())
                .collect::<Vec<_>>()
                .join(" ")
        },
        test_web: has("@t3tools/web"),
        test_server: has("t3"),
        rust: everything || rust,
        release_smoke: scripts_changed,
        mobile_native: files
            .map(|list| list.iter().any(|f| is_mobile_native(f)))
            .unwrap_or(true),
    };

    Decision {
        affected: affected.into_iter().collect(),
        outputs,
        runs_everything_files,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SplitTests {
    pub node_tests: Vec<String>,
    pub vitest_tests: Vec<String>,
}

pub fn split_tests<I, S>(tests: I) -> SplitTests
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut seen = HashSet::new();
    let mut all = Vec::new();
    for item in tests {
        let normalized = item.as_ref().replace('\\', "/");
        if seen.insert(normalized.clone()) {
            all.push(normalized);
        }
    }
    let node_re = Regex::new(r"^(?:\.github/scripts|apps/desktop/src-tauri/js)/").unwrap();
    let mut node_tests = Vec::new();
    let mut vitest_tests = Vec::new();
    for file in all {
        if node_re.is_match(&file) {
            node_tests.push(file);
        } else {
            vitest_tests.push(file);
        }
    }
    SplitTests {
        node_tests,
        vitest_tests,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepOutcome {
    Pass,
    Fail,
    Timeout,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepOutput {
    pub ok: bool,
    pub output: String,
}

pub struct Step {
    pub name: String,
    pub weight: usize,
    pub serial: bool,
    pub run: Box<dyn FnOnce() -> StepOutput + Send>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepResult {
    pub name: String,
    pub outcome: StepOutcome,
    pub output: String,
    pub elapsed: Duration,
}

#[derive(Debug, Clone, Copy)]
pub struct RunStepsOptions {
    pub concurrency: usize,
    pub timeout: Duration,
}

struct Budget {
    available: Mutex<usize>,
    cv: Condvar,
}

impl Budget {
    fn new(capacity: usize) -> Self {
        Self {
            available: Mutex::new(capacity),
            cv: Condvar::new(),
        }
    }

    fn acquire(&self, slots: usize) {
        let mut avail = self.available.lock().unwrap();
        while *avail < slots {
            avail = self.cv.wait(avail).unwrap();
        }
        *avail -= slots;
    }

    fn release(&self, slots: usize) {
        let mut avail = self.available.lock().unwrap();
        *avail += slots;
        self.cv.notify_all();
    }
}

struct FifoGate {
    state: Mutex<(usize, usize)>,
    cv: Condvar,
}

impl FifoGate {
    fn new() -> Self {
        Self {
            state: Mutex::new((0, 0)),
            cv: Condvar::new(),
        }
    }

    fn ticket(&self) -> usize {
        let mut s = self.state.lock().unwrap();
        let my = s.0;
        s.0 += 1;
        my
    }

    fn wait(&self, my: usize) {
        let mut s = self.state.lock().unwrap();
        while s.1 != my {
            s = self.cv.wait(s).unwrap();
        }
    }

    fn release(&self) {
        let mut s = self.state.lock().unwrap();
        s.1 += 1;
        self.cv.notify_all();
    }
}

/// Runs weighted steps within `options.concurrency` in strict admission order,
/// while executing `serial` steps one at a time without holding budget slots while waiting.
pub fn run_steps(steps: Vec<Step>, options: RunStepsOptions) -> Vec<StepResult> {
    let concurrency = options.concurrency.max(1);
    let budget = Arc::new(Budget::new(concurrency));
    let admission = Arc::new(FifoGate::new());
    let serial_gate = Arc::new(FifoGate::new());
    let mut handles = Vec::with_capacity(steps.len());

    for step in steps {
        let slots = step.weight.max(1).min(concurrency);
        let budget_clone = Arc::clone(&budget);
        let admission_clone = Arc::clone(&admission);
        let serial_clone = Arc::clone(&serial_gate);
        let timeout = options.timeout;

        let serial_ticket = if step.serial {
            Some(serial_gate.ticket())
        } else {
            None
        };
        let admit_ticket = admission.ticket();

        let handle = thread::spawn(move || {
            if let Some(st) = serial_ticket {
                serial_clone.wait(st);
            }
            admission_clone.wait(admit_ticket);
            budget_clone.acquire(slots);
            admission_clone.release();

            let res = execute_step(step, timeout);

            budget_clone.release(slots);
            if serial_ticket.is_some() {
                serial_clone.release();
            }
            res
        });
        handles.push(handle);
    }

    handles
        .into_iter()
        .map(|h| h.join().expect("step thread panicked"))
        .collect()
}

fn execute_step(step: Step, timeout: Duration) -> StepResult {
    let started = Instant::now();
    let (tx, rx) = std::sync::mpsc::channel();
    let run_fn = step.run;
    thread::spawn(move || {
        let _ = tx.send(run_fn());
    });
    match rx.recv_timeout(timeout) {
        Ok(out) => StepResult {
            name: step.name,
            outcome: if out.ok {
                StepOutcome::Pass
            } else {
                StepOutcome::Fail
            },
            output: out.output,
            elapsed: started.elapsed(),
        },
        Err(_) => StepResult {
            name: step.name,
            outcome: StepOutcome::Timeout,
            output: String::new(),
            elapsed: started.elapsed(),
        },
    }
}

pub fn read_paths_file(path: &PathBuf) -> Result<Vec<String>> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read paths file {}", path.display()))?;
    Ok(raw
        .lines()
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect())
}
