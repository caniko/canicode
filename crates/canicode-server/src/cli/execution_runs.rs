use std::collections::BTreeSet;
use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use canicode_plan::{
    DiagnosticSeverity, PLAN_LIMITS, ParseDiagnosticCode, scan::scan_plan_with_headers,
};
use canicode_protocol::auth::AuthEnvironmentScope;
use canicode_protocol::environment::ROUTE_WEBSOCKET;
use canicode_protocol::execution_plans::{
    ExecutionPlansCheckResult, ExecutionPlansGetResult, ExecutionPlansPrepareResult, PreparedPlan,
};
use canicode_protocol::execution_runs::*;
use canicode_protocol::p5::ExecutionNodeStatus;
use canicode_protocol::primitives::{PlanThreadId, ProjectId};
use canicode_protocol::rpc::{
    RpcExit, RpcFromServer, RpcRequestId, WS_METHOD_EXECUTION_PLANS_CHECK,
    WS_METHOD_EXECUTION_PLANS_GET, WS_METHOD_EXECUTION_PLANS_PREPARE,
};
use canicode_protocol::wire::{PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT};
use futures_util::{SinkExt, StreamExt};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::time::timeout;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{self, Message, client::IntoClientRequest},
};
use url::Url;
use uuid::Uuid;

use super::{
    CanicodeCommand, CliExecContext, ENV_CANICODE_OSC_STATUS, Osc7501State, PlanCommand,
    PlanSubcommand as Plan, RunCommand, RunSubcommand as Run, SharedServerFlags, format_osc_7501,
    should_emit_osc_7501,
};

const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const LOCAL_SESSION_TTL: Duration = Duration::from_secs(300);

struct Output<'a> {
    out: &'a mut (dyn Write + Send),
    err: &'a mut (dyn Write + Send),
    json: bool,
    osc: bool,
}

pub(super) fn execute(
    command: CanicodeCommand,
    flags: &SharedServerFlags,
    ctx: &CliExecContext,
    out: &mut (dyn Write + Send),
    err: &mut (dyn Write + Send),
) -> i32 {
    let mut output = Output {
        out,
        err,
        json: flags.json,
        osc: should_emit_osc_7501(
            ctx.is_tty,
            ctx.env.get(ENV_CANICODE_OSC_STATUS).map(String::as_str),
            flags.json,
        ),
    };
    let result = match command {
        CanicodeCommand::Plan(PlanCommand {
            action: Plan::Validate { file },
        }) => validate(&file, &mut output),
        CanicodeCommand::Run(RunCommand {
            action: Run::Watch { run_id },
        }) => super::run_async(watch(flags, ctx, &run_id, &mut output)),
        _ => super::run_async(async {
            if matches!(
                &command,
                CanicodeCommand::Run(RunCommand {
                    action: Run::ResolveGate { .. }
                })
            ) {
                ensure!(
                    ctx.env
                        .get("CANICODE_SERVER_TOKEN")
                        .is_some_and(|s| !s.trim().is_empty()),
                    "Gate resolution requires CANICODE_SERVER_TOKEN from a paired human operator"
                );
            }
            let mutate = matches!(
                &command,
                CanicodeCommand::Run(RunCommand {
                    action: Run::Start { .. }
                        | Run::Pause { .. }
                        | Run::Resume { .. }
                        | Run::Retry { .. }
                        | Run::Cancel { .. }
                        | Run::ResolveGate { .. }
                }) | CanicodeCommand::Plan(PlanCommand {
                    action: Plan::Prepare { .. }
                })
            );
            let mut rpc = connect(flags, ctx, mutate).await?;
            match command {
                CanicodeCommand::Plan(plan) => {
                    plan_command(&mut rpc, plan.action, &mut output).await
                }
                CanicodeCommand::Run(run) => {
                    run_command(&mut rpc, run.action, ctx, &mut output).await
                }
                _ => unreachable!(),
            }
        }),
    };
    match result {
        Ok(code) => code,
        Err(error) => {
            if flags.json {
                let _ = writeln!(err, "{}", json!({"error":format!("{error:#}")}));
            } else {
                let _ = writeln!(err, "{error:#}");
            }
            1
        }
    }
}

fn source(file: &Path) -> Result<String> {
    let mut source = String::new();
    std::fs::File::open(file)
        .with_context(|| file.display().to_string())?
        .take(PLAN_LIMITS.max_bytes as u64 + 1)
        .read_to_string(&mut source)?;
    canicode_plan::validate_plan_source_bytes(&source).map_err(|d| anyhow::anyhow!(d.message))?;
    Ok(source)
}

