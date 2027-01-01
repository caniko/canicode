//! Lossless local recovery plus projection of representable drafts into the shared sync engine.
use std::{
    collections::{BTreeMap, HashSet},
    io::BufReader,
    path::PathBuf,
};

use anyhow::{Context, Result, ensure};
use canicode_protocol::{
    composer_draft::{SyncedComposerDraftKey, SyncedComposerDraftRecord},
    primitives::EnvironmentId,
};
use rusqlite::{Transaction, TransactionBehavior};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use t3_client::{
    CacheEntry, CacheScope, CacheStore, CacheWriteOp, MemoryCacheStore,
    draft_sync::ComposerDraftSyncEngine,
};

use crate::{
    catalog,
    client_cache::{self, ClientCache},
};

const EXPORT: &str = "tauri-draft-export.v1.json";
const COMPLETE: &str = "tauri-import-v1";

#[derive(Debug, PartialEq, Eq)]
pub enum Import {
    Absent,
    AlreadyImported,
    Imported { drafts: usize, recovery_only: usize },
}

fn digest(doc: &Value) -> Result<String> {
    let mut sha = Sha256::new();
    serde_json::to_writer(&mut sha, doc)?;
    Ok(format!("{:x}", sha.finalize()))
}

fn checked_rows<'a>(doc: &'a Value, field: &str, count: &str) -> Result<&'a [Value]> {
    let rows = doc[field].as_array().context("Missing export rows")?;
    ensure!(
        doc[count].as_u64() == Some(rows.len() as u64),
        "Export count mismatch: {field}"
    );
    Ok(rows)
}

fn verify(doc: &mut Value) -> Result<String> {
    let object = doc.as_object_mut().context("Expected export object")?;
    ensure!(
        object.len() == 7 && object.get("schemaVersion") == Some(&json!(1)),
        "Invalid export schema"
    );
    let time = object
        .remove("exportedAtIso")
        .context("Missing export date")?;
    chrono::DateTime::parse_from_rfc3339(time.as_str().context("Invalid export date")?)?;
    let checksum = object.remove("sha256").context("Missing checksum")?;
    doc.sort_all_objects();
    let sha = digest(doc)?;
    ensure!(checksum == sha, "Export checksum mismatch");
    let profile = doc["sourceProfileId"]
        .as_str()
        .context("Invalid source profile")?;
    ensure!(
        profile.len() == 64 && profile.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid source profile"
    );
    let runtime = doc
        .get("connectionRuntime")
        .context("Missing runtime field")?;
    if !runtime.is_null() {
        ensure!(runtime["version"] == 5, "Unsupported connection runtime");
        for (field, count) in [("targets", "targetCount"), ("profiles", "profileCount")] {
            for row in checked_rows(runtime, field, count)? {
                ensure!(
                    row["environmentId"].is_string(),
                    "Invalid connection metadata"
                );
            }
        }
        for field in ["environmentIds", "disabledEnvironmentIds"] {
            ensure!(
                runtime[field]
                    .as_array()
                    .is_some_and(|ids| ids.iter().all(Value::is_string)),
                "Invalid runtime environment IDs"
            );
        }
    }
    let rows = checked_rows(doc, "drafts", "draftCount")?;
    let mut keys = HashSet::with_capacity(rows.len());
    for row in rows {
        let key = row["threadKey"].as_str().context("Missing draft key")?;
        ensure!(
            !key.trim().is_empty() && keys.insert(key),
            "Invalid or duplicate draft key"
        );
        ensure!(
            row["draft"]["prompt"].is_string()
                && row
                    .get("draftThread")
                    .is_some_and(|v| v.is_null() || v.is_object()),
            "Invalid draft row"
        );
    }
    Ok(sha)
}

