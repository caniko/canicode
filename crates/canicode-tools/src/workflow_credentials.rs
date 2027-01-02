use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use anyhow::{Context, Result, bail};
use regex::Regex;
use yaml_rust::{Yaml, YamlLoader};

const RELEASE_REF: &str = "github.ref_protected && ((github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main') || (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')))";
const PUBLISH_REF: &str = "github.event_name == 'push' && github.ref_protected && startsWith(github.ref, 'refs/tags/v')";

fn allowed_write_scopes() -> BTreeMap<&'static str, Vec<&'static str>> {
    BTreeMap::from([
        ("mobile-fingerprint-label.yml:label", vec!["pull-requests"]),
        ("release-cli.yml:publish", vec!["contents"]),
    ])
}

fn allowed_job_secrets() -> BTreeMap<&'static str, Vec<&'static str>> {
    BTreeMap::from([
        (
            "mobile-android-apk.yml:sign",
            vec![
                "ANDROID_KEYSTORE_BASE64",
                "ANDROID_KEYSTORE_PASSWORD",
                "ANDROID_KEY_ALIAS",
                "ANDROID_KEY_PASSWORD",
            ],
        ),
        ("sign-archives.yml:sign", vec!["CANICODE_RELEASE_GPG_KEY"]),
        (
            "release-desktop.yml:sign-macos",
            vec![
                "APPLE_CERTIFICATE",
                "APPLE_CERTIFICATE_PASSWORD",
                "APPLE_ID",
                "APPLE_PASSWORD",
                "APPLE_SIGNING_IDENTITY",
                "CANICODE_APPLE_TEAM_ID",
            ],
        ),
    ])
}

fn trusted_pr_refs() -> BTreeSet<&'static str> {
    BTreeSet::from([
        "github.event.repository.default_branch",
        "github.event.pull_request.base.ref",
        "github.event.pull_request.base.sha",
        "github.ref",
        "github.sha",
    ])
}

pub fn extract_expressions(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut expressions = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let Some(rel_start) = text[i..].find("${{") else {
            break;
        };
        let mut cursor = i + rel_start + 3;
        let mut in_string = false;
        let mut body = String::new();
        let mut closed = false;
        while cursor < bytes.len() {
            let ch = text[cursor..].chars().next().unwrap();
            let ch_len = ch.len_utf8();
            if in_string {
                if ch == '\'' {
                    if text[cursor + ch_len..].starts_with('\'') {
                        cursor += ch_len * 2;
                        continue;
                    }
                    in_string = false;
                }
                cursor += ch_len;
                continue;
            }
            if ch == '\'' {
                in_string = true;
                body.push(' ');
                cursor += ch_len;
                continue;
            }
            if text[cursor..].starts_with("}}") {
                i = cursor + 2;
                closed = true;
                break;
            }
            body.push(ch);
            cursor += ch_len;
        }
        expressions.push(body);
        if !closed {
            break;
        }
    }
    expressions
}

fn collect_expressions(value: &Yaml, key: &str, out: &mut Vec<String>) {
    match value {
        Yaml::String(s) => {
            if key == "if" && !s.contains("${{") {
                out.extend(extract_expressions(&format!("${{{{{s}}}}}")));
            } else {
                out.extend(extract_expressions(s));
            }
        }
        Yaml::Array(items) => {
            for item in items {
                collect_expressions(item, "", out);
            }
        }
        Yaml::Hash(map) => {
            for (k, v) in map {
                let k_str = yaml_key_str(k);
                out.extend(extract_expressions(&k_str));
                collect_expressions(v, &k_str, out);
            }
        }
        _ => {}
    }
}

fn yaml_key_str(key: &Yaml) -> String {
    match key {
        Yaml::String(s) => s.clone(),
        Yaml::Boolean(true) => "on".to_string(),
        Yaml::Boolean(false) => "false".to_string(),
        Yaml::Integer(i) => i.to_string(),
        _ => String::new(),
    }
}

fn map_get<'a>(yaml: &'a Yaml, target: &str) -> Option<&'a Yaml> {
    let Yaml::Hash(map) = yaml else {
        return None;
    };
    for (k, v) in map {
        if yaml_key_str(k) == target {
            return Some(v);
        }
    }
    None
}

fn has_secrets(value: &Yaml) -> bool {
    let re = Regex::new(r"(?i)\bsecrets\b").unwrap();
    let mut exprs = Vec::new();
    collect_expressions(value, "", &mut exprs);
    exprs.iter().any(|expr| re.is_match(expr))
}

