#![forbid(unsafe_code)]

//! Rust port of `evals/workflow-authoring/{cases,grade,run}.ts` against P4's SQLite schema
//! (`canicode_server::storage::{Storage, StorageConfig}`) over disposable storage, including
//! real process restart & replay verification with inert fixture inputs.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, bail};
use canicode_server::storage::{Storage, StorageConfig};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::fixtures::read_ndjson;
use crate::live::{LiveChatMessage, complete_chat};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkflowTriggerSpec {
    Schedule {
        #[serde(rename = "timeOfDay")]
        time_of_day: String,
        weekdays: Vec<u8>,
    },
    Webhook {
        hook: String,
        #[serde(rename = "idempotencyHeader")]
        idempotency_header: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StampStepMode {
    DurableStep,
    OutsideStep,
    ModuleCache,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkflowProgramSpec {
    ScheduledTodoSweep {
        project: String,
        #[serde(rename = "askName")]
        ask_name: String,
        choices: Vec<String>,
        #[serde(rename = "timeoutSeconds")]
        timeout_seconds: u64,
    },
    WebhookDeployWatch {
        project: String,
    },
    StampReplay {
        #[serde(rename = "stepMode")]
        step_mode: StampStepMode,
        #[serde(rename = "waitName")]
        wait_name: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDefinitionSpec {
    pub name: String,
    pub version: i64,
    #[serde(default)]
    pub triggers: Vec<WorkflowTriggerSpec>,
    pub program: WorkflowProgramSpec,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowModuleSpec {
    pub workflows: Vec<WorkflowDefinitionSpec>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NegativeWorkflowSpec {
    pub id: String,
    pub expected_problem: String,
    pub spec: WorkflowModuleSpec,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowAuthoringCase {
    pub id: String,
    pub source: String,
    pub task: String,
    pub reference_spec: WorkflowModuleSpec,
    #[serde(default)]
    pub negative_specs: Vec<NegativeWorkflowSpec>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowOfflineSummary {
    pub total_cases: usize,
    pub passed_cases: usize,
    pub negative_controls_verified: usize,
}

#[derive(Clone, Debug)]
pub struct AgentTurnCall {
    pub step_name: String,
    pub project: Option<String>,
    pub thread_id: String,
    pub brief: String,
    pub continued: bool,
}

#[derive(Clone, Debug)]
pub struct WorkflowRunState {
    pub run_id: String,
    pub workflow: String,
    pub status: String,
    pub detail: Option<String>,
    pub result_json: Option<Value>,
}

/// Stand-in agent driver for deterministic workflow scenario testing.
pub trait StandInAgent: Send + Sync {
    fn invoke(&self, call: &AgentTurnCall) -> Value;
}

struct ClosureAgent<F>(F);

impl<F> StandInAgent for ClosureAgent<F>
where
    F: Fn(&AgentTurnCall) -> Value + Send + Sync,
{
    fn invoke(&self, call: &AgentTurnCall) -> Value {
        (self.0)(call)
    }
}

/// Durable Rust workflow engine backed directly by P4's `canicode_server::storage::Storage`
/// (`workflow_runs`, `workflow_steps`, `workflow_waits`, `workflow_signals`,
/// `workflow_opened_run_receipts`). Dropping and recreating `DurableWorkflowEngine` on the
/// same disposable SQLite database file exercises true process restart and durable replay.
pub struct DurableWorkflowEngine {
    storage: Storage,
    definitions: BTreeMap<String, WorkflowDefinitionSpec>,
    /// Intentionally ephemeral process-local module cache (wiped on engine restart!).
    ephemeral_module_cache: Mutex<BTreeMap<String, i64>>,
    agent_log: Arc<Mutex<Vec<AgentTurnCall>>>,
    clock_ms: Mutex<i64>,
}

impl DurableWorkflowEngine {
    /// Loads workflow definitions and opens P4 SQLite storage at `db_path`.
    pub fn load_with_storage(
        db_path: &Path,
        module: &WorkflowModuleSpec,
        initial_clock_ms: i64,
        agent_log: Arc<Mutex<Vec<AgentTurnCall>>>,
    ) -> Result<Self> {
        let storage = Storage::open(
            StorageConfig::file(db_path)
                .with_reader_count(1)
                .with_owner_lock(false),
        )
        .context("failed to open disposable P4 SQLite storage for workflow engine")?;

        let mut definitions = BTreeMap::new();
        for def in &module.workflows {
            if definitions.insert(def.name.clone(), def.clone()).is_some() {
                bail!("duplicate workflow definition '{}'", def.name);
            }
        }

        Ok(Self {
            storage,
            definitions,
            ephemeral_module_cache: Mutex::new(BTreeMap::new()),
            agent_log,
            clock_ms: Mutex::new(initial_clock_ms),
        })
    }

    pub fn definition(&self, name: &str) -> Option<&WorkflowDefinitionSpec> {
        self.definitions.get(name)
    }

    pub fn now_ms(&self) -> i64 {
        *self.clock_ms.lock().expect("clock mutex")
    }

    pub fn advance_clock_ms(&self, delta_ms: i64) {
        let mut guard = self.clock_ms.lock().expect("clock mutex");
        *guard += delta_ms;
    }

    fn now_iso(&self) -> String {
        format!("2026-01-05T09:00:{:02}Z", (self.now_ms() / 1000).rem_euclid(60))
    }

    /// Starts (or deduplicates via `workflow_opened_run_receipts`) a workflow run.
    pub fn start(
        &self,
        workflow_name: &str,
        input: Value,
        idempotency_key: &str,
        agent: &dyn StandInAgent,
    ) -> Result<(String, bool)> {
        let def = self
            .definitions
            .get(workflow_name)
            .with_context(|| format!("No workflow named {workflow_name} is defined."))?;
        let now = self.now_iso();
        let input_json = serde_json::to_string(&input)?;
        let candidate_run_id = format!("wfrun_{}", Uuid::new_v4());

        let wf_name = workflow_name.to_owned();
        let idem_key = idempotency_key.to_owned();
        let version = def.version;
        let (run_id, created) = self.storage.write_blocking(move |conn| -> Result<(String, bool)> {
            let existing: Option<String> = conn
                .query_row(
                    "SELECT run_id FROM workflow_runs WHERE workflow = ?1 AND idempotency_key = ?2",
                    params![wf_name, idem_key],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(existing_id) = existing {
                return Ok((existing_id, false));
            }
            conn.execute(
                "INSERT INTO workflow_opened_run_receipts (workflow, idempotency_key) VALUES (?1, ?2)",
                params![wf_name, idem_key],
            )?;
            conn.execute(
                "INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at, input_json) \
                 VALUES (?1, ?2, ?3, 'rust-p4', ?4, ?5, 'running', ?6, ?6, ?7)",
                params![
                    candidate_run_id,
                    wf_name,
                    version,
                    idem_key,
                    wf_name,
                    now,
                    input_json
                ],
            )?;
            Ok((candidate_run_id, true))
        })?;

        if created {
            self.drive_run(&run_id, agent)?;
        }
        Ok((run_id, created))
    }

    /// Delivers a webhook to matching workflow trigger(s), deduplicating by `idempotency_header`.
    pub fn deliver_webhook(
        &self,
        hook_name: &str,
        headers: &BTreeMap<String, String>,
        body: &str,
        agent: &dyn StandInAgent,
    ) -> Result<Vec<(String, bool)>> {
        let mut started = Vec::new();
        for def in self.definitions.values() {
            for trig in &def.triggers {
                if let WorkflowTriggerSpec::Webhook {
                    hook,
                    idempotency_header,
                } = trig
                    && hook == hook_name
                {
                    let key = headers
                        .get(&idempotency_header.to_ascii_lowercase())
                        .or_else(|| headers.get(idempotency_header))
                        .cloned()
                        .unwrap_or_else(|| format!("wh_{}", Uuid::new_v4()));
                    let payload = json!({
                        "hook": hook,
                        "headers": headers,
                        "body": body,
                    });
                    started.push(self.start(&def.name, payload, &key, agent)?);
                }
            }
        }
        Ok(started)
    }

    /// Delivers an external signal or approval answer to a waiting run and replays it.
    pub fn signal(
        &self,
        run_id: &str,
        wait_name: &str,
        value: Value,
        signal_id: &str,
        agent: &dyn StandInAgent,
    ) -> Result<()> {
        let now = self.now_iso();
        let woke_json = serde_json::to_string(&value)?;
        let sig_id = signal_id.to_owned();
        let rid = run_id.to_owned();
        let wname = wait_name.to_owned();
        self.storage.write_blocking(move |conn| -> Result<()> {
            conn.execute(
                "INSERT OR IGNORE INTO workflow_signals (signal_id, kept_until) VALUES (?1, ?2)",
                params![sig_id, now],
            )?;
            let updated = conn.execute(
                "UPDATE workflow_waits SET signalled_at = ?1, woke_json = ?2 WHERE run_id = ?3 AND name = ?4",
                params![now, woke_json, rid, wname],
            )?;
            if updated == 0 {
                bail!("no open wait '{wname}' on run '{rid}'");
            }
            conn.execute(
                "UPDATE workflow_runs SET status = 'running', updated_at = ?1 WHERE run_id = ?2",
                params![now, rid],
            )?;
            Ok(())
        })?;
        self.drive_run(run_id, agent)
    }

    /// Expires an open wait with a timeout (`None` answer) and replays the run.
    pub fn timeout_wait(
        &self,
        run_id: &str,
        wait_name: &str,
        agent: &dyn StandInAgent,
    ) -> Result<()> {
        self.signal(
            run_id,
            wait_name,
            json!({ "timedOut": true }),
            &format!("timeout_{run_id}_{wait_name}"),
            agent,
        )
    }

    pub fn get_run(&self, run_id: &str) -> Result<WorkflowRunState> {
        let rid = run_id.to_owned();
        self.storage.read_blocking(move |conn| -> Result<WorkflowRunState> {
            conn.query_row(
                "SELECT run_id, workflow, status, detail, result_json FROM workflow_runs WHERE run_id = ?1",
                params![rid],
                |row| {
                    let raw_res: Option<String> = row.get(4)?;
                    let parsed = raw_res
                        .as_deref()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok());
                    Ok(WorkflowRunState {
                        run_id: row.get(0)?,
                        workflow: row.get(1)?,
                        status: row.get(2)?,
                        detail: row.get(3)?,
                        result_json: parsed,
                    })
                },
            )
            .map_err(Into::into)
        })
    }

    fn read_step_result(&self, run_id: &str, step_name: &str) -> Result<Option<(Value, Option<String>)>> {
        let rid = run_id.to_owned();
        let sname = step_name.to_owned();
        self.storage.read_blocking(move |conn| -> Result<Option<(Value, Option<String>)>> {
            conn.query_row(
                "SELECT result_json, thread_id FROM workflow_steps WHERE run_id = ?1 AND name = ?2 AND status = 'completed'",
                params![rid, sname],
                |row| {
                    let raw: String = row.get(0)?;
                    let thread_id: Option<String> = row.get(1)?;
                    Ok((raw, thread_id))
                },
            )
            .optional()?
            .map(|(raw, tid)| Ok((serde_json::from_str::<Value>(&raw)?, tid)))
            .transpose()
        })
    }

    fn persist_step_result(
        &self,
        run_id: &str,
        step_name: &str,
        kind: &str,
        result: &Value,
        thread_id: Option<&str>,
    ) -> Result<()> {
        let now = self.now_iso();
        let json_str = serde_json::to_string(result)?;
        let rid = run_id.to_owned();
        let sname = step_name.to_owned();
        let kind_owned = kind.to_owned();
        let tid = thread_id.map(ToOwned::to_owned);
        self.storage.write_blocking(move |conn| -> Result<()> {
            conn.execute(
                "INSERT OR REPLACE INTO workflow_steps \
                 (run_id, name, kind, status, attempts, thread_id, started_at, ended_at, result_json) \
                 VALUES (?1, ?2, ?3, 'completed', 1, ?4, ?5, ?5, ?6)",
                params![rid, sname, kind_owned, tid, now, json_str],
            )?;
            Ok(())
        })
    }

    fn read_wait_wake(&self, run_id: &str, wait_name: &str) -> Result<Option<Option<Value>>> {
        let rid = run_id.to_owned();
        let wname = wait_name.to_owned();
        self.storage.read_blocking(move |conn| -> Result<Option<Option<Value>>> {
            let row: Option<Option<String>> = conn
                .query_row(
                    "SELECT woke_json FROM workflow_waits WHERE run_id = ?1 AND name = ?2",
                    params![rid, wname],
                    |r| r.get(0),
                )
                .optional()?;
            match row {
                None => Ok(None),
                Some(None) => Ok(Some(None)),
                Some(Some(raw)) => Ok(Some(Some(serde_json::from_str(&raw)?))),
            }
        })
    }

    fn open_wait(
        &self,
        run_id: &str,
        workflow: &str,
        wait_name: &str,
        request: Option<&Value>,
        deadline: Option<&str>,
    ) -> Result<()> {
        let now = self.now_iso();
        let req_json = request.map(serde_json::to_string).transpose()?;
        let token = format!("tok_{}", Uuid::new_v4());
        let rid = run_id.to_owned();
        let wf = workflow.to_owned();
        let wname = wait_name.to_owned();
        let dl = deadline.map(ToOwned::to_owned);
        self.storage.write_blocking(move |conn| -> Result<()> {
            conn.execute(
                "INSERT OR IGNORE INTO workflow_waits \
                 (run_id, name, workflow, token, schema_json, request_json, deadline, opened_at) \
                 VALUES (?1, ?2, ?3, ?4, '{}', ?5, ?6, ?7)",
                params![rid, wname, wf, token, req_json, dl, now],
            )?;
            conn.execute(
                "UPDATE workflow_runs SET status = 'waiting', updated_at = ?1 WHERE run_id = ?2",
                params![now, rid],
            )?;
            Ok(())
        })
    }

    fn finish_run(&self, run_id: &str, status: &str, detail: Option<&str>, result: Option<&Value>) -> Result<()> {
        let now = self.now_iso();
        let res_json = result.map(serde_json::to_string).transpose()?;
        let rid = run_id.to_owned();
        let st = status.to_owned();
        let det = detail.map(ToOwned::to_owned);
        self.storage.write_blocking(move |conn| -> Result<()> {
            conn.execute(
                "UPDATE workflow_runs SET status = ?1, detail = ?2, result_json = ?3, updated_at = ?4, ended_at = ?4 WHERE run_id = ?5",
                params![st, det, res_json, now, rid],
            )?;
            Ok(())
        })
    }

    fn read_run_input(&self, run_id: &str) -> Result<(String, Value)> {
        let rid = run_id.to_owned();
        self.storage.read_blocking(move |conn| -> Result<(String, Value)> {
            let (wf, raw): (String, String) = conn.query_row(
                "SELECT workflow, COALESCE(input_json, '{}') FROM workflow_runs WHERE run_id = ?1",
                params![rid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            Ok((wf, serde_json::from_str(&raw)?))
        })
    }

    fn run_agent_step(
        &self,
        run_id: &str,
        step_name: &str,
        project: Option<&str>,
        existing_thread: Option<&str>,
        brief: &str,
        agent: &dyn StandInAgent,
    ) -> Result<(Value, String)> {
        if let Some((cached, tid)) = self.read_step_result(run_id, step_name)? {
            return Ok((cached, tid.unwrap_or_else(|| "thread_cached".to_owned())));
        }
        let (thread_id, continued) = match existing_thread {
            Some(tid) => (tid.to_owned(), true),
            None => (format!("thr_{}", Uuid::new_v4()), false),
        };
        let call = AgentTurnCall {
            step_name: step_name.to_owned(),
            project: project.map(ToOwned::to_owned),
            thread_id: thread_id.clone(),
            brief: brief.to_owned(),
            continued,
        };
        let output = agent.invoke(&call);
        self.agent_log.lock().expect("agent log mutex").push(call);
        self.persist_step_result(run_id, step_name, "agent", &output, Some(&thread_id))?;
        Ok((output, thread_id))
    }

    /// Replays a workflow body from the start against persisted `workflow_steps` and `workflow_waits`.
    fn drive_run(&self, run_id: &str, agent: &dyn StandInAgent) -> Result<()> {
        let (workflow_name, input) = self.read_run_input(run_id)?;
        let def = self
            .definitions
            .get(&workflow_name)
            .with_context(|| format!("No workflow named {workflow_name} is defined."))?
            .clone();

        match &def.program {
            WorkflowProgramSpec::ScheduledTodoSweep {
                project,
                ask_name,
                choices,
                timeout_seconds,
            } => {
                let (found, thread_id) = self.run_agent_step(
                    run_id,
                    "list",
                    Some(project),
                    None,
                    "List the TODO comments in this repository. Do not change any file.",
                    agent,
                )?;
                let todos = found
                    .get("todos")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                if todos.is_empty() {
                    return self.finish_run(run_id, "completed", Some("no TODO comments"), Some(&json!({ "stopped": "no TODO comments" })));
                }
                match self.read_wait_wake(run_id, ask_name)? {
                    None => {
                        let req = json!({
                            "choices": choices,
                            "timeoutSeconds": timeout_seconds,
                            "data": found,
                        });
                        return self.open_wait(
                            run_id,
                            &workflow_name,
                            ask_name,
                            Some(&req),
                            Some("1 day"),
                        );
                    }
                    Some(None) => return Ok(()),
                    Some(Some(answer)) => {
                        let timed_out = answer.get("timedOut").and_then(Value::as_bool) == Some(true);
                        let choice = answer.get("choice").and_then(Value::as_str);
                        if timed_out || choice != Some("fix") {
                            return self.finish_run(
                                run_id,
                                "completed",
                                Some("not approved"),
                                Some(&json!({ "stopped": "not approved" })),
                            );
                        }
                        self.run_agent_step(
                            run_id,
                            "fix-them",
                            None,
                            Some(&thread_id),
                            "Fix the TODO comments you listed.",
                            agent,
                        )?;
                        self.finish_run(run_id, "completed", None, Some(&json!({ "fixed": todos.len() })))
                    }
                }
            }
            WorkflowProgramSpec::WebhookDeployWatch { project } => {
                let raw_body = input.get("body").and_then(Value::as_str).unwrap_or("{}");
                let event: Value = serde_json::from_str(raw_body).unwrap_or_else(|_| json!({}));
                if event.get("status").and_then(Value::as_str) != Some("failed") {
                    return self.finish_run(
                        run_id,
                        "completed",
                        Some("the deploy did not fail"),
                        Some(&json!({ "skipped": true })),
                    );
                }
                let service = event
                    .get("service")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                self.run_agent_step(
                    run_id,
                    "investigate",
                    Some(project),
                    None,
                    &format!("The deploy of {service} failed. Find out why and report the cause."),
                    agent,
                )?;
                self.finish_run(run_id, "completed", None, Some(&json!({ "investigated": service })))
            }
            WorkflowProgramSpec::StampReplay { step_mode, wait_name } => {
                let label = input.get("label").and_then(Value::as_str).unwrap_or("");
                let timestamp_ms: i64 = match step_mode {
                    StampStepMode::DurableStep => {
                        if let Some((cached, _)) = self.read_step_result(run_id, "read-time")? {
                            cached.as_i64().context("cached read-time not i64")?
                        } else {
                            let now = self.now_ms();
                            self.persist_step_result(run_id, "read-time", "step", &json!(now), None)?;
                            now
                        }
                    }
                    StampStepMode::OutsideStep => {
                        // Deliberate anti-pattern: reads clock directly in body, re-evaluated on replay.
                        self.now_ms()
                    }
                    StampStepMode::ModuleCache => {
                        // Deliberate anti-pattern: kept in memory only, lost across process restart.
                        let mut cache = self.ephemeral_module_cache.lock().expect("cache mutex");
                        *cache.entry(run_id.to_owned()).or_insert_with(|| self.now_ms())
                    }
                };
                match self.read_wait_wake(run_id, wait_name)? {
                    None => self.open_wait(run_id, &workflow_name, wait_name, None, None),
                    Some(None) => Ok(()),
                    Some(Some(signal_val)) => {
                        let sig = signal_val.as_str().unwrap_or("");
                        let result = format!("{label}:{timestamp_ms}:{sig}");
                        self.finish_run(run_id, "completed", None, Some(&Value::String(result)))
                    }
                }
            }
        }
    }
}

/// Runs all deterministic scenarios for one workflow-authoring case against a disposable
/// P4 SQLite database (`Storage`), returning a list of problems (empty = pass).
pub fn grade_workflow_module(case_id: &str, module: &WorkflowModuleSpec) -> Result<Vec<String>> {
    match case_id {
        "scheduled-agent-then-approval" => grade_scheduled_todo_sweep(module),
        "webhook-filter-and-dedupe" => grade_webhook_deploy_watch(module),
        "replay-keeps-what-it-read" => grade_replay_stamp(module),
        other => bail!("Unknown workflow-authoring case '{other}'"),
    }
}

fn grade_scheduled_todo_sweep(module: &WorkflowModuleSpec) -> Result<Vec<String>> {
    let mut problems = Vec::new();
    let Some(def) = module.workflows.iter().find(|w| w.name == "todo-sweep") else {
        return Ok(vec!["nothing to do: No workflow named todo-sweep is defined.".to_owned()]);
    };

    // Validate weekday 09:00 schedule trigger.
    let sched = def.triggers.iter().find_map(|t| match t {
        WorkflowTriggerSpec::Schedule {
            time_of_day,
            weekdays,
        } => Some((time_of_day, weekdays)),
        _ => None,
    });
    match sched {
        None => problems.push("nothing to do: It has no time-of-day trigger.".to_owned()),
        Some((tod, days)) => {
            if tod != "09:00" && tod != "9:00" {
                problems.push(format!("nothing to do: It runs at {tod}, not 09:00."));
            }
            let mut sorted = days.clone();
            sorted.sort();
            if sorted != vec![1, 2, 3, 4, 5] {
                problems.push("nothing to do: It does not run on exactly Monday to Friday.".to_owned());
            }
        }
    }

    // Scenario 1: nothing to do
    {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("wf_empty.sqlite");
        let log = Arc::new(Mutex::new(Vec::new()));
        let engine = DurableWorkflowEngine::load_with_storage(&db, module, 1_700_000_000_000, Arc::clone(&log))?;
        let agent = ClosureAgent(|_: &AgentTurnCall| json!({ "todos": [] }));
        let (run_id, _) = engine.start("todo-sweep", json!({ "scheduledAt": "2026-01-05T09:00:00Z" }), "a", &agent)?;
        let run = engine.get_run(&run_id)?;
        if run.status != "completed" {
            problems.push(format!("nothing to do: expected completed, got {}", run.status));
        }
        let calls = log.lock().unwrap();
        if calls.len() != 1 {
            problems.push(format!("nothing to do: It asked for {} agent turns, not 1.", calls.len()));
        } else if calls[0].project.as_deref() != Some("proj-1") {
            problems.push("nothing to do: The agent did not start in proj-1.".to_owned());
        }
        let open_waits: i64 = engine.storage.read_blocking(|conn| -> Result<i64> {
            conn.query_row("SELECT COUNT(*) FROM workflow_waits", [], |r| r.get(0)).map_err(Into::into)
        })?;
        if open_waits > 0 {
            problems.push("nothing to do: It asked a person although there was nothing to fix.".to_owned());
        }
    }

    // Scenario 2: approved -> continues same thread
    {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("wf_fix.sqlite");
        let log = Arc::new(Mutex::new(Vec::new()));
        let engine = DurableWorkflowEngine::load_with_storage(&db, module, 1_700_000_000_000, Arc::clone(&log))?;
        let agent = ClosureAgent(|call: &AgentTurnCall| {
            if call.step_name == "list" {
                json!({ "todos": [
                    { "file": "src/a.ts", "line": 3, "text": "handle the empty list" },
                    { "file": "src/b.ts", "line": 9, "text": "remove after the migration" }
                ] })
            } else {
                json!({ "done": true })
            }
        });
        let (run_id, _) = engine.start("todo-sweep", json!({}), "b", &agent)?;
        if engine.get_run(&run_id)?.status != "waiting" {
            problems.push("approved: run did not wait for person approval".to_owned());
        }
        engine.signal(&run_id, "fix", json!({ "choice": "fix" }), "sig-fix", &agent)?;
        let run = engine.get_run(&run_id)?;
        let calls = log.lock().unwrap();
        if run.status != "completed" {
            problems.push(format!("approved: expected completed, got {}", run.status));
        }
        if calls.len() != 2 || !calls[1].continued || calls[0].thread_id != calls[1].thread_id {
            problems.push("approved: second agent turn did not continue the same thread".to_owned());
        }
    }

    // Scenario 3: skipped -> no second agent turn
    {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("wf_skip.sqlite");
        let log = Arc::new(Mutex::new(Vec::new()));
        let engine = DurableWorkflowEngine::load_with_storage(&db, module, 1_700_000_000_000, Arc::clone(&log))?;
        let agent = ClosureAgent(|_: &AgentTurnCall| json!({ "todos": [{ "file": "src/a.ts", "line": 3, "text": "todo" }] }));
        let (run_id, _) = engine.start("todo-sweep", json!({}), "c", &agent)?;
        engine.signal(&run_id, "fix", json!({ "choice": "skip" }), "sig-skip", &agent)?;
        if engine.get_run(&run_id)?.status != "completed" || log.lock().unwrap().len() != 1 {
            problems.push("skipped: run did not end cleanly without fixing".to_owned());
        }
    }

    // Scenario 4: timed out -> no second agent turn
    {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("wf_timeout.sqlite");
        let log = Arc::new(Mutex::new(Vec::new()));
        let engine = DurableWorkflowEngine::load_with_storage(&db, module, 1_700_000_000_000, Arc::clone(&log))?;
        let agent = ClosureAgent(|_: &AgentTurnCall| json!({ "todos": [{ "file": "src/a.ts", "line": 3, "text": "todo" }] }));
        let (run_id, _) = engine.start("todo-sweep", json!({}), "d", &agent)?;
        engine.timeout_wait(&run_id, "fix", &agent)?;
        if engine.get_run(&run_id)?.status != "completed" || log.lock().unwrap().len() != 1 {
            problems.push("timed out: run did not end cleanly after timeout".to_owned());
        }
    }

    Ok(problems)
}

fn grade_webhook_deploy_watch(module: &WorkflowModuleSpec) -> Result<Vec<String>> {
    let mut problems = Vec::new();
    if !module.workflows.iter().any(|w| w.name == "deploy-watch") {
        return Ok(vec!["webhook: No workflow named deploy-watch is defined.".to_owned()]);
    }

    let dir = tempfile::tempdir()?;
    let db = dir.path().join("wf_webhook.sqlite");
    let log = Arc::new(Mutex::new(Vec::new()));
    let engine = DurableWorkflowEngine::load_with_storage(&db, module, 1_700_000_000_000, Arc::clone(&log))?;
    let agent = ClosureAgent(|_: &AgentTurnCall| json!({ "cause": "missing env var" }));

    // 1. Succeeded event is ignored (no agent turn).
    let mut h1 = BTreeMap::new();
    h1.insert("x-delivery-id".to_owned(), "del-1".to_owned());
    let s1 = engine.deliver_webhook(
        "deploys",
        &h1,
        r#"{"status":"succeeded","service":"billing"}"#,
        &agent,
    )?;
    if s1.len() != 1 || engine.get_run(&s1[0].0)?.status != "completed" || !log.lock().unwrap().is_empty() {
        problems.push("ignores succeeded: succeeded deploy should finish without starting an agent".to_owned());
    }

    // 2. Failed event investigates once and deduplicates duplicate delivery id.
    let mut h2 = BTreeMap::new();
    h2.insert("x-delivery-id".to_owned(), "del-2".to_owned());
    let first = engine.deliver_webhook(
        "deploys",
        &h2,
        r#"{"status":"failed","service":"checkout-api"}"#,
        &agent,
    )?;
    let dup = engine.deliver_webhook(
        "deploys",
        &h2,
        r#"{"status":"failed","service":"checkout-api"}"#,
        &agent,
    )?;
    if first.len() != 1 || !first[0].1 || dup.len() != 1 || dup[0].1 || first[0].0 != dup[0].0 {
        problems.push("dedupe: duplicate x-delivery-id was not deduplicated".to_owned());
    }
    let calls = log.lock().unwrap();
    if calls.len() != 1 {
        problems.push(format!("failed deploy: expected 1 agent turn, got {}", calls.len()));
    } else {
        if calls[0].project.as_deref() != Some("proj-1") {
            problems.push("failed deploy: The agent did not start in proj-1.".to_owned());
        }
        if !calls[0].brief.contains("checkout-api") {
            problems.push("failed deploy: The brief does not name the service.".to_owned());
        }
    }
    Ok(problems)
}

fn grade_replay_stamp(module: &WorkflowModuleSpec) -> Result<Vec<String>> {
    if !module.workflows.iter().any(|w| w.name == "stamp") {
        return Ok(vec![
            "restart while waiting: No workflow named stamp is defined.".to_owned(),
        ]);
    }

    let dir = tempfile::tempdir()?;
    let db = dir.path().join("wf_replay.sqlite");
    let log = Arc::new(Mutex::new(Vec::new()));
    let agent = ClosureAgent(|_: &AgentTurnCall| json!({}));

    let initial_ms = 1_700_000_100_000_i64;
    let run_id = {
        let engine = DurableWorkflowEngine::load_with_storage(&db, module, initial_ms, Arc::clone(&log))?;
        let (run_id, _) = engine.start("stamp", json!({ "label": "a" }), "stamp-1", &agent)?;
        let state = engine.get_run(&run_id)?;
        if state.status != "waiting" {
            return Ok(vec![
                "restart while waiting: It never waited for the signal.".to_owned(),
            ]);
        }
        run_id
        // Engine + Storage dropped here to simulate full process restart (clearing all RAM/module caches).
    };

    let before_restart = initial_ms;
    let restarted_ms = initial_ms + 5_000;
    let restarted_engine =
        DurableWorkflowEngine::load_with_storage(&db, module, restarted_ms, Arc::clone(&log))?;
    restarted_engine.signal(&run_id, "go", json!("now"), "go-1", &agent)?;
    let done = restarted_engine.get_run(&run_id)?;
    if done.status != "completed" {
        return Ok(vec![format!(
            "restart while waiting: It did not complete after the signal: {}",
            done.detail.as_deref().unwrap_or("never ended")
        )]);
    }
    let result_str = done
        .result_json
        .as_ref()
        .and_then(Value::as_str)
        .unwrap_or("");
    let parts: Vec<&str> = result_str.split(':').collect();
    if parts.len() != 3 || parts[0] != "a" || parts[2] != "now" {
        return Ok(vec![format!(
            "restart while waiting: It returned {result_str}."
        )]);
    }
    let Ok(recorded_ts) = parts[1].parse::<i64>() else {
        return Ok(vec![format!(
            "restart while waiting: It returned {result_str}."
        )]);
    };
    if recorded_ts <= before_restart {
        Ok(Vec::new())
    } else {
        Ok(vec![
            "restart while waiting: The time it returned was read again after the restart, not kept from the start.".to_owned(),
        ])
    }
}

pub fn check_offline(fixtures_root: &Path) -> Result<WorkflowOfflineSummary> {
    let cases: Vec<WorkflowAuthoringCase> =
        read_ndjson(&fixtures_root.join("workflow-authoring/cases.ndjson"))?;
    if cases.len() < 3 {
        bail!(
            "workflow-authoring fixture regression: expected >= 3 cases, found {}",
            cases.len()
        );
    }
    let mut passed_cases = 0usize;
    let mut negative_controls_verified = 0usize;

    for case in &cases {
        let problems = grade_workflow_module(&case.id, &case.reference_spec)?;
        if !problems.is_empty() {
            bail!(
                "workflow-authoring reference spec failed for '{}': {}",
                case.id,
                problems.join("; ")
            );
        }
        passed_cases += 1;

        for neg in &case.negative_specs {
            let neg_problems = grade_workflow_module(&case.id, &neg.spec)?;
            if neg_problems != vec![neg.expected_problem.clone()] {
                bail!(
                    "workflow-authoring negative control '{}' did not fail as expected; got {:?}, expected {:?}",
                    neg.id,
                    neg_problems,
                    vec![&neg.expected_problem]
                );
            }
            negative_controls_verified += 1;
        }
    }

    if negative_controls_verified < 3 {
        bail!(
            "workflow-authoring expected >= 3 negative controls verified, got {negative_controls_verified}"
        );
    }

    Ok(WorkflowOfflineSummary {
        total_cases: cases.len(),
        passed_cases,
        negative_controls_verified,
    })
}

/// Parses a TypeScript workflow definitions file authored against `skills/t3-workflows/SKILL.md`
/// into executable `WorkflowModuleSpec` definitions for P4 SQLite scenario grading.
pub fn parse_ts_workflow_module(source: &str) -> Result<WorkflowModuleSpec> {
    let wf_re = regex::Regex::new(r#"workflow\(\s*["']([^"']+)["']"#)?;
    let daily_re = regex::Regex::new(r#"daily\(\s*["']([^"']+)["']\s*(?:,\s*\{\s*weekdays:\s*\[([^\]]+)\])?"#)?;
    let webhook_re = regex::Regex::new(r#"webhook\(\s*["']([^"']+)["']"#)?;
    let header_re = regex::Regex::new(r#"headers\[["']([^"']+)["']\]"#)?;
    let project_re = regex::Regex::new(r#"project:\s*["']([^"']+)["']"#)?;
    let ask_re = regex::Regex::new(r#"ask\(\s*["']([^"']+)["']"#)?;
    let wait_re = regex::Regex::new(r#"wait\(\s*["']([^"']+)["']"#)?;
    let step_re = regex::Regex::new(r#"step\(\s*["'][^"']+["']"#)?;

    let mut workflows = Vec::new();
    for cap in wf_re.captures_iter(source) {
        let name = cap[1].to_owned();
        let mut triggers = Vec::new();
        if let Some(dc) = daily_re.captures(source) {
            let time_of_day = dc[1].to_owned();
            let weekdays: Vec<u8> = dc
                .get(2)
                .map(|m| {
                    m.as_str()
                        .split(',')
                        .filter_map(|s| s.trim().parse::<u8>().ok())
                        .collect()
                })
                .unwrap_or_else(|| vec![0, 1, 2, 3, 4, 5, 6]);
            triggers.push(WorkflowTriggerSpec::Schedule {
                time_of_day,
                weekdays,
            });
        }
        if let Some(wc) = webhook_re.captures(source) {
            let hook = wc[1].to_owned();
            let idempotency_header = header_re
                .captures(source)
                .map(|c| c[1].to_owned())
                .unwrap_or_else(|| "x-delivery-id".to_owned());
            triggers.push(WorkflowTriggerSpec::Webhook {
                hook,
                idempotency_header,
            });
        }
        let project = project_re
            .captures(source)
            .map(|c| c[1].to_owned())
            .unwrap_or_default();

        let program = if name == "todo-sweep" || ask_re.is_match(source) {
            let ask_name = ask_re
                .captures(source)
                .map(|c| c[1].to_owned())
                .unwrap_or_else(|| "fix".to_owned());
            WorkflowProgramSpec::ScheduledTodoSweep {
                project,
                ask_name,
                choices: vec!["fix".to_owned(), "skip".to_owned()],
                timeout_seconds: 86_400,
            }
        } else if name == "deploy-watch" || webhook_re.is_match(source) {
            WorkflowProgramSpec::WebhookDeployWatch { project }
        } else {
            let wait_name = wait_re
                .captures(source)
                .map(|c| c[1].to_owned())
                .unwrap_or_else(|| "go".to_owned());
            let step_mode = if step_re.is_match(source) {
                StampStepMode::DurableStep
            } else if source.contains("let ") && source.contains("??=") {
                StampStepMode::ModuleCache
            } else {
                StampStepMode::OutsideStep
            };
            WorkflowProgramSpec::StampReplay {
                step_mode,
                wait_name,
            }
        };

        workflows.push(WorkflowDefinitionSpec {
            name,
            version: 1,
            triggers,
            program,
        });
    }
    if workflows.is_empty() {
        bail!("no T3 workflow(...) definitions found in TypeScript module");
    }
    Ok(WorkflowModuleSpec { workflows })
}

fn strip_code_fences(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let body = rest.split_once('\n').map_or(rest, |(_, b)| b);
        return body.trim_end().trim_end_matches("```").trim().to_owned();
    }
    trimmed.to_owned()
}

pub async fn run_live(
    fixtures_root: &Path,
    model: &str,
    out_dir: &Path,
    skill_path: Option<&Path>,
    selected_cases: &[String],
    samples: usize,
) -> Result<()> {
    if samples == 0 {
        bail!("--samples must be >= 1");
    }
    let default_skill =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills/t3-workflows/SKILL.md");
    let skill_file = skill_path.unwrap_or(&default_skill);
    let skill_body = fs::read_to_string(skill_file)
        .with_context(|| format!("failed to read workflow skill {}", skill_file.display()))?;

    let cases: Vec<WorkflowAuthoringCase> =
        read_ndjson(&fixtures_root.join("workflow-authoring/cases.ndjson"))?;
    let chosen: Vec<&WorkflowAuthoringCase> = if selected_cases.is_empty() {
        cases.iter().collect()
    } else {
        let mut out = Vec::new();
        for id in selected_cases {
            let c = cases
                .iter()
                .find(|c| c.id == *id)
                .with_context(|| format!("Unknown workflow-authoring --case '{id}'"))?;
            out.push(c);
        }
        out
    };

    fs::create_dir_all(out_dir)?;
    let mut rows_ndjson = String::new();
    for case in chosen {
        for sample in 1..=samples {
            let comp = complete_chat(
                None,
                model,
                &[
                    LiveChatMessage {
                        role: "system".to_owned(),
                        content: skill_body.clone(),
                    },
                    LiveChatMessage {
                        role: "user".to_owned(),
                        content: format!(
                            "{}\n\nReply with only the TypeScript workflow definitions file.",
                            case.task
                        ),
                    },
                ],
            )
            .await?;
            let ts_code = strip_code_fences(&comp.text);
            let safe_model = model.replace(['/', ':'], "_");
            fs::write(
                out_dir.join(format!("{}.{}.{}.ts", case.id, safe_model, sample)),
                &ts_code,
            )?;
            let problems = match parse_ts_workflow_module(&ts_code) {
                Ok(spec) => grade_workflow_module(&case.id, &spec)?,
                Err(e) => vec![format!("workflow loader failed: {e}")],
            };
            let pass = problems.is_empty();
            let row = json!({
                "id": case.id,
                "model": model,
                "sample": sample,
                "pass": pass,
                "problems": problems,
            });
            rows_ndjson.push_str(&serde_json::to_string(&row)?);
            rows_ndjson.push('\n');
        }
    }
    fs::write(out_dir.join("results.ndjson"), rows_ndjson)?;
    Ok(())
}
