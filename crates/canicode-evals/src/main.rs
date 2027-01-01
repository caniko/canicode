#![forbid(unsafe_code)]

use std::path::PathBuf;

use anyhow::{Result, bail};
use clap::{Args, Parser, Subcommand, ValueEnum};

use canicode_evals::fixtures::default_fixtures_root;
use canicode_evals::mcp_tool_use::tools::{compare_arms, regrade_files, trim_capture};
use canicode_evals::{check_offline, mcp_tool_use, suites};

#[derive(Parser)]
#[command(
    name = "canicode-evals",
    about = "Tooling-only Rust model evaluation runner linked to live canicode-server and canicode-plan"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Run deterministic offline checks across all 6 registered suites + execution-plan.
    Check(CheckArgs),
    /// Run one evaluation suite (explicit opt-in live model calls or execution-plan replay).
    Run(RunArgs),
    /// MCP tool-use utility subcommands (`trim-capture`, `regrade`, `compare`).
    Mcp {
        #[command(subcommand)]
        sub: McpToolsCmd,
    },
    /// Alias for `mcp trim-capture`.
    TrimCapture(TrimCaptureArgs),
    /// Alias for `mcp regrade`.
    Regrade(RegradeArgs),
    /// Alias for `mcp compare`.
    Compare(CompareArgs),
}