fn validate(file: &Path, output: &mut Output<'_>) -> Result<i32> {
    let (scan, headers) = scan_plan_with_headers(&source(file)?);
    let doc = scan.document;
    let mut diagnostics = scan.diagnostics;
    let analysis = if headers.declared_phases.is_empty() {
        let dag = canicode_plan::solve_dag(&doc);
        diagnostics.extend(dag.diagnostics);
        diagnostics.extend(canicode_plan::validate_ownership(&doc, &dag.analysis));
        dag.analysis
    } else {
        canicode_plan::compile::analyze_declared_plan(&doc, &headers).unwrap_or_else(|issues| {
            diagnostics.extend(issues);
            Default::default()
        })
    };
    let phases = headers.declared_phases;
    for (node, map) in doc.threads.iter().zip(&doc.source_map.threads) {
        if node.est_peak_context >= doc.budget.stop {
            diagnostics.push(canicode_plan::ParseDiagnostic {
                code: ParseDiagnosticCode::Budget,
                severity: DiagnosticSeverity::Error,
                line: map
                    .fields
                    .get("estPeakContext")
                    .unwrap_or(&map.metadata)
                    .line,
                column: 1,
                thread_id: Some(node.id.clone()),
                related_ids: None,
                field: Some("estPeakContext".into()),
                message: format!(
                    "{}: estimated peak {} must be below {} tokens.",
                    node.id, node.est_peak_context, doc.budget.stop
                ),
                fix: "Split the thread.".into(),
            });
        }
    }
    let valid = !diagnostics
        .iter()
        .any(|d| d.severity == DiagnosticSeverity::Error);
    if output.json {
        writeln!(
            output.out,
            "{}",
            json!({"valid":valid, "nodeCount":doc.threads.len(), "phaseCount":phases.len(), "declaredPhases":phases, "edges":analysis.edges, "diagnostics":diagnostics})
        )?;
    } else {
        writeln!(
            output.out,
            "{}: {} nodes, {} phases",
            if valid { "valid" } else { "invalid" },
            doc.threads.len(),
            phases.len()
        )?;
        for d in diagnostics {
            writeln!(
                output.out,
                "{}:{}: {:?}: {} {}",
                d.line, d.column, d.severity, d.message, d.fix
            )?;
        }
    }
    Ok(i32::from(!valid))
}

struct Rpc {
    socket: WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>,
    id: i64,
    project: ProjectId,
    session: Option<LocalSession>,
}

struct LocalSession {
    conn: rusqlite::Connection,
    id: String,
    renew_at: tokio::time::Instant,
}

impl Drop for LocalSession {
    fn drop(&mut self) {
        let _ = super::revoke_session(&self.conn, &self.id);
    }
}

impl Rpc {
    async fn connect(origin: &Url, token: &str, project: &ProjectId) -> Result<Self> {
        let mut url = origin.join(ROUTE_WEBSOCKET)?;
        if origin.scheme() == "https" {
            let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        }
        url.set_scheme(if origin.scheme() == "https" {
            "wss"
        } else {
            "ws"
        })
        .map_err(|_| anyhow::anyhow!("Invalid WebSocket origin"))?;
        let mut request = url.as_str().into_client_request()?;
        request
            .headers_mut()
            .insert(PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT.parse()?);
        request.headers_mut().insert(
            http::header::AUTHORIZATION,
            format!("Bearer {token}").parse()?,
        );
        let (socket, _) = timeout(RPC_TIMEOUT, connect_async(request)).await??;
        Ok(Self {
            socket,
            id: 0,
            project: project.clone(),
            session: None,
        })
    }

    async fn send(&mut self, frame: Value) -> Result<()> {
        self.socket.send(Message::text(frame.to_string())).await?;
        Ok(())
    }

    async fn request(&mut self, method: &str, mut payload: Value) -> Result<()> {
        self.id += 1;
        payload["projectId"] = json!(self.project);
        self.send(
            json!({"_tag":"Request","id":self.id,"tag":method,"payload":payload,
                "headers":[[PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT]]}),
        )
        .await
    }

