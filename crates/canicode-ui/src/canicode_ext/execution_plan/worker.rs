//! Coalescing off-thread execution-plan parser and layout dispatcher.
//!
//! Frozen coalescing contract:
//! - At most 1 in-flight parse+layout job + 1 latest pending revision (never queues intermediate snapshots).
//! - ~120 ms typing debounce (`PLAN_TYPING_DEBOUNCE_MS`) on raw source edits.
//! - Immediate dispatch on committed structured `PlanEdit`s via `canicode_plan::apply_plan_edit`.
//! - Stale/mismatched responses discarded by 6-tuple key:
//!   `(request_id, environment_id, project_id, draft_revision, catalog_generation, orientation)`.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};

static NEXT_PLAN_REQUEST_ID: AtomicU64 = AtomicU64::new(1);

fn deserialize_some_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}
use canicode_plan::{
    DiagnosticSeverity, ModelChoice, ModelRoleAssignment, ModelRoleId, ParseDiagnostic, Pin,
    PlanDocument, PlanGraph, PlanSourcePatch, PlanThreadId, RoutingContext, ThreadChanges,
    apply_plan_edit, parse_plan_document, scan_plan,
};
use canicode_protocol::primitives::{EnvironmentId, ProjectId};
use serde::{Deserialize, Serialize};

use super::layout::{GraphViewModel, Orientation, layout_plan};

/// Typing debounce window in milliseconds for raw Markdown edits.
pub const PLAN_TYPING_DEBOUNCE_MS: u64 = 120;

/// 6-tuple coalescing key guarding against stale or cross-context worker replies.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanWorkerKey {
    pub request_id: u64,
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub draft_revision: u64,
    pub catalog_generation: u64,
    pub orientation: Orientation,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanWorkerRequest {
    pub key: PlanWorkerKey,
    pub source: String,
    pub routing_context: RoutingContext,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadAssignments {
    pub run: ModelRoleAssignment,
    pub review: ModelRoleAssignment,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanPreview {
    pub graph: PlanGraph,
    pub layout: GraphViewModel,
    pub diagnostics: Vec<ParseDiagnostic>,
    pub assignments: BTreeMap<PlanThreadId, ThreadAssignments>,
    pub ready: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanWorkerResponse {
    pub key: PlanWorkerKey,
    pub view_model: Option<PlanPreview>,
}

/// Structured thread inspector patch mapped to `canicode_plan::ThreadChanges`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadInspectorPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_some_option"
    )]
    pub declared_wave: Option<Option<u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depends_on: Option<Vec<PlanThreadId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_files: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only_refs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub est_peak_context: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_why: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_why: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_role: Option<ModelRoleId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_role: Option<ModelRoleId>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_some_option"
    )]
    pub run_model: Option<Option<Pin>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_some_option"
    )]
    pub review_model: Option<Option<Pin>>,
}

/// User edits routed through the plan draft coordinator.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum PlanEdit {
    ReplaceSource {
        source: String,
    },
    Thread {
        id: PlanThreadId,
        base_revision: u64,
        patch: ThreadInspectorPatch,
    },
    MapRole {
        role: ModelRoleId,
        pin: Option<Pin>,
    },
    RefreshSummary,
}

/// Snapshot consumed by the Execution Plan Studio UI.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanDraftSnapshot {
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub source: String,
    pub revision: u64,
    pub catalog_generation: u64,
    pub orientation: Orientation,
    pub view_model: Option<PlanPreview>,
    pub analyzing: bool,
    pub stale: bool,
}

/// Outcome of applying a worker response to [`PlanDraftCoordinator`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResponseOutcome {
    Accepted,
    SupersededAndFlushed,
    DiscardedStale,
}

#[derive(Clone, Debug)]
struct CachedPlanParse {
    environment_id: EnvironmentId,
    project_id: ProjectId,
    draft_revision: u64,
    catalog_generation: u64,
    source: String,
    routing_context: RoutingContext,
    graph: PlanGraph,
}

/// Pure worker processor caching the last parsed graph so orientation-only switches
/// re-run layout without re-parsing the Markdown document, while preventing cross-remount
/// collisions when two coordinators share `(env, project, rev, catalog_generation)`.
#[derive(Clone, Debug, Default)]
pub struct PlanWorkerProcessor {
    cached: Option<CachedPlanParse>,
}

