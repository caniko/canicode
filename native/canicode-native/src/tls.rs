use anyhow::{Context, Result, ensure};
use rcgen::{
    BasicConstraints, CertificateParams, CertifiedIssuer, DnType, ExtendedKeyUsagePurpose, IsCa,
    KeyPair, KeyUsagePurpose,
};
use rustls::ServerConfig;
use serde::Serialize;
use std::{
    collections::BTreeSet,
    fs::{self, File, OpenOptions},
    io::{BufReader, Write},
    net::IpAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsFiles {
    pub ca_cert: PathBuf,
    pub ca_key: PathBuf,
    pub server_cert: PathBuf,
    pub server_key: PathBuf,
    pub sans: Vec<String>,
    pub days: u32,
    pub wg_interface: Option<String>,
}

pub fn generate(
    dir: &Path,
    wg: Option<(String, Vec<IpAddr>)>,
    extra_sans: &[String],
    days: u32,
    force: bool,
) -> Result<TlsFiles> {
    let (not_before, validity) = validity(days)?;
    let epoch = rcgen::date_time_ymd(1970, 1, 1);
    let not_before = epoch + not_before;
    let not_after = not_before + validity;
    let mut ca_params = CertificateParams::default();
    ca_params.not_before = not_before;
    ca_params.not_after = not_after;
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Canicode Local CA");
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    let ca = CertifiedIssuer::self_signed(ca_params, KeyPair::generate()?)?;

    let mut sans = BTreeSet::from([
        "127.0.0.1".to_owned(),
        "::1".to_owned(),
        "localhost".to_owned(),
    ]);
    let wg_interface = wg.map(|(interface, ips)| {
        sans.extend(ips.into_iter().map(|ip| ip.to_string()));
        interface
    });
    sans.extend(extra_sans.iter().cloned());
    let sans: Vec<_> = sans.into_iter().collect();
    let mut params = CertificateParams::new(sans.clone())?;
    params.not_before = not_before;
    params.not_after = not_after;
    params
        .distinguished_name
        .push(DnType::CommonName, "Canicode Edge");
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    let key = KeyPair::generate()?;
    let cert = params.signed_by(&key, &ca)?;
    fs::create_dir_all(dir)?;
    let files = TlsFiles {
        ca_cert: dir.join("ca-cert.pem"),
        ca_key: dir.join("ca-key.pem"),
        server_cert: dir.join("server-cert.pem"),
        server_key: dir.join("server-key.pem"),
        sans,
        days,
        wg_interface,
    };
    let output = [
        (&files.ca_cert, false, ca.pem()),
        (&files.ca_key, true, ca.key().serialize_pem()),
        (&files.server_cert, false, cert.pem()),
        (&files.server_key, true, key.serialize_pem()),
    ]
    .map(|(path, secret, pem)| (path, secret, zeroize::Zeroizing::new(pem)));
    if force {
        let stage = StagingDir::new(dir)?;
        for (path, secret, pem) in &output {
            if let Ok(metadata) = fs::symlink_metadata(path) {
                ensure!(!metadata.is_dir(), "{} is a directory", path.display());
            }
            write_pem(
                &stage.0.join(path.file_name().unwrap()),
                *secret,
                pem,
                || {},
            )?;
        }
        for (path, _, _) in &output {
            fs::rename(stage.0.join(path.file_name().unwrap()), path)
                .with_context(|| format!("replacing {}", path.display()))?;
        }
    } else {
        let mut created = Vec::new();
        for (path, secret, pem) in &output {
            if let Err(error) = write_pem(path, *secret, pem, || created.push(*path)) {
                for path in created {
                    let _ = fs::remove_file(path);
                }
                return Err(error);
            }
        }
    }
    Ok(files)
}

fn validity(days: u32) -> Result<(Duration, Duration)> {
    ensure!(days >= 1, "--days must be at least 1");
    let start = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    let duration = u64::from(days) * 86_400;
    let limit = rcgen::date_time_ymd(9999, 12, 31).unix_timestamp() as u64;
    ensure!(
        start + duration <= limit,
        "--days exceeds the X.509 date range"
    );
    Ok((Duration::from_secs(start), Duration::from_secs(duration)))
}

fn write_pem(path: &Path, secret: bool, pem: &str, opened: impl FnOnce()) -> Result<()> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(if secret { 0o600 } else { 0o644 });
    }
    #[cfg(not(unix))]
    let _ = secret;
    let mut file = opts.open(path).with_context(|| {
        format!(
            "creating {}; use --force to replace credentials",
            path.display()
        )
    })?;
    opened();
    file.write_all(pem.as_bytes())?;
    Ok(())
}