#[derive(Args)]
struct CheckArgs {
    /// Run strictly offline with zero network, credentials, or Node.
    #[arg(long)]
    offline: bool,
    /// Override fixtures root directory (defaults to crates/canicode-evals/fixtures).
    #[arg(long, env = "CANICODE_EVALS_FIXTURES")]
    fixtures: Option<PathBuf>,
    /// Emit machine-readable JSON report.
    #[arg(long)]
    json: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum SuiteArg {
    #[value(name = "mcp-tool-use")]
    McpToolUse,
    #[value(name = "thread-titles")]
    ThreadTitles,
    #[value(name = "pr-content")]
    PrContent,
    #[value(name = "voice-cleanup")]
    VoiceCleanup,
    #[value(name = "test-signal")]
    TestSignal,
    #[value(name = "workflow-authoring")]
    WorkflowAuthoring,
    #[value(name = "execution-plan")]
    ExecutionPlan,
}

#[derive(Args, Debug)]
struct RunArgs {
    /// Evaluation suite to execute.
    #[arg(value_enum)]
    suite: SuiteArg,
    /// Model identifier (required for live runs; forbidden on execution-plan --replay).
    #[arg(long)]
    model: Option<String>,
    /// Output directory for results and summaries.
    #[arg(long)]
    out: PathBuf,
    /// Require existing mcp-tool-use results.jsonl (otherwise resume automatically if present).
    #[arg(long)]
    resume: bool,
    /// Filter to specific case ID(s) (repeatable or comma-separated).
    #[arg(long = "case", value_delimiter = ',')]
    cases: Vec<String>,
    /// Samples per case (must be >= 1).
    #[arg(long, default_value_t = 3)]
    samples: usize,
    /// Optional baseline results file or directory for comparison.
    #[arg(long)]
    baseline: Option<PathBuf>,
    /// Execution-plan replay input (`results.jsonl`), valid only on `execution-plan` and mutually exclusive with `--live`.
    #[arg(long)]
    replay: Option<PathBuf>,
    /// Execution-plan live mode flag, valid only on `execution-plan` and mutually exclusive with `--replay`.
    #[arg(long)]
    live: bool,
    /// Explicit qualified prompt file (REQUIRED for live `test-signal` runs).
    #[arg(long)]
    prompt: Option<PathBuf>,
    /// Optional reasoning level override (`test-signal` / `workflow-authoring`).
    #[arg(long)]
    reasoning: Option<String>,
    /// Optional workflow skill file override (`workflow-authoring`).
    #[arg(long)]
    skill: Option<PathBuf>,
    /// Provider for `voice-cleanup` (`codex` or `opencode`).
    #[arg(long, default_value = "codex")]
    provider: String,
    /// Title from first message only (`thread-titles`).
    #[arg(long)]
    initial: bool,
    /// Evaluation arm for `mcp-tool-use` (`tools` or `raw`).
    #[arg(long, default_value = "tools")]
    arm: String,
    /// Override fixtures root directory.
    #[arg(long, env = "CANICODE_EVALS_FIXTURES")]
    fixtures: Option<PathBuf>,
}

/// Validates all suite-specific CLI flags strictly BEFORE any suite code or network call runs,
/// preventing accidental paid model calls from ignored flags such as `--replay` or `--samples 0`.
fn validate_run_args(args: &RunArgs) -> Result<()> {
    if args.samples == 0 {
        bail!("--samples must be >= 1.");
    }
    if args.suite != SuiteArg::ExecutionPlan {
        if args.replay.is_some() {
            bail!(
                "--replay is only supported for `execution-plan`; refusing to make live calls for `{:?}`.",
                args.suite
            );
        }
        if args.live {
            bail!(
                "--live is only supported for `execution-plan` (to disambiguate from --replay)."
            );
        }
    }
    if args.suite != SuiteArg::TestSignal && args.prompt.is_some() {
        bail!("--prompt is only supported for `test-signal`.");
    }
    if args.suite != SuiteArg::WorkflowAuthoring && args.skill.is_some() {
        bail!("--skill is only supported for `workflow-authoring`.");
    }
    if args.suite != SuiteArg::ThreadTitles && args.initial {
        bail!("--initial is only supported for `thread-titles`.");
    }
    if args.resume && args.suite != SuiteArg::McpToolUse {
        bail!("--resume is only supported for `mcp-tool-use`.");
    }
    if args.suite != SuiteArg::McpToolUse && args.arm != "tools" {
        bail!("--arm is only supported for `mcp-tool-use`.");
    }
    if args.suite != SuiteArg::VoiceCleanup && args.provider != "codex" {
        bail!("--provider is only supported for `voice-cleanup`.");
    }
    if args.suite != SuiteArg::TestSignal
        && args.suite != SuiteArg::WorkflowAuthoring
        && args.reasoning.is_some()
    {
        bail!("--reasoning is only supported for `test-signal` and `workflow-authoring`.");
    }
    Ok(())
}

#[derive(Subcommand)]
enum McpToolsCmd {
    /// Trim and sanitize a raw Claude or Codex capture into a gzipped template.
    TrimCapture(TrimCaptureArgs),
    /// Regrade saved mcp-tool-use results.jsonl against current cases.
    Regrade(RegradeArgs),
    /// Compare tools vs raw CLI arms from saved mcp-tool-use results.jsonl.
    Compare(CompareArgs),
}

#[derive(Args)]
struct TrimCaptureArgs {
    /// Harness kind (`claude` or `codex`).
    harness: String,
    /// Raw capture JSON file path.
    capture: PathBuf,
    /// Sanitized output `.json.gz` path.
    out: PathBuf,
}

#[derive(Args)]
struct RegradeArgs {
    /// Results JSONL file(s) to regrade.
    results: Vec<PathBuf>,
    /// Optional explicit case NDJSON file(s).
    #[arg(long = "cases")]
    cases: Vec<PathBuf>,
    /// Override fixtures root directory.
    #[arg(long, env = "CANICODE_EVALS_FIXTURES")]
    fixtures: Option<PathBuf>,
}

#[derive(Args)]
struct CompareArgs {
    /// Results JSONL file(s) to compare.
    results: Vec<PathBuf>,
    /// Agent model name for pricing.
    #[arg(long, default_value = "claude-sonnet-5-5")]
    model: String,
    /// Shell simulator model name for pricing.
    #[arg(long = "shell-model", default_value = "claude-haiku-5-5")]
    shell_model: String,
    /// Case NDJSON file (defaults to pr-tools-vs-cli.ndjson).
    #[arg(long)]
    cases: Option<PathBuf>,
    /// Override fixtures root directory.
    #[arg(long, env = "CANICODE_EVALS_FIXTURES")]
    fixtures: Option<PathBuf>,
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Commands::Check(args) => {
            if !args.offline {
                bail!("Only `check --offline` is supported; live runs must use `canicode-evals run <suite>`.");
            }
            let root = args.fixtures.unwrap_or_else(default_fixtures_root);
            let report = check_offline(&root).await?;
            if args.json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!(
                    "canicode-evals check --offline: OK\n\
                     - sanitized fixtures checked: {}\n\
                     - mcp-tool-use: {} cases ({} P5 controls), {} templates, {}/{} offline samples passed, {} regexes validated, live policy sha256={}, {} toolkits / {} tools\n\
                     - thread-titles: {}/{} passed ({} stress cases truncated)\n\
                     - pr-content: {}/{} passed\n\
                     - voice-cleanup: {}/{} decoded & passed\n\
                     - test-signal: {}/{} passed (bad={}, guard={}, targets={}, provenance gate verified)\n\
                     - workflow-authoring: {}/{} passed on disposable P4 SQLite ({} negative controls verified)\n\
                     - execution-plan: {} scenarios, {}/{} replay rows passed (canicode-plan live prompt + injection guard verified)\n\
                     - negative controls: regressed_astra_routing=rejected, capability_denied_fallback=rejected, missing_template=rejected",
                    report.sanitized_files_checked,
                    report.mcp_tool_use.total_cases,
                    report.mcp_tool_use.p5_control_cases,
                    report.mcp_tool_use.templates_verified,
                    report.mcp_tool_use.offline_samples_passed,
                    report.mcp_tool_use.offline_samples_graded,
                    report.mcp_tool_use.regexes_validated,
                    report.mcp_tool_use.live_binding.delegation_policy_sha256,
                    report.mcp_tool_use.live_binding.registered_toolkit_count,
                    report.mcp_tool_use.live_binding.registered_tool_count,
                    report.thread_titles.passed_cases,
                    report.thread_titles.total_cases,
                    report.thread_titles.stress_cases_truncated,
                    report.pr_content.passed_cases,
                    report.pr_content.total_cases,
                    report.voice_cleanup.passed_cases,
                    report.voice_cleanup.total_cases,
                    report.test_signal.passed_cases,
                    report.test_signal.total_cases,
                    report.test_signal.bad_cases,
                    report.test_signal.guard_cases,
                    report.test_signal.total_targets,
                    report.workflow_authoring.passed_cases,
                    report.workflow_authoring.total_cases,
                    report.workflow_authoring.negative_controls_verified,
                    report.execution_plan.scenarios,
                    report.execution_plan.passed_rows,
                    report.execution_plan.replayed_rows,
                );
            }
            Ok(())
        }
        Commands::Run(args) => {
            validate_run_args(&args)?;
            let root = args.fixtures.unwrap_or_else(default_fixtures_root);
            match args.suite {
                SuiteArg::ExecutionPlan => {
                    let summary = suites::execution_plan::run_execution_plan(
                        &root,
                        &args.out,
                        args.replay.as_deref(),
                        args.live,
                        args.model.as_deref(),
                        &args.cases,
                        args.samples,
                        args.baseline.as_deref(),
                    )
                    .await?;
                    println!(
                        "execution-plan complete: {} case group(s) written to {}",
                        summary.cases.len(),
                        args.out.display()
                    );
                }
                SuiteArg::McpToolUse => {
                    let model = args
                        .model
                        .as_deref()
                        .ok_or_else(|| anyhow::anyhow!("--model <id> is required for mcp-tool-use"))?;
                    mcp_tool_use::run_live(
                        &root,
                        model,
                        &args.out,
                        &args.cases,
                        args.samples,
                        &args.arm,
                        args.baseline.as_deref(),
                        args.resume,
                    )
                    .await?;
                }
                SuiteArg::ThreadTitles => {
                    let model = args
                        .model
                        .as_deref()
                        .ok_or_else(|| anyhow::anyhow!("--model <id> is required for thread-titles"))?;
                    suites::thread_titles::run_live(
                        &root,
                        model,
                        &args.out,
                        &args.cases,
                        args.initial,
                        args.baseline.as_deref(),
                    )
                    .await?;
                }
                SuiteArg::PrContent => {
                    let model = args
                        .model
                        .as_deref()
                        .ok_or_else(|| anyhow::anyhow!("--model <id> is required for pr-content"))?;
                    suites::pr_content::run_live(
                        &root,
                        model,
                        &args.out,
                        &args.cases,
                        args.samples,
                        args.baseline.as_deref(),
                    )
                    .await?;
                }
                SuiteArg::VoiceCleanup => {
                    let model = args
                        .model
                        .as_deref()
                        .ok_or_else(|| anyhow::anyhow!("--model <id> is required for voice-cleanup"))?;
                    suites::voice_cleanup::run_live(
                        &root,
                        &args.provider,
                        model,
                        &args.out,
                        &args.cases,
                        args.samples,
                        args.baseline.as_deref(),
                    )
                    .await?;
                }
                SuiteArg::TestSignal => {
                    let model = args
                        .model
                        .as_deref()
                        .ok_or_else(|| anyhow::anyhow!("--model <id> is required for test-signal"))?;
                    suites::test_signal::run_live(
                        &root,
                        model,
                        &args.out,
                        args.prompt.as_deref(),
                        args.reasoning.as_deref(),
                        &args.cases,
                        args.samples,
                    )
                    .await?;
                }
                SuiteArg::WorkflowAuthoring => {
                    let model = args.model.as_deref().ok_or_else(|| {
                        anyhow::anyhow!("--model <id> is required for workflow-authoring")
                    })?;
                    suites::workflow_authoring::run_live(
                        &root,
                        model,
                        &args.out,
                        args.skill.as_deref(),
                        &args.cases,
                        args.samples,
                    )
                    .await?;
                }
            }
            Ok(())
        }
        Commands::Mcp { sub } => match sub {
            McpToolsCmd::TrimCapture(a) => {
                trim_capture(&a.harness, &a.capture, &a.out)?;
                println!(
                    "Wrote {}. Read it for personal data before committing.",
                    a.out.display()
                );
                Ok(())
            }
            McpToolsCmd::Regrade(a) => {
                let root = a.fixtures.unwrap_or_else(default_fixtures_root);
                let out = regrade_files(&a.results, &a.cases, &root)?;
                print!("{out}");
                Ok(())
            }
            McpToolsCmd::Compare(a) => {
                let root = a.fixtures.unwrap_or_else(default_fixtures_root);
                let out = compare_arms(
                    &a.results,
                    &a.model,
                    &a.shell_model,
                    a.cases.as_deref(),
                    &root,
                )?;
                print!("{out}");
                Ok(())
            }
        },
        Commands::TrimCapture(a) => {
            trim_capture(&a.harness, &a.capture, &a.out)?;
            println!(
                "Wrote {}. Read it for personal data before committing.",
                a.out.display()
            );
            Ok(())
        }
        Commands::Regrade(a) => {
            let root = a.fixtures.unwrap_or_else(default_fixtures_root);
            let out = regrade_files(&a.results, &a.cases, &root)?;
            print!("{out}");
            Ok(())
        }
        Commands::Compare(a) => {
            let root = a.fixtures.unwrap_or_else(default_fixtures_root);
            let out = compare_arms(
                &a.results,
                &a.model,
                &a.shell_model,
                a.cases.as_deref(),
                &root,
            )?;
            print!("{out}");
            Ok(())
        }
    }
}