fn referenced_secrets(value: &Yaml, where_label: &str) -> Result<Vec<String>> {
    let any_re = Regex::new(r"(?i)\bsecrets\b").unwrap();
    let prop_re = Regex::new(r"(?i)\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)\b").unwrap();
    let mut exprs = Vec::new();
    collect_expressions(value, "", &mut exprs);
    let mut found = BTreeSet::new();
    for expr in exprs {
        if !any_re.is_match(&expr) {
            continue;
        }
        for caps in prop_re.captures_iter(&expr) {
            found.insert(caps[1].to_string());
        }
        let remainder = prop_re.replace_all(&expr, "");
        if any_re.is_match(&remainder) {
            bail!("{where_label}: secrets must be referenced by explicit property name");
        }
    }
    Ok(found.into_iter().collect())
}

fn unwrap_expression(value: &str) -> Option<String> {
    let re = Regex::new(r"^\s*\$\{\{\s*(.*?)\s*\}\}\s*$").unwrap();
    re.captures(value).map(|c| c[1].to_lowercase())
}

fn is_checkout(step: &Yaml) -> bool {
    map_get(step, "uses")
        .and_then(Yaml::as_str)
        .is_some_and(|u| Regex::new(r"(?i)^actions/checkout@").unwrap().is_match(u))
}

fn yaml_to_debug_text(value: &Yaml, out: &mut String) {
    match value {
        Yaml::String(s) => {
            out.push_str(s);
            out.push(' ');
        }
        Yaml::Array(items) => {
            for item in items {
                yaml_to_debug_text(item, out);
            }
        }
        Yaml::Hash(map) => {
            for (k, v) in map {
                out.push_str(&yaml_key_str(k));
                out.push(':');
                yaml_to_debug_text(v, out);
            }
        }
        _ => {}
    }
}

fn checks_out_untrusted_ref(step: &Yaml) -> bool {
    if is_checkout(step) {
        let trusted = trusted_pr_refs();
        let with = map_get(step, "with");
        let repository = with.and_then(|w| map_get(w, "repository"));
        let git_ref = with.and_then(|w| map_get(w, "ref"));
        let bad_repo = repository.is_some_and(|r| {
            r.as_str()
                .and_then(unwrap_expression)
                .as_deref()
                != Some("github.repository")
        });
        let bad_ref = git_ref.is_some_and(|r| {
            r.as_str()
                .and_then(unwrap_expression)
                .is_none_or(|expr| !trusted.contains(expr.as_str()))
        });
        return bad_repo || bad_ref;
    }
    let run = map_get(step, "run").and_then(Yaml::as_str).unwrap_or("");
    if !Regex::new(r"\bgit\s+(?:checkout|switch|worktree\s+add)\b")
        .unwrap()
        .is_match(run)
    {
        return false;
    }
    let mut flat = String::new();
    yaml_to_debug_text(step, &mut flat);
    Regex::new(r"(?i)\b(?:head_ref|pull_request\.head|refs/pull/|GITHUB_HEAD_REF)\b")
        .unwrap()
        .is_match(&flat)
}

fn parse_events(on: &Yaml) -> Vec<(String, Option<&Yaml>)> {
    match on {
        Yaml::String(s) => vec![(s.clone(), None)],
        Yaml::Array(arr) => arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| (s.to_string(), None)))
            .collect(),
        Yaml::Hash(map) => map
            .iter()
            .map(|(k, v)| (yaml_key_str(k), if matches!(v, Yaml::Null) { None } else { Some(v) }))
            .collect(),
        _ => Vec::new(),
    }
}

fn release_triggers_only(events: &[(String, Option<&Yaml>)], job: &Yaml) -> bool {
    let job_if = map_get(job, "if").and_then(Yaml::as_str);
    events.iter().all(|(event, filters)| {
        if event == "workflow_dispatch" {
            return true;
        }
        if event != "push" {
            return false;
        }
        let Some(filters) = filters else {
            return false;
        };
        let has_tags = map_get(filters, "tags")
            .and_then(Yaml::as_vec)
            .is_some_and(|v| !v.is_empty());
        let has_branches = map_get(filters, "branches").is_some();
        let has_branches_ignore = map_get(filters, "branches-ignore").is_some();
        has_tags && (!has_branches || job_if == Some(PUBLISH_REF)) && !has_branches_ignore
    })
}

