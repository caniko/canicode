use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use regex::Regex;
use sha2::{Digest, Sha256};

use canicode_upstream_watch::ledger::{
    GPUI_WATCH_REPO, GpuiRangeUpdate, ScanInput, advance_gpui_range, default_ledger_path,
    defer_candidate, ingest_scan, lock_publisher, open_ledger, outstanding_missing_artifacts,
    write_atomic_private,
};
use canicode_upstream_watch::manifest::{
    MANIFEST_LIMIT, is_tag, is_valid_oid, read_manifest,
};
use canicode_upstream_watch::paperclip::{
    PaperclipClient, advance_integration_queue, deliver_pending, valid_paperclip_url,
};
use canicode_upstream_watch::scanner::{
    ScanOptions, git_is_ancestor, git_rev_parse_commit, run_scan,
};
use canicode_upstream_watch::wave_preflight::WavePreflightReport;

#[derive(Parser)]
#[command(
    name = "canicode-upstream-watch",
    about = "Canicode upstream watch ledger, GPUI checkpoint, and CI scanner"
)]
struct Cli {
    #[command(subcommand)]
    subcommand: Option<Subcommands>,

    /// Read a saved scan instead of querying GitHub Actions.
    #[arg(long)]
    manifest: Option<PathBuf>,

    /// Attest the saved scan for RUN:ATTEMPT[:ARTIFACT].
    #[arg(long)]
    recover: Option<String>,

    /// Path to watch ledger SQLite DB (default: $XDG_STATE_HOME/canicode-watch/state.sqlite).
    #[arg(long)]
    db: Option<PathBuf>,

    /// Loopback Paperclip API URL (http://127.0.0.1:<port> or http://[::1]:<port>).
    #[arg(long)]
    api_url: Option<String>,

    /// Paperclip API key file path.
    #[arg(long)]
    api_key_file: Option<PathBuf>,

    /// Migrate a v1/unversioned watch ledger to v2 schema (PRAGMA user_version = 2).
    #[arg(long)]
    migrate_v2: bool,

    /// Output file path for migration summary JSON.
    #[arg(long)]
    out: Option<PathBuf>,

    /// Wave preflight report JSON file.
    #[arg(long)]
    preflight_json: Option<PathBuf>,

    /// Defer a pending shuv1337/s2code candidate to a target t3code wave tag.
    #[arg(long)]
    defer: Option<String>,

    /// Target stable tag for --defer (e.g. v0.2.0).
    #[arg(long)]
    needs_tag: Option<String>,

    /// Ingest without delivering to Paperclip.
    #[arg(long)]
    ingest_only: bool,

    /// Deliver alerts and fork digests without opening a milestone wave.
    #[arg(long)]
    skip_wave: bool,

    /// Advance the deployed integration queue.
    #[arg(long)]
    integrate: bool,

    /// Plan ingestion, migration, and delivery without persistent writes.
    #[arg(long)]
    dry_run: bool,
}

#[derive(Subcommand)]
enum Subcommands {
    /// Scan public upstreams and emit upstream-watch-candidates.json preserving refCursors/ghsaCursors.
    Scan {
        #[arg(long, default_value = "docs/internals/upstream-watch.json")]
        config: PathBuf,
        #[arg(long)]
        state: Option<PathBuf>,
        #[arg(long, default_value = "upstream-watch-candidates.json")]
        out: PathBuf,
        #[arg(long, default_value = ".upstream-watch-cache")]
        cache_dir: PathBuf,
    },
    /// Inspect or advance the additive GPUI watch checkpoint without altering T3 watermarks.
    Gpui {
        #[arg(long)]
        db: Option<PathBuf>,
        #[arg(long)]
        dry_run: bool,
        #[arg(long, default_value = GPUI_WATCH_REPO)]
        repo: String,
        #[arg(long)]
        base: Option<String>,
        #[arg(long)]
        head: Option<String>,
        /// Required when advancing (--base/--head) to verify commit existence and ancestry.
        #[arg(long)]
        repo_dir: Option<PathBuf>,
        #[arg(long)]
        scan_complete: bool,
        #[arg(long)]
        delivery_receipt: Option<String>,
        #[arg(long, default_value_t = 0)]
        commit_count: usize,
    },
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn read_validated_preflight(path: &Path) -> Result<WavePreflightReport> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read preflight report {}", path.display()))?;
    let report: WavePreflightReport = serde_json::from_str(&raw)
        .with_context(|| format!("invalid wave preflight JSON at {}", path.display()))?;
    if report.schema_version != 1
        || !is_tag(&report.base_tag)
        || !is_tag(&report.target_tag)
        || !is_valid_oid(&report.base_commit)
        || !is_valid_oid(&report.target_commit)
        || !is_valid_oid(&report.canicode_head)
    {
        bail!("invalid wave preflight report at {}", path.display());
    }
    Ok(report)
}