impl PlanWorkerProcessor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn process(&mut self, request: PlanWorkerRequest) -> PlanWorkerResponse {
        let graph = if let Some(cached) = &self.cached
            && cached.environment_id == request.key.environment_id
            && cached.project_id == request.key.project_id
            && cached.draft_revision == request.key.draft_revision
            && cached.catalog_generation == request.key.catalog_generation
            && cached.source == request.source
            && cached.routing_context == request.routing_context
        {
            cached.graph.clone()
        } else {
            let parsed = parse_plan_document(&request.source, &request.routing_context);
            self.cached = Some(CachedPlanParse {
                environment_id: request.key.environment_id.clone(),
                project_id: request.key.project_id.clone(),
                draft_revision: request.key.draft_revision,
                catalog_generation: request.key.catalog_generation,
                source: request.source,
                routing_context: request.routing_context,
                graph: parsed.clone(),
            });
            parsed
        };
        let layout = layout_plan(&graph, request.key.orientation);
        let assignments = graph
            .routes
            .iter()
            .map(|(id, route)| {
                (
                    id.clone(),
                    ThreadAssignments {
                        run: route.run.clone(),
                        review: route.review.clone(),
                    },
                )
            })
            .collect();
        let ready = !graph
            .diagnostics
            .iter()
            .any(|d| d.severity == DiagnosticSeverity::Error);
        let diagnostics = graph.diagnostics.clone();

        PlanWorkerResponse {
            key: request.key,
            view_model: Some(PlanPreview {
                graph,
                layout,
                diagnostics,
                assignments,
                ready,
            }),
        }
    }
}

/// Deterministic coalescing state machine enforcing:
/// - at most 1 in-flight job + 1 latest pending revision,
/// - 120 ms debounce on raw typing edits,
/// - immediate dispatch on structured `PlanEdit`s via `canicode_plan::apply_plan_edit`,
/// - 6-tuple response validation `(request_id, environment_id, project_id, draft_revision, catalog_generation, orientation)`.
#[derive(Clone, Debug)]
pub struct PlanDraftCoordinator {
    environment_id: EnvironmentId,
    project_id: ProjectId,
    routing_context: RoutingContext,
    orientation: Orientation,
    source: String,
    revision: u64,
    catalog_generation: u64,
    view_model: Option<PlanPreview>,
    analyzing: bool,
    stale: bool,
    graph_current: bool,
    next_request_id: u64,
    in_flight: Option<PlanWorkerRequest>,
    pending_debounce_until_ms: Option<u64>,
    pending_ready: bool,
    debounce_ms: u64,
}

impl PlanDraftCoordinator {
    pub fn new(
        environment_id: EnvironmentId,
        project_id: ProjectId,
        routing_context: RoutingContext,
        orientation: Orientation,
        initial_source: String,
    ) -> Self {
        Self {
            environment_id,
            project_id,
            routing_context,
            orientation,
            source: initial_source,
            revision: 0,
            catalog_generation: 0,
            view_model: None,
            analyzing: true,
            stale: true,
            graph_current: false,
            next_request_id: 0,
            in_flight: None,
            pending_debounce_until_ms: None,
            pending_ready: false,
            debounce_ms: PLAN_TYPING_DEBOUNCE_MS,
        }
    }

    /// Starts initial analysis immediately upon mount/subscribe.
    pub fn start(&mut self, now_ms: u64) -> Option<PlanWorkerRequest> {
        self.schedule(false, now_ms)
    }

    pub fn snapshot(&self) -> PlanDraftSnapshot {
        PlanDraftSnapshot {
            environment_id: self.environment_id.clone(),
            project_id: self.project_id.clone(),
            source: self.source.clone(),
            revision: self.revision,
            catalog_generation: self.catalog_generation,
            orientation: self.orientation,
            view_model: self.view_model.clone(),
            analyzing: self.analyzing,
            stale: self.stale,
        }
    }

    pub fn in_flight_key(&self) -> Option<&PlanWorkerKey> {
        self.in_flight.as_ref().map(|req| &req.key)
    }

    pub fn has_pending_work(&self) -> bool {
        self.pending_ready || self.pending_debounce_until_ms.is_some()
    }

    /// Returns the millisecond deadline when the debounce timer should fire, if active.
    pub fn next_debounce_deadline_ms(&self) -> Option<u64> {
        self.pending_debounce_until_ms
    }

