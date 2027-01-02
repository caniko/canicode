use anyhow::{Result, bail};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

fn canonical_home_path(path: &Path) -> io::Result<PathBuf> {
    match fs::canonicalize(path) {
        Err(error)
            if error.kind() == io::ErrorKind::NotFound
                && matches!(fs::symlink_metadata(path), Err(err) if err.kind() == io::ErrorKind::NotFound) =>
        {
            match (path.parent(), path.file_name()) {
                (Some(parent), Some(name)) => Ok(canonical_home_path(parent)?.join(name)),
                _ => Err(error),
            }
        }
        result => result,
    }
}

pub fn claim_home(requested: &Path, user_home: &Path) -> Result<PathBuf> {
    let user_home = canonical_home_path(user_home)?;
    let requested = std::path::absolute(requested)?;
    let upstream = user_home.join(".t3");
    let upstream = match canonical_home_path(&upstream) {
        Ok(path) => path,
        Err(error) if error.kind() == io::ErrorKind::NotFound => upstream,
        Err(error) => return Err(error.into()),
    };
    let check = |home: &Path| -> Result<()> {
        let overlaps = |other: &Path| home.starts_with(other) || other.starts_with(home);
        if home
            .components()
            .chain(requested.components())
            .any(|part| part.as_os_str().eq_ignore_ascii_case(".t3"))
            || overlaps(&upstream)
        {
            bail!("Refusing upstream .t3 state. Choose a separate CANICODE_HOME");
        }
        if user_home.starts_with(home) {
            bail!("Choose a dedicated CANICODE_HOME directory");
        }
        for name in ["userdata", "dev", "runtime", "caches"] {
            match canonical_home_path(&upstream.join(name)) {
                Ok(state) if overlaps(&state) => {
                    bail!("Refusing upstream .t3 state. Choose a separate CANICODE_HOME");
                }
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    };
    let home = canonical_home_path(&requested)?;
    check(&home)?;
    if !home.is_dir() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
        builder.create(&home)?;
    }
    let home = fs::canonicalize(home)?;
    check(&home)?;
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = fs::metadata(&home)?;
        if meta.uid() != nix::unistd::geteuid().as_raw()
            || meta.permissions().mode() & 0o022 != 0
        {
            bail!("CANICODE_HOME must be owned by this user and not writable by others");
        }
    }
    let marker = home.join(".product-identity");
    if !verify_home_marker(&marker)? {
        if fs::read_dir(&home)?.next().transpose()?.is_some() {
            if !verify_home_marker(&marker)? {
                bail!("Cannot establish ownership of nonempty CANICODE_HOME");
            }
        } else {
            let mut pending = tempfile::NamedTempFile::new_in(&home)?;
            pending.write_all(b"canicode\n")?;
            pending.as_file().sync_all()?;
            match pending.persist_noclobber(&marker) {
                Ok(_) => {}
                Err(error)
                    if error.error.kind() == io::ErrorKind::AlreadyExists
                        && verify_home_marker(&marker)? => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(home)
}

fn verify_home_marker(marker: &Path) -> Result<bool> {
    let metadata = match fs::symlink_metadata(marker) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    use std::os::unix::fs::MetadataExt;
    if metadata.nlink() != 1 {
        bail!("CANICODE_HOME requires a Canicode ownership marker");
    }
    if !metadata.is_file() || fs::read(marker)? != b"canicode\n" {
        bail!("CANICODE_HOME requires a Canicode ownership marker");
    }
    Ok(true)
}
