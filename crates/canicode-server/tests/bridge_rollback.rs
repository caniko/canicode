//! Same-file rollback. Only the pre-upgrade schema and the two final corruption
//! probes are written via SQL. All turns, plans, attempts and edits go over the wire.
#[path = "support/rollback_worker.rs"]
mod rollback_worker;

use std::{
    collections::BTreeMap,
    fs,
    os::unix::{fs::MetadataExt, process::ExitStatusExt},
    path::Path,
};

use anyhow::{Context, Result, bail, ensure};
use canicode_plan::{PLAN_DASH, WAVE_MAP_HEADER};
use canicode_protocol::{execution_plans::ExecutionPlansCommissioningResult, p5::*, rpc::*};
use canicode_server::storage::{self, CANONICAL_MANIFEST, SCHEMA_142_SQL, ServerOwnershipLock};
use rollback_worker::*;
use rusqlite::{Connection, types::ValueRef};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::time::timeout;
use uuid::Uuid;

#[derive(Clone, Copy, Debug)]
enum History {
    Fresh,
    Operator138,
    Composer138,
    Gap139And140,
    Gap140,
}

impl History {
    fn includes(self, id: i64) -> bool {
        match self {
            Self::Fresh => false,
            Self::Operator138 | Self::Composer138 => id <= 138,
            Self::Gap139And140 => id <= 138 || id == 141,
            Self::Gap140 => id <= 139 || id == 141,
        }
    }