// A legacy unscoped key, unuploaded file, or web-only context cannot be sent as a
// partial draft. Keep the entire source row available for local recovery instead.
fn project(row: &Value) -> Option<SyncedComposerDraftRecord> {
    let key = row["threadKey"].as_str()?;
    let draft = &row["draft"];
    let session = &row["draftThread"];
    if !session["promotedTo"].is_null()
        || !draft["replyTo"].is_null()
        || [
            "terminalContexts",
            "previewAnnotations",
            "reviewComments",
            "threadContexts",
            "environmentContexts",
        ]
        .iter()
        .any(|k| {
            draft
                .get(k)
                .is_some_and(|v| !v.as_array().is_some_and(Vec::is_empty))
        })
    {
        return None;
    }
    let mut attachments = Vec::new();
    for (field, kind) in [("attachments", "image"), ("files", "file")] {
        if let Some(items) = draft.get(field) {
            for item in items.as_array()? {
                let mut attachment = json!({"type":kind});
                for name in [
                    "id",
                    "name",
                    "mimeType",
                    "sizeBytes",
                    "attachmentId",
                    "environmentId",
                    "source",
                    "uploadedDescriptor",
                ] {
                    if let Some(value) = item.get(name) {
                        attachment[name] = value.clone();
                    }
                }
                attachments.push(attachment);
            }
        }
    }
    let mut payload = json!({"prompt":draft["prompt"],"attachments":attachments});
    let (kind, env, thread, draft_key) = if session.is_null() {
        let (env, thread) = key.split_once(':')?;
        let target = json!({"environmentId":env,"threadId":thread});
        let draft_key = SyncedComposerDraftKey::existing_thread(
            &serde_json::from_value(target["environmentId"].clone()).ok()?,
            &serde_json::from_value(target["threadId"].clone()).ok()?,
        )
        .ok()?;
        payload["threadTarget"] = target;
        ("thread", env, thread, draft_key)
    } else {
        let mut target = json!({"draftId":key,"startFromOrigin":false});
        for field in [
            "threadId",
            "environmentId",
            "projectId",
            "logicalProjectKey",
            "createdAt",
            "environmentSelection",
            "loadBalancedEnvironmentId",
            "envMode",
            "branch",
            "worktreePath",
            "startFromOrigin",
            "workspaceExplicit",
            "checkoutPullRequest",
            "pullRequestReference",
            "worktreeRepositories",
        ] {
            if let Some(value) = session.get(field) {
                target[field] = value.clone();
            }
        }
        payload["newTarget"] = target;
        (
            "new",
            session["environmentId"].as_str()?,
            session["threadId"].as_str()?,
            SyncedComposerDraftKey::new_thread(key).ok()?,
        )
    };
    payload["kind"] = kind.into();
    for field in [
        "runtimeMode",
        "interactionMode",
        "freshContext",
        "modelSelectionExplicit",
    ] {
        if let Some(value) = draft.get(field).or_else(|| session.get(field)) {
            payload[field] = value.clone();
        }
    }
    if let Some(provider) = draft["activeProvider"].as_str()
        && let Some(model) = draft["modelSelectionByProvider"].get(provider)
    {
        payload["modelSelection"] = model.clone();
    }
    let record: SyncedComposerDraftRecord = serde_json::from_value(json!({
        "draftKey":draft_key,"kind":kind,"environmentId":env,"threadId":thread,
        "originClientId":draft["syncOriginClientId"].as_str().unwrap_or("legacy"),
        "updatedAtMs":draft["syncUpdatedAtMs"].as_u64().unwrap_or(0),
        "deletedAtMs":null,"deletedReason":null,"payload":payload,
    }))
    .ok()?;
    record
        .is_scoped_to_environment(&record.environment_id)
        .then_some(record)
}