    /// Advances virtual/monotonic time and flushes a debounced edit if ready and no job is in flight.
    pub fn tick(&mut self, now_ms: u64) -> Option<PlanWorkerRequest> {
        if let Some(deadline) = self.pending_debounce_until_ms
            && now_ms >= deadline
        {
            self.pending_debounce_until_ms = None;
            self.pending_ready = true;
            return self.try_flush();
        }
        None
    }

    /// Updates orientation or routing context without incrementing `draft_revision`.
    pub fn configure(
        &mut self,
        next_orientation: Orientation,
        next_routing: RoutingContext,
        now_ms: u64,
    ) -> Option<PlanWorkerRequest> {
        let routing_changed = self.routing_context != next_routing;
        if !routing_changed && self.orientation == next_orientation {
            return None;
        }
        if routing_changed {
            self.catalog_generation += 1;
            self.graph_current = false;
        }
        self.routing_context = next_routing;
        self.orientation = next_orientation;
        self.analyzing = true;
        self.stale = true;
        self.schedule(false, now_ms)
    }

    /// Replaces source immediately (e.g. staged import or snapshot reset) without debounce.
    pub fn reset_source(&mut self, source: String, now_ms: u64) -> Option<PlanWorkerRequest> {
        self.replace_source(source, false, now_ms)
    }

