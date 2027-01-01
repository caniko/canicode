use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use sha2::{Digest, Sha256};
use tar::{Archive, Builder};
use tempfile::TempDir;

use crate::release_version::validate_release_version;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchivePlatform {
    Linux,
    Mac,
}

impl ArchivePlatform {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw {
            "linux" => Ok(Self::Linux),
            "mac" | "darwin" => Ok(Self::Mac),
            other => bail!("unsupported CLI archive platform '{other}' (only linux and mac are supported)"),
        }
    }

    pub fn platform_key(self) -> &'static str {
        match self {
            Self::Linux => "linux",
            Self::Mac => "darwin",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveArch {
    X64,
    Arm64,
}

impl ArchiveArch {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw {
            "x64" | "x86_64" | "amd64" => Ok(Self::X64),
            "arm64" | "aarch64" => Ok(Self::Arm64),
            other => bail!("unsupported CLI archive architecture '{other}' (only x64 and arm64 are supported)"),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::X64 => "x64",
            Self::Arm64 => "arm64",
        }
    }
}

pub fn cli_archive_stem(version: &str, platform: ArchivePlatform, arch: ArchiveArch) -> String {
    format!(
        "canicode-{version}-{}-{}",
        platform.platform_key(),
        arch.as_str()
    )
}

pub fn cli_archive_filename(version: &str, platform: ArchivePlatform, arch: ArchiveArch) -> String {
    format!("{}.tar.gz", cli_archive_stem(version, platform, arch))
}

#[derive(Debug, Clone)]
pub struct ArchiveArtifact {
    pub archive_path: PathBuf,
    pub checksum_path: PathBuf,
    pub sha256: String,
}

/// Packages a runnable Linux/macOS CLI `.tar.gz` archive + `.sha256` checksum.
pub fn build_cli_archive(
    version: &str,
    platform: ArchivePlatform,
    arch: ArchiveArch,
    bin_path: &Path,
    bin_name: &str,
    extra_files: &[PathBuf],
    out_dir: &Path,
) -> Result<ArchiveArtifact> {
    validate_release_version(version)?;
    if (platform, arch) == (ArchivePlatform::Mac, ArchiveArch::X64) {
        bail!("macOS CLI archives require Apple Silicon");
    }
    if !bin_path.is_file() {
        bail!("missing CLI binary at {}", bin_path.display());
    }
    if bin_name.is_empty() || bin_name.contains('/') || bin_name.contains("..") {
        bail!("invalid binary name '{bin_name}'");
    }
    fs::create_dir_all(out_dir)
        .with_context(|| format!("failed to create output directory {}", out_dir.display()))?;

    let stem = cli_archive_stem(version, platform, arch);
    let archive_name = cli_archive_filename(version, platform, arch);
    let archive_path = out_dir.join(&archive_name);

    {
        let file = File::create(&archive_path)
            .with_context(|| format!("failed to create {}", archive_path.display()))?;
        let enc = GzEncoder::new(file, Compression::default());
        let mut tar = Builder::new(enc);

        let mut bin_file = File::open(bin_path)
            .with_context(|| format!("failed to open {}", bin_path.display()))?;
        let mut header = tar::Header::new_gnu();
        let meta = bin_file.metadata()?;
        header.set_size(meta.len());
        header.set_mode(0o755);
        header.set_mtime(0);
        header.set_cksum();
        tar.append_data(&mut header, format!("{stem}/bin/{bin_name}"), &mut bin_file)?;

        for extra in extra_files {
            if !extra.is_file() {
                bail!("missing extra archive file {}", extra.display());
            }
            let file_name = extra
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| anyhow::anyhow!("invalid extra file name {}", extra.display()))?;
            let mut f = File::open(extra)?;
            let mut extra_header = tar::Header::new_gnu();
            extra_header.set_size(f.metadata()?.len());
            extra_header.set_mode(0o644);
            extra_header.set_mtime(0);
            extra_header.set_cksum();
            tar.append_data(&mut extra_header, format!("{stem}/{file_name}"), &mut f)?;
        }

        let enc = tar.into_inner()?;
        enc.finish()?;
    }

    let sha256 = sha256_file(&archive_path)?;
    let checksum_path = out_dir.join(format!("{archive_name}.sha256"));
    fs::write(&checksum_path, format!("{sha256}  {archive_name}\n"))?;

    Ok(ArchiveArtifact {
        archive_path,
        checksum_path,
        sha256,
    })
}

pub fn sha256_file(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[derive(Debug, Clone)]
pub struct SmokeResult {
    pub binary_path: PathBuf,
    pub stdout: String,
    pub stderr: String,
}

/// Extracts a `.tar.gz` CLI archive into an isolated directory and runs a smoke command.
pub fn smoke_cli_archive(
    archive_path: &Path,
    bin_name: &str,
    args: &[String],
    expected_stdout: Option<&str>,
) -> Result<SmokeResult> {
    let file_name = archive_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if !file_name.ends_with(".tar.gz") {
        bail!("CLI smoke helper supports only .tar.gz archives (got '{file_name}')");
    }

    let tmp = TempDir::new()?;
    let file = File::open(archive_path)
        .with_context(|| format!("failed to open archive {}", archive_path.display()))?;
    let mut archive = Archive::new(GzDecoder::new(file));
    archive.unpack(tmp.path())?;

    let mut found_bin = None;
    for entry in fs::read_dir(tmp.path())? {
        let entry = entry?;
        let candidate = entry.path().join("bin").join(bin_name);
        if candidate.is_file() {
            found_bin = Some(candidate);
            break;
        }
    }
    let binary_path = found_bin.ok_or_else(|| {
        anyhow::anyhow!(
            "extracted archive {} did not contain */bin/{bin_name}",
            archive_path.display()
        )
    })?;

    let mode = fs::metadata(&binary_path)?.permissions().mode();
    if mode & 0o111 == 0 {
        bail!("extracted CLI binary {} is not executable", binary_path.display());
    }

    let output = Command::new(&binary_path)
        .args(args)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", tmp.path())
        .output()
        .with_context(|| format!("failed to execute {}", binary_path.display()))?;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    if !output.status.success() {
        bail!(
            "CLI smoke command failed (exit {:?}): stdout={stdout:?} stderr={stderr:?}",
            output.status.code()
        );
    }
    if let Some(needle) = expected_stdout
        && !stdout.contains(needle)
    {
        bail!("CLI smoke stdout did not contain expected substring '{needle}': {stdout:?}");
    }

    Ok(SmokeResult {
        binary_path,
        stdout,
        stderr,
    })
}
