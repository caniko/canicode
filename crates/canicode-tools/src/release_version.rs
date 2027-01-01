use std::fs;
use std::path::Path;

use anyhow::{Result, bail};
use regex::Regex;

pub const RELEASE_PACKAGE_FILES: &[&str] = &[
    "apps/server/package.json",
    "apps/desktop/package.json",
    "apps/web/package.json",
    "packages/contracts/package.json",
];

pub fn validate_release_version(version: &str) -> Result<()> {
    let re = Regex::new(r"^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$").unwrap();
    if !re.is_match(version) {
        bail!("Invalid release version: '{version}'.");
    }
    Ok(())
}

/// Replaces the single top-level `  "version": "..."` line in a package.json without reformatting.
pub fn set_release_version(source: &str, version: &str) -> Result<String> {
    validate_release_version(version)?;
    let re = Regex::new(r#"(?m)^(  "version": ")[^"]*(",?)$"#).unwrap();
    let count = re.find_iter(source).count();
    if count != 1 {
        bail!("Expected exactly one top-level version in the manifest");
    }
    Ok(re
        .replace(source, format!("${{1}}{version}${{2}}"))
        .into_owned())
}

pub fn update_release_files(root: &Path, version: &str, files: &[String], check_only: bool) -> Result<Vec<String>> {
    validate_release_version(version)?;
    let targets: Vec<String> = if files.is_empty() {
        RELEASE_PACKAGE_FILES.iter().map(|s| (*s).to_string()).collect()
    } else {
        files.to_vec()
    };
    let mut changed = Vec::new();
    for rel in targets {
        let full = root.join(&rel);
        let source = fs::read_to_string(&full)?;
        let next = set_release_version(&source, version)?;
        if next != source {
            if !check_only {
                fs::write(&full, &next)?;
            }
            changed.push(rel);
        }
    }
    Ok(changed)
}