    fn name(self, id: i64, canonical: &'static str) -> &'static str {
        if matches!(self, Self::Operator138) && id == 138 {
            "OperatorRequestAndShellIndex"
        } else {
            canonical
        }
    }

    fn install(self) -> Result<()> {
        ensure!(!Path::new(DB).try_exists()?, "dirty fixture");
        if self.includes(138) {
            let mut conn = Connection::open(DB)?;
            let tx = conn.transaction()?;
            tx.execute_batch(SCHEMA_142_SQL)?;
            // Invert the canonical tail, including 142's index replacement.
            tx.execute_batch(
                "DROP TABLE canicode_execution_evidence;
                DROP TABLE canicode_invocations; DROP TABLE execution_run_revisions;
                DROP TABLE execution_run_inputs; DROP TABLE execution_run_events;
                DROP TABLE execution_run_nodes; DROP TABLE execution_runs;
                DELETE FROM effect_sql_migrations;",
            )?;
            if !self.includes(141) {
                tx.execute_batch("DROP TABLE android_share_revoked_approvals; DROP TABLE android_share_wait_queue;")?;
            }
            if !self.includes(139) {
                tx.execute_batch(
                    "DROP TABLE prepared_execution_plans; DROP TABLE execution_plan_role_defaults;",
                )?;
            }
            if matches!(self, Self::Operator138) {
                tx.execute_batch("DROP TABLE composer_drafts;")?;
            } else {
                tx.execute_batch("DROP INDEX orchestration_v2_projection_turn_items_operator_request_idx;
                    DROP INDEX orchestration_v2_projection_threads_active_shell_idx;
                    CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
                    ON orchestration_v2_projection_threads(
                       updated_at, thread_id, project_id,
                       CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
                       CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
                       CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
                       CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
                       CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
                       CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
                       CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
                       CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
                       CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
                       CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
                    ) WHERE deleted_at IS NULL AND archived_at IS NULL;")?;
            }
            for (id, name) in CANONICAL_MANIFEST {
                if self.includes(id) {
                    tx.execute(
                        "INSERT INTO effect_sql_migrations(migration_id,name) VALUES(?1,?2)",
                        (id, self.name(id, name)),
                    )?;
                }
            }
            tx.commit()?;
        }
        let history = storage::check_database_history_readonly(Path::new(DB))?;
        ensure!(
            history.latest_id
                == if self.includes(141) {
                    141
                } else if self.includes(138) {
                    138
                } else {
                    0
                }
                && history.has_plans == self.includes(139)
                && !history.has_runs
                && history.operator == matches!(self, Self::Operator138),
            "wrong historical input"
        );
        Ok(())
    }

    fn converged(self) -> Result<()> {
        let conn = db()?;
        let schema = storage::read_schema_snapshot(&conn)?;
        ensure!(
            storage::migration_schema_fingerprint(&schema)
                == storage::SI1_FROZEN_SCHEMA_FINGERPRINT,
            "SI 1 schema drift"
        );
        let ledger = storage::read_recorded_migrations(&conn, &schema)?;
        let expected = CANONICAL_MANIFEST
            .into_iter()
            .filter(|(id, _)| !self.includes(141) || self.includes(*id) || *id == 142)
            .map(|(id, name)| (id, self.name(id, name)));
        ensure!(
            ledger.iter().map(|r| (r.id, r.name.as_str())).eq(expected),
            "historical ledger rewritten"
        );
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Fingerprint {
    rows: usize,
    digest: String,
}

// Frame each value with its SQLite storage class and byte length. Never format
// SQL values, prompts, diffs, tokens or plan payloads into a failure message.
fn fingerprint(conn: &Connection, sql: &str) -> Result<Fingerprint> {
    let mut stmt = conn.prepare(sql)?;
    let columns = stmt.column_count();
    let mut result = stmt.query([])?;
    let mut digest = Sha256::new();
    let mut rows = 0;
    while let Some(row) = result.next()? {
        rows += 1;
        for column in 0..columns {
            let number;
            let (kind, bytes): (u8, &[u8]) = match row.get_ref(column)? {
                ValueRef::Null => (0, &[]),
                ValueRef::Integer(i) => {
                    number = i.to_be_bytes();
                    (1, &number)
                }
                ValueRef::Real(f) => {
                    number = f.to_bits().to_be_bytes();
                    (2, &number)
                }
                ValueRef::Text(s) => (3, s),
                ValueRef::Blob(b) => (4, b),
            };
            digest.update([kind]);
            digest.update((bytes.len() as u64).to_be_bytes());
            digest.update(bytes);
        }
    }
    Ok(Fingerprint {
        rows,
        digest: hex::encode(digest.finalize()),
    })
}

#[derive(Debug, PartialEq, Eq)]
struct Snapshot {
    identity: (u64, u64),
    rows: BTreeMap<&'static str, Fingerprint>,
}

fn snapshot() -> Result<Snapshot> {
    let conn = db()?;
    let tx = conn.unchecked_transaction()?;
    let meta = fs::metadata(DB)?;
    let mut rows = BTreeMap::new();
    for (table, order) in [
        ("execution_runs", "project_id,run_id"),
        ("execution_run_nodes", "run_id,plan_thread_id"),
        ("execution_run_events", "seq"),
        ("execution_run_inputs", "run_id"),
        ("execution_run_revisions", "run_id,revision"),
        ("canicode_invocations", "invocation_id"),
        ("canicode_execution_evidence", "invocation_id,attempt"),
    ] {
        let fp = fingerprint(&tx, &format!("SELECT * FROM {table} ORDER BY {order}"))?;
        ensure!(fp.rows > 0, "empty P5 table: {table}");
        rows.insert(table, fp);
    }
    for column in ["source", "compiled_json"] {
        let fp = fingerprint(
            &tx,
            &format!(
                "SELECT p.project_id,p.plan_id,p.{column} FROM prepared_execution_plans p
            JOIN execution_runs r ON r.project_id=p.project_id AND r.prepared_plan_id=p.plan_id
            WHERE p.deleted_at IS NULL AND length(p.{column})>0 ORDER BY r.run_id"
            ),
        )?;
        ensure!(
            fp.rows == rows["execution_runs"].rows,
            "missing referenced {column}"
        );
        rows.insert(column, fp);
    }
    rows.insert(
        "schema",
        fingerprint(
            &tx,
            "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name",
        )?,
    );
    rows.insert(
        "ledger",
        fingerprint(
            &tx,
            "SELECT * FROM effect_sql_migrations ORDER BY migration_id",
        )?,
    );
    Ok(Snapshot {
        identity: (meta.dev(), meta.ino()),
        rows,
    })
}

async fn node() -> Result<App> {
    ensure!(!ServerOwnershipLock::is_held(STATE), "Rust writer retained");
    let output = timeout(
        LIMIT,
        command(NODE)?
            .args([
                "__service-preflight",
                "--database-path",
                DB,
                "--launcher-protocol",
                "4",
            ])
            .output(),
    )
    .await??;
    ensure!(
        output.status.success(),
        "bridge preflight: {}",
        output.status
    );
    let report: Value = serde_json::from_slice(&output.stdout)?;
    ensure!(
        report["status"] == "ready" && report["launcherProtocol"] == 4,
        "bridge preflight blocked"
    );
    App::start(NODE).await
}

async fn set_draft(app: &mut App, prompt: &str, version: u64) -> Result<()> {
    let env = &app.environment;
    let key = format!("thread:{env}:{PARENT}");
    let record = json!({"draftKey":key,"kind":"thread","threadId":PARENT,"environmentId":env,
        "updatedAtMs":version,"originClientId":"rollback","deletedAtMs":null,"deletedReason":null,
        "payload":{"kind":"thread","threadTarget":{"environmentId":env,"threadId":PARENT},"attachments":[],"prompt":prompt}});
    let result = app
        .call(WS_METHOD_COMPOSER_DRAFTS_SYNC, json!({"records":[record]}))
        .await?;
    ensure!(result["appliedKeys"] == json!([key]), "draft not applied");
    read_draft(app, prompt).await
}

async fn read_draft(app: &App, prompt: &str) -> Result<()> {
    app.stream_until(WS_METHOD_COMPOSER_DRAFTS_SUBSCRIBE, json!({}), |item| {
        ensure!(
            item["type"] == "snapshot"
                && item["records"]
                    .as_array()
                    .context("draft snapshot")?
                    .iter()
                    .any(|r| r["threadId"] == PARENT
                        && r["environmentId"] == app.environment
                        && r["payload"]["prompt"] == prompt),
            "draft missing on read"
        );
        Ok(true)
    })
    .await
}

fn receipt(seq: u64) -> Result<()> {
    let stored: i64 = db()?.query_row(
        "SELECT result_sequence FROM orchestration_command_receipts
        WHERE command_id='initial' AND aggregate_kind='thread' AND aggregate_id=?1
        AND command_type='message.dispatch' AND status='accepted'",
        [PARENT],
        |r| r.get(0),
    )?;
    ensure!(
        i64::try_from(seq)? == stored,
        "initial command receipt changed"
    );
    Ok(())
}

fn source() -> String {
    let run = format!(r#"["ohmypi","{MODEL}","high"]"#);
    let review = format!(r#"["ohmypi","{MODEL}","xhigh"]"#);
    let dash = PLAN_DASH;
    let mut text = format!("# Rollback\n## Section A {dash} Wave Map\n{WAVE_MAP_HEADER}\n");
    let nodes = [
        (
            "T1",
            "C",
            "Micro threads",
            "Thread 1",
            "0 / None",
            "first.txt",
        ),
        (
            "FINAL",
            "E",
            "Final gate",
            "Final Thread",
            "1 / T1",
            "last.txt",
        ),
    ];
    for (id, _, _, _, wave, _) in nodes {
        text.push_str(&format!(
            "| {id} | {wave} | 1 | 20000 | {run} | {review} |\n"
        ));
    }
    for (_, section, title, heading, wave, file) in nodes {
        text.push_str(&format!(r#"
## Section {section} {dash} {title}
**{heading}: Verify {file}**
- **Wave/Depends On:** {wave}
- **Run Thread With:** {run} {dash} Verify the fixture
- **Review Subagent Model:** {review} {dash} Independent verification
- **Owned Files:** {file}
- **Est. Peak Context:** 20000
```text
Objective: Verify the fixture in {file}.
Files to Edit/Create: {file}
Read-Only Reference Files & Symbols: None
Acceptance Criteria: Fixture present.
Verification Commands: test -s {file}
Context & Compaction Guardrails: Target 150000 tokens; hand off at 180000; stop at 200000.
Deliverables: Handoff Manifest (at most 250 words).
End-of-Cycle Review: One fresh-context reviewer configured to run {MODEL} xhigh, no inherited history. Pass only acceptance criteria, owned diff and test output. Max 2 fix cycles; rerun verification.
```
"#));
    }
    text
}

struct Paused {
    id: String,
    plan: String,
    root: String,
    revision: u64,
    request: String,
    child: String,
    packet: String,
}

fn pinned(run: &str, root: &str) -> Result<()> {
    let conn = db()?;
    let mut statement = conn.prepare(
        "SELECT i.root_sha, i.workspace_root, i.compiled_json,
                json_extract(p.compiled_json, '$.compiled')
         FROM execution_run_inputs i JOIN execution_runs r USING(run_id)
         JOIN prepared_execution_plans p ON p.project_id=r.project_id AND p.plan_id=r.prepared_plan_id
         WHERE i.run_id=?1 AND p.deleted_at IS NULL",
    )?;
    let mut rows = statement.query([run])?;
    let row = rows.next()?.context("missing pinned run input")?;
    ensure!(row.get_ref(0)?.as_str()? == root, "root SHA changed");
    ensure!(
        row.get_ref(1)?.as_str()? == WORKSPACE.as_str(),
        "workspace root changed"
    );
    // Prepared plans wrap the compiled document with source-thread metadata.
    // Run inputs store just that document, not the prepared-plan envelope.
    let compiled: Value = serde_json::from_slice(row.get_ref(2)?.as_bytes()?)?;
    let prepared: Value = serde_json::from_slice(row.get_ref(3)?.as_bytes()?)?;
    ensure!(
        compiled == prepared && compiled["projectId"] == PROJECT,
        "compiled plan changed"
    );
    Ok(())
}

async fn node_request(
    app: &App,
    run: &str,
    from: u64,
    listener: &mut Listener,
    role: &str,
) -> Result<Inference> {
    let events = json!({"projectId":PROJECT,"runId":run,"afterRevision":from});
    tokio::select! {
        request = listener.next() => request.with_context(||format!("missing {role} inference")),
        result = app.stream_until(WS_METHOD_EXECUTION_RUNS_EVENTS,events,|item| {
            Ok(item["run"]["status"] != "running")
        }) => {
            result?;
            bail!("run stopped before {role} inference ({} worker launches)", listener.launches())
        }
    }
}

fn check_node_review(packet: &str, file: &str) -> Result<()> {
    // The coordinator sends one instruction line followed by the evidence document.
    let (instructions, document) = packet.split_once('\n').context("missing review evidence")?;
    ensure!(
        instructions.starts_with("Review only the supplied evidence. Return a JSON object with"),
        "unexpected review instructions"
    );
    let evidence: Value = serde_json::from_str(document)?;
    ensure!(
        evidence.as_object().is_some_and(|fields| fields.len() == 3)
            && evidence["acceptance"]
                .as_str()
                .is_some_and(|s| s.contains(file))
            && evidence["ownedDiff"].is_string()
            && evidence["testOutput"].is_string(),
        "wrong review evidence for {file}"
    );
    Ok(())
}

async fn start_plan(
    app: &mut App,
    writer: &mut Listener,
    reviewer: &mut Listener,
) -> Result<Paused> {
    let source = source();
    let check = app
        .call(
            WS_METHOD_EXECUTION_PLANS_CHECK,
            json!({"projectId":PROJECT,"source":source}),
        )
        .await?;
    ensure!(
        check["graph"].is_object() && check["bindings"].as_array().is_some_and(|b| b.len() == 2),
        "plan rejected"
    );
    let prepared = app.call(WS_METHOD_EXECUTION_PLANS_PREPARE,json!({"projectId":PROJECT,"source":source,
        "requestId":"prepare","expectedRolesRevision":check["rolesRevision"],"expectedPolicySnapshot":check["policySnapshot"],
        "expectedBindings":check["bindings"]})).await?;
    let plan = prepared["plan"]["planId"]
        .as_str()
        .context("missing prepared plan")?
        .to_owned();
    ensure!(
        prepared["plan"]["source"] == source && prepared["plan"].get("sourceThreadId").is_none(),
        "plan is not project scoped"
    );
    let root = git(&["rev-parse", "refs/heads/main"])?;
    let result = app.call(WS_METHOD_EXECUTION_RUNS_START,json!({"projectId":PROJECT,"requestId":"project-run",
        "preparedPlanId":plan,"baseBranchRef":"refs/heads/main","maxConcurrency":1,
        "expectedRolesRevision":check["rolesRevision"],"expectedPolicySnapshot":check["policySnapshot"]})).await?;
    let id = result["run"]["id"]
        .as_str()
        .context("missing run id")?
        .to_owned();
    pinned(&id, &root)?;
    node_request(app, &id, 0, writer, "T1 writer")
        .await?
        .complete_write("first.txt")
        .await?;
    // Hold the first real review at the listener until pause commits. This
    // prevents auto-drive from claiming FINAL between two client requests.
    let pending = node_request(app, &id, 0, reviewer, "T1 reviewer").await?;
    check_node_review(pending.packet()?, "first.txt")?;
    let current = app
        .call(
            WS_METHOD_EXECUTION_RUNS_GET,
            json!({"projectId":PROJECT,"runId":id}),
        )
        .await?;
    let paused = app
        .call(
            WS_METHOD_EXECUTION_RUNS_PAUSE,
            json!({"projectId":PROJECT,"runId":id,"expectedRevision":current["run"]["revision"]}),
        )
        .await?;
    ensure!(paused["run"]["status"] == "paused", "pause refused");
    pending.complete().await?;
    app.stream_until(
        WS_METHOD_EXECUTION_RUNS_EVENTS,
        json!({"projectId":PROJECT,"runId":id,"afterRevision":paused["run"]["revision"]}),
        |delta| {
            ensure!(
                delta["run"]["status"] == "paused",
                "frontier advanced while paused"
            );
            Ok(delta["changedNodes"]
                .as_array()
                .context("delta")?
                .iter()
                .any(|n| n["planThreadId"] == "T1" && n["status"] == "passed"))
        },
    )
    .await?;
    let result = app
        .call(
            WS_METHOD_EXECUTION_RUNS_GET,
            json!({"projectId":PROJECT,"runId":id}),
        )
        .await?;
    let run = &result["run"];
    ensure!(
        run["status"] == "paused"
            && run["nodes"]["T1"]["status"] == "passed"
            && run["nodes"]["FINAL"]["status"] == "pending",
        "incorrect paused frontier"
    );
    let revision = run["revision"].as_u64().context("paused revision")?;
    let request: String = db()?.query_row("SELECT i.request_id FROM canicode_invocations i JOIN canicode_execution_evidence e USING(invocation_id)
        WHERE i.scope_kind='run_node' AND i.project_id=?1 AND e.run_id=?2 AND e.plan_thread_id='T1' AND e.outcome='verified_complete' AND e.attempt=1",[PROJECT,&id],|r|r.get(0))?;
    let packet = format!("Inspect {}\n- before\n+  after", Uuid::new_v4());
    let mut parent = app.parent().await?;
    let child = review(&mut parent, reviewer, &request, &packet).await?;
    parent.finish(app).await?;
    let distinct: i64 = db()?.query_row("SELECT count(DISTINCT scope_kind) FROM canicode_invocations WHERE project_id=?1 AND request_id=?2",[PROJECT,&request],|r|r.get(0))?;
    ensure!(
        distinct == 2,
        "request_id collision across invocation scopes"
    );
    Ok(Paused {
        id,
        plan,
        root,
        revision,
        request,
        child,
        packet,
    })
}

async fn denied(parent: &mut Parent) -> Result<()> {
    let before = children()?;
    let result = parent.call("delegate_task",json!({"target":{"providerInstanceId":"ohmypi","model":MODEL,"effort":"xhigh"},
        "isolation":"existing_worktree","worktreePath":"/tmp","writeScope":{"isolation":"read_only","paths":[]},
        "clientRequestId":"denied","task":"Review this unregistered directory."})).await?;
    ensure!(
        result["childThreadId"].is_null() && children()? == before,
        "denial created a child"
    );
    let count: i64 = db()?.query_row("SELECT count(*) FROM canicode_invocations i JOIN canicode_execution_evidence e USING(invocation_id)
        WHERE i.scope_kind='thread' AND i.scope_id=?1 AND i.request_id='denied' AND e.child_thread_id IS NULL
        AND e.state='terminal' AND e.outcome='denied_preflight'",[PARENT],|r|r.get(0))?;
    ensure!(count == 1, "missing attributed denial");
    Ok(())
}

fn protected() -> Result<Vec<Fingerprint>> {
    let conn = db()?;
    [
        "SELECT * FROM projection_projects ORDER BY project_id",
        "SELECT * FROM orchestration_v2_projection_threads ORDER BY thread_id",
        "SELECT * FROM orchestration_v2_projection_runs ORDER BY run_id",
        "SELECT * FROM orchestration_v2_projection_run_attempts ORDER BY attempt_id",
        "SELECT * FROM orchestration_v2_projection_nodes ORDER BY node_id",
        "SELECT * FROM orchestration_v2_projection_messages ORDER BY message_id",
        "SELECT * FROM orchestration_events ORDER BY sequence",
        "SELECT * FROM orchestration_v2_events ORDER BY sequence",
        "SELECT * FROM orchestration_v2_command_receipts ORDER BY command_id",
        "SELECT * FROM composer_drafts ORDER BY draft_key",
        "SELECT * FROM prepared_execution_plans ORDER BY project_id,plan_id",
        "SELECT * FROM execution_plan_role_defaults ORDER BY project_id",
    ]
    .map(|sql| fingerprint(&conn, sql))
    .into_iter()
    .collect()
}

fn delete_thread(id: &str) -> Value {
    json!({"type":"thread.delete","threadId":id,"commandId":Uuid::new_v4().to_string()})
}
fn delete_project(id: &str) -> Value {
    json!({"type":"project.delete","projectId":id,"commandId":Uuid::new_v4().to_string(),"force":true})
}

async fn delete_guards(app: &mut App, run: &Paused, before: &Snapshot) -> Result<()> {
    app.thread(PROJECT, "sibling").await?;
    let baseline = protected()?;
    let result = app
        .call(
            WS_METHOD_EXECUTION_PLANS_DELETE,
            json!({"projectId":PROJECT,"planId":run.plan}),
        )
        .await?;
    ensure!(
        result == json!({"deleted":false}),
        "referenced plan deleted"
    );
    ensure!(
        protected()? == baseline && &snapshot()? == before,
        "plan payload modified"
    );
    for id in [PARENT, run.child.as_str()] {
        app.read_thread(id).await?;
        app.refused(
            WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND,
            delete_thread(id),
            "OrchestrationV2DispatchCommandError",
        )
        .await?;
        ensure!(
            protected()? == baseline && &snapshot()? == before,
            "partial thread deletion"
        );
    }
    app.refused(
        "projects.mutate",
        delete_project(PROJECT),
        "ProjectMutationError",
    )
    .await?;
    ensure!(
        protected()? == baseline && &snapshot()? == before,
        "partial project deletion"
    );
    let other = "/tmp/unrelated";
    fs::create_dir(other)?;
    app.create("other", other, "unprotected").await?;
    app.call(
        WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND,
        delete_thread("unprotected"),
    )
    .await?;
    app.call("projects.mutate", delete_project("other")).await?;
    let live: i64 = db()?.query_row("SELECT (SELECT count(*) FROM projection_projects WHERE project_id='other' AND deleted_at IS NULL)
        + (SELECT count(*) FROM orchestration_v2_projection_threads WHERE thread_id='unprotected' AND deleted_at IS NULL)",[],|r|r.get(0))?;
    ensure!(live == 0, "unrelated deletes blocked");
    Ok(())
}

impl App {
    async fn read_thread(&mut self, id: &str) -> Result<()> {
        let projection = self
            .call(
                WS_METHOD_ORCHESTRATION_GET_THREAD_PROJECTION,
                json!({"threadId":id}),
            )
            .await?;
        ensure!(
            projection["thread"]["id"] == id && projection["thread"]["deletedAt"].is_null(),
            "protected thread missing"
        );
        Ok(())
    }
}

async fn bridge(run: &Paused, rust_text: &str, seq: u64, before: &Snapshot) -> Result<String> {
    let mut app = node().await?;
    ensure!(&snapshot()? == before, "Node startup mutated P5");
    receipt(seq)?;
    app.read_message(rust_text).await?;
    read_draft(&app, "rust").await?;
    let projections = protected()?;
    let report = app
        .call(
            WS_METHOD_EXECUTION_PLANS_COMMISSIONING,
            json!({"projectId":PROJECT}),
        )
        .await?;
    serde_json::from_value::<ExecutionPlansCommissioningResult>(report).context("commissioning")?;
    ensure!(
        &snapshot()? == before && protected()? == projections,
        "commissioning mutated persisted state"
    );
    delete_guards(&mut app, run, before).await?;
    let edit = format!("rollback{}", Uuid::new_v4().simple());
    app.message("rollback", &edit).await?;
    set_draft(&mut app, "rollback", 3000).await?;
    app.stop().await?;
    ensure!(&snapshot()? == before, "Node send mutated P5");
    let mut again = node().await?;
    again.read_message(&edit).await?;
    read_draft(&again, "rollback").await?;
    again.call("server.runStorageCleanup", json!({})).await?;
    again.read_thread(PARENT).await?;
    again.read_thread(&run.child).await?;
    again.stop().await?;
    ensure!(
        &snapshot()? == before,
        "Node restart or maintenance mutated P5"
    );
    Ok(edit)
}

async fn deltas(app: &App, id: &str, from: u64, to: u64) -> Result<()> {
    ensure!(to > from, "no revisions");
    let mut cursor = from;
    app.stream_until(
        WS_METHOD_EXECUTION_RUNS_EVENTS,
        json!({"projectId":PROJECT,"runId":id,"afterRevision":from}),
        |item| {
            cursor += 1;
            ensure!(
                item["run"]["revision"] == cursor && item["run"]["id"] == id,
                "revision gap or duplicate"
            );
            let raw: String = db()?.query_row(
                "SELECT delta_json FROM execution_run_revisions WHERE run_id=?1 AND revision=?2",
                (id, i64::try_from(cursor)?),
                |r| r.get(0),
            )?;
            let expected: Value = serde_json::from_str(&raw)?;
            ensure!(&expected == item, "delta mismatch at revision {cursor}");
            Ok(cursor == to)
        },
    )
    .await
}

async fn resume(
    app: &mut App,
    run: &Paused,
    writer: &mut Listener,
    reviewer: &mut Listener,
) -> Result<()> {
    pinned(&run.id, &run.root)?;
    deltas(app, &run.id, 0, run.revision).await?;
    let request = json!({"projectId":PROJECT,"runId":run.id,"expectedRevision":run.revision});
    let result = app.call(WS_METHOD_EXECUTION_RUNS_RESUME, request).await?;
    ensure!(result["run"]["status"] == "running", "resume refused");
    node_request(app, &run.id, run.revision, writer, "FINAL writer")
        .await?
        .complete_write("last.txt")
        .await?;
    let review = node_request(app, &run.id, run.revision, reviewer, "FINAL reviewer").await?;
    check_node_review(review.packet()?, "last.txt")?;
    review.complete().await?;
    app.stream_until(
        WS_METHOD_EXECUTION_RUNS_EVENTS,
        json!({"projectId":PROJECT,"runId":run.id,"afterRevision":run.revision}),
        |event| {
            let status = &event["run"]["status"];
            ensure!(
                status == "running" || status == "completed",
                "resumed run failed"
            );
            Ok(status == "completed")
        },
    )
    .await?;
    let current = app
        .call(
            WS_METHOD_EXECUTION_RUNS_GET,
            json!({"projectId":PROJECT,"runId":run.id}),
        )
        .await?;
    let revision = current["run"]["revision"]
        .as_u64()
        .context("final revision")?;
    deltas(app, &run.id, run.revision, revision).await?;
    pinned(&run.id, &run.root)?;
    for id in ["T1", "FINAL"] {
        let node = &current["run"]["nodes"][id];
        ensure!(
            node["status"] == "passed" && node["attempt"] == 1,
            "node retried"
        );
        let count: i64 = db()?.query_row("SELECT count(*) FROM execution_run_revisions d, json_each(d.delta_json,'$.changedNodes') n
            WHERE d.run_id=?1 AND json_extract(n.value,'$.planThreadId')=?2 AND json_extract(n.value,'$.status')='passed'",[&run.id,id],|r|r.get(0))?;
        ensure!(count == 1, "duplicate completion for {id}");
    }
    let before = snapshot()?;
    let count = children()?;
    let mut parent = app.parent().await?;
    let result = parent
        .call("delegate_task", supplied_request(&run.request, &run.packet))
        .await?;
    ensure!(
        result["childThreadId"] == run.child && children()? == count && snapshot()? == before,
        "replay had side effects"
    );
    parent.finish(app).await?;
    Ok(())
}

fn crash_state() -> Result<(String, Option<String>)> {
    let conn = db()?;
    let mut stmt = conn.prepare("SELECT e.state,e.outcome FROM canicode_execution_evidence e JOIN canicode_invocations i USING(invocation_id)
        WHERE i.request_id='crash' AND i.scope_kind='thread' AND i.scope_id=?1")?;
    let mut rows = stmt.query([PARENT])?;
    let row = rows.next()?.context("lost in-flight attempt")?;
    let result = (row.get(0)?, row.get(1)?);
    ensure!(rows.next()?.is_none(), "crash retried");
    Ok(result)
}

async fn crash(mut app: App, reviewer: &mut Listener) -> Result<()> {
    let mut parent = app.parent().await?;
    let held = tokio::select! {
        request = reviewer.next() => request?,
        _ = parent.call("delegate_task",supplied_request("crash","Review crash boundary.")) => bail!("dispatch settled before inference"),
    };
    ensure!(
        held.packet()? == "Review crash boundary." && crash_state()? == ("starting".into(), None),
        "missed starting barrier"
    );
    app.child.start_kill()?;
    ensure!(
        timeout(LIMIT, app.child.wait()).await??.signal() == Some(9),
        "not a killed writer"
    );
    drop(held);
    drop(parent);
    drop(app);
    let before = snapshot()?;
    let launches = reviewer.launches();
    let count = children()?;
    node().await?.stop().await?;
    ensure!(
        snapshot()? == before && crash_state()? == ("starting".into(), None),
        "Node claimed interrupted attempt"
    );
    App::start(RUST).await?.stop().await?;
    let (state, outcome) = crash_state()?;
    ensure!(
        state == "terminal" && outcome.as_deref() == Some("startup_failed"),
        "unreconciled starting attempt"
    );
    ensure!(children()? == count, "crash created duplicate child");
    reviewer.quiet(launches).await
}

const INITIAL_PACKET: &str = "Inspect only this packet.";

async fn future(run: &Paused, initial: &str, reviewer: &mut Listener) -> Result<()> {
    // Keep the outer evidence version readable. Changing both fields on one
    // row would let rejection of one mask unsafe acceptance of the other.
    {
        let mut conn = Connection::open(DB)?;
        let tx = conn.transaction()?;
        let binding = tx.execute(
            "UPDATE canicode_execution_evidence
            SET binding_json=json_set(binding_json,'$.version',2,'$.profile','supplied_only.v2')
            WHERE child_thread_id=?1 AND outcome='verified_complete'",
            [&run.child],
        )?;
        let outcome = tx.execute(
            "UPDATE canicode_execution_evidence SET outcome='future_outcome'
            WHERE child_thread_id=?1 AND outcome='verified_complete'",
            [initial],
        )?;
        ensure!(
            binding == 1 && outcome == 1,
            "future probes must change distinct verified attempts"
        );
        tx.commit()?;
    }
    let before = snapshot()?;
    let launches = reviewer.launches();
    let mut bridge = node().await?;
    bridge.read_thread(PARENT).await?;
    bridge.stop().await?;
    ensure!(before == snapshot()?, "Node altered future evidence");
    let mut app = App::start(RUST).await?;
    let count = children()?;
    let mut parent = app.parent().await?;
    for (id, packet) in [
        (run.request.as_str(), run.packet.as_str()),
        ("initial-review", INITIAL_PACKET),
    ] {
        let replay = parent
            .call("delegate_task", supplied_request(id, packet))
            .await?;
        ensure!(
            replay["isError"] == true && replay["childThreadId"].is_null(),
            "future evidence eligible"
        );
    }
    parent.finish(&app).await?;
    app.stop().await?;
    ensure!(
        children()? == count && snapshot()? == before,
        "future attempt re-executed"
    );
    reviewer.quiet(launches).await?;

    // Recovery only reads active projections. Interrupt a real parent turn
    // after dispatch so a malformed legacy row must be decoded at startup.
    let mut legacy = node().await?;
    let held = legacy.parent().await?;
    legacy.child.start_kill()?;
    ensure!(
        timeout(LIMIT, legacy.child.wait()).await??.signal() == Some(9),
        "legacy turn not interrupted"
    );
    drop(held);
    drop(legacy);
    ensure!(before == snapshot()?, "legacy turn touched P5");
    let changed = Connection::open(DB)?.execute(
        "UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id=?1",
        [PARENT],
    )?;
    ensure!(changed == 1, "missing legacy projection");
    let out = timeout(
        LIMIT,
        command(NODE)?
            .args([
                "serve",
                "--host",
                "127.0.0.1",
                "--port",
                "3794",
                "--base-dir",
                "/home/tester/base",
                "--no-browser",
            ])
            .output(),
    )
    .await??;
    let err = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    ensure!(
        !out.status.success()
            && err.contains("ProviderRuntimeRecoveryError")
            && err.contains("read-projections")
            && err.contains(PARENT),
        "bad legacy projection not rejected by recovery"
    );
    ensure!(before == snapshot()?, "failed recovery altered P5");
    Ok(())
}

async fn qualify(history: History) -> Result<()> {
    let markers = seed()?;
    history.install()?;
    let mut reviewer = Listener::bind(REVIEWER, PROFILE, &markers)?;
    let mut writer = Listener::bind(WRITER, "scoped", &[])?;
    let mut google = Listener::bind("worker-google.sock", "checkout_read_only", &[])?;
    let mut initial = node().await?;
    initial.create(PROJECT, &WORKSPACE, PARENT).await?;
    let seq = initial.message("initial", &markers[0]).await?;
    set_draft(&mut initial, "node", 1000).await?;
    initial.stop().await?;
    history.converged()?;
    receipt(seq)?;
    let initial_file = fs::metadata(DB)?;
    let mut app = App::start(RUST).await?;
    ensure!(ServerOwnershipLock::is_held(STATE), "writer not held");
    let opened = fs::metadata(DB)?;
    ensure!(
        (opened.dev(), opened.ino()) == (initial_file.dev(), initial_file.ino()),
        "Rust replaced the Node database"
    );
    app.read_message(&markers[0]).await?;
    read_draft(&app, "node").await?;
    receipt(seq)?;
    let mut parent = app.parent().await?;
    let initial_child =
        review(&mut parent, &mut reviewer, "initial-review", INITIAL_PACKET).await?;
    denied(&mut parent).await?;
    parent.finish(&app).await?;
    let run = start_plan(&mut app, &mut writer, &mut reviewer).await?;
    let rust_text = format!("rust{}", Uuid::new_v4().simple());
    app.message("rust", &rust_text).await?;
    set_draft(&mut app, "rust", 2000).await?;
    let before = snapshot()?;
    app.stop().await?;
    ensure!(snapshot()? == before, "shutdown changed paused run");
    reviewer.quiet(3).await?;
    writer.quiet(1).await?;
    let edit = bridge(&run, &rust_text, seq, &before).await?;
    reviewer.quiet(3).await?;
    writer.quiet(1).await?;
    let tip = advance(Some(&run.root))?;
    ensure!(tip != run.root, "branch failed to advance");
    let mut app = App::start(RUST).await?;
    ensure!(snapshot()? == before, "paused run mutated on Rust reopen");
    receipt(seq)?;
    app.read_message(&edit).await?;
    read_draft(&app, "rollback").await?;
    resume(&mut app, &run, &mut writer, &mut reviewer).await?;
    ensure!(
        git(&["rev-parse", "refs/heads/main"])? == tip,
        "resumption rewound user branch"
    );
    reviewer.quiet(4).await?;
    writer.quiet(2).await?;
    crash(app, &mut reviewer).await?;
    future(&run, &initial_child, &mut reviewer).await?;
    writer.quiet(2).await?;
    google.quiet(0).await
}

macro_rules! histories {
    ($($name:ident => $history:ident),+) => {$(
        #[test]
        fn $name() -> Result<()> {
            isolated(stringify!($name),&[NODE,RUST],qualify(History::$history))
        }
    )+};
}

histories!(fresh => Fresh, operator_138 => Operator138, composer_138 => Composer138,
    missing_139_and_140_at_141 => Gap139And140, missing_140_at_141 => Gap140);
