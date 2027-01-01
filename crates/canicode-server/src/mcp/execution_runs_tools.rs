#![forbid(unsafe_code)]

//! Register `ExecutionRunsTools::toolkit()` when present and route its calls to the same executor.

#[path = "execution_runs_policy.rs"]
mod policy;

pub use policy::verified_client_scope;

use std::io::{self, Write};
use std::sync::Arc;

use async_trait::async_trait;
use canicode_protocol::execution_plans::{
    ExecutionPlansGetInput, ExecutionPlansPrepareInput, ExternalGateSpec, GraphAnalysis,
    ParseDiagnosticSeverity, PreparedPlan,
};
use canicode_protocol::execution_runs::{
    ExecutionRun, ExecutionRunsEvidenceInput, ExecutionRunsEvidenceResult, ExecutionRunsGetInput,
    ExecutionRunsPauseInput, ExecutionRunsRetryNodeInput, ExecutionRunsStartInput,
    ExecutionRunsStartResult, ExternalGateResolution, ExternalGateStatus,
};
use canicode_protocol::primitives::{EnvironmentId, ExecutionRunId, PlanId, ProjectId};
use policy::Operation;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use crate::execution_plans::ExecutionPlansError;
use crate::execution_runs::{SchedulerError, execution_runs_v1_enabled};
use crate::mcp::{McpCallError, McpInvocationScope, McpToolExecutor, RegisteredMcpToolkit};
use crate::{ExecutionPlansService, ExecutionRunsService};

pub struct ExecutionRunsTools {
    environment_id: EnvironmentId,
    plans: Arc<ExecutionPlansService>,
    runs: Arc<ExecutionRunsService>,
}

impl ExecutionRunsTools {
    pub fn new(
        environment_id: EnvironmentId,
        plans: Arc<ExecutionPlansService>,
        runs: Arc<ExecutionRunsService>,
    ) -> Self {
        Self {
            environment_id,
            plans,
            runs,
        }
    }

    fn enabled(&self) -> bool {
        execution_runs_v1_enabled() && self.runs.is_enabled()
    }

    // Readiness needs the registry before the scheduler can be built.
    pub fn toolkit() -> Option<RegisteredMcpToolkit> {
        policy::toolkit(execution_runs_v1_enabled())
    }

    pub(crate) fn handles(name: &str) -> bool {
        policy::handles(name)
    }

    async fn plan(&self, input: ExecutionPlansGetInput) -> Result<PreparedPlan, McpCallError> {
        let plan = self.plans.get(input).await.map_err(plan_error)?.plan;
        plan.filter(|plan| plan.compiled.environment_id == self.environment_id)
            .ok_or_else(|| McpCallError::InvalidParams("Plan not found.".into()))
    }

    async fn snapshot(&self, input: ExecutionRunsGetInput) -> Result<ExecutionRun, McpCallError> {
        self.runs
            .get(input)
            .await
            .map_err(run_error)?
            .run
            .filter(|run| run.environment_id == self.environment_id)
            .ok_or_else(|| McpCallError::InvalidParams("Run not found.".into()))
    }

    async fn check_run(
        &self,
        project_id: &ProjectId,
        run_id: &ExecutionRunId,
    ) -> Result<(), McpCallError> {
        self.snapshot(ExecutionRunsGetInput {
            project_id: project_id.clone(),
            run_id: run_id.clone(),
        })
        .await?;
        Ok(())
    }

    async fn status(&self, run: &ExecutionRun) -> Result<Value, McpCallError> {
        // A gate with no resolution row is still pending. Use the immutable run inputs,
        // not today's plan, and never infer approval from a node or reviewer verdict.
        let inputs = self
            .runs
            .repository()
            .get_stored_inputs(&run.id)
            .await
            .map_err(|_| internal())?
            .ok_or_else(internal)?;
        let mut result = gate_report(&inputs.record.compiled.external_gates, &run.external_gates);
        result["run"] = run_summary(run);
        Ok(result)
    }
}