    /// Applies a raw or structured edit.
    ///
    /// - `ReplaceSource`: debounced by `PLAN_TYPING_DEBOUNCE_MS`.
    /// - `Thread` / `MapRole` / `RefreshSummary`: applied synchronously via `canicode_plan::apply_plan_edit`
    ///   and dispatched immediately (cancelling any pending typing debounce).
    /// - Rejects stale `Thread` patches where `base_revision != self.revision`.
    pub fn apply_edit(
        &mut self,
        edit: PlanEdit,
        now_ms: u64,
    ) -> Result<Option<PlanWorkerRequest>, &'static str> {
        match edit {
            PlanEdit::ReplaceSource { source } => Ok(self.replace_source(source, true, now_ms)),
            PlanEdit::Thread {
                id,
                base_revision,
                patch,
            } => {
                if base_revision != self.revision {
                    return Err("stale_revision");
                }
                let document = self.current_document();
                let Some(thread) = document.threads.iter().find(|t| t.id == id) else {
                    return Err("missing_thread");
                };
                let run_model = match (patch.run_model, patch.run_role) {
                    (Some(Some(pin)), _) => Some(ModelChoice::Pin(pin)),
                    (Some(None), Some(role)) => Some(ModelChoice::Role(role)),
                    (Some(None), None) => Some(ModelChoice::Role(thread.run_role.clone())),
                    (None, Some(role)) => Some(ModelChoice::Role(role)),
                    (None, None) => None,
                };
                let review_model = match (patch.review_model, patch.review_role) {
                    (Some(Some(pin)), _) => Some(ModelChoice::Pin(pin)),
                    (Some(None), Some(role)) => Some(ModelChoice::Role(role)),
                    (Some(None), None) => Some(ModelChoice::Role(thread.review_role.clone())),
                    (None, Some(role)) => Some(ModelChoice::Role(role)),
                    (None, None) => None,
                };
                let source_patch = PlanSourcePatch::UpdateThread {
                    original_source: None,
                    thread_id: id,
                    changes: ThreadChanges {
                        title: patch.title,
                        declared_wave: patch.declared_wave,
                        depends_on: patch.depends_on,
                        owned_files: patch.owned_files,
                        read_only_refs: patch.read_only_refs,
                        est_peak_context: patch.est_peak_context,
                        run_why: patch.run_why,
                        review_why: patch.review_why,
                        prompt: patch.prompt,
                        run_model,
                        review_model,
                    },
                };
                let updated = apply_plan_edit(&self.source, &document, &source_patch)
                    .map_err(|_| "patch_failed")?;
                Ok(self.replace_source(updated, false, now_ms))
            }
            PlanEdit::MapRole { role, pin } => {
                let document = self.current_document();
                let to = match pin {
                    Some(pin) => ModelChoice::Pin(pin),
                    None => ModelChoice::Role(role.clone()),
                };
                let source_patch = PlanSourcePatch::RemapRole {
                    original_source: None,
                    role,
                    to,
                };
                let updated = apply_plan_edit(&self.source, &document, &source_patch)
                    .map_err(|_| "patch_failed")?;
                Ok(self.replace_source(updated, false, now_ms))
            }
            PlanEdit::RefreshSummary => {
                let Some(preview) = self.view_model.as_ref().filter(|_| self.graph_current) else {
                    return Err("graph_not_current");
                };
                let waves = preview.graph.analysis.waves.clone();
                let document = preview.graph.document.clone();
                let source_patch = PlanSourcePatch::RefreshSummary {
                    original_source: None,
                    waves,
                    models: None,
                };
                let updated = apply_plan_edit(&self.source, &document, &source_patch)
                    .map_err(|_| "patch_failed")?;
                Ok(self.replace_source(updated, false, now_ms))
            }
        }
    }

    /// Processes a worker response, enforcing exact 6-tuple key matching.
    ///
    /// Returns `(outcome, next_request_if_flushed)`.
    pub fn receive_response(
        &mut self,
        response: PlanWorkerResponse,
    ) -> (ResponseOutcome, Option<PlanWorkerRequest>) {
        let Some(active) = &self.in_flight else {
            return (ResponseOutcome::DiscardedStale, None);
        };
        if response.key != active.key
            || response.key.environment_id != self.environment_id
            || response.key.project_id != self.project_id
        {
            return (ResponseOutcome::DiscardedStale, None);
        }

        let completed_request_id = active.key.request_id;
        self.in_flight = None;

        // If a newer request was scheduled while this job was in flight, discard its view model
        // and flush the single latest pending job (unless still waiting for debounce timer).
        if completed_request_id != self.next_request_id {
            let next = self.try_flush();
            return (ResponseOutcome::SupersededAndFlushed, next);
        }

        // Verify the reply still matches the latest revision, catalog generation, and orientation.
        if response.key.draft_revision != self.revision
            || response.key.catalog_generation != self.catalog_generation
            || response.key.orientation != self.orientation
        {
            self.pending_ready = true;
            let next = self.try_flush();
            return (ResponseOutcome::SupersededAndFlushed, next);
        }

        self.view_model = match (self.graph_current, self.view_model.take(), response.view_model) {
            (true, Some(mut existing), Some(incoming)) => {
                existing.layout = incoming.layout;
                Some(existing)
            }
            (_, _, incoming) => incoming,
        };
        self.analyzing = false;
        self.stale = false;
        self.graph_current = self.view_model.is_some();

        (ResponseOutcome::Accepted, None)
    }

    /// Releases the in-flight slot if the worker failed or crashed, flushing any superseded pending job.
    pub fn handle_worker_failure(&mut self, failed_request_id: u64) -> Option<PlanWorkerRequest> {
        let active = self.in_flight.as_ref()?;
        if active.key.request_id != failed_request_id {
            return None;
        }
        let superseded = active.key.request_id != self.next_request_id;
        self.in_flight = None;
        if superseded {
            self.try_flush()
        } else {
            self.analyzing = false;
            self.stale = true;
            None
        }
    }

    fn current_document(&self) -> PlanDocument {
        if self.graph_current
            && let Some(preview) = &self.view_model
        {
            return preview.graph.document.clone();
        }
        scan_plan(&self.source).document
    }

    fn replace_source(
        &mut self,
        source: String,
        debounce: bool,
        now_ms: u64,
    ) -> Option<PlanWorkerRequest> {
        if source == self.source {
            return None;
        }
        self.graph_current = false;
        self.source = source;
        self.revision += 1;
        self.analyzing = true;
        self.stale = true;
        self.schedule(debounce, now_ms)
    }

    fn schedule(&mut self, debounce: bool, now_ms: u64) -> Option<PlanWorkerRequest> {
        self.next_request_id = NEXT_PLAN_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
        if debounce {
            self.pending_ready = false;
            self.pending_debounce_until_ms = Some(now_ms.saturating_add(self.debounce_ms));
            None
        } else {
            self.pending_debounce_until_ms = None;
            self.pending_ready = true;
            self.try_flush()
        }
    }

    fn try_flush(&mut self) -> Option<PlanWorkerRequest> {
        if self.in_flight.is_some() || !self.pending_ready || self.pending_debounce_until_ms.is_some()
        {
            return None;
        }
        self.pending_ready = false;
        let request = PlanWorkerRequest {
            key: PlanWorkerKey {
                request_id: self.next_request_id,
                environment_id: self.environment_id.clone(),
                project_id: self.project_id.clone(),
                draft_revision: self.revision,
                catalog_generation: self.catalog_generation,
                orientation: self.orientation,
            },
            source: self.source.clone(),
            routing_context: self.routing_context.clone(),
        };
        self.in_flight = Some(request.clone());
        Some(request)
    }
}

