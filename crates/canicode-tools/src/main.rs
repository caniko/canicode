use std::fs;
use std::io::{self, Read};
use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand};

use canicode_tools::{
    ci_changes, cli_archive, release_version, test_delta, thread_transfer_report,
    workflow_credentials,
};

#[derive(Parser)]
#[command(name = "canicode-tools", about = "Lightweight CI and release tooling for Canicode")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Determine affected packages and CI job gates from changed paths.
    CiChanges {
        #[arg(long, default_value = ".")]
        root: PathBuf,
        #[arg(long)]
        paths: Option<PathBuf>,
        #[arg(long)]
        full: bool,
        #[arg(long)]
        json: bool,
    },
    /// Bump release version across release package manifests.
    ReleaseVersion {
        version: String,
        #[arg(long, default_value = ".")]
        root: PathBuf,
        #[arg(long)]
        check: bool,
        #[arg(long = "file")]
        files: Vec<String>,
    },
    /// Count test case and test line delta from a zero-context git diff.
    TestDelta {
        #[arg(long)]
        diff: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Validate and render thread transfer report artifacts.
    ThreadTransferReport {
        #[command(subcommand)]
        action: ThreadTransferAction,
    },
    /// Audit GitHub workflows for credentials, permissions, and forbidden references.
    WorkflowCredentials {
        #[arg(long, default_value = ".github/workflows")]
        workflows_dir: PathBuf,
    },
    /// Build a CLI archive for Linux (x64/arm64) or macOS (arm64).
    CliArchive {
        #[arg(long)]
        version: String,
        #[arg(long)]
        platform: String,
        #[arg(long)]
        arch: String,
        #[arg(long)]
        bin: PathBuf,
        #[arg(long, default_value = "canicode")]
        bin_name: String,
        #[arg(long = "extra")]
        extra: Vec<PathBuf>,
        #[arg(long)]
        out_dir: PathBuf,
    },
    /// Extract and smoke-test a Linux/macOS `.tar.gz` CLI archive.
    CliSmoke {
        #[arg(long)]
        archive: PathBuf,
        #[arg(long, default_value = "canicode")]
        bin_name: String,
        #[arg(long = "arg")]
        args: Vec<String>,
        #[arg(long)]
        expect_stdout: Option<String>,
    },
}

#[derive(Subcommand)]
enum ThreadTransferAction {
    ValidateResult {
        file: PathBuf,
    },
    ValidateScenarios {
        file: PathBuf,
    },
    Render {
        #[arg(long)]
        pr_result_dir: PathBuf,
        #[arg(long)]
        baseline_result_dir: Option<PathBuf>,
        #[arg(long)]
        pr_sha: String,
        #[arg(long)]
        pr_run_url: String,
        #[arg(long, default_value = "success")]
        pr_conclusion: String,
        #[arg(long)]
        baseline_sha: Option<String>,
        #[arg(long)]
        baseline_run_url: Option<String>,
        #[arg(long)]
        baseline_matches_base: bool,
    },
}

fn main() -> Result<()> {
    run(Cli::parse())
}

