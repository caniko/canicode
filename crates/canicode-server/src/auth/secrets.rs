//! On-disk server secret store (`0700` dir, `0600` files, atomic hard-link `create`)
//! and HMAC-SHA256 base64url payload signing (`PayloadSigner`).

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::Sha256;
use subtle::ConstantTimeEq;
use thiserror::Error;
use zeroize::Zeroizing;

/// Replay markers only matter while proofs can pass their ±5m/7m time windows.
pub const REPLAY_MARKER_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

pub const DPOP_REPLAY_MARKER_PREFIX: &str = "dpop-proof-";
pub const SECRET_REQUEST_SALT_NAME: &str = "secret-request-salt";

#[derive(Debug, Error)]
pub enum SecretStoreError {
    #[error("refused secret name `{0}`: contains path separator or NUL")]
    InvalidName(String),
    #[error("secret `{0}` already exists")]
    AlreadyExists(String),
    #[error("secret store I/O error on `{resource}`: {source}")]
    Io {
        resource: String,
        #[source]
        source: std::io::Error,
    },
}

impl SecretStoreError {
    pub fn is_already_exists(&self) -> bool {
        matches!(self, Self::AlreadyExists(_))
    }
}

/// Manages `<stateDir>/secrets/<name>.bin` with `0700` directory and `0600` file permissions.
/// Mirrors `apps/server/src/auth/ServerSecretStore.ts`.
pub struct ServerSecretStore {
    dir: PathBuf,
    repair_lock: Mutex<()>,
}

impl ServerSecretStore {
    pub fn new(secrets_dir: impl Into<PathBuf>) -> Result<Self, SecretStoreError> {
        let dir = secrets_dir.into();
        crate::storage::bootstrap::ensure_private_state_dir(&dir).map_err(|source| {
            SecretStoreError::Io {
                resource: dir.display().to_string(),
                source,
            }
        })?;
        Ok(Self {
            dir,
            repair_lock: Mutex::new(()),
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn resolve_path(&self, name: &str) -> Result<PathBuf, SecretStoreError> {
        if name.is_empty()
            || name.contains('/')
            || name.contains('\\')
            || name.contains('\0')
            || name == "."
            || name == ".."
        {
            return Err(SecretStoreError::InvalidName(name.to_string()));
        }
        Ok(self.dir.join(format!("{name}.bin")))
    }

    pub fn get(&self, name: &str) -> Result<Option<Zeroizing<Vec<u8>>>, SecretStoreError> {
        let path = self.resolve_path(name)?;
        match fs::read(&path) {
            Ok(bytes) => Ok(Some(Zeroizing::new(bytes))),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(source) => Err(SecretStoreError::Io {
                resource: name.to_string(),
                source,
            }),
        }
    }

    /// Atomically writes or replaces `<name>.bin` with `0600` permissions.
    pub fn set(&self, name: &str, value: &[u8]) -> Result<(), SecretStoreError> {
        let path = self.resolve_path(name)?;
        let tmp = self
            .dir
            .join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4()));
        let res = (|| -> std::io::Result<()> {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&tmp)?;
            file.write_all(value)?;
            file.sync_all()?;
            fs::rename(&tmp, &path)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
            }
            Ok(())
        })();
        if let Err(source) = res {
            let _ = fs::remove_file(&tmp);
            return Err(SecretStoreError::Io {
                resource: name.to_string(),
                source,
            });
        }
        Ok(())
    }

    /// Atomically publishes `<name>.bin` via hard-link (`link`), failing with
    /// [`SecretStoreError::AlreadyExists`] if it already exists. Guarantees concurrent readers
    /// never observe partially written files and replay markers are strictly single-use.
    pub fn create(&self, name: &str, value: &[u8]) -> Result<(), SecretStoreError> {
        let path = self.resolve_path(name)?;
        let tmp = self
            .dir
            .join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4()));

        let write_tmp = (|| -> std::io::Result<()> {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&tmp)?;
            file.write_all(value)?;
            file.sync_all()?;
            Ok(())
        })();
        if let Err(source) = write_tmp {
            let _ = fs::remove_file(&tmp);
            return Err(SecretStoreError::Io {
                resource: name.to_string(),
                source,
            });
        }

        let link_res = fs::hard_link(&tmp, &path);
        let _ = fs::remove_file(&tmp);
        match link_res {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                Err(SecretStoreError::AlreadyExists(name.to_string()))
            }
            Err(source) => Err(SecretStoreError::Io {
                resource: name.to_string(),
                source,
            }),
        }
    }

    /// Loads `<name>.bin` or atomically generates `len` CSPRNG bytes if absent/empty.
    pub fn get_or_create_random(
        &self,
        name: &str,
        len: usize,
    ) -> Result<Zeroizing<Vec<u8>>, SecretStoreError> {
        if let Some(existing) = self.get(name)?
            && !existing.is_empty()
        {
            return Ok(existing);
        }

        let _guard = self.repair_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = self.get(name)? {
            if !existing.is_empty() {
                return Ok(existing);
            }
            let _ = self.remove(name);
        }

        let mut buf = Zeroizing::new(vec![0u8; len]);
        rand::rngs::OsRng.fill_bytes(&mut buf);
        match self.create(name, &buf) {
            Ok(()) => Ok(buf),
            Err(SecretStoreError::AlreadyExists(_)) => self
                .get(name)?
                .filter(|b| !b.is_empty())
                .ok_or_else(|| SecretStoreError::Io {
                    resource: name.to_string(),
                    source: std::io::Error::new(
                        std::io::ErrorKind::NotFound,
                        "concurrent secret disappeared",
                    ),
                }),
            Err(err) => Err(err),
        }
    }

    pub fn remove(&self, name: &str) -> Result<(), SecretStoreError> {
        let path = self.resolve_path(name)?;
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(source) => Err(SecretStoreError::Io {
                resource: name.to_string(),
                source,
            }),
        }
    }

    /// Prunes expired `dpop-proof-*.bin` markers older than `max_age`.
    pub fn prune_expired_replay_markers(&self, max_age: Duration) -> Result<usize, SecretStoreError> {
        let cutoff = SystemTime::now().checked_sub(max_age).unwrap_or(SystemTime::UNIX_EPOCH);
        let entries = fs::read_dir(&self.dir).map_err(|source| SecretStoreError::Io {
            resource: self.dir.display().to_string(),
            source,
        })?;
        let mut removed = 0usize;
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if !name_str.ends_with(".bin") || !name_str.starts_with(DPOP_REPLAY_MARKER_PREFIX) {
                continue;
            }
            if let Ok(meta) = entry.metadata()
                && let Ok(mtime) = meta.modified()
                && mtime < cutoff
                && fs::remove_file(entry.path()).is_ok()
            {
                removed += 1;
            }
        }
        Ok(removed)
    }
}

