//! Bounded evidence for registered checks. No shell text, command registration or
//! raw log paths cross the model boundary.
use sha2::{Digest, Sha256};
use std::{io::{self, Read, Write}, path::Path, process::Stdio, time::{Duration, Instant}};
use tokio::{io::{AsyncRead, AsyncReadExt}, process::Command};

pub struct Check<'a> {
    pub id: &'a str,
    pub version: &'a str,
    pub revision: &'a str,
    pub environment: &'a str,
    pub executable: &'a Path,
    pub argv: &'a [&'a str],
    pub cwd: &'a Path,
    pub timeout: Duration,
}

pub struct Artifact {
    file: std::fs::File,
    pub digest: String,
    pub bytes: u64,
    pub lines: u64,
    pub complete: bool,
    pub binary: bool,
}

impl Artifact {
    pub fn range(&self, offset: u64, length: usize) -> io::Result<Vec<u8>> {
        use std::io::{Seek, SeekFrom};
        let mut reader = &self.file;
        reader.seek(SeekFrom::Start(offset))?;
        let mut bytes = Vec::new();
        reader.take(length.min(8192) as u64).read_to_end(&mut bytes)?;
        Ok(bytes)
    }
}

pub struct Report {
    pub check_id: String,
    pub revision: String,
    pub command_digest: String,
    pub exit_code: Option<i32>,
    pub elapsed: Duration,
    pub stdout: Artifact,
    pub stderr: Artifact,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome { Passed, Failed, Unrun, Inconclusive }

impl Check<'_> {
    fn digest(&self) -> io::Result<String> {
        Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(&(
            self.id, self.version, self.environment, self.executable, self.argv, self.cwd,
        ))?)))
    }

    pub fn outcome(&self, reports: &[Report]) -> io::Result<Outcome> {
        let digest = self.digest()?;
        let Some(report) = reports.iter().rev().find(|r| r.revision == self.revision && r.command_digest == digest) else {
            return Ok(Outcome::Unrun);
        };
        Ok(if !report.stdout.complete || !report.stderr.complete || report.exit_code.is_none() {
            Outcome::Inconclusive
        } else if report.passed() { Outcome::Passed } else { Outcome::Failed })
    }
}

impl Report {
    pub fn passed(&self) -> bool {
        self.exit_code == Some(0) && self.stdout.complete && self.stderr.complete
    }

    pub fn summary(&self) -> String {
        let stream = |a: &Artifact| format!("sha256:{} bytes={} lines={} binary={} complete={} truncated={}",
            a.digest, a.bytes, a.lines, a.binary, a.complete, !a.complete || a.bytes > 8192 || a.lines > 120);
        // Untrusted output can contain credentials even in the first few bytes.
        format!("check={} revision={} command={} exit={:?} duration_ms={} redacted=true stdout=[{}] stderr=[{}]",
            self.check_id, self.revision, self.command_digest, self.exit_code, self.elapsed.as_millis(), stream(&self.stdout), stream(&self.stderr))
    }
}

/// The directory is provisioned for a single owner. Retrieval requires holding
/// the report's file capability, not a path or a digest supplied by a worker.
pub struct Evidence<'a> {
    pub directory: &'a Path,
    pub remaining: u64,
}

impl Evidence<'_> {
    pub async fn capture(&mut self, mut input: impl AsyncRead + Unpin) -> io::Result<Artifact> {
        let nonce = getrandom::u64().map_err(|_| io::Error::other("entropy unavailable"))?;
        let path = self.directory.join(format!("{nonce:016x}.log"));
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)] {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(path)?;
        let mut buf = [0; 8192];
        let mut digest = Sha256::new();
        let mut bytes = 0u64;
        let mut lines = 0u64;
        let mut binary = false;
        let mut complete = true;
        let mut limit = self.remaining.min(64 * 1024 * 1024);
        loop {
            let n = input.read(&mut buf).await?;
            if n == 0 { break; }
            bytes += n as u64;
            lines += buf[..n].iter().filter(|b| **b == b'\n').count() as u64;
            binary |= buf[..n].contains(&0) || std::str::from_utf8(&buf[..n]).is_err();
            let keep = n.min(limit as usize);
            complete &= keep == n;
            file.write_all(&buf[..keep])?;
            digest.update(&buf[..keep]);
            limit -= keep as u64;
            self.remaining -= keep as u64;
        }
        file.sync_all()?;
        Ok(Artifact { file, digest: format!("{:x}", digest.finalize()), bytes, lines, complete, binary })
    }

    pub async fn run(&mut self, spec: &Check<'_>) -> io::Result<Report> {
        if !spec.executable.is_absolute() || !spec.cwd.is_absolute() || spec.timeout.is_zero()
            || [spec.id, spec.version, spec.environment, spec.revision].iter().any(|id| id.is_empty() || id.len() > 128) {
            return Err(io::Error::other("unverified check specification"));
        }
        let command_digest = spec.digest()?;
        let started = Instant::now();
        let mut child = Command::new(spec.executable).args(spec.argv).current_dir(spec.cwd)
            .env_clear().stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
            .kill_on_drop(true).spawn()?;
        let stdout = child.stdout.take().ok_or_else(|| io::Error::other("missing stdout"))?;
        let stderr = child.stderr.take().ok_or_else(|| io::Error::other("missing stderr"))?;
        let mut errors = Evidence { directory: self.directory, remaining: self.remaining / 2 };
        self.remaining -= errors.remaining;
        let outcome = tokio::time::timeout(spec.timeout, async {
            tokio::try_join!(self.capture(stdout), errors.capture(stderr), child.wait())
        }).await;
        self.remaining += errors.remaining;
        let (stdout, stderr, status) = outcome.map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "check timeout"))??;
        Ok(Report { check_id: spec.id.to_owned(), revision: spec.revision.to_owned(), command_digest,
            exit_code: status.code(), elapsed: started.elapsed(), stdout, stderr })
    }
}
