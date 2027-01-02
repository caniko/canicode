use super::*;

fn sample() -> Snapshot {
    Snapshot {
        composer: Some(json!({"version":9, "state": {
            "draftsByThreadKey": {
                "local:t": {"prompt": "  unsent\n", "attachments": []},
                "new": {"prompt": "", "files": [{"name": "notes.txt"}]},
                "local:empty": {"prompt": "", "activeProvider": "codex"}
            },
            "draftThreadsByThreadKey": {"new": {"environmentId": "local", "threadId":"t2", "projectId":"p"}},
            "stickyOptionsByModelByProvider": {"token": "sensitive-fixture"}
        }}).to_string()),
        runtime: Some(Runtime {
            version: 5,
            environment_ids: vec!["local".into()],
            catalog: Some(json!({
                "schemaVersion": 1,
                "targets": [{"environmentId":"local", "label":"Home", "credential":"sensitive-fixture"}],
                "profiles": [{"environmentId":"local", "connectionId":"bearer:local", "httpBaseUrl":"https://sensitive-fixture@host/", "target":{"privateKey":"sensitive-fixture"}}],
                "credentials": [{"token":"sensitive-fixture"}],
                "remoteDpopTokens": [{"accessToken":"sensitive-fixture"}],
                "disabledEnvironmentIds": ["away"]
            }).to_string()),
        }),
    }
}

#[test]
fn private_bundle_counts_and_digest_cover_unsent_content_and_sanitized_metadata() -> Result<()> {
    let dir = tempfile::tempdir()?;
    assert_eq!(export(dir.path(), Path::new("/original"), sample())?, 2);
    let path = dir.path().join(FILE_NAME);
    assert_eq!(fs::metadata(&path)?.permissions().mode() & 0o777, 0o600);
    let raw = fs::read_to_string(path)?;
    assert!(!raw.contains("sensitive-fixture"));
    let mut bundle: Value = serde_json::from_str(&raw)?;
    assert_eq!(bundle["schemaVersion"], 1);
    assert_eq!(
        bundle["draftCount"],
        bundle["drafts"].as_array().unwrap().len()
    );
    assert_eq!(bundle["drafts"][0]["threadKey"], "local:t");
    assert_eq!(bundle["drafts"][0]["draft"]["prompt"], "  unsent\n");
    assert_eq!(bundle["drafts"][1]["draftThread"]["projectId"], "p");
    assert_eq!(
        bundle["drafts"][1]["draft"]["files"][0]["name"],
        "notes.txt"
    );
    assert_eq!(
        bundle["connectionRuntime"],
        json!({
            "version":5, "environmentIds":["local"], "disabledEnvironmentIds":["away"],
            "targetCount":1, "targets":[{"environmentId":"local", "label":"Home"}],
            "profileCount":1, "profiles":[{"environmentId":"local", "connectionId":"bearer:local"}]
        })
    );
    let fields = bundle.as_object_mut().unwrap();
    let sha = fields.remove("sha256").unwrap();
    let timestamp = fields.remove("exportedAtIso").unwrap();
    chrono::DateTime::parse_from_rfc3339(timestamp.as_str().unwrap())?;
    bundle.sort_all_objects();
    assert_eq!(
        sha,
        format!("{:x}", Sha256::digest(serde_json::to_vec(&bundle)?))
    );
    Ok(())
}

