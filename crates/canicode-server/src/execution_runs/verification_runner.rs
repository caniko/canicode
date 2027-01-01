#![forbid(unsafe_code)]

use std::collections::VecDeque;
use std::io;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use canicode_protocol::execution_runs::VerificationCommandRecord;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};
use tokio_util::sync::CancellationToken;

use crate::providers::resolve_directory_identity;
use crate::terminal::verify_registered_worktree;

pub const TAIL_BYTES: usize = 8192;

pub struct VerificationRunner;

impl VerificationRunner {
    /// Commands come from the approved plan, never the worker. The deadline is per command.
    pub async fn run_commands(
        worktree_path: &Path,
        commands: &[String],
        timeout: Duration,
    ) -> io::Result<Vec<VerificationCommandRecord>> {
        let path = worktree_path.to_owned();
        let directory_id = tokio::task::spawn_blocking(move || {
            let repo = gix::open(&path).map_err(io::Error::other)?;
            let main = repo.main_repo().map_err(io::Error::other)?;
            let root = main
                .workdir()
                .ok_or_else(|| io::Error::other("no main worktree"))?;
            let verified = verify_registered_worktree(root, &path).map_err(io::Error::other)?;
            if !verified.is_linked_worktree {
                return Err(io::Error::other(
                    "verification requires an isolated worktree",
                ));
            }
            resolve_directory_identity(&path)
                .map(|(_, id)| id)
                .map_err(io::Error::other)
        })
        .await??;
        Self::run_bound_commands(
            worktree_path,
            &directory_id,
            commands,
            timeout,
            &CancellationToken::new(),
            &mut None,
        )
        .await
    }

    pub(super) async fn run_bound_commands(
        path: &Path,
        directory_id: &str,
        commands: &[String],
        timeout: Duration,
        stopping: &CancellationToken,
        active: &mut Option<VerificationChild>,
    ) -> io::Result<Vec<VerificationCommandRecord>> {
        let mut results = Vec::with_capacity(commands.len());
        for command in commands {
            if stopping.is_cancelled() {
                break;
            }
            let argv = parse_command(command)?;
            let cwd = path.to_owned();
            let (_, current) =
                tokio::task::spawn_blocking(move || resolve_directory_identity(&cwd))
                    .await?
                    .map_err(io::Error::other)?;
            if current != directory_id {
                return Err(io::Error::other("verification worktree changed"));
            }
            let mut process = Command::new(&argv[0]);
            process
                .args(&argv[1..])
                .current_dir(path)
                .env_clear()
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            for key in [
                "PATH",
                "HOME",
                "LANG",
                "CARGO_HOME",
                "RUSTUP_HOME",
                "TMPDIR",
            ] {
                if let Some(value) = std::env::var_os(key) {
                    process.env(key, value);
                }
            }
            #[cfg(unix)]
            process.process_group(0);
            let started = Instant::now();
            let child = active.insert(VerificationChild(process.spawn()?));
            let (exit_code, stdout, stderr) = tokio::select! {
                biased;
                _ = stopping.cancelled() => {
                    child.stop().await?;
                    break;
                }
                _ = tokio::time::sleep(timeout) => {
                    child.stop().await?;
                    return Err(io::Error::new(io::ErrorKind::TimedOut, format!("verification timed out: {command}")));
                }
                result = child.collect() => result?,
            };
            *active = None;
            // Hash both complete streams, independent of pipe scheduling and tail truncation.
            let digest = Sha256::new()
                .chain_update(stdout.digest)
                .chain_update(stderr.digest)
                .finalize();
            results.push(VerificationCommandRecord {
                command: command.clone(),
                exit_code,
                output_digest: hex::encode(digest),
                stdout_tail: stdout.tail,
                stderr_tail: stderr.tail,
                duration_ms: started.elapsed().as_millis() as u64,
            });
        }
        Ok(results)
    }
}

// Only tokenize. No shell, expansions, redirection or implicit command chaining.
fn parse_command(command: &str) -> io::Result<Vec<String>> {
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a direct verification command",
        )
    };
    let mut args = Vec::new();
    let mut chars = command.chars().peekable();
    while let Some(&next) = chars.peek() {
        if matches!(next, ' ' | '\t') {
            chars.next();
            continue;
        }
        let mut arg = String::new();
        let mut quote = None;
        while let Some(ch) = chars.next() {
            match ch {
                '\n' | '\r' | '\0' => return Err(invalid()),
                '\\' if quote != Some('\'') => arg.push(chars.next().ok_or_else(invalid)?),
                c if quote == Some(c) => quote = None,
                c if quote.is_some() => arg.push(c),
                '\'' | '"' => quote = Some(ch),
                ' ' | '\t' => break,
                ';' | '|' | '&' | '<' | '>' | '`' | '$' | '(' | ')' => return Err(invalid()),
                c => arg.push(c),
            }
        }
        if quote.is_some() {
            return Err(invalid());
        }
        args.push(arg);
    }
    if args.first().is_none_or(String::is_empty) {
        return Err(invalid());
    }
    Ok(args)
}

struct CapturedStream {
    digest: [u8; 32],
    tail: String,
}

async fn capture(mut reader: impl AsyncRead + Unpin) -> io::Result<CapturedStream> {
    let mut digest = Sha256::new();
    let mut tail = VecDeque::with_capacity(TAIL_BYTES);
    let mut buf = [0; TAIL_BYTES];
    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
        tail.drain(..(tail.len() + n).saturating_sub(TAIL_BYTES));
        tail.extend(&buf[..n]);
    }
    let mut text = String::from_utf8_lossy(tail.make_contiguous()).into_owned();
    if text.len() > TAIL_BYTES {
        text.drain(..text.ceil_char_boundary(text.len() - TAIL_BYTES));
    }
    Ok(CapturedStream {
        digest: digest.finalize().into(),
        tail: text,
    })
}

pub(super) struct VerificationChild(Child);

impl VerificationChild {
    async fn collect(&mut self) -> io::Result<(i32, CapturedStream, CapturedStream)> {
        let stdout = self
            .0
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("missing stdout"))?;
        let stderr = self
            .0
            .stderr
            .take()
            .ok_or_else(|| io::Error::other("missing stderr"))?;
        let (stdout, stderr) = tokio::try_join!(capture(stdout), capture(stderr))?;
        let status = self.0.wait().await?;
        let code = status
            .code()
            .ok_or_else(|| io::Error::other(format!("verification terminated: {status}")))?;
        Ok((code, stdout, stderr))
    }

    pub(super) async fn stop(&mut self) -> io::Result<()> {
        self.terminate()?;
        self.0.wait().await?;
        Ok(())
    }

    fn terminate(&mut self) -> io::Result<()> {
        #[cfg(unix)]
        if let Some(pid) = self.0.id() {
            use nix::sys::signal::{Signal, killpg};
            use nix::unistd::Pid;
            match killpg(Pid::from_raw(pid as i32), Signal::SIGKILL) {
                Ok(()) | Err(nix::errno::Errno::ESRCH) => return Ok(()),
                Err(e) => return Err(e.into()),
            }
        }
        self.0.start_kill()
    }
}

impl Drop for VerificationChild {
    fn drop(&mut self) {
        if self.0.id().is_some() {
            // The caller can cancel verification while descendants still hold both pipes open.
            let _ = self.terminate();
        }
    }
}