/// HMAC-SHA256 signer producing unpadded base64url tags (`PayloadSigner.ts` parity).
#[derive(Clone)]
pub struct PayloadSigner {
    key: Zeroizing<Vec<u8>>,
}

impl PayloadSigner {
    pub fn from_secret(secret: Vec<u8>) -> Self {
        Self {
            key: Zeroizing::new(secret),
        }
    }

    pub fn sign(&self, payload: &str) -> String {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&self.key).expect("HMAC accepts keys of any length");
        mac.update(payload.as_bytes());
        B64URL.encode(mac.finalize().into_bytes())
    }

    pub fn verify(&self, payload: &str, signature: &str) -> bool {
        let Ok(presented) = B64URL.decode(signature) else {
            return false;
        };
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&self.key).expect("HMAC accepts keys of any length");
        mac.update(payload.as_bytes());
        let expected = mac.finalize().into_bytes();
        if presented.len() != expected.len() {
            return false;
        }
        bool::from(presented.ct_eq(expected.as_slice()))
    }

    pub fn sign_json<T: serde::Serialize>(&self, value: &T) -> Result<String, serde_json::Error> {
        let json = serde_json::to_string(value)?;
        let encoded = B64URL.encode(json.as_bytes());
        let sig = self.sign(&encoded);
        Ok(format!("{encoded}.{sig}"))
    }

    pub fn verify_and_decode_json<T: serde::de::DeserializeOwned>(
        &self,
        token: &str,
    ) -> Result<T, SignedTokenError> {
        let mut parts = token.split('.');
        let (Some(encoded), Some(sig), None) = (parts.next(), parts.next(), parts.next()) else {
            return Err(SignedTokenError::Malformed);
        };
        if encoded.is_empty() || sig.is_empty() {
            return Err(SignedTokenError::Malformed);
        }
        if !self.verify(encoded, sig) {
            return Err(SignedTokenError::InvalidSignature);
        }
        let raw = B64URL
            .decode(encoded)
            .map_err(|_| SignedTokenError::InvalidPayload)?;
        serde_json::from_slice(&raw).map_err(|_| SignedTokenError::InvalidPayload)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Error)]
pub enum SignedTokenError {
    #[error("malformed signed token")]
    Malformed,
    #[error("invalid token signature")]
    InvalidSignature,
    #[error("invalid token payload")]
    InvalidPayload,
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn secret_request_salt_created_with_32_bytes_and_0600_mode() {
        let dir = TempDir::new().unwrap();
        let secrets_dir = dir.path().join("secrets");
        let store = ServerSecretStore::new(&secrets_dir).unwrap();

        let first = store
            .get_or_create_random(SECRET_REQUEST_SALT_NAME, 32)
            .unwrap();
        assert_eq!(first.len(), 32);

        let salt_path = secrets_dir.join("secret-request-salt.bin");
        let raw = fs::read(&salt_path).unwrap();
        assert_eq!(raw.as_slice(), first.as_slice());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&secrets_dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(&salt_path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        let second = store
            .get_or_create_random(SECRET_REQUEST_SALT_NAME, 32)
            .unwrap();
        assert_eq!(first.as_slice(), second.as_slice());
    }
}