/// Real background OS-thread worker for GPUI desktop execution plans so Markdown parsing
/// and DAG layout never block the UI thread.
pub struct OffThreadPlanWorker {
    tx: Option<mpsc::Sender<PlanWorkerRequest>>,
    rx: mpsc::Receiver<PlanWorkerResponse>,
    handle: Option<JoinHandle<()>>,
}

impl OffThreadPlanWorker {
    pub fn spawn() -> Self {
        let (req_tx, req_rx) = mpsc::channel::<PlanWorkerRequest>();
        let (resp_tx, resp_rx) = mpsc::channel::<PlanWorkerResponse>();
        let handle = thread::Builder::new()
            .name("canicode-plan-worker".to_string())
            .spawn(move || {
                let mut processor = PlanWorkerProcessor::new();
                while let Ok(request) = req_rx.recv() {
                    let response = processor.process(request);
                    if resp_tx.send(response).is_err() {
                        break;
                    }
                }
            })
            .expect("spawn canicode-plan-worker thread");
        Self {
            tx: Some(req_tx),
            rx: resp_rx,
            handle: Some(handle),
        }
    }

    pub fn submit(&self, request: PlanWorkerRequest) -> Result<(), PlanWorkerRequest> {
        match &self.tx {
            Some(tx) => tx.send(request).map_err(|err| err.0),
            None => Err(request),
        }
    }

    pub fn try_recv(&self) -> Option<PlanWorkerResponse> {
        self.rx.try_recv().ok()
    }

    pub fn recv(&self) -> Option<PlanWorkerResponse> {
        self.rx.recv().ok()
    }
}

impl Drop for OffThreadPlanWorker {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use canicode_plan::{
        BUILTIN_MODEL_ROLES, CatalogModel, ModelRolePin, ProviderOptionChoice,
        ProviderOptionDescriptor, ProviderOptionRole,
    };

    use super::*;

    fn env_id(s: &str) -> EnvironmentId {
        EnvironmentId::new(s).expect("env id")
    }

    fn proj_id(s: &str) -> ProjectId {
        ProjectId::new(s).expect("project id")
    }

    const GOLDEN: &str = include_str!("../../../../canicode-plan/tests/fixtures/26-thread-plan.txt");

    fn golden_routing() -> RoutingContext {
        let instance_id = "ohmypi".to_string();
        let model = "openai-codex/gpt-6.3-astra".to_string();
        let defaults = BUILTIN_MODEL_ROLES
            .iter()
            .copied()
            .map(|role| ModelRolePin {
                role: role.to_string(),
                pin: [instance_id.clone(), model.clone(), "high".to_string()],
            })
            .collect();
        RoutingContext {
            catalog: vec![CatalogModel {
                instance_id,
                model,
                option_descriptors: vec![ProviderOptionDescriptor::Select {
                    id: "reasoningEffort".to_string(),
                    label: "Reasoning".to_string(),
                    description: None,
                    options: vec![
                        ProviderOptionChoice {
                            id: "medium".to_string(),
                            label: "Medium".to_string(),
                            description: None,
                            is_default: None,
                        },
                        ProviderOptionChoice {
                            id: "high".to_string(),
                            label: "High".to_string(),
                            description: None,
                            is_default: Some(true),
                        },
                        ProviderOptionChoice {
                            id: "xhigh".to_string(),
                            label: "Extra High".to_string(),
                            description: None,
                            is_default: None,
                        },
                    ],
                    current_value: Some("high".to_string()),
                    prompt_injected_values: None,
                    role: Some(ProviderOptionRole::Reasoning),
                }],
                default_options: None,
                option_id: Some("reasoningEffort".to_string()),
                efforts: Some(vec![
                    "medium".to_string(),
                    "high".to_string(),
                    "xhigh".to_string(),
                ]),
                review_efforts: Some(vec!["high".to_string(), "xhigh".to_string()]),
            }],
            defaults,
            unavailable_roles: None,
            project_default: None,
            policy_required: None,
            roles_revision: 1,
            policy_snapshot: Some("policy-v1".to_string()),
        }
    }