fn audit_permissions(permissions: Option<&Yaml>, where_label: &str) -> Result<Vec<String>> {
    let Some(perms) = permissions else {
        bail!("{where_label}: invalid permissions");
    };
    if perms.as_str() == Some("write-all") {
        bail!("{where_label}: write-all is forbidden");
    }
    if perms.as_str() == Some("read-all") {
        return Ok(Vec::new());
    }
    let Some(map) = perms.as_hash() else {
        bail!("{where_label}: invalid permissions");
    };
    let mut write_scopes = Vec::new();
    for (k, v) in map {
        let Some(level) = v.as_str() else {
            bail!("{where_label}: invalid permissions");
        };
        if !matches!(level, "read" | "write" | "none") {
            bail!("{where_label}: invalid permissions");
        }
        if level == "write" {
            write_scopes.push(yaml_key_str(k));
        }
    }
    write_scopes.sort();
    Ok(write_scopes)
}

fn hash_without_keys(yaml: &Yaml, excluded: &[&str]) -> Yaml {
    let Yaml::Hash(map) = yaml else {
        return Yaml::Null;
    };
    let mut filtered = yaml_rust::yaml::Hash::new();
    for (k, v) in map {
        let name = yaml_key_str(k);
        if !excluded.contains(&name.as_str()) {
            filtered.insert(k.clone(), v.clone());
        }
    }
    Yaml::Hash(filtered)
}

pub fn audit_workflow_source(
    name: &str,
    source: &str,
    all_workflows: &BTreeSet<String>,
) -> Result<()> {
    let upstream_ref = Regex::new(
        r"(?i)pingdotgg/t3code|secrets\.APPLE_TEAM_ID\b|\b(?:EXPO_TOKEN|MOBILE_SOURCEMAPS_R2|VERCEL_TOKEN|VERCEL_ORG_ID|VERCEL_PROJECT_ID|RELEASE_APP_ID|RELEASE_APP_PRIVATE_KEY|EAS_\w*)\b",
    )
    .unwrap();
    let retired_workflow = Regex::new(
        r"(?m)(?:^|[^\w-])(?:release(?:-desktop-tauri)?|web-preview|ci|mobile-eas-(?:preview|production)(?:-build|-fork)?|mobile-dev-client|mobile-nitro-cd)\.ya?ml\b",
    )
    .unwrap();

    if upstream_ref.is_match(source) {
        bail!("{name}: upstream-only reference");
    }
    if retired_workflow.is_match(source) {
        bail!("{name}: retired workflow reference");
    }

    let docs = YamlLoader::load_from_str(source)
        .with_context(|| format!("{name}: failed to parse YAML"))?;
    let doc = docs
        .first()
        .ok_or_else(|| anyhow::anyhow!("{name}: empty workflow"))?;

    let on = map_get(doc, "on").ok_or_else(|| anyhow::anyhow!("{name}: no triggers"))?;
    let events = parse_events(on);
    if events.is_empty() {
        bail!("{name}: no triggers");
    }

    let jobs = map_get(doc, "jobs")
        .and_then(Yaml::as_hash)
        .filter(|m| !m.is_empty())
        .ok_or_else(|| anyhow::anyhow!("{name}: no jobs"))?;

    let wf_permissions = map_get(doc, "permissions");
    if wf_permissions.is_some() {
        audit_permissions(wf_permissions, name)?;
    }
    let wf_rest = hash_without_keys(doc, &["on", "permissions", "jobs"]);
    if has_secrets(&wf_rest) {
        bail!("{name}: secrets must not be scoped to the workflow");
    }

    let write_allowlist = allowed_write_scopes();
    let secrets_allowlist = allowed_job_secrets();
    let targets_pr = events.iter().any(|(e, _)| e == "pull_request_target");

    for (job_key, job) in jobs {
        let id = yaml_key_str(job_key);
        let where_label = format!("{name}:{id}");
        let effective_perms = map_get(job, "permissions").or(wf_permissions);
        let write_scopes = audit_permissions(effective_perms, &where_label)?;

        let mut expected_writes: Vec<String> = write_allowlist
            .get(where_label.as_str())
            .map(|v| v.iter().map(|s| (*s).to_string()).collect())
            .unwrap_or_default();
        expected_writes.sort();
        if write_scopes != expected_writes {
            bail!(
                "{where_label}: unexpected write permissions (got {write_scopes:?}, expected {expected_writes:?})"
            );
        }

        if write_scopes.iter().any(|s| s == "contents") && !release_triggers_only(&events, job) {
            bail!("{where_label}: contents: write requires tag pushes or dispatch");
        }

        let mut expected_secrets: Vec<String> = secrets_allowlist
            .get(where_label.as_str())
            .map(|v| v.iter().map(|s| (*s).to_string()).collect())
            .unwrap_or_default();
        expected_secrets.sort();

        if let Some(uses) = map_get(job, "uses").and_then(Yaml::as_str) {
            let reusable_secrets = map_get(job, "secrets");
            if reusable_secrets.and_then(Yaml::as_str) == Some("inherit") {
                bail!(
                    "{where_label}: reusable workflow calls must forward named secrets explicitly instead of secrets: inherit"
                );
            }
            let other_job_fields = hash_without_keys(job, &["steps", "secrets"]);
            if has_secrets(&other_job_fields) {
                bail!("{where_label}: unexpected job-level secret reference");
            }
            let found = referenced_secrets(
                reusable_secrets.unwrap_or(&Yaml::Null),
                &where_label,
            )?;
            if found != expected_secrets {
                bail!(
                    "{where_label}: unexpected reusable workflow secret reference (got {found:?}, expected {expected_secrets:?})"
                );
            }
            if let Some(local_wf) = uses.strip_prefix("./.github/workflows/")
                && !all_workflows.contains(local_wf)
            {
                bail!("{where_label}: missing reusable workflow {local_wf}");
            }
        } else {
            let job_fields = hash_without_keys(job, &["steps"]);
            if map_get(job, "secrets").is_some() || has_secrets(&job_fields) {
                bail!("{where_label}: pass secrets only to the steps that need them");
            }
            let steps = map_get(job, "steps").unwrap_or(&Yaml::Null);
            let found = referenced_secrets(steps, &where_label)?;
            if found != expected_secrets {
                bail!(
                    "{where_label}: unexpected step secret reference (got {found:?}, expected {expected_secrets:?})"
                );
            }
        }

        if targets_pr {
            let steps = map_get(job, "steps")
                .and_then(Yaml::as_vec)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            if steps.iter().any(checks_out_untrusted_ref)
                && (!write_scopes.is_empty()
                    || has_secrets(map_get(job, "steps").unwrap_or(&Yaml::Null)))
            {
                bail!(
                    "{where_label}: untrusted PR checkout must not have write permissions or secrets"
                );
            }
        }
    }

    Ok(())
}