    async fn receive(&mut self) -> Result<RpcFromServer> {
        loop {
            let message = self
                .socket
                .next()
                .await
                .ok_or(tungstenite::Error::ConnectionClosed)??;
            let frame: RpcFromServer = match message {
                Message::Text(text) => serde_json::from_str(&text)?,
                Message::Binary(bytes) => serde_json::from_slice(&bytes)?,
                Message::Close(_) => return Err(tungstenite::Error::ConnectionClosed.into()),
                _ => continue,
            };
            match &frame {
                RpcFromServer::Pong {} => continue,
                // A cancelled stream may have queued chunks and an interrupt exit.
                RpcFromServer::Chunk { request_id, .. }
                | RpcFromServer::Exit { request_id, .. }
                    if *request_id != RpcRequestId::Number(self.id) =>
                {
                    continue;
                }
                RpcFromServer::Exit {
                    exit: RpcExit::Failure { cause },
                    ..
                } => bail!("RPC failed: {}", json!(cause)),
                RpcFromServer::Defect { defect } => bail!("RPC defect: {defect}"),
                RpcFromServer::ClientProtocolError { error, .. } => {
                    bail!("RPC protocol error: {error}")
                }
                _ => return Ok(frame),
            }
        }
    }

    async fn call<T: DeserializeOwned>(&mut self, method: &str, payload: Value) -> Result<T> {
        timeout(RPC_TIMEOUT, async {
            self.request(method, payload).await?;
            let RpcFromServer::Exit {
                exit: RpcExit::Success { value },
                ..
            } = self.receive().await?
            else {
                bail!("Expected unary RPC response");
            };
            Ok(serde_json::from_value(value)?)
        })
        .await?
        .with_context(|| method.to_owned())
    }

    async fn plan(&mut self, id: &str) -> Result<PreparedPlan> {
        let response: ExecutionPlansGetResult = self
            .call(WS_METHOD_EXECUTION_PLANS_GET, json!({"planId":id}))
            .await?;
        let plan = response.plan.context("Plan not found")?;
        ensure!(
            plan.plan_id.as_str() == id && plan.compiled.project_id == self.project,
            "Unexpected plan identity"
        );
        Ok(plan)
    }

    async fn snapshot(&mut self, id: &str) -> Result<ExecutionRun> {
        let response: ExecutionRunsGetResult = self
            .call(WS_METHOD_EXECUTION_RUNS_GET, json!({"runId":id}))
            .await?;
        let run = response.run.context("Run not found")?;
        ensure!(
            run.id.as_str() == id && run.project_id == self.project,
            "Unexpected run identity"
        );
        Ok(run)
    }
}

async fn connect(flags: &SharedServerFlags, ctx: &CliExecContext, mutate: bool) -> Result<Rpc> {
    let project = ProjectId::new(
        ctx.env
            .get("CANICODE_PROJECT_ID")
            .context("CANICODE_PROJECT_ID required")?,
    )
    .map_err(anyhow::Error::msg)?;
    let (origin, owner) = if let Some(url) = ctx.env.get("CANICODE_SERVER_URL") {
        (Url::parse(url)?, None)
    } else {
        let dir = super::state_dir(flags, ctx)?;
        (
            super::local_server_origin(flags, &dir)?.context("No running server")?,
            Some(dir),
        )
    };
    super::validate_server_origin(&origin)?;
    if let Some(token) = ctx.env.get("CANICODE_SERVER_TOKEN") {
        return Rpc::connect(&origin, token, &project).await;
    }
    let dir = owner.context("CANICODE_SERVER_TOKEN required")?;
    let expected = std::fs::read_to_string(dir.join("environment-id"))?;
    super::descriptor(&super::http_client()?, &origin, expected.trim()).await?;
    let conn = super::projects::open_existing(&dir.join("statev2.sqlite"))?;
    let mut scopes = vec![AuthEnvironmentScope::OrchestrationRead];
    if mutate {
        scopes.push(AuthEnvironmentScope::OrchestrationOperate);
    }
    let renew_at = tokio::time::Instant::now() + LOCAL_SESSION_TTL - RPC_TIMEOUT;
    let issued = super::issue_session(
        &conn,
        &dir,
        scopes,
        "cli".into(),
        Some("canicode execution".into()),
        LOCAL_SESSION_TTL.as_secs(),
    )?;
    let session = LocalSession {
        conn,
        renew_at,
        id: issued["sessionId"]
            .as_str()
            .context("Missing session ID")?
            .into(),
    };
    let mut rpc = Rpc::connect(
        &origin,
        issued["token"].as_str().context("Missing token")?,
        &project,
    )
    .await?;
    rpc.session = Some(session);
    Ok(rpc)
}