fn main() -> Result<()> {
    let cli = Cli::parse();

    if let Some(sub) = cli.subcommand {
        match sub {
            Subcommands::Scan {
                config,
                state,
                out,
                cache_dir,
            } => {
                let manifest = run_scan(&ScanOptions {
                    config_path: config,
                    state_path: state,
                    out_path: out,
                    cache_dir,
                    canicode_head_override: None,
                    ghsa_api_base: None,
                })?;
                if !manifest.scan_complete {
                    bail!(
                        "upstream scan incomplete ({} repository error(s))",
                        manifest.errors.len()
                    );
                }
                return Ok(());
            }
            Subcommands::Gpui {
                db,
                dry_run,
                repo,
                base,
                head,
                repo_dir,
                scan_complete,
                delivery_receipt,
                commit_count,
            } => {
                let db_path = match db {
                    Some(p) => p,
                    None => default_ledger_path()?,
                };
                let ledger = open_ledger(&db_path, dry_run, false)?;
                match (base, head) {
                    (Some(base_rev), Some(head_rev)) => {
                        let dir = repo_dir.ok_or_else(|| {
                            anyhow::anyhow!(
                                "--repo-dir is required when advancing the GPUI checkpoint so git ancestry can be verified"
                            )
                        })?;
                        // Verify both revisions exist as commits in the GPUI repository before checking ancestry.
                        let _resolved_base = git_rev_parse_commit(&dir, &base_rev)
                            .with_context(|| format!("base commit '{base_rev}' not found in {}", dir.display()))?;
                        let resolved_head = git_rev_parse_commit(&dir, &head_rev)
                            .with_context(|| format!("head commit '{head_rev}' not found in {}", dir.display()))?;
                        let is_ancestor = git_is_ancestor(&dir, &base_rev, &resolved_head)?;
                        let delivery_confirmed = delivery_receipt
                            .as_deref()
                            .is_some_and(|s| !s.trim().is_empty());
                        let outcome = advance_gpui_range(
                            &ledger,
                            &GpuiRangeUpdate {
                                repo,
                                base_commit: base_rev,
                                head_commit: resolved_head,
                                is_ancestor,
                                scan_complete,
                                delivery_confirmed,
                                delivery_receipt,
                                commit_count,
                                payload_json: "{}".to_string(),
                            },
                        )?;
                        println!("{outcome:?}");
                    }
                    (None, None) => {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&ledger.gpui_checkpoint()?)?
                        );
                    }
                    _ => bail!("specify both --base and --head to advance the GPUI checkpoint"),
                }
                return Ok(());
            }
        }
    }

    let default_db = default_ledger_path()?;
    let db_path = cli.db.clone().unwrap_or_else(|| default_db.clone());
    let env_api_url = std::env::var("PAPERCLIP_API_URL").unwrap_or_default();
    let env_key_file = std::env::var("PAPERCLIP_API_KEY_FILE").unwrap_or_default();
    let api_url = cli.api_url.clone().unwrap_or_else(|| {
        if env_api_url.is_empty() {
            "http://127.0.0.1:3117".to_string()
        } else {
            env_api_url.clone()
        }
    });
    let key_file = cli
        .api_key_file
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| env_key_file.clone());

    let mode_count = [
        cli.integrate,
        cli.migrate_v2,
        cli.defer.is_some() || cli.needs_tag.is_some(),
        cli.manifest.is_some() || cli.preflight_json.is_some(),
    ]
    .into_iter()
    .filter(|b| *b)
    .count();
    if mode_count > 1 {
        bail!("integration uses only the deployed watch ledger and Board; choose one mode");
    }
    if cli.preflight_json.is_some() && cli.skip_wave {
        bail!("--skip-wave cannot be combined with --preflight-json");
    }
    if cli.integrate && (db_path != default_db || api_url != env_api_url || key_file != env_key_file)
    {
        bail!("integration uses only the deployed watch ledger and Board");
    }
    if !valid_paperclip_url(&api_url) {
        bail!("Paperclip API URL must use http with literal loopback 127.0.0.1 or [::1]");
    }
    if let Some(recover) = &cli.recover {
        let recover_re = Regex::new(r"^[1-9]\d*(?::[1-9]\d*){1,2}$").unwrap();
        if cli.manifest.is_none() || !recover_re.is_match(recover) {
            bail!("--recover RUN:ATTEMPT[:ARTIFACT] requires --manifest FILE");
        }
    }

    if cli.migrate_v2 {
        let ledger = open_ledger(&db_path, cli.dry_run, true)?;
        let summary = ledger.migration_summary()?;
        let out_file = cli.out.unwrap_or_else(|| {
            db_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."))
                .join("migration-v2.json")
        });
        if !cli.dry_run {
            write_atomic_private(&out_file, &db_path, &format!("{summary}\n"))?;
        }
        println!("{summary}");
        return Ok(());
    }

    if cli.defer.is_some() || cli.needs_tag.is_some() {
        let (Some(candidate_id), Some(needs_tag)) = (cli.defer.as_deref(), cli.needs_tag.as_deref())
        else {
            bail!("use --defer CANDIDATE_ID --needs-tag vX.Y.Z");
        };
        if !is_tag(needs_tag) {
            bail!("use --defer CANDIDATE_ID --needs-tag vX.Y.Z");
        }
        let ledger = open_ledger(&db_path, cli.dry_run, false)?;
        let _lock = if !cli.dry_run {
            Some(lock_publisher(&db_path)?)
        } else {
            None
        };
        defer_candidate(&ledger, candidate_id, needs_tag)?;
        return Ok(());
    }

    let scan = if let Some(manifest_path) = &cli.manifest {
        let bytes = fs::read(manifest_path)
            .with_context(|| format!("failed to read manifest {}", manifest_path.display()))?;
        if bytes.len() > MANIFEST_LIMIT {
            bail!("output exceeds {MANIFEST_LIMIT} bytes");
        }
        let manifest = read_manifest(&bytes)?;
        Some(ScanInput {
            key: format!("local:{}", sha256_hex(&bytes)),
            manifest: Some(manifest),
            hosted: None,
            recover: cli.recover.clone(),
        })
    } else {
        None
    };

    let preflight = match &cli.preflight_json {
        Some(path) => Some(read_validated_preflight(path)?),
        None => None,
    };

    if cli.integrate {
        if !db_path.exists() {
            bail!("ingest a v2 scan before starting integration");
        }
        if key_file.trim().is_empty() {
            bail!("set --api-key-file or PAPERCLIP_API_KEY_FILE for Paperclip integration");
        }
        let ledger = open_ledger(&db_path, cli.dry_run, false)?;
        let _lock = if !cli.dry_run {
            Some(lock_publisher(&db_path)?)
        } else {
            None
        };
        let client = PaperclipClient::connect(&api_url, Path::new(&key_file))?;
        let summary = advance_integration_queue(&ledger, &client, cli.dry_run)?;
        println!(
            "{} integration checked {} wave(s), {} cycle(s), transitioned {}",
            if cli.dry_run { "Would" } else { "Ledger:" },
            summary.active_waves_checked,
            summary.active_cycles_checked,
            summary.transitioned
        );
        return Ok(());
    }

    if let Some(scan_input) = scan {
        let ledger = open_ledger(&db_path, cli.dry_run, false)?;
        let action = ingest_scan(&ledger, &scan_input)?;
        if !action.is_empty() {
            println!("{} {action}", if cli.dry_run { "Would" } else { "Ledger:" });
        }
        let gaps = outstanding_missing_artifacts(&ledger, 10)?;
        if !gaps.is_empty() {
            eprintln!(
                "Recover a saved scan with --manifest FILE --recover RUN:ATTEMPT[:ARTIFACT]. Outstanding keys: {}",
                gaps.join(", ")
            );
        }
        if !cli.ingest_only && !cli.dry_run && !key_file.trim().is_empty() {
            let _lock = lock_publisher(&db_path)?;
            let client = PaperclipClient::connect(&api_url, Path::new(&key_file))?;
            let delivered = deliver_pending(&ledger, &client, None, cli.skip_wave)?;
            println!(
                "Delivered {} fast-lane event(s), opened {} wave(s)",
                delivered.fast_lane_delivered, delivered.waves_opened
            );
        }
        return Ok(());
    }

    if let Some(report) = preflight {
        if !db_path.exists() {
            bail!("ingest a v2 scan before wave preflight");
        }
        let ledger = open_ledger(&db_path, cli.dry_run, false)?;
        if !cli.ingest_only && !cli.dry_run {
            if key_file.trim().is_empty() {
                bail!("set --api-key-file or PAPERCLIP_API_KEY_FILE for wave preflight delivery");
            }
            let _lock = lock_publisher(&db_path)?;
            let client = PaperclipClient::connect(&api_url, Path::new(&key_file))?;
            let delivered = deliver_pending(&ledger, &client, Some(&report), cli.skip_wave)?;
            println!(
                "Delivered {} fast-lane event(s), opened {} wave(s)",
                delivered.fast_lane_delivered, delivered.waves_opened
            );
        } else {
            println!(
                "{} preflight report validated for {} -> {}",
                if cli.dry_run { "Would" } else { "Ledger:" },
                report.base_tag,
                report.target_tag
            );
        }
        return Ok(());
    }

    let ledger = open_ledger(&db_path, cli.dry_run, false)?;
    if !cli.ingest_only && !cli.dry_run && !key_file.trim().is_empty() {
        let _lock = lock_publisher(&db_path)?;
        let client = PaperclipClient::connect(&api_url, Path::new(&key_file))?;
        let delivered = deliver_pending(&ledger, &client, None, cli.skip_wave)?;
        println!(
            "Delivered {} fast-lane event(s), opened {} wave(s)",
            delivered.fast_lane_delivered, delivered.waves_opened
        );
    } else {
        println!(
            "Ledger user_version={} gpui_cursor={}",
            ledger.user_version()?,
            ledger.gpui_checkpoint()?.cursor_commit
        );
    }
    Ok(())
}