pub fn audit_workflows_dir(workflow_dir: &Path) -> Result<Vec<String>> {
    let mut workflows = BTreeSet::new();
    for entry in fs::read_dir(workflow_dir)
        .with_context(|| format!("failed to read {}", workflow_dir.display()))?
    {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".yml") || name.ends_with(".yaml") {
            workflows.insert(name);
        }
    }
    if workflows.is_empty() {
        bail!("No GitHub workflows found");
    }

    let mut existing_jobs = BTreeSet::new();
    for name in &workflows {
        let source = fs::read_to_string(workflow_dir.join(name))?;
        audit_workflow_source(name, &source, &workflows)?;
        let docs = YamlLoader::load_from_str(&source)?;
        if let Some(jobs) = docs.first().and_then(|d| map_get(d, "jobs")).and_then(Yaml::as_hash) {
            for (k, _) in jobs {
                existing_jobs.insert(format!("{name}:{}", yaml_key_str(k)));
            }
        }
    }

    for key in allowed_write_scopes()
        .keys()
        .chain(allowed_job_secrets().keys())
    {
        if !existing_jobs.contains(*key) {
            bail!("stale allowlist entry: {key}");
        }
    }

    if workflows.contains("mobile-android-apk.yml") {
        audit_android_apk_workflow(
            &fs::read_to_string(workflow_dir.join("mobile-android-apk.yml"))?,
            &fs::read_to_string(workflow_dir.join("release-cli.yml"))?,
        )?;
    }

    Ok(workflows.into_iter().collect())
}