#[test]
fn credentials_or_invalid_storage_never_replace_a_backup() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join(FILE_NAME);
    fs::write(&path, "previous")?;
    for item in [
        json!({"access_token":"fixture"}),
        json!({"PRIVATE-key":"fixture"}),
        json!({"remoteDpopTokens":[]}),
        json!({"credential":{"token":"fixture"}}),
        json!({"id":"apiKey", "value":"fixture"}),
        json!({"kty":"EC", "d":"fixture"}),
        json!({"name":"Authorization", "value":"fixture"}),
        json!({"text":"eyJhbGciOiJFZERTQSJ9.fixture.signature"}),
        json!({"text":"{\"accessToken\":\"fixture\"}"}),
        json!({"text":"Authorization: bEaReR fixture"}),
        json!({"text":"DPoP fixture"}),
        json!({"text":"-----BEGIN OPENSSH PRIVATE KEY-----"}),
        json!({"url":"https://host/path?access_token=fixture"}),
        json!({"url":"https://user:fixture@host/path"}),
    ] {
        let mut input = sample();
        input.composer = Some(json!({"state":{"draftsByThreadKey":{"key":{"prompt":"safe", "terminalContexts":[item]}}}}).to_string());
        let error = export(dir.path(), dir.path(), input).unwrap_err();
        assert!(!error.to_string().contains("fixture"));
    }
    let mut invalid = sample();
    invalid.composer = Some("{".into());
    assert!(export(dir.path(), dir.path(), invalid).is_err());
    let mut unsupported = sample();
    unsupported.runtime.as_mut().unwrap().version = 6;
    assert!(export(dir.path(), dir.path(), unsupported).is_err());
    assert_eq!(fs::read_to_string(path)?, "previous");
    Ok(())
}

#[test]
fn interrupted_write_preserves_previous_and_retry_replaces_it() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join(FILE_NAME);
    fs::write(&path, "previous")?;
    let result = atomic_write(&path, |temp| {
        assert_eq!(temp.metadata()?.permissions().mode() & 0o777, 0o600);
        temp.write_all(b"partial")?;
        temp.sync_all()?;
        assert_eq!(fs::read_to_string(&path)?, "previous");
        bail!("interrupted")
    });
    assert_eq!(result.unwrap_err().to_string(), "interrupted");
    assert_eq!(fs::read_to_string(&path)?, "previous");
    assert_eq!(dir.path().read_dir()?.count(), 1);
    export(dir.path(), dir.path(), sample())?;
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(path)?)?["draftCount"],
        2
    );
    Ok(())
}

#[test]
fn identical_exports_are_byte_stable_and_repair_tampering() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join(FILE_NAME);
    export(dir.path(), dir.path(), sample())?;
    let mut original: Value = serde_json::from_slice(&fs::read(&path)?)?;
    original["exportedAtIso"] = json!("2001-01-01T00:00:00Z");
    let bytes = serde_json::to_vec(&original)?;
    fs::write(&path, &bytes)?;
    export(dir.path(), dir.path(), sample())?;
    assert_eq!(fs::read(&path)?, bytes);
    original["drafts"][0]["draft"]["prompt"] = json!("corrupt");
    fs::write(&path, serde_json::to_vec(&original)?)?;
    export(dir.path(), dir.path(), sample())?;
    let repaired: Value = serde_json::from_slice(&fs::read(path)?)?;
    assert_eq!(repaired["drafts"][0]["draft"]["prompt"], "  unsent\n");
    assert_eq!(repaired["sha256"], original["sha256"]);
    Ok(())
}

#[test]
fn metadata_survives_without_drafts_and_legacy_drafts_without_indexed_db() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut input = sample();
    input.composer = None;
    assert_eq!(export(dir.path(), dir.path(), input)?, 0);
    let path = dir.path().join(FILE_NAME);
    let bundle: Value = serde_json::from_slice(&fs::read(&path)?)?;
    assert_eq!(bundle["connectionRuntime"]["targets"][0]["label"], "Home");
    let legacy = Snapshot {
        composer: Some(
            json!({"state":{"draftsByThreadId":{"old":{"prompt":"recover"}}}}).to_string(),
        ),
        runtime: None,
    };
    assert_eq!(export(dir.path(), dir.path(), legacy)?, 1);
    let recovered: Value = serde_json::from_slice(&fs::read(path)?)?;
    assert_eq!(recovered["drafts"][0]["threadKey"], "old");
    assert_eq!(recovered["connectionRuntime"], Value::Null);
    Ok(())
}