    #[test]
    fn rapid_keystrokes_coalesce_to_one_in_flight_plus_one_latest_pending_with_120ms_debounce() {
        let golden = GOLDEN;
        let mut coord = PlanDraftCoordinator::new(
            env_id("env-1"),
            proj_id("proj-1"),
            golden_routing(),
            Orientation::Lr,
            golden.to_owned(),
        );
        let mut worker = PlanWorkerProcessor::new();

        // Initial mount dispatches job 1 immediately.
        let req1 = coord.start(0).expect("initial job dispatched");
        assert!(req1.key.request_id >= 1);
        assert_eq!(req1.key.draft_revision, 0);

        // Rapid typing while job 1 is in flight never dispatches a second concurrent job.
        for i in 1..=5 {
            let next = coord
                .apply_edit(
                    PlanEdit::ReplaceSource {
                        source: format!("{golden}\n<!-- edit {i} -->"),
                    },
                    i * 20,
                )
                .expect("replace source");
            assert!(next.is_none(), "must not exceed 1 in-flight job");
        }
        assert_eq!(coord.snapshot().revision, 5);
        assert_eq!(coord.next_debounce_deadline_ms(), Some(100 + 120));

        // Job 1 finishes while debounce timer hasn't expired yet -> superseded, waits for timer.
        let resp1 = worker.process(req1);
        let (outcome1, flushed1) = coord.receive_response(resp1);
        assert_eq!(outcome1, ResponseOutcome::SupersededAndFlushed);
        assert!(flushed1.is_none());
        assert!(coord.snapshot().stale);

        // At 219 ms still debouncing.
        assert!(coord.tick(219).is_none());
        // At 220 ms exactly one coalesced job for revision 5 is dispatched.
        let req2 = coord.tick(220).expect("coalesced revision 5 dispatched");
        assert_eq!(req2.key.draft_revision, 5);
        assert!(req2.source.ends_with("<!-- edit 5 -->"));

        let resp2 = worker.process(req2);
        let (outcome2, flushed2) = coord.receive_response(resp2);
        assert_eq!(outcome2, ResponseOutcome::Accepted);
        assert!(flushed2.is_none());
        let snap = coord.snapshot();
        assert!(!snap.analyzing);
        assert!(!snap.stale);
        assert_eq!(snap.view_model.as_ref().expect("preview").graph.document.threads.len(), 26);
    }

    #[test]
    fn discards_out_of_order_and_6_tuple_mismatched_responses() {
        let golden = GOLDEN;
        let mut coord = PlanDraftCoordinator::new(
            env_id("env-1"),
            proj_id("proj-1"),
            golden_routing(),
            Orientation::Lr,
            golden.to_owned(),
        );
        let mut worker = PlanWorkerProcessor::new();

        let req1 = coord.start(0).expect("job 1");
        let resp1 = worker.process(req1.clone());

        // Trigger two immediate resets while job 1 is in flight -> only 1 pending latest kept.
        assert!(coord.reset_source(format!("{golden}\n<!-- v1 -->"), 10).is_none());
        assert!(coord.reset_source(format!("{golden}\n<!-- v2 -->"), 20).is_none());

        // Completing job 1 discards its payload and immediately flushes revision 2.
        let (outcome, req2) = coord.receive_response(resp1.clone());
        assert_eq!(outcome, ResponseOutcome::SupersededAndFlushed);
        let req2 = req2.expect("latest pending flushed");
        assert_eq!(req2.key.draft_revision, 2);

        let good_resp2 = worker.process(req2.clone());

        // Out-of-order duplicate of req1 is discarded.
        assert_eq!(
            coord.receive_response(resp1).0,
            ResponseOutcome::DiscardedStale
        );

        // Every single field of the 6-tuple mismatch is discarded:
        // 1. request_id
        let mut bad = good_resp2.clone();
        bad.key.request_id += 99;
        assert_eq!(coord.receive_response(bad).0, ResponseOutcome::DiscardedStale);

        // 2. environment_id
        let mut bad = good_resp2.clone();
        bad.key.environment_id = env_id("env-other");
        assert_eq!(coord.receive_response(bad).0, ResponseOutcome::DiscardedStale);

        // 3. project_id
        let mut bad = good_resp2.clone();
        bad.key.project_id = proj_id("proj-other");
        assert_eq!(coord.receive_response(bad).0, ResponseOutcome::DiscardedStale);

        // 4. draft_revision
        let mut bad = good_resp2.clone();
        bad.key.draft_revision = 1;
        assert_eq!(coord.receive_response(bad).0, ResponseOutcome::DiscardedStale);

        // 5. catalog_generation
        let mut bad = good_resp2.clone();
        bad.key.catalog_generation += 1;
        assert_eq!(coord.receive_response(bad).0, ResponseOutcome::DiscardedStale);

        // 6. orientation
        let mut bad = good_resp2.clone();
        bad.key.orientation = Orientation::Tb;
        assert_eq!(coord.receive_response(bad).0, ResponseOutcome::DiscardedStale);

        // Exact matching response is accepted.
        let (final_outcome, _) = coord.receive_response(good_resp2);
        assert_eq!(final_outcome, ResponseOutcome::Accepted);
        assert!(!coord.snapshot().analyzing);
        assert!(!coord.snapshot().stale);
    }