struct StagingDir(PathBuf);

impl StagingDir {
    fn new(parent: &Path) -> Result<Self> {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        for attempt in 0..100 {
            let path = parent.join(format!(".tls-{}-{attempt}", std::process::id()));
            match builder.create(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error.into()),
            }
        }
        anyhow::bail!(
            "could not create a TLS staging directory in {}",
            parent.display()
        )
    }
}

impl Drop for StagingDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn server_config(cert: &Path, key: &Path) -> Result<Arc<ServerConfig>> {
    let certs = rustls_pemfile::certs(&mut BufReader::new(File::open(cert)?))
        .collect::<Result<Vec<_>, _>>()?;
    let key = rustls_pemfile::private_key(&mut BufReader::new(File::open(key)?))?
        .context("no TLS private key found")?;
    let mut config = ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_no_client_auth()
    .with_single_cert(certs, key)?;
    config.alpn_protocols.push(b"http/1.1".to_vec());
    Ok(Arc::new(config))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_loadable_tls_without_overwriting_existing_credentials() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let files = generate(
            dir.path(),
            Some(("wg0".into(), vec!["10.24.0.7".parse()?])),
            &["wg.test".into()],
            365,
            false,
        )?;
        assert_eq!(files.wg_interface.as_deref(), Some("wg0"));
        assert!(files.sans.iter().any(|san| san == "10.24.0.7"));
        assert!(files.sans.iter().any(|san| san == "wg.test"));
        let original = fs::read(&files.ca_key)?;
        server_config(&files.server_cert, &files.server_key)?;
        assert!(generate(dir.path(), None, &[], 365, false).is_err());
        assert_eq!(fs::read(&files.ca_key)?, original);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&files.server_key)?.permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(&files.ca_key)?.permissions().mode() & 0o777,
                0o600
            );
        }
        Ok(())
    }

    #[test]
    fn validates_days_and_sets_the_leaf_validity() -> Result<()> {
        let dir = tempfile::tempdir()?;
        assert!(generate(dir.path(), None, &[], 0, false).is_err());
        assert!(generate(dir.path(), None, &[], u32::MAX, false).is_err());
        let (before, duration) = validity(2)?;
        let files = generate(dir.path(), None, &[], 2, false)?;
        assert_eq!(files.days, 2);
        let cert = rustls_pemfile::certs(&mut BufReader::new(File::open(files.server_cert)?))
            .next()
            .context("missing leaf")??;
        let (after, _) = validity(2)?;
        let epoch = rcgen::date_time_ymd(1970, 1, 1);
        // Both UTC validity values are encoded as YYMMDDHHMMSSZ.
        use std::fmt::Write as _;
        let encoded_date = |seconds: Duration| {
            let t = epoch + seconds;
            let mut s = String::new();
            write!(
                &mut s,
                "{:02}{:02}{:02}{:02}{:02}{:02}Z",
                t.year() % 100,
                u8::from(t.month()),
                t.day(),
                t.hour(),
                t.minute(),
                t.second()
            )
            .unwrap();
            s
        };
        assert!((before.as_secs()..=after.as_secs()).any(|seconds| {
            let start = Duration::from_secs(seconds);
            [start, start + duration].into_iter().all(|date| {
                let expected = encoded_date(date);
                cert.windows(expected.len())
                    .any(|window| window == expected.as_bytes())
            })
        }));
        Ok(())
    }

    #[test]
    fn force_replaces_credentials_without_following_key_symlinks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let files = generate(dir.path(), None, &[], 365, false)?;
        let original = fs::read(&files.server_cert)?;
        #[cfg(unix)]
        let target = {
            let target = dir.path().join("unrelated");
            fs::write(&target, b"untouched")?;
            fs::remove_file(&files.server_key)?;
            std::os::unix::fs::symlink(&target, &files.server_key)?;
            target
        };
        let fresh = generate(dir.path(), None, &[], 365, true)?;
        assert_ne!(fs::read(&fresh.server_cert)?, original);
        server_config(&fresh.server_cert, &fresh.server_key)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::read(target)?, b"untouched");
            for path in [&fresh.ca_key, &fresh.server_key] {
                assert_eq!(
                    fs::symlink_metadata(path)?.permissions().mode() & 0o777,
                    0o600
                );
            }
        }
        Ok(())
    }
}