fn run(cli: Cli) -> Result<()> {
    match cli.command {
        Commands::CiChanges {
            root,
            paths,
            full,
            json,
        } => {
            let files = match paths {
                Some(p) => Some(ci_changes::read_paths_file(&p)?),
                None => None,
            };
            let packages = ci_changes::read_workspace(&root)?;
            let decision = ci_changes::decide(files.as_deref(), &packages, full);
            for file in &decision.runs_everything_files {
                eprintln!("Runs everything: {file}");
            }
            if json {
                println!("{}", serde_json::to_string_pretty(&decision)?);
            } else {
                let affected_str = if decision.affected.is_empty() {
                    "none".to_string()
                } else {
                    decision.affected.join(", ")
                };
                eprintln!("Affected packages: {affected_str}");
                println!("{}", decision.outputs.format_github_outputs());
            }
        }
        Commands::ReleaseVersion {
            version,
            root,
            check,
            files,
        } => {
            let changed = release_version::update_release_files(&root, &version, &files, check)?;
            for file in changed {
                println!("{file}");
            }
        }
        Commands::TestDelta { diff, json } => {
            let raw = match diff {
                Some(path) => fs::read_to_string(path)?,
                None => {
                    let mut buf = String::new();
                    io::stdin().read_to_string(&mut buf)?;
                    buf
                }
            };
            let delta = test_delta::count_test_delta(&raw);
            if json {
                println!("{}", serde_json::to_string_pretty(&delta)?);
            } else if let Some(comment) = test_delta::render(&delta) {
                println!("{comment}");
            }
        }
        Commands::ThreadTransferReport { action } => match action {
            ThreadTransferAction::ValidateResult { file } => {
                let raw: serde_json::Value = serde_json::from_str(&fs::read_to_string(file)?)?;
                let validated = thread_transfer_report::validate_result(&raw)?;
                println!("{}", serde_json::to_string_pretty(&validated)?);
            }
            ThreadTransferAction::ValidateScenarios { file } => {
                let raw: serde_json::Value = serde_json::from_str(&fs::read_to_string(file)?)?;
                let validated = thread_transfer_report::validate_scenarios(&raw)?;
                println!("{}", serde_json::to_string_pretty(&validated)?);
            }
            ThreadTransferAction::Render {
                pr_result_dir,
                baseline_result_dir,
                pr_sha,
                pr_run_url,
                pr_conclusion,
                baseline_sha,
                baseline_run_url,
                baseline_matches_base,
            } => {
                let current = thread_transfer_report::read_result(&pr_result_dir)?
                    .ok_or_else(|| anyhow::anyhow!("missing thread-transfer-result.json"))?;
                let current_scenarios = thread_transfer_report::read_scenarios(&pr_result_dir)?;
                let baseline = match baseline_result_dir.as_deref() {
                    Some(dir) => thread_transfer_report::read_result(dir)?,
                    None => None,
                };
                let baseline_scenarios = match baseline_result_dir.as_deref() {
                    Some(dir) => thread_transfer_report::read_scenarios(dir)?,
                    None => None,
                };
                let current_run = thread_transfer_report::RunInfo {
                    sha: pr_sha,
                    conclusion: pr_conclusion,
                    url: pr_run_url,
                    matches_base: true,
                };
                let baseline_run = baseline.as_ref().map(|_| thread_transfer_report::RunInfo {
                    sha: baseline_sha.unwrap_or_default(),
                    conclusion: "success".to_string(),
                    url: baseline_run_url.unwrap_or_default(),
                    matches_base: baseline_matches_base,
                });
                let body = thread_transfer_report::render_comment(
                    &current,
                    baseline.as_ref(),
                    current_scenarios.as_ref(),
                    baseline_scenarios.as_ref(),
                    &current_run,
                    baseline_run.as_ref(),
                );
                println!("{body}");
            }
        },
        Commands::WorkflowCredentials { workflows_dir } => {
            let audited = workflow_credentials::audit_workflows_dir(&workflows_dir)?;
            println!("Audited {} workflow(s) cleanly.", audited.len());
        }
        Commands::CliArchive {
            version,
            platform,
            arch,
            bin,
            bin_name,
            extra,
            out_dir,
        } => {
            let p = cli_archive::ArchivePlatform::parse(&platform)?;
            let a = cli_archive::ArchiveArch::parse(&arch)?;
            let artifact =
                cli_archive::build_cli_archive(&version, p, a, &bin, &bin_name, &extra, &out_dir)?;
            println!(
                "{} {}",
                artifact.sha256,
                artifact.archive_path.display()
            );
        }
        Commands::CliSmoke {
            archive,
            bin_name,
            args,
            expect_stdout,
        } => {
            let res = cli_archive::smoke_cli_archive(
                &archive,
                &bin_name,
                &args,
                expect_stdout.as_deref(),
            )?;
            print!("{}", res.stdout);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_archive_target_matrix() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bin = dir.path().join("canicode");
        fs::write(&bin, b"cli")?;
        let archive = |platform: &str, arch: &str| -> Result<()> {
            let args = ["canicode-tools", "cli-archive", "--version", "1.2.3",
                "--platform", platform, "--arch", arch, "--bin"];
            run(Cli::try_parse_from(args.iter().map(std::ffi::OsStr::new).chain([
                bin.as_os_str(), "--out-dir".as_ref(), dir.path().as_os_str(),
            ]))?)
        };
        for (platform, arch) in [("linux", "x64"), ("linux", "arm64"), ("darwin", "arm64")] {
            archive(platform, arch)?;
            let name = format!("canicode-1.2.3-{platform}-{arch}.tar.gz");
            assert!(dir.path().join(name).is_file());
        }
        for (platform, arch) in [("darwin", "x64"), ("mac", "amd64")] {
            assert!(archive(platform, arch).unwrap_err().to_string().contains("Apple Silicon"));
        }
        for platform in ["windows", "win32", "win"] {
            for arch in ["x64", "arm64"] {
                let error = archive(platform, arch).unwrap_err().to_string();
                assert!(error.contains("unsupported CLI archive platform"), "{error}");
            }
        }
        Ok(())
    }
}
