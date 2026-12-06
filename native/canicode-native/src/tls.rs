use anyhow::{Context, Result};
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
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsFiles {
    pub ca_cert: PathBuf,
    pub ca_key: PathBuf,
    pub server_cert: PathBuf,
    pub server_key: PathBuf,
}

pub fn generate(dir: &Path, wg_ips: &[IpAddr], extra_sans: &[String]) -> Result<TlsFiles> {
    let mut ca_params = CertificateParams::default();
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
    sans.extend(wg_ips.iter().map(IpAddr::to_string));
    sans.extend(extra_sans.iter().cloned());
    let mut params = CertificateParams::new(sans.into_iter().collect::<Vec<_>>())?;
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
    };
    let mut created = Vec::new();
    let result = (|| -> Result<()> {
        for (path, secret, pem) in [
            (&files.ca_cert, false, ca.pem()),
            (&files.ca_key, true, ca.key().serialize_pem()),
            (&files.server_cert, false, cert.pem()),
            (&files.server_key, true, key.serialize_pem()),
        ]
        .map(|(path, secret, pem)| (path, secret, zeroize::Zeroizing::new(pem)))
        {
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
                    "creating {} (existing credentials are never overwritten)",
                    path.display()
                )
            })?;
            created.push(path);
            file.write_all(pem.as_bytes())?;
        }
        Ok(())
    })();
    if let Err(err) = result {
        for path in created {
            let _ = fs::remove_file(path);
        }
        return Err(err);
    }
    Ok(files)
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
        let files = generate(dir.path(), &["10.24.0.7".parse()?], &["wg.test".into()])?;
        let original = fs::read(&files.ca_key)?;
        server_config(&files.server_cert, &files.server_key)?;
        assert!(generate(dir.path(), &[], &[]).is_err());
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
}