#[async_trait]
impl McpToolExecutor for ExecutionRunsTools {
    async fn execute(
        &self,
        scope: &McpInvocationScope,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value, McpCallError> {
        use Operation::*;
        let op = policy::authorize(self.enabled(), self.environment_id.as_str(), scope, tool_name)?;
        let result = match op {
            Validate => {
                let checked = self.plans.check(decode(arguments)?).await.map_err(plan_error)?;
                let valid = checked.graph.is_some()
                    && !checked.diagnostics.iter().any(|d| d.severity == ParseDiagnosticSeverity::Error);
                json!({
                    "valid":valid, "diagnostics":checked.diagnostics, "bindings":checked.bindings,
                    "rolesRevision":checked.roles_revision, "policySnapshot":checked.policy_snapshot
                })
            }
            Prepare => {
                let prepared = self.plans
                    .prepare(prepare_input(arguments)?)
                    .await
                    .map_err(plan_error)?;
                let mut result = match prepared.plan {
                    Some(plan) if plan.compiled.environment_id == self.environment_id => json!({
                        "planId":plan.plan_id, "rolesRevision":plan.compiled.roles_revision,
                        "policySnapshot":plan.compiled.policy_snapshot
                    }),
                    Some(_) => return Err(invalid()),
                    None => json!({"planId":null}),
                };
                add_detail(&mut result, "diagnostics", &prepared.diagnostics)?;
                result
            }
            Graph => {
                let plan = self.plan(decode(arguments)?).await?;
                let compiled = plan.compiled;
                let graph = GraphAnalysis {
                    edges: compiled.edges,
                    waves: compiled.waves,
                    critical_path: compiled.critical_path,
                    max_parallelism: compiled.max_parallelism,
                    initial_frontier: compiled.initial_frontier,
                };
                json!({"planId":plan.plan_id, "graph":graph, "rolesRevision":compiled.roles_revision,
                    "policySnapshot":compiled.policy_snapshot})
            }
            Status => {
                let run = self.snapshot(decode(arguments)?).await?;
                self.status(&run).await?
            }
            Inspect | Evidence => {
                let input: ExecutionRunsEvidenceInput = decode(arguments)?;
                let mut run = self.snapshot(ExecutionRunsGetInput {
                    project_id: input.project_id,
                    run_id: input.run_id,
                })
                .await?;
                let status = if op == Inspect {
                    Some(self.status(&run).await?)
                } else {
                    None
                };
                let node = run.nodes.remove(&input.plan_thread_id)
                    .ok_or_else(|| McpCallError::InvalidParams("Plan thread not found.".into()))?;
                run.approval_receipts.retain(|r| r.thread_id == input.plan_thread_id.as_str());
                if let Some(mut result) = status {
                    add_detail(&mut result, "node", &node)?;
                    add_detail(&mut result, "approvalReceipts", &run.approval_receipts)?;
                    result
                } else {
                    let evidence = ExecutionRunsEvidenceResult {
                        run_id: run.id,
                        revision: run.revision,
                        plan_thread_id: input.plan_thread_id,
                        repo_worktrees: node.repo_worktrees,
                        repo_candidate_shas: node.repo_candidate_shas,
                        verification_records: node.verification_records,
                        approval_receipts: run.approval_receipts,
                    };
                    check_size(&evidence, MAX_RESPONSE_BYTES)?;
                    serde_json::to_value(evidence).map_err(|_| internal())?
                }
            }
            Start => {
                let input: ExecutionRunsStartInput = decode(arguments)?;
                self.plan(ExecutionPlansGetInput {
                    project_id: input.project_id.clone(),
                    plan_id: PlanId::new(input.prepared_plan_id.as_str()).map_err(|_| invalid())?,
                })
                .await?;
                summary(self.runs.start(input).await)?
            }
            Pause | Resume | Cancel => {
                let input: ExecutionRunsPauseInput = decode(arguments)?;
                self.check_run(&input.project_id, &input.run_id).await?;
                summary(match op {
                    Pause => self.runs.pause(input).await,
                    Resume => self.runs.resume(input).await,
                    Cancel => self.runs.cancel(input).await,
                    _ => return Err(invalid()),
                })?
            }
            Retry => {
                let input: ExecutionRunsRetryNodeInput = decode(arguments)?;
                self.check_run(&input.project_id, &input.run_id).await?;
                summary(self.runs.retry_node(input).await)?
            }
        };
        tool_result(result)
    }
}

fn tool_result(result: Value) -> Result<Value, McpCallError> {
    check_size(&result, MAX_RESPONSE_BYTES)?;
    let text = serde_json::to_string(&result).map_err(|_| internal())?;
    let mut envelope = json!({"content":[{"type":"text"}]});
    envelope["content"][0]["text"] = Value::String(text);
    envelope["structuredContent"] = result;
    check_size(&envelope, MAX_RESPONSE_BYTES)?;
    Ok(envelope)
}

fn run_summary(run: &ExecutionRun) -> Value {
    json!({
        "id": run.id, "status": run.status, "revision": run.revision,
        "nodeCount": run.nodes.len(), "updatedAt": run.updated_at,
        "completedAt": run.completed_at,
    })
}

fn summary(result: Result<ExecutionRunsStartResult, SchedulerError>) -> Result<Value, McpCallError> {
    Ok(json!({"run":run_summary(&result.map_err(run_error)?.run)}))
}

fn invalid() -> McpCallError {
    McpCallError::InvalidParams("Arguments must match the execution tool schema.".into())
}

fn decode<T: DeserializeOwned>(args: Value) -> Result<T, McpCallError> {
    // Serde also accepts positional arrays for structs; MCP arguments are objects only.
    if !args.is_object() {
        return Err(invalid());
    }
    serde_json::from_value(args).map_err(|_| invalid())
}

fn prepare_input(args: Value) -> Result<ExecutionPlansPrepareInput, McpCallError> {
    // Nested wire bindings tolerate legacy shapes and ignore extra fields. Accept only the
    // exact canonical binding objects returned by validation, never embedded verdicts.
    let input = ExecutionPlansPrepareInput::deserialize(&args).map_err(|_| invalid())?;
    if args.get("expectedBindings") != Some(&json!(input.expected_bindings)) {
        return Err(invalid());
    }
    Ok(input)
}

fn gate_report(gates: &[ExternalGateSpec], resolutions: &[ExternalGateResolution]) -> Value {
    // Match execution_runs::external_gates::gate_satisfied (private to the scheduler).
    let mut pending = gates.iter().filter(|gate| !resolutions.iter().any(|r| {
        r.gate_id == gate.gate_id && r.status == ExternalGateStatus::Satisfied
            && !r.resolved_by.trim().is_empty() && !r.actor_kind.trim().is_empty()
            && (!gate.human_only || r.actor_kind == "human")
    }));
    let Some(first) = pending.next() else {
        return json!({"blocked_by_external_gate":false});
    };
    json!({
        "blocked_by_external_gate":true,
        "pendingGateCount":1 + pending.count(),
        "gateId":(first.gate_id.len() <= 256).then_some(&first.gate_id),
        "next_action":"Ask a human operator to resolve pending external gates in the CLI or GPUI."
    })
}

fn internal() -> McpCallError {
    McpCallError::Internal("Execution service unavailable.".into())
}

fn plan_error(error: ExecutionPlansError) -> McpCallError {
    match error {
        ExecutionPlansError::StaleResolution(_) | ExecutionPlansError::Conflict(_) =>
            McpCallError::InvalidParams("Plan conflict. Validate again before preparing.".into()),
        ExecutionPlansError::Invalid(_) | ExecutionPlansError::ProjectNotFound(_) => invalid(),
        _ => internal(),
    }
}

fn run_error(error: SchedulerError) -> McpCallError {
    match error {
        SchedulerError::FeatureDisabled => McpCallError::Forbidden("Execution runs disabled.".into()),
        SchedulerError::Conflict(_) => McpCallError::InvalidParams("Run conflict. Refresh status before retrying.".into()),
        SchedulerError::Invalid(_) | SchedulerError::NotFound(_) => invalid(),
        _ => internal(),
    }
}

const MAX_RESPONSE_BYTES: usize = 64 * 1024;

struct Budget(usize);

impl Write for Budget {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self.0.checked_sub(bytes.len()).ok_or(io::ErrorKind::FileTooLarge)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> { Ok(()) }
}

fn check_size(value: &impl Serialize, limit: usize) -> Result<(), McpCallError> {
    serde_json::to_writer(Budget(limit), value).map_err(|_| {
        McpCallError::Internal("Execution result exceeds the MCP output limit.".into())
    })
}

fn add_detail(result: &mut Value, key: &str, detail: &impl Serialize) -> Result<(), McpCallError> {
    // Reserve room for run metadata and gate instructions even for oversized evidence.
    if check_size(detail, MAX_RESPONSE_BYTES / 10).is_ok() {
        result[key] = serde_json::to_value(detail).map_err(|_| internal())?;
    } else {
        result["truncated"] = Value::Bool(true);
    }
    Ok(())
}

#[cfg(test)]
#[path = "execution_runs_tools_tests.rs"]
mod tests;