    #[test]
    fn immediate_structured_plan_edit_dispatch_and_stale_revision_rejection_on_golden_plan() {
        let golden = GOLDEN;
        let mut coord = PlanDraftCoordinator::new(
            env_id("env-1"),
            proj_id("proj-1"),
            golden_routing(),
            Orientation::Lr,
            golden.to_owned(),
        );
        let worker = OffThreadPlanWorker::spawn();

        let req1 = coord.start(0).expect("initial job");
        worker.submit(req1).expect("submit initial");
        let resp1 = worker.recv().expect("receive initial");
        assert_eq!(coord.receive_response(resp1).0, ResponseOutcome::Accepted);

        let preview = coord.snapshot().view_model.expect("golden preview");
        assert_eq!(preview.graph.document.threads.len(), 26);
        let first_id = preview.graph.document.threads[0].id.clone();

        // Start a debounced raw edit -> revision becomes 1.
        assert!(
            coord
                .apply_edit(
                    PlanEdit::ReplaceSource {
                        source: format!("{golden}\n"),
                    },
                    10,
                )
                .expect("replace")
                .is_none()
        );
        assert_eq!(coord.snapshot().revision, 1);

        // Stale inspector edit referencing base_revision 0 is rejected synchronously.
        let stale_err = coord.apply_edit(
            PlanEdit::Thread {
                id: first_id.clone(),
                base_revision: 0,
                patch: ThreadInspectorPatch {
                    title: Some("Stale Title".to_string()),
                    ..Default::default()
                },
            },
            15,
        );
        assert_eq!(stale_err.unwrap_err(), "stale_revision");
        assert_eq!(coord.snapshot().revision, 1);

        // Current structured edit at base_revision 1 applies via apply_plan_edit and dispatches IMMEDIATELY
        // without waiting for the 120 ms typing debounce.
        let req2 = coord
            .apply_edit(
                PlanEdit::Thread {
                    id: first_id.clone(),
                    base_revision: 1,
                    patch: ThreadInspectorPatch {
                        title: Some("Updated Contract Title".to_string()),
                        ..Default::default()
                    },
                },
                20,
            )
            .expect("structured edit accepted")
            .expect("structured edit dispatched immediately");
        assert_eq!(req2.key.draft_revision, 2);
        assert!(coord.next_debounce_deadline_ms().is_none());

        worker.submit(req2).expect("submit structured");
        let resp2 = worker.recv().expect("receive structured");
        assert_eq!(coord.receive_response(resp2).0, ResponseOutcome::Accepted);

        let updated_thread = coord
            .snapshot()
            .view_model
            .expect("updated preview")
            .graph
            .document
            .threads
            .into_iter()
            .find(|t| t.id == first_id)
            .expect("thread present");
        assert_eq!(updated_thread.title, "Updated Contract Title");
    }