fn audit_android_apk_workflow(source: &str, release: &str) -> Result<()> {
    let docs = YamlLoader::load_from_str(source)?;
    let doc = docs.first().ok_or_else(|| anyhow::anyhow!("empty android workflow"))?;
    let wf_perms = map_get(doc, "permissions");
    let jobs = map_get(doc, "jobs").ok_or_else(|| anyhow::anyhow!("missing jobs"))?;
    let build = map_get(jobs, "build").ok_or_else(|| anyhow::anyhow!("missing build job"))?;
    let sign = map_get(jobs, "sign").ok_or_else(|| anyhow::anyhow!("missing sign job"))?;
    let releases = YamlLoader::load_from_str(release)?;
    let release_jobs = releases
        .first()
        .and_then(|wf| map_get(wf, "jobs"))
        .context("missing release jobs")?;
    let android = map_get(release_jobs, "android").context("missing Android release job")?;
    let publish = map_get(release_jobs, "publish").context("missing publish job")?;

    let build_perms = map_get(build, "permissions").or(wf_perms);
    if audit_permissions(build_perms, "mobile-android-apk.yml:build")? != Vec::<String>::new()
        || build_perms.and_then(|p| map_get(p, "contents")).and_then(Yaml::as_str) != Some("read")
    {
        bail!("Android build job must have contents: read");
    }
    if map_get(android, "uses").and_then(Yaml::as_str)
        != Some("./.github/workflows/mobile-android-apk.yml")
        || map_get(android, "if").and_then(Yaml::as_str) != Some(PUBLISH_REF)
    {
        bail!("Android releases require the protected APK signing workflow");
    }
    if map_get(sign, "needs").and_then(Yaml::as_str) != Some("build")
        || map_get(sign, "if").and_then(Yaml::as_str) != Some(RELEASE_REF)
        || map_get(sign, "environment").and_then(Yaml::as_str) != Some("android-release")
    {
        bail!("Android sign job must gate on build, releaseRef, and android-release environment");
    }
    if map_get(sign, "permissions")
        .and_then(Yaml::as_hash)
        .is_none_or(|h| !h.is_empty())
    {
        bail!("Android sign job must declare empty permissions");
    }
    let needs = map_get(publish, "needs")
        .and_then(Yaml::as_vec)
        .context("missing release prerequisites")?;
    if !["sign", "desktop", "android"]
        .iter()
        .all(|name| needs.iter().any(|job| job.as_str() == Some(*name)))
        || map_get(publish, "if").and_then(Yaml::as_str) != Some(PUBLISH_REF)
    {
        bail!("Android publication requires successful signing and a protected tag push");
    }

    let build_steps = map_get(build, "steps").and_then(Yaml::as_vec).unwrap();
    if build_steps.first().is_none_or(|step| {
        !is_checkout(step)
            || map_get(step, "with")
                .and_then(|args| map_get(args, "persist-credentials"))
                .and_then(Yaml::as_bool)
                != Some(false)
    })
    {
        bail!("Android build job must checkout without persisting credentials");
    }
    if has_secrets(map_get(build, "steps").unwrap()) {
        bail!("Gradle must not receive signing secrets");
    }
    let sign_steps = map_get(sign, "steps").and_then(Yaml::as_vec).unwrap();
    if sign_steps.iter().any(is_checkout) {
        bail!("Sign on a fresh runner without project code");
    }
    let sign_step = sign_steps
        .iter()
        .find(|s| {
            map_get(s, "run")
                .and_then(Yaml::as_str)
                .is_some_and(|r| r.contains("\"$apksigner\" sign"))
        })
        .ok_or_else(|| anyhow::anyhow!("missing APK signing step"))?;
    let secret_steps: Vec<&Yaml> = sign_steps.iter().filter(|s| has_secrets(s)).collect();
    if secret_steps.len() != 1 || secret_steps[0] != sign_step {
        bail!("only the APK signing step may receive signing secrets");
    }
    let steps = map_get(publish, "steps").context("missing release steps")?;
    let publish_steps = steps.as_vec().context("invalid release steps")?;
    if has_secrets(steps) {
        bail!("APK publisher must not have signing secrets");
    }
    if !publish_steps.iter().any(|step| {
        map_get(step, "with")
            .and_then(|args| map_get(args, "name"))
            .and_then(Yaml::as_str)
            == Some("canicode-android")
    }) || !publish_steps.iter().any(|step| {
        map_get(step, "run").and_then(Yaml::as_str).is_some_and(|run| {
            run.contains("canicode-android.apk{,.sha256}")
                && run.contains("gh release create")
                && run.contains("\"${assets[@]}\"")
        })
    }) {
        bail!("publisher must include the signed APK and checksum in a new release");
    }

    Ok(())
}
