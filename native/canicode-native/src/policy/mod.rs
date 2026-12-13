#[cfg(feature = "policy-openai")]
pub mod openai;
#[cfg(feature = "policy-openai")]
pub mod pack_settings;
#[cfg(feature = "wire-guard")]
pub mod wire_guard;

mod rules;
mod stdio;

pub use crate::contracts::canicode_policy::PolicyHook;
pub use rules::Declarative;
pub use stdio::{ApprovedPlugin, Stdio};

use crate::contracts::canicode_policy::*;
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) fn configured(
    call: &HookRpcRequest,
    snapshots: &std::collections::BTreeMap<String, Value>,
) -> anyhow::Result<Box<dyn PolicyHook>> {
    #[cfg(feature = "policy-openai")]
    return openai::hook(call, snapshots);
    #[cfg(not(feature = "policy-openai"))]
    {
        let _ = (call, snapshots);
        anyhow::bail!("policy implementation unavailable")
    }
}

pub(crate) fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

pub(crate) fn error(code: &str) -> HookError {
    HookError { code: code.into(), message: code.into() }
}

pub async fn dispatch(hook: &dyn PolicyHook, call: &HookRpcRequest) -> Result<Value, HookError> {
    use HookRpcRequest::*;
    let (id, ctx) = match call {
        BeforeDelegateTask { id, params, .. } => (id, &params.ctx),
        OnTurnCompleted { id, params, .. } => (id, &params.ctx),
        OnVerificationResult { id, params, .. } => (id, &params.ctx),
        BeforeThreadSettle { id, params, .. } => (id, &params.ctx),
    };
    if id.trim().is_empty() || id != &ctx.hook_call_id {
        return Err(error("INVALID_HOOK_ID"));
    }
    let remaining = ctx.deadline_unix_ms.saturating_sub(now()).min(10_000);
    if remaining == 0 {
        return Err(error("POLICY_UNAVAILABLE"));
    }
    tokio::time::timeout(std::time::Duration::from_millis(remaining), async {
        Ok(match call {
            BeforeDelegateTask { params, .. } => {
                if params.req.objective_id != ctx.objective_id || params.req.parent_task_id != ctx.caller_task_id {
                    return Err(error("SCOPE_MISMATCH"));
                }
                let decision = hook.before_delegate_task(ctx, &params.req).await?;
                if let HookDecision::Rewrite { request, .. } = &decision {
                    crate::orchestration::validate_rewrite(&params.req, request).map_err(error)?;
                }
                json!(decision)
            }
            OnTurnCompleted { params, .. } => {
                if params.turn.task_id != ctx.caller_task_id { return Err(error("SCOPE_MISMATCH")); }
                hook.on_turn_completed(ctx, &params.turn).await?;
                Value::Null
            }
            OnVerificationResult { params, .. } => {
                let actions = hook.on_verification_result(ctx, &params.verification).await?;
                if actions.len() > 64 { return Err(error("POLICY_LIMIT")); }
                json!(actions)
            }
            BeforeThreadSettle { params, .. } => {
                let thread = &params.thread;
                if thread.objective_id != ctx.objective_id { return Err(error("SCOPE_MISMATCH")); }
                let decision = hook.before_thread_settle(ctx, thread).await?;
                if !thread.uncertain_operation_refs.is_empty() || !thread.active_work_item_refs.is_empty()
                    || thread.pending_gates.iter().any(|g| g.status != GateStatus::Satisfied
                        || g.revision_id != thread.revision_id || g.resolution_evidence.is_none()) {
                    return Err(error("PENDING_GATE"));
                }
                json!(decision)
            }
        })
    }).await.map_err(|_| error("POLICY_UNAVAILABLE"))?
}