    #[test]
    fn orientation_change_reuses_parsed_graph_and_invalidates_catalog_cleanly() {
        let mut coord = PlanDraftCoordinator::new(
            env_id("env-1"),
            proj_id("proj-1"),
            golden_routing(),
            Orientation::Lr,
            GOLDEN.to_owned(),
        );
        let mut processor = PlanWorkerProcessor::new();

        let req1 = coord.start(0).expect("initial");
        let resp1 = processor.process(req1);
        assert_eq!(coord.receive_response(resp1).0, ResponseOutcome::Accepted);
        let lr_bounds = coord.snapshot().view_model.expect("lr").layout.bounds;

        // Orientation-only switch preserves draft_revision and catalog_generation.
        let req2 = coord
            .configure(Orientation::Tb, golden_routing(), 50)
            .expect("tb dispatch");
        assert_eq!(req2.key.draft_revision, 0);
        assert_eq!(req2.key.catalog_generation, 0);
        assert_eq!(req2.key.orientation, Orientation::Tb);
        let resp2 = processor.process(req2);
        assert_eq!(coord.receive_response(resp2).0, ResponseOutcome::Accepted);
        let tb_bounds = coord.snapshot().view_model.expect("tb").layout.bounds;
        assert_ne!(lr_bounds, tb_bounds);
    }

    #[test]
    fn worker_failure_releases_in_flight_slot_and_flushes_pending_revision() {
        let mut coord = PlanDraftCoordinator::new(
            env_id("env-1"),
            proj_id("proj-1"),
            golden_routing(),
            Orientation::Lr,
            "# Plan\n".to_string(),
        );
        let req1 = coord.start(0).expect("initial");
        assert!(coord.reset_source("# Plan v2\n".to_string(), 10).is_none());

        // Failure of an unknown request_id is ignored.
        assert!(coord.handle_worker_failure(req1.key.request_id + 42).is_none());

        // Failure of active req1 flushes the pending revision immediately.
        let req2 = coord
            .handle_worker_failure(req1.key.request_id)
            .expect("flushed after worker failure");
        assert_eq!(req2.key.draft_revision, 1);
        assert_eq!(req2.source, "# Plan v2\n");

        // Failure with no pending revision clears analyzing and keeps stale=true.
        assert!(coord.handle_worker_failure(req2.key.request_id).is_none());
        let snap = coord.snapshot();
        assert!(!snap.analyzing);
        assert!(snap.stale);
    }

    #[test]
    fn remounted_coordinator_never_reuses_stale_cache_or_accepts_previous_instance_reply() {
        let mut processor = PlanWorkerProcessor::new();

        let mut coord_a = PlanDraftCoordinator::new(
            env_id("env-1"),
            proj_id("proj-1"),
            golden_routing(),
            Orientation::Lr,
            "# Plan A\n## Section B — Contract\n**Thread 1: Alpha**\n".to_string(),
        );
        let req_a = coord_a.start(0).expect("req A");
        let resp_a = processor.process(req_a.clone());

        // Remount a second coordinator for the same (env, project) with a different source.
        let mut coord_b = PlanDraftCoordinator::new(
            env_id("env-1"),
            proj_id("proj-1"),
            golden_routing(),
            Orientation::Lr,
            "# Plan B\n## Section B — Contract\n**Thread 1: Beta**\n".to_string(),
        );
        let req_b = coord_b.start(10).expect("req B");
        assert_ne!(req_a.key.request_id, req_b.key.request_id);

        // Late reply from coordinator A must be discarded by coordinator B.
        assert_eq!(
            coord_b.receive_response(resp_a).0,
            ResponseOutcome::DiscardedStale
        );

        // Processor must NOT serve A's cached graph for B despite matching (env, proj, rev=0, gen=0).
        let resp_b = processor.process(req_b);
        assert_eq!(coord_b.receive_response(resp_b).0, ResponseOutcome::Accepted);
        let title = coord_b
            .snapshot()
            .view_model
            .expect("B preview")
            .graph
            .document
            .title;
        assert_eq!(title, "Plan B");
    }

    #[test]
    fn thread_inspector_patch_serde_roundtrip_preserves_explicit_clear_operations() {
        let patch = ThreadInspectorPatch {
            declared_wave: Some(None),
            run_model: Some(None),
            review_model: Some(Some([
                "ohmypi".to_string(),
                "openai-codex/gpt-6.3-astra".to_string(),
                "xhigh".to_string(),
            ])),
            title: None,
            ..Default::default()
        };
        let json = serde_json::to_string(&patch).expect("serialize");
        assert!(json.contains("\"declaredWave\":null"));
        assert!(json.contains("\"runModel\":null"));
        assert!(!json.contains("\"title\""));
        let decoded: ThreadInspectorPatch = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded.declared_wave, Some(None));
        assert_eq!(decoded.run_model, Some(None));
        assert_eq!(decoded.review_model, patch.review_model);
        assert_eq!(decoded.title, None);
    }
}