#[cfg(test)]
mod cli_tests {
    use super::*;

    #[test]
    fn rejects_replay_and_zero_samples_before_paid_calls() {
        let cli = Cli::try_parse_from([
            "canicode-evals",
            "run",
            "thread-titles",
            "--model",
            "gpt-test",
            "--replay",
            "missing.jsonl",
            "--samples",
            "0",
            "--out",
            "out",
        ])
        .expect("clap parses args");
        let Commands::Run(args) = cli.command else {
            panic!("expected Run");
        };
        assert!(validate_run_args(&args).is_err());

        let cli2 = Cli::try_parse_from([
            "canicode-evals",
            "run",
            "thread-titles",
            "--model",
            "gpt-test",
            "--replay",
            "missing.jsonl",
            "--out",
            "out",
        ])
        .expect("clap parses args");
        let Commands::Run(args2) = cli2.command else {
            panic!("expected Run");
        };
        assert!(validate_run_args(&args2).is_err());

        let cli3 = Cli::try_parse_from([
            "canicode-evals",
            "run",
            "thread-titles",
            "--model",
            "gpt-test",
            "--samples",
            "0",
            "--out",
            "out",
        ])
        .expect("clap parses args");
        let Commands::Run(args3) = cli3.command else {
            panic!("expected Run");
        };
        assert!(validate_run_args(&args3).is_err());
    }
}