fn seed(
    tx: &Transaction<'_>,
    home: &[u8],
    env: EnvironmentId,
    records: Vec<SyncedComposerDraftRecord>,
    now: u64,
) -> Result<()> {
    // Use the engine's own persistence codec. Its flush targets only this isolated
    // memory store; the outer SQLite transaction owns the single durable commit.
    let scope = CacheScope::ComposerDrafts(env.clone());
    let memory = MemoryCacheStore::new();
    let mut revision = now;
    let mut engine = ComposerDraftSyncEngine::new("legacy").map_err(anyhow::Error::msg)?;
    futures::executor::block_on(async {
        for entry in client_cache::entries(tx, home, &scope)? {
            revision = revision.max(entry.updated_at_ms);
            memory
                .enqueue_write(CacheWriteOp::Put {
                    scope: scope.clone(),
                    key: entry.key,
                    value: entry.value,
                    updated_at_ms: entry.updated_at_ms,
                })
                .await?;
        }
        engine.hydrate_from_cache(&env, &memory, now).await?;
        engine.seed_local(records, now);
        engine.persist_to_cache(&env, &memory, revision).await?;
        for entry in memory.load_scope(&scope).await? {
            client_cache::store_entry(tx, home, &scope, &entry)?;
        }
        Ok(())
    })
}

pub async fn import(cache: &ClientCache) -> Result<Import> {
    import_file(cache, client_cache::state_dir()?.join(EXPORT)).await
}

pub async fn import_file(cache: &ClientCache, path: PathBuf) -> Result<Import> {
    Ok(cache
        .barrier(move |db, home| {
            let Some(file) = catalog::private_file(&path, false)? else {
                return Ok(Import::Absent);
            };
            let catalog::UniqueJson(mut doc) = serde_json::from_reader(BufReader::new(file))?;
            let sha = verify(&mut doc)?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let receipts = CacheScope::Custom(COMPLETE.into());
            if client_cache::entries(&tx, home, &receipts)?
                .iter()
                .any(|entry| entry.key == sha)
            {
                return Ok(Import::AlreadyImported);
            }

            let now = chrono::Utc::now().timestamp_millis().try_into()?;
            let rows = checked_rows(&doc, "drafts", "draftCount")?;
            let mut by_env: BTreeMap<_, Vec<_>> = BTreeMap::new();
            let mut recovery_only = 0;
            let recovery = CacheScope::Custom(format!("tauri-recovery:{sha}"));
            for (index, row) in rows.iter().enumerate() {
                client_cache::store_entry(
                    &tx,
                    home,
                    &recovery,
                    &CacheEntry {
                        key: format!("{index:020}"),
                        value: serde_json::to_vec(row)?,
                        updated_at_ms: now,
                    },
                )?;
                if let Some(record) = project(row) {
                    by_env
                        .entry(record.environment_id.clone())
                        .or_default()
                        .push(record);
                } else {
                    recovery_only += 1;
                }
            }
            for (env, records) in by_env {
                seed(&tx, home, env, records, now)?;
            }
            let receipt = json!({
                "sourceProfileId": doc["sourceProfileId"],
                "draftCount": rows.len(),
                "connectionRuntime": doc["connectionRuntime"],
            });
            client_cache::store_entry(
                &tx,
                home,
                &receipts,
                &CacheEntry {
                    key: sha,
                    value: serde_json::to_vec(&receipt)?,
                    updated_at_ms: now,
                },
            )?;
            tx.commit()?;
            Ok(Import::Imported {
                drafts: rows.len(),
                recovery_only,
            })
        })
        .await?)
}