async fn plan_command(rpc: &mut Rpc, action: Plan, output: &mut Output<'_>) -> Result<i32> {
    match action {
        Plan::Prepare { file } => {
            let source = source(&file)?;
            let checked: ExecutionPlansCheckResult = rpc
                .call(WS_METHOD_EXECUTION_PLANS_CHECK, json!({"source":source}))
                .await?;
            ensure!(
                checked.graph.is_some(),
                "Plan check failed: {}",
                json!(checked.diagnostics)
            );
            let result: ExecutionPlansPrepareResult = rpc.call(WS_METHOD_EXECUTION_PLANS_PREPARE, json!({
                "source":source, "requestId":Uuid::new_v4(), "expectedRolesRevision":checked.roles_revision,
                "expectedPolicySnapshot":checked.policy_snapshot, "expectedBindings":checked.bindings
            })).await?;
            let Some(plan) = &result.plan else {
                bail!("Preparation failed: {}", json!(result.diagnostics));
            };
            if output.json {
                writeln!(output.out, "{}", json!(result))?;
            } else {
                writeln!(
                    output.out,
                    "Prepared {}: {} ({} threads)",
                    plan.plan_id,
                    plan.compiled.title,
                    plan.compiled.threads.len()
                )?;
            }
        }
        Plan::Graph { plan_id } => {
            let plan = rpc.plan(&plan_id).await?;
            if output.json {
                writeln!(output.out, "{}", json!(plan.compiled))?;
            } else {
                writeln!(output.out, "{}: {}", plan_id, plan.compiled.title)?;
                for node in plan.compiled.threads {
                    write!(output.out, "{}: {}", node.id, node.title)?;
                    for parent in node.depends_on {
                        write!(output.out, " <- {parent}")?;
                    }
                    writeln!(output.out)?;
                }
            }
        }
        Plan::Validate { .. } => unreachable!(),
    }
    Ok(0)
}

