use anyhow::Result;
use clap::Parser;

use canicode_upstream_watch::review::run_review;

#[derive(Parser)]
#[command(
    name = "canicode-upstream-review",
    about = "Validate Paperclip isolated workspace routine policy for Canicode upstream review"
)]
struct Cli {
    /// Paperclip routine ID to validate.
    #[arg(long)]
    routine: String,

    /// Path to paperclip CLI binary.
    #[arg(long, default_value = "paperclip")]
    paperclip: String,
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let result = run_review(&cli.routine, &cli.paperclip)?;
    println!("{}", serde_json::to_string(&result)?);
    Ok(())
}