/// The exact source rows remain available even for legacy keys without an environment.
pub async fn recovery_rows(cache: &ClientCache) -> Result<Vec<Value>> {
    let mut rows = Vec::new();
    for receipt in cache
        .load_scope(&CacheScope::Custom(COMPLETE.into()))
        .await?
    {
        for row in cache
            .load_scope(&CacheScope::Custom(format!(
                "tauri-recovery:{}",
                receipt.key
            )))
            .await?
        {
            rows.push(serde_json::from_slice(&row.value)?);
        }
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::Path};

    fn bundle() -> Value {
        json!({"schemaVersion":1,"sourceProfileId":"a".repeat(64),"draftCount":2,
            "drafts":[{"threadKey":"local:t","draftThread":null,"draft":{"prompt":"  unsent\n","attachments":[]}},
                {"threadKey":"old","draftThread":null,"draft":{"prompt":"","files":[{"name":"notes.txt"}]}}],
            "connectionRuntime":{"version":5,"targetCount":1,"targets":[{"environmentId":"local"}],"profileCount":0,"profiles":[],"environmentIds":["local"],"disabledEnvironmentIds":[]}})
    }
    fn save(path: &Path, mut value: Value) -> Result<()> {
        value.sort_all_objects();
        value["sha256"] = digest(&value)?.into();
        value["exportedAtIso"] = "2026-01-01T00:00:00Z".into();
        catalog::write_json(path, &value)
    }
    async fn cache(home: &Path) -> Result<ClientCache> {
        ClientCache::open_in(home.into(), home.join("cache")).await
    }

    #[tokio::test]
    async fn altered_data_and_rehashed_count_mismatches_are_refused() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join(EXPORT);
        let cache = cache(dir.path()).await?;
        assert_eq!(import_file(&cache, path.clone()).await?, Import::Absent);
        for pointer in [
            "/draftCount",
            "/connectionRuntime/targetCount",
            "/connectionRuntime/profileCount",
        ] {
            let mut bad = bundle();
            *bad.pointer_mut(pointer).context("fixture")? = json!(9);
            save(&path, bad)?;
            assert!(
                import_file(&cache, path.clone())
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("count mismatch")
            );
        }
        save(&path, bundle())?;
        let mut bad: Value = serde_json::from_slice(&fs::read(&path)?)?;
        bad["drafts"][0]["draft"]["prompt"] = json!("changed");
        catalog::write_json(&path, &bad)?;
        assert!(
            import_file(&cache, path.clone())
                .await
                .unwrap_err()
                .to_string()
                .contains("checksum mismatch")
        );
        assert!(
            cache
                .load_scope(&CacheScope::Custom(COMPLETE.into()))
                .await?
                .is_empty()
        );
        assert_eq!(serde_json::from_slice::<Value>(&fs::read(path)?)?, bad);
        cache.close().await?;
        Ok(())
    }

    #[tokio::test]
    async fn interruption_before_receipt_rolls_back_then_restart_is_idempotent() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let path = home.join(EXPORT);
        save(&path, bundle())?;
        let original = fs::read(&path)?;
        let first = cache(home).await?;
        let env: EnvironmentId = serde_json::from_value(json!("local"))?;
        let drafts = CacheScope::ComposerDrafts(env.clone());
        first
            .barrier(|db, _| {
                db.execute_batch(
                    "CREATE TEMP TRIGGER interrupt BEFORE INSERT ON cache
                     WHEN new.scope LIKE '%tauri-import-v1'
                     BEGIN SELECT RAISE(ABORT,'interrupted'); END;",
                )?;
                Ok(())
            })
            .await?;
        assert!(
            import_file(&first, path.clone())
                .await
                .unwrap_err()
                .to_string()
                .contains("interrupted")
        );
        assert!(first.load_scope(&drafts).await?.is_empty());
        assert!(
            first
                .barrier(|db, _| Ok(db
                    .query_row("SELECT count(*) FROM cache", [], |r| r.get::<_, i64>(0))?
                    == 0))
                .await?
        );
        first.close().await?;
        let second = cache(home).await?;
        assert_eq!(
            import_file(&second, path.clone()).await?,
            Import::Imported {
                drafts: 2,
                recovery_only: 1
            }
        );
        let mut engine = ComposerDraftSyncEngine::new("desktop").map_err(anyhow::Error::msg)?;
        engine.hydrate_from_cache(&env, &second, 0).await?;
        let record = engine
            .get_all_records()
            .pop()
            .context("missing imported draft")?;
        assert_eq!(
            record.payload.context("missing payload")?.prompt,
            "  unsent\n"
        );
        second
            .enqueue_write(CacheWriteOp::ClearScope {
                scope: drafts.clone(),
            })
            .await?;
        second.close().await?;
        let third = cache(home).await?;
        assert_eq!(
            import_file(&third, path.clone()).await?,
            Import::AlreadyImported
        );
        assert!(third.load_scope(&drafts).await?.is_empty());
        assert_eq!(
            recovery_rows(&third).await?,
            *bundle()["drafts"].as_array().context("fixture")?
        );
        assert_eq!(fs::read(path)?, original);
        third.close().await?;
        Ok(())
    }
}