async fn run_command(
    rpc: &mut Rpc,
    action: Run,
    ctx: &CliExecContext,
    output: &mut Output<'_>,
) -> Result<i32> {
    let run = match action {
        Run::Start {
            plan_id,
            concurrency,
        } => {
            let plan = rpc.plan(&plan_id).await?;
            let result: ExecutionRunsStartResult = rpc.call(WS_METHOD_EXECUTION_RUNS_START, json!({
                "preparedPlanId":plan_id, "requestId":Uuid::new_v4(), "maxConcurrency":concurrency,
                "baseBranchRef":ctx.env.get("CANICODE_BASE_BRANCH_REF").map_or("HEAD", String::as_str),
                "expectedRolesRevision":plan.compiled.roles_revision, "expectedPolicySnapshot":plan.compiled.policy_snapshot
            })).await?;
            ensure!(
                result.run.prepared_plan_id.as_str() == plan_id
                    && result.run.project_id == rpc.project,
                "Unexpected started plan"
            );
            result.run
        }
        Run::Status { run_id } => rpc.snapshot(&run_id).await?,
        Run::Inspect { run_id, thread_id } => {
            let run = rpc.snapshot(&run_id).await?;
            let id = PlanThreadId::new(thread_id).map_err(anyhow::Error::msg)?;
            let node = run.nodes.get(&id).context("Thread not found")?;
            let receipts: Vec<_> = run
                .approval_receipts
                .iter()
                .filter(|r| r.thread_id == id.as_str())
                .collect();
            if output.json {
                writeln!(
                    output.out,
                    "{}",
                    json!({
                        "runId":run.id, "revision":run.revision, "node":node, "approvalReceipts":receipts
                    })
                )?;
            } else {
                writeln!(
                    output.out,
                    "{run_id} r{}: {id} {:?}, attempt {}",
                    run.revision, node.node.status, node.node.attempt
                )?;
                if let Some(reason) = &node.node.blocking_reason {
                    writeln!(output.out, "Blocked: {reason}")?;
                }
                writeln!(output.out, "{:#}", json!(node))?;
                output.receipts(receipts)?;
            }
            return Ok(0);
        }
        Run::Evidence { run_id } => {
            let run = rpc.snapshot(&run_id).await?;
            let mut evidence = Vec::with_capacity(run.nodes.len());
            for id in run.nodes.keys() {
                let item: ExecutionRunsEvidenceResult = rpc
                    .call(
                        WS_METHOD_EXECUTION_RUNS_EVIDENCE,
                        json!({"runId":run.id,"planThreadId":id}),
                    )
                    .await?;
                ensure!(
                    item.run_id == run.id
                        && &item.plan_thread_id == id
                        && item.revision == run.revision,
                    "Evidence does not match run revision {} for {id}; retry",
                    run.revision
                );
                evidence.push(item);
            }
            if output.json {
                writeln!(
                    output.out,
                    "{}",
                    json!({
                        "runId":run.id, "revision":run.revision, "evidence":evidence, "externalGates":run.external_gates
                    })
                )?;
            } else {
                writeln!(output.out, "{run_id} r{} evidence", run.revision)?;
                for item in evidence {
                    writeln!(output.out, "{}", item.plan_thread_id)?;
                    for (repo, sha) in item.repo_candidate_shas {
                        writeln!(output.out, "  {repo}: {sha}")?;
                    }
                    for (repo, path) in item.repo_worktrees {
                        writeln!(output.out, "  {repo}: {path}")?;
                    }
                    for record in item.verification_records {
                        writeln!(
                            output.out,
                            "  {}: exit {} ({})",
                            record.command, record.exit_code, record.output_digest
                        )?;
                    }
                    output.receipts(&item.approval_receipts)?;
                }
                for gate in run.external_gates {
                    writeln!(
                        output.out,
                        "Gate {} {:?}: {}",
                        gate.gate_id,
                        gate.status,
                        gate.evidence_ref.as_deref().unwrap_or("-")
                    )?;
                }
            }
            return Ok(0);
        }
        Run::ResolveGate {
            run_id,
            gate_id,
            evidence,
            note,
        } => {
            let run = rpc.snapshot(&run_id).await?;
            let result: ExecutionRunsResolveGateResult = rpc
                .call(
                    WS_METHOD_EXECUTION_RUNS_RESOLVE_GATE,
                    json!({
                        "runId":run.id, "expectedRevision":run.revision, "gateId":gate_id,
                        "status":ExternalGateStatus::Satisfied, "evidenceRef":evidence, "note":note
                    }),
                )
                .await?;
            ensure!(
                result.run_id == run.id
                    && result.resolution.gate_id == gate_id
                    && result.resolution.status == ExternalGateStatus::Satisfied,
                "Gate not satisfied"
            );
            if output.json {
                writeln!(output.out, "{}", json!(result))?;
            } else {
                writeln!(
                    output.out,
                    "{run_id} r{}: {gate_id} satisfied by {}",
                    result.revision, result.resolution.resolved_by
                )?;
            }
            return Ok(0);
        }
        Run::Watch { .. } => unreachable!(),
        action => {
            let (method, id, thread) = match action {
                Run::Pause { run_id } => (WS_METHOD_EXECUTION_RUNS_PAUSE, run_id, None),
                Run::Resume { run_id } => (WS_METHOD_EXECUTION_RUNS_RESUME, run_id, None),
                Run::Cancel { run_id } => (WS_METHOD_EXECUTION_RUNS_CANCEL, run_id, None),
                Run::Retry { run_id, thread_id } => {
                    (WS_METHOD_EXECUTION_RUNS_RETRY_NODE, run_id, Some(thread_id))
                }
                _ => unreachable!(),
            };
            let current = rpc.snapshot(&id).await?;
            let mut payload = json!({"runId":id,"expectedRevision":current.revision});
            if let Some(thread) = thread {
                payload["planThreadId"] = Value::String(thread);
            }
            let result: ExecutionRunsStartResult = rpc.call(method, payload).await?;
            ensure!(
                result.run.id == current.id && result.run.project_id == rpc.project,
                "Unexpected run identity"
            );
            result.run
        }
    };
    if output.json {
        writeln!(output.out, "{}", json!({"run":run}))?;
    } else {
        output.progress(&run, false)?;
    }
    Ok(0)
}

