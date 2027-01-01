use std::path::PathBuf;

use anyhow::Result;
use clap::Parser;

use canicode_upstream_watch::wave_preflight::{
    WavePreflightOptions, generate_wave_preflight, render_wave_preflight_markdown,
    write_preflight_outputs,
};

#[derive(Parser)]
#[command(
    name = "canicode-wave-preflight",
    about = "Generate wave preflight JSON and Markdown reports between upstream tags"
)]
struct Cli {
    #[arg(long, default_value = "v0.1.14")]
    base_tag: String,

    #[arg(long)]
    target_tag: String,

    #[arg(long, default_value = ".")]
    repo_dir: PathBuf,

    #[arg(long, default_value = "origin/main")]
    canicode_ref: String,

    #[arg(long, default_value = "refs/canicode-watch/s2code/main")]
    s2code_ref: String,

    #[arg(long, default_value = "refs/canicode-watch/m3code/main")]
    m3code_ref: String,

    #[arg(long)]
    policy_path: Option<PathBuf>,

    #[arg(long)]
    json_out: Option<PathBuf>,

    #[arg(long)]
    md_out: Option<PathBuf>,
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let report = generate_wave_preflight(&WavePreflightOptions {
        base_tag: cli.base_tag,
        target_tag: cli.target_tag,
        repo_dir: cli.repo_dir,
        canicode_ref: cli.canicode_ref,
        s2code_ref: cli.s2code_ref,
        m3code_ref: cli.m3code_ref,
        policy_path: cli.policy_path,
        generated_at: None,
    })?;
    write_preflight_outputs(&report, cli.json_out.as_deref(), cli.md_out.as_deref())?;
    if cli.json_out.is_none() && cli.md_out.is_none() {
        print!("{}", render_wave_preflight_markdown(&report));
    }
    Ok(())
}