impl Output<'_> {
    fn receipts<'a>(
        &mut self,
        receipts: impl IntoIterator<Item = &'a ApprovalReceipt>,
    ) -> Result<()> {
        for r in receipts {
            writeln!(
                self.out,
                "  {} {:?} by {} ({}){}",
                r.receipt_id,
                r.verdict,
                r.reviewer_identity,
                r.reviewer_model,
                if r.valid { "" } else { " [invalid]" }
            )?;
        }
        Ok(())
    }

    fn progress(&mut self, run: &ExecutionRun, watching: bool) -> Result<Option<i32>> {
        use PhaseRuntimeStatus::{Approved, Halted, HaltedUnconfirmedStop};
        let total = run.nodes.len();
        let phases = &run.phase_states;
        let halted = phases.iter().any(|p| {
            matches!(p.status, Halted | HaltedUnconfirmedStop)
                || !p.unconfirmed_stop_threads.is_empty()
        });
        let approved = if phases.is_empty() {
            run.nodes
                .iter()
                .filter(|(id, state)| {
                    state.node.status == ExecutionNodeStatus::Passed
                        && run.approval_receipts.iter().any(|r| {
                            r.valid
                                && r.verdict == ReviewVerdict::Approved
                                && r.thread_id == id.as_str()
                                && u64::from(r.worker_attempt) == state.node.attempt
                                && r.review_cycle == u32::from(state.node.fix_cycles_used.get())
                        })
                })
                .count()
        } else {
            phases.iter().map(|p| p.approved_threads as usize).sum()
        };
        let verified = total > 0
            && approved == total
            && run
                .nodes
                .values()
                .all(|n| n.node.status == ExecutionNodeStatus::Passed)
            && phases
                .iter()
                .all(|p| p.status == Approved && p.approved_threads == p.total_threads)
            && phases
                .iter()
                .map(|p| &p.phase_id)
                .collect::<BTreeSet<_>>()
                .len()
                == phases.len();
        let exit = match run.status {
            _ if halted => Some(1),
            ExecutionRunStatus::Completed => Some(i32::from(!verified)),
            ExecutionRunStatus::Cancelled | ExecutionRunStatus::Failed => Some(1),
            ExecutionRunStatus::Running | ExecutionRunStatus::Paused => None,
        };
        if self.json {
            writeln!(
                self.out,
                "{}",
                json!({
                    "runId":run.id, "revision":run.revision, "status":run.status,
                    "phaseStates":phases, "approvedThreads":approved, "totalThreads":total,
                    "verifiedCompleted":exit == Some(0)
                })
            )?;
        } else {
            writeln!(
                self.out,
                "run {} r{} {:?}: {approved}/{total} APPROVED",
                run.id, run.revision, run.status
            )?;
            for phase in phases {
                write!(
                    self.out,
                    "  {} {:?}: {}/{} APPROVED",
                    phase.phase_id, phase.status, phase.approved_threads, phase.total_threads
                )?;
                if let Some(id) = &phase.halted_by_thread {
                    write!(self.out, " by {id}")?;
                }
                if let Some(reason) = &phase.halt_reason {
                    write!(self.out, ": {reason}")?;
                }
                if !phase.unconfirmed_stop_threads.is_empty() {
                    write!(
                        self.out,
                        "; unconfirmed: {}",
                        phase.unconfirmed_stop_threads.join(", ")
                    )?;
                }
                writeln!(self.out)?;
            }
            if run.status == ExecutionRunStatus::Completed && !verified {
                writeln!(
                    self.out,
                    "Completion not verified: missing or inconsistent approvals"
                )?;
            }
        }
        self.out.flush()?;
        if watching && self.osc {
            let state = match exit {
                Some(0) => Osc7501State::Done,
                Some(_) => Osc7501State::Blocked,
                None if run.status == ExecutionRunStatus::Paused => Osc7501State::Idle,
                None => Osc7501State::Working,
            };
            write!(self.err, "{}", format_osc_7501(state))?;
            self.err.flush()?;
        }
        Ok(exit)
    }
}

fn merge<T>(items: &mut Vec<T>, changes: Vec<T>, key: impl Fn(&T) -> &str) {
    for next in changes {
        if let Some(old) = items.iter_mut().find(|old| key(old) == key(&next)) {
            *old = next;
        } else {
            items.push(next);
        }
    }
}

fn disconnected(error: &anyhow::Error) -> bool {
    use tungstenite::{Error, error::ProtocolError};
    error.is::<tokio::time::error::Elapsed>()
        || matches!(
            error.downcast_ref::<Error>(),
            Some(
                Error::Io(_)
                    | Error::ConnectionClosed
                    | Error::Protocol(ProtocolError::ResetWithoutClosingHandshake)
            )
        )
}

enum Update {
    Duplicate,
    Applied,
    Gap,
}

fn apply(run: &mut ExecutionRun, event: ExecutionRunsEventsResult) -> Result<Update> {
    let summary = event.run;
    ensure!(
        summary.id == run.id
            && summary.project_id == run.project_id
            && summary.environment_id == run.environment_id
            && summary.prepared_plan_id == run.prepared_plan_id,
        "Unexpected event identity"
    );
    let next = run.revision.saturating_add(1);
    if event.resync_required
        || event
            .earliest_available_revision
            .is_some_and(|first| first > next)
        || summary.revision > next
        || summary.node_count != run.nodes.len() as u64
    {
        return Ok(Update::Gap);
    }
    if summary.revision <= run.revision {
        return Ok(Update::Duplicate);
    }
    run.revision = summary.revision;
    run.status = summary.status;
    for node in event.changed_nodes {
        let slot = run
            .nodes
            .get_mut(&node.node.plan_thread_id)
            .context("Unknown changed thread")?;
        *slot = node;
    }
    merge(&mut run.phase_states, event.phase_states, |p| &p.phase_id);
    merge(&mut run.approval_receipts, event.approval_receipts, |r| {
        &r.receipt_id
    });
    Ok(Update::Applied)
}

#[derive(Default)]
struct Cursor {
    revision: Option<u64>,
    retries: u64,
}

impl Cursor {
    fn report(&mut self, run: &ExecutionRun, output: &mut Output<'_>) -> Result<Option<i32>> {
        ensure!(
            self.revision.is_none_or(|last| run.revision >= last),
            "Run revision regressed"
        );
        if self.revision == Some(run.revision) {
            return Ok(None);
        }
        self.revision = Some(run.revision);
        self.retries = 0;
        output.progress(run, true)
    }

    async fn subscribe(&mut self, rpc: &mut Rpc, id: &str, output: &mut Output<'_>) -> Result<i32> {
        loop {
            let mut run = rpc.snapshot(id).await?;
            if let Some(code) = self.report(&run, output)? {
                return Ok(code);
            }
            rpc.request(
                WS_METHOD_EXECUTION_RUNS_EVENTS,
                json!({"runId":id, "afterRevision":run.revision}),
            )
            .await?;
            // Reconcile an idle stream too: a receiver can stop without closing its socket.
            'stream: while let Ok(frame) = timeout(Duration::from_secs(60), rpc.receive()).await {
                let values = match frame? {
                    RpcFromServer::Chunk { values, .. } => values,
                    RpcFromServer::Exit { .. } => {
                        return Err(tungstenite::Error::ConnectionClosed.into());
                    }
                    _ => bail!("Unexpected event stream frame"),
                };
                for value in values {
                    match apply(&mut run, serde_json::from_value(value)?)? {
                        Update::Duplicate => continue,
                        Update::Applied => {
                            if let Some(code) = self.report(&run, output)? {
                                return Ok(code);
                            }
                        }
                        Update::Gap => {
                            self.retries += 1;
                            ensure!(
                                self.retries <= 3,
                                "Run stream repeatedly diverged from snapshot"
                            );
                            break 'stream;
                        }
                    }
                }
                rpc.send(json!({"_tag":"Ack", "requestId":rpc.id})).await?;
            }
            rpc.send(json!({"_tag":"Interrupt", "requestId":rpc.id}))
                .await?;
        }
    }
}

async fn watch(
    flags: &SharedServerFlags,
    ctx: &CliExecContext,
    id: &str,
    output: &mut Output<'_>,
) -> Result<i32> {
    let mut cursor = Cursor::default();
    loop {
        let attempt = match connect(flags, ctx, false).await {
            Ok(mut rpc) => {
                // The server ends streams at session expiry. Only renew owner-issued sessions.
                let renew_at = rpc.session.as_ref().map(|session| session.renew_at);
                let stream = cursor.subscribe(&mut rpc, id, output);
                match renew_at {
                    Some(deadline) => match tokio::time::timeout_at(deadline, stream).await {
                        Ok(result) => result,
                        Err(_) => continue,
                    },
                    None => stream.await,
                }
            }
            Err(error) => Err(error),
        };
        match attempt {
            Err(error) if cursor.retries < 3 && disconnected(&error) => {
                cursor.retries += 1;
                tokio::time::sleep(Duration::from_millis(100 * cursor.retries)).await;
            }
            result => return result,
        }
    }
}
