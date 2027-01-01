//! Desktop workspace shell mounting all five `canicode_ext` extension slots onto the generic
//! `canicode-ui` chrome (`SidebarView`, `TimelineView`, composer, settings, and thread panels).

use std::{collections::HashMap, sync::Arc};

use canicode_plan::RoutingContext;
use canicode_protocol::{
    composer_draft::SyncedComposerDraftKey,
    execution_plans::{ExecutionPlansCheckInput, PolicyCommissioningReport},
    execution_runs::{ExecutionMaxConcurrency, ExecutionRunsGetInput},
    primitives::{EnvironmentId, ExecutionRunId, GitRefName, PlanThreadId, ProjectId, ThreadId, TrimmedNonEmptyString},
    rpc::ServerConfig,
};
use serde_json::Value;
use t3_client::{
    draft_sync::ComposerDraftSyncEngine,
    row_models::SidebarRowModel,
    theme::{ThemePreset, default_dark_theme},
};

use crate::canicode_ext::{
    CanicodeExtensionBundle, ComposerActionBarExtensionView, ComposerActionBarSlot,
    ExecutionPlanRouteMatch, ExtensionRouteDescriptor, RouteRegistrySlot, SettingsTabDescriptor,
    SettingsTabSlot, SidebarHeaderExtensionView, SidebarHeaderSlot, ThreadPanelExtensionView,
    ThreadPanelSlot,
    autopilot::{
        AutopilotSettingsModel, LoopModeState, LoopSlashCommand, WorkspaceSidePanelsState,
        matches_ctrl_shift_n, parse_loop_slash_command,
    },
    composer_plan_action::{
        ComposerFileAttachment, ComposerPlanActionController, ComposerPlanActionInput,
        ComposerPlanTriggerOutcome, ComposerRouteKind,
    },
    execution_plan::{
        CommissioningBannerModel, ExecutionAction, ExecutionCommand, ExecutionPlanCapabilities,
        ExecutionPlanStudio, ExecutionUpdate, ExternalGateDialog, PlanImportStore,
        PlanWorkerProcessor, ReadinessBarModel, StudioPane, ThreadInspectorView, run_drawer,
    },
    i18n::Locale,
    thread_work_panels::{DelegationWorkInput, PendingThreadWorkflow, TodoStep},
    tools_settings::{ToolCapabilityEntry, ToolsSettingsPanelModel, sanitize_safe_ui_text},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorkspaceRoute {
    Thread,
    ExecutionPlans(ExecutionPlanRouteMatch),
    Settings { tab: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorkspaceShortcutAction {
    None,
    NewLocalThread,
    PreviewMultiThreadPlan,
    FocusSearch,
    OpenSettings,
    OpenExecutionPlans,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComposerSubmitOutcome {
    Empty,
    LoopCommand(LoopSlashCommand),
    Prompt(String),
}

#[derive(Default)]
struct ParkedComposer {
    text: String,
    attachments: Vec<ComposerFileAttachment>,
    loop_state: LoopModeState,
}

pub struct DesktopWorkspaceModel<E = CanicodeExtensionBundle> {
    pub extensions: E,
    pub locale: Locale,
    pub theme: ThemePreset,
    pub available_themes: Vec<ThemePreset>,
    pub environment_themes: Vec<Value>,
    pub capabilities: ExecutionPlanCapabilities,
    pub active_route: WorkspaceRoute,
    pub studio: ExecutionPlanStudio,
    execution_epoch: u64,
    pub plan_import_store: PlanImportStore,
    pub plan_action_controller: ComposerPlanActionController,
    pub plan_processor: PlanWorkerProcessor,
    pub loop_state: LoopModeState,
    pub autopilot_settings: AutopilotSettingsModel,
    pub tool_capabilities: Vec<ToolCapabilityEntry>,
    pub todo_steps: Vec<TodoStep>,
    pub todo_expanded: bool,
    pub pending_workflow: PendingThreadWorkflow,
    pub delegations: Vec<DelegationWorkInput>,
    pub workspace_panels: WorkspaceSidePanelsState,
    pub composer_text: String,
    pub composer_attachments: Vec<ComposerFileAttachment>,
    pub composer_route_kind: ComposerRouteKind,
    pub composer_send_held: bool,
    pub is_send_busy: bool,
    pub voice_transcription_active: bool,
    pub hidden_thread: bool,
    pub composer_status_notice: Option<String>,
    pub connection_banner: Option<String>,
    pub server_label: String,
    pub enrollment_required: bool,
    pub migrated_draft_count: usize,
    pub recovery_draft_count: usize,
    pub active_environment_id: EnvironmentId,
    pub active_project_id: ProjectId,
    pub active_thread_id: Option<ThreadId>,
    pub sidebar_rows: Arc<[Arc<SidebarRowModel>]>,
    pub search_query: String,
    pub search_focused: bool,
    pub terminal_focused: bool,
    pub terminal_lines: Vec<String>,
    pub pending_operator_request_count: usize,
    pub local_echo_count: u64,
    local_environment_id: EnvironmentId,
    base_themes: Option<(ThemePreset, Vec<ThemePreset>)>,
    parked: HashMap<(EnvironmentId, Option<ThreadId>), ParkedComposer>,
    pub draft_engine: Option<ComposerDraftSyncEngine>,
}

impl<E> DesktopWorkspaceModel<E>
where
    E: SidebarHeaderSlot
        + ComposerActionBarSlot
        + RouteRegistrySlot
        + SettingsTabSlot
        + ThreadPanelSlot,
{
    pub fn new(
        extensions: E,
        environment_id: EnvironmentId,
        project_id: ProjectId,
        locale: Locale,
    ) -> Self {
        let capabilities = ExecutionPlanCapabilities::default();
        let studio = ExecutionPlanStudio::new(
            environment_id.clone(),
            project_id.clone(),
            RoutingContext::default(),
            String::new(),
            capabilities,
            locale,
        );
        let theme = default_dark_theme();
        Self {
            extensions,
            locale,
            available_themes: vec![theme.clone()],
            theme,
            environment_themes: Vec::new(),
            capabilities,
            active_route: WorkspaceRoute::Thread,
            studio,
            execution_epoch: 0,
            plan_import_store: PlanImportStore::default(),
            plan_action_controller: ComposerPlanActionController::new(),
            plan_processor: PlanWorkerProcessor::default(),
            loop_state: LoopModeState::default(),
            autopilot_settings: AutopilotSettingsModel::default(),
            tool_capabilities: Vec::new(),
            todo_steps: Vec::new(),
            todo_expanded: false,
            pending_workflow: PendingThreadWorkflow::default(),
            delegations: Vec::new(),
            workspace_panels: WorkspaceSidePanelsState::default(),
            composer_text: String::new(),
            composer_attachments: Vec::new(),
            composer_route_kind: ComposerRouteKind::Draft,
            composer_send_held: false,
            is_send_busy: false,
            voice_transcription_active: false,
            hidden_thread: false,
            composer_status_notice: None,
            connection_banner: None,
            server_label: "local".to_string(),
            enrollment_required: false,
            migrated_draft_count: 0,
            recovery_draft_count: 0,
            local_environment_id: environment_id.clone(),
            base_themes: None,
            parked: HashMap::new(),
            draft_engine: None,
            active_environment_id: environment_id,
            active_project_id: project_id,
            active_thread_id: None,
            sidebar_rows: Arc::from([]),
            search_query: String::new(),
            search_focused: false,
            terminal_focused: false,
            terminal_lines: Vec::new(),
            pending_operator_request_count: 0,
            local_echo_count: 0,
        }
    }

    /// Slot 1: Sidebar header extension contributions (outside the 32px virtual list).
    pub fn sidebar_header_view(&self) -> SidebarHeaderExtensionView {
        self.extensions.sidebar_header_view(
            self.locale,
            self.capabilities,
            self.pending_operator_request_count,
            self.autopilot_settings.enabled,
        )
    }

    pub fn composer_plan_input(&self) -> ComposerPlanActionInput {
        let target_key = self
            .active_thread_id
            .as_ref()
            .map(|id| format!("thread:{}", id.as_str()))
            .unwrap_or_else(|| format!("draft:{}", self.active_project_id.as_str()));
        ComposerPlanActionInput {
            route_kind: self.composer_route_kind,
            environment_id: self.active_environment_id.clone(),
            active_project_id: Some(self.active_project_id.clone()),
            target_key,
            prompt: self.composer_text.clone(),
            attachments: self.composer_attachments.clone(),
            composer_send_held: self.composer_send_held,
            is_send_busy: self.is_send_busy,
            voice_transcription_active: self.voice_transcription_active,
            hidden_thread: self.hidden_thread,
            locale: self.locale,
        }
    }

    /// Slot 2: Composer action bar contributions (`"Preview multi-thread plan"` + `/loop N` pill).
    pub fn composer_action_bar_view(&self) -> ComposerActionBarExtensionView {
        let input = self.composer_plan_input();
        self.extensions
            .composer_action_bar_view(&input, &self.loop_state, self.autopilot_settings.enabled)
    }

    /// Trigger `"Preview multi-thread plan"`: stages an opaque token and navigates via Slot 3.
    pub fn trigger_preview_multi_thread_plan(&mut self, now_ms: u64) -> ComposerPlanTriggerOutcome {
        let input = self.composer_plan_input();
        let outcome =
            self.plan_action_controller
                .trigger(&input, &mut self.plan_import_store, now_ms);
        match &outcome {
            ComposerPlanTriggerOutcome::Navigate(nav) => {
                self.composer_status_notice = None;
                let _ = self.open_execution_plans_route(
                    nav.environment_id.clone(),
                    nav.project_id.clone(),
                    Some(&nav.import_token),
                    now_ms,
                );
            }
            ComposerPlanTriggerOutcome::Rejected { toast_message, .. } => {
                self.composer_status_notice = Some(toast_message.clone());
            }
            ComposerPlanTriggerOutcome::IgnoredDisabledOrStale => {}
        }
        outcome
    }

    /// Slot 3: Registered extension routes (`/execution-plans`).
    pub fn registered_routes(&self) -> Vec<ExtensionRouteDescriptor> {
        self.extensions.registered_routes(self.locale)
    }

    /// Slot 3: Navigate to `/execution-plans`, consuming any opaque `importToken`.
    pub fn open_execution_plans_route(
        &mut self,
        environment_id: EnvironmentId,
        project_id: ProjectId,
        import_token: Option<&str>,
        now_ms: u64,
    ) -> Result<ExecutionPlanRouteMatch, &'static str> {
        let route_match = self.extensions.match_execution_plans_route(
            environment_id.clone(),
            project_id.clone(),
            import_token,
        )?;
        if self.active_environment_id != environment_id {
            self.switch_composer(environment_id.clone(), None);
        }
        self.active_project_id = project_id.clone();
        let snap = self.studio.coordinator.snapshot();
        if snap.project_id != project_id {
            self.execution_epoch += 1;
            let commissioning = self.studio.commissioning.clone();
            let connected = self.studio.connected;
            let can_operate = self.studio.can_operate;
            self.studio = ExecutionPlanStudio::new(
                environment_id,
                project_id,
                RoutingContext::default(),
                String::new(),
                self.capabilities,
                self.locale,
            );
            self.studio.commissioning = commissioning;
            self.studio.connected = connected;
            self.set_active_execution_permission(can_operate);
        }
        if let Some(staged) =
            self.extensions
                .consume_route_import(&mut self.plan_import_store, &route_match, now_ms)
        {
            let rev = self.studio.coordinator.snapshot().revision + 1;
            self.execution_epoch += 1;
            self.studio.run_drawer = run_drawer::ExecutionRunDrawerState::new(
                self.capabilities.execution_runs_v1, self.studio.can_operate, Default::default(),
            );
            self.studio.inspector.select(None, rev);
            self.studio.active_pane = StudioPane::Canvas;
            if let Some(req) = self.studio.coordinator.reset_source(staged.source, now_ms) {
                let response = self.plan_processor.process(req);
                let _ = self.studio.coordinator.receive_response(response);
            }
        }
        self.active_route = WorkspaceRoute::ExecutionPlans(route_match.clone());
        Ok(route_match)
    }

    /// Permissions come from the authenticated session, not the server's feature flags.
    pub fn set_execution_permission(&mut self, environment: &EnvironmentId, can_operate: bool) {
        if *environment == self.active_environment_id {
            self.set_active_execution_permission(can_operate);
        }
    }

    fn set_active_execution_permission(&mut self, can_operate: bool) {
        self.studio.can_operate = can_operate;
        self.studio.run_drawer.set_can_operate(can_operate);
    }

    pub fn execution_blocked(&self, action: &ExecutionAction) -> Option<&'static str> {
        use ExecutionAction::*;
        let studio = &self.studio;
        if studio.inspector.dirty && matches!(action, SelectThread(_) | SelectGate(_) | InspectFailure(_) | Prepare | Start | Reconnect) {
            return Some("Apply or discard inspector edits first.");
        }
        if !matches!(action, SelectThread(_) | InspectFailure(_) | SelectGate(_) | DismissGate | Export(_)) {
            if !studio.connected && !matches!(action, Reconnect) {
                return Some("Reconnect to the environment.");
            }
            if !studio.can_operate && !matches!(action, Reconnect) {
                return Some("Operator permission required.");
            }
        }
        if matches!(action, Prepare) {
            let ready = if let Some(plan) = &studio.run_drawer.plan {
                !plan.source.trim().is_empty()
            } else {
                let snap = studio.coordinator.snapshot();
                !snap.source.trim().is_empty() && !snap.analyzing && !snap.stale
            };
            if !studio.capabilities.execution_plans_v1 || studio.check_pending || !ready {
                return Some("Wait for a plan to be ready for validation.");
            }
        }
        studio.run_drawer.blocked_reason(action)
    }

    pub fn dispatch_execution(
        &mut self, action: ExecutionAction, request_id: &str,
    ) -> Result<Option<ExecutionCommand>, &'static str> {
        use ExecutionAction::*;
        use ExecutionCommand as Cmd;
        if let Some(reason) = self.execution_blocked(&action) {
            return Err(reason);
        }
        let studio = &mut self.studio;
        let drawer = &mut studio.run_drawer;
        let project_id = self.active_project_id.clone();
        let command = match &action {
            Prepare => Cmd::Prepare(ExecutionPlansCheckInput {
                project_id,
                source: drawer.plan.as_ref().map_or_else(
                    || studio.coordinator.snapshot().source, |plan| plan.source.clone(),
                ),
                source_thread_id: if drawer.plan.is_none() { self.active_thread_id.clone() } else { None },
            }, TrimmedNonEmptyString::new(request_id)?),
            Start => {
                let plan = drawer.plan.as_ref().ok_or("Prepare a plan first.")?;
                let compiled = &plan.compiled.plan;
                Cmd::Start(drawer.build_start_input(
                    project_id, TrimmedNonEmptyString::new(request_id)?,
                    TrimmedNonEmptyString::new(plan.plan_id.as_str())?, GitRefName::new(&drawer.branch)?,
                    ExecutionMaxConcurrency::new(drawer.concurrency)?, compiled.roles_revision,
                    compiled.policy_snapshot.clone(),
                ).ok_or("Cannot start execution.")?)
            }
            Pause => Cmd::Pause(drawer.build_pause_input().ok_or("Cannot pause.")?),
            Resume => Cmd::Resume(drawer.build_resume_input().ok_or("Cannot resume.")?),
            Cancel => Cmd::Cancel(drawer.build_cancel_input().ok_or("Cannot cancel.")?),
            Retry(id) => Cmd::Retry(drawer.build_retry_node_input(id).ok_or("Cannot retry.")?),
            InspectFailure(id) | SelectThread(id) => {
                studio.inspector.select(Some(id.to_string()), studio.coordinator.snapshot().revision);
                drawer.gate_selection = None;
                drawer.inspecting_failure = matches!(action, InspectFailure(_));
                studio.active_pane = StudioPane::Canvas;
                return Ok(None);
            }
            SelectGate(id) => {
                studio.inspector.select(None, studio.coordinator.snapshot().revision);
                studio.active_pane = StudioPane::Canvas;
                drawer.gate_selection = Some(id.clone());
                drawer.inspecting_failure = false;
                return Ok(None);
            }
            OpenGate(id) => {
                drawer.dialog = Some(ExternalGateDialog::open(
                    drawer.live.as_deref().ok_or("No execution.")?, id.clone(),
                ));
                return Ok(None);
            }
            DismissGate => {
                drawer.dialog = None;
                return Ok(None);
            }
            ResolveGate => Cmd::Resolve(drawer.dialog.as_ref().ok_or("Open a prerequisite.")?
                .resolution(drawer.live.as_deref().ok_or("No execution.")?)),
            Reconnect => Cmd::Reconnect(ExecutionRunsGetInput {
                project_id, run_id: ExecutionRunId::new(drawer.run_id.trim())?,
            }),
            Export(format) => Cmd::Export(drawer.live.as_ref().ok_or("No execution.")?.id.clone(), *format),
        };
        drawer.notice = None;
        drawer.pending = Some(action);
        Ok(Some(command))
    }

    pub fn receive_execution(&mut self, reply: bool, result: Result<ExecutionUpdate, String>) -> Option<String> {
        let drawer = &mut self.studio.run_drawer;
        let pending = if reply { drawer.pending.take() } else { None };
        match result {
            Ok(update) => {
                if matches!(&update, ExecutionUpdate::Snapshot(..) | ExecutionUpdate::Prepared(_)) {
                    self.studio.connected = true;
                }
                if matches!(pending, Some(ExecutionAction::ResolveGate)) {
                    drawer.dialog = None;
                }
                if matches!(&update, ExecutionUpdate::Prepared(_))
                    || matches!(&update, ExecutionUpdate::Snapshot(_, run, _) if drawer.live.as_ref().is_none_or(|old| old.id != run.id)) {
                    self.studio.inspector.selected_thread_id = None;
                    self.studio.active_pane = StudioPane::Canvas;
                }
                drawer.apply(update)
            }
            Err(error) => {
                drawer.notice = Some(error);
                None
            }
        }
    }

    pub fn execution_inspector(&self) -> Option<ThreadInspectorView> {
        let drawer = &self.studio.run_drawer;
        let run = drawer.live.as_deref()?;
        let plan = &drawer.plan.as_ref()?.compiled;
        if let Some(id) = &drawer.gate_selection {
            let gate = plan.external_gates.iter().find(|g| g.gate_id == *id)?;
            return Some(ThreadInspectorView::gate(run, gate));
        }
        let id = PlanThreadId::new(self.studio.inspector.selected_thread_id.as_ref()?).ok()?;
        let mut view = ThreadInspectorView::thread(run, plan, &id, Default::default())?;
        if drawer.inspecting_failure {
            view.key.push_str(":failure");
            view.sections.sort_by_key(|s| match s.title {
                "Verification" => 0, "Review and approval" => 1, _ => 2,
            });
        }
        Some(view)
    }

    pub fn commissioning_banner(&self) -> CommissioningBannerModel {
        self.studio.commissioning_banner()
    }

    pub fn readiness_bar(&self) -> ReadinessBarModel {
        self.studio.readiness_bar()
    }

    /// Slot 4: Settings tabs (`Tools` + `Autopilot`).
    pub fn settings_tabs(&self) -> Vec<SettingsTabDescriptor> {
        self.extensions.settings_tabs(self.locale)
    }

    pub fn tools_settings_panel(&self) -> ToolsSettingsPanelModel {
        self.extensions
            .build_tools_panel(&self.tool_capabilities, self.locale)
    }

    pub fn autopilot_settings_view(&self) -> AutopilotSettingsModel {
        self.extensions
            .autopilot_settings_view(&self.autopilot_settings)
    }

    /// Slot 5: Active thread panels (`ThreadWorkPanels`, `/loop`, OPs, Git/PR/File/Terminal).
    pub fn thread_panels_view(&self) -> ThreadPanelExtensionView {
        let todo_input = (!self.todo_steps.is_empty()).then_some((
            self.todo_steps.as_slice(),
            None,
            self.todo_expanded,
        ));
        self.extensions.build_thread_panels(
            todo_input,
            self.pending_workflow.clone(),
            &self.delegations,
            &self.loop_state,
            self.autopilot_settings.enabled,
            self.workspace_panels.clone(),
            self.locale,
        )
    }

    /// Apply bridge or native `server.getConfig` capabilities and optional commissioning report.
    pub fn apply_server_config(
        &mut self,
        config: &ServerConfig,
        commissioning: Option<PolicyCommissioningReport>,
    ) {
        if config.environment.environment_id != self.active_environment_id {
            if self.active_thread_id.is_some() {
                return;
            }
            self.switch_composer(config.environment.environment_id.clone(), None);
        }
        self.capabilities = ExecutionPlanCapabilities::from_server_config(Some(config));
        self.studio.set_capabilities(self.capabilities);
        self.studio.connected = true;
        self.studio.commissioning = commissioning;
        if let Some(themes) = config
            .extra
            .get("environmentThemes")
            .and_then(Value::as_array)
        {
            self.apply_environment_themes(themes);
        }
    }

    /// Apply live environment themes received from `server.getConfig` / `server.subscribeConfig`.
    pub fn apply_environment_themes(&mut self, themes: &[Value]) {
        if self.base_themes.is_none() && !themes.is_empty() {
            self.base_themes = Some((self.theme.clone(), self.available_themes.clone()));
        }
        self.environment_themes = themes.to_vec();
        for raw in themes {
            if let Ok(preset) = serde_json::from_value::<ThemePreset>(raw.clone()) {
                if let Some(existing) = self
                    .available_themes
                    .iter_mut()
                    .find(|item| item.id == preset.id)
                {
                    *existing = preset.clone();
                } else {
                    self.available_themes.push(preset.clone());
                }
                if self.theme.id == preset.id {
                    self.theme = preset;
                }
            }
        }
    }

    pub fn select_theme_by_id(&mut self, id: &str) -> bool {
        if let Some(preset) = self.available_themes.iter().find(|t| t.id == id).cloned() {
            self.theme = preset;
            true
        } else {
            false
        }
    }

    pub fn select_thread(&mut self, environment: EnvironmentId, thread: ThreadId) {
        self.switch_composer(environment, Some(thread));
    }

    fn new_local_thread(&mut self) {
        self.switch_composer(self.local_environment_id.clone(), None);
    }

    fn cached_prompt(&self, target: &(EnvironmentId, Option<ThreadId>)) -> Option<&str> {
        let engine = self.draft_engine.as_ref()?;
        let key = SyncedComposerDraftKey::existing_thread(&target.0, target.1.as_ref()?).ok()?;
        let record = engine.get_record(&target.0, &key)?;
        if record.deleted_at_ms.is_some() {
            return None;
        }
        Some(&record.payload.as_ref()?.prompt)
    }

    fn switch_composer(&mut self, environment: EnvironmentId, thread: Option<ThreadId>) {
        self.active_route = WorkspaceRoute::Thread;
        self.search_focused = false;
        self.search_query.clear();
        if self.active_environment_id == environment && self.active_thread_id == thread {
            return;
        }
        if self.active_environment_id != environment {
            self.execution_epoch += 1;
            self.capabilities = ExecutionPlanCapabilities::default();
            self.studio = ExecutionPlanStudio::new(
                environment.clone(),
                self.active_project_id.clone(),
                RoutingContext::default(),
                String::new(),
                self.capabilities,
                self.locale,
            );
            self.studio.connected = false;
            self.studio.can_operate = false;
            self.environment_themes.clear();
            if let Some((theme, presets)) = self.base_themes.take() {
                self.theme = theme;
                self.available_themes = presets;
            }
            self.server_label = environment.as_str().to_owned();
        }
        let next = (environment, thread);
        let composer = self.parked.remove(&next).unwrap_or_else(|| ParkedComposer {
            text: self.cached_prompt(&next).unwrap_or_default().to_owned(),
            ..Default::default()
        });
        let previous = (
            std::mem::replace(&mut self.active_environment_id, next.0),
            std::mem::replace(&mut self.active_thread_id, next.1),
        );
        let outgoing = ParkedComposer {
            text: std::mem::replace(&mut self.composer_text, composer.text),
            attachments: std::mem::replace(&mut self.composer_attachments, composer.attachments),
            loop_state: std::mem::replace(&mut self.loop_state, composer.loop_state),
        };
        // Keep a cleared imported draft empty when revisiting it during this session.
        if !outgoing.text.is_empty()
            || !outgoing.attachments.is_empty()
            || outgoing.loop_state.armed
            || self.cached_prompt(&previous).is_some()
        {
            self.parked.insert(previous, outgoing);
        }
        self.composer_status_notice = None;
        self.composer_route_kind = if self.active_thread_id.is_some() {
            ComposerRouteKind::ExistingThread
        } else {
            ComposerRouteKind::Draft
        };
    }

    /// Dispatch keyboard shortcuts with terminal focus suppression for `Ctrl+Shift+N`.
    pub fn handle_shortcut(
        &mut self,
        ctrl_or_cmd: bool,
        shift: bool,
        alt: bool,
        key: &str,
    ) -> WorkspaceShortcutAction {
        if matches_ctrl_shift_n(ctrl_or_cmd, shift, alt, key, self.terminal_focused) {
            self.new_local_thread();
            return WorkspaceShortcutAction::NewLocalThread;
        }
        if ctrl_or_cmd && shift && !alt && key.eq_ignore_ascii_case("p") {
            return WorkspaceShortcutAction::PreviewMultiThreadPlan;
        }
        if ctrl_or_cmd && !shift && !alt && key.eq_ignore_ascii_case("f") {
            self.search_focused = true;
            return WorkspaceShortcutAction::FocusSearch;
        }
        if ctrl_or_cmd && !shift && !alt && key == "," {
            self.active_route = WorkspaceRoute::Settings {
                tab: "tools".to_string(),
            };
            return WorkspaceShortcutAction::OpenSettings;
        }
        if ctrl_or_cmd && shift && !alt && key.eq_ignore_ascii_case("e") {
            let _ = self.open_execution_plans_route(
                self.active_environment_id.clone(),
                self.active_project_id.clone(),
                None,
                0,
            );
            return WorkspaceShortcutAction::OpenExecutionPlans;
        }
        WorkspaceShortcutAction::None
    }

    pub fn submit_composer(&mut self) -> ComposerSubmitOutcome {
        let trimmed = self.composer_text.trim();
        if trimmed.is_empty() {
            return ComposerSubmitOutcome::Empty;
        }
        if let Some(cmd) = parse_loop_slash_command(trimmed) {
            self.loop_state.apply_slash_command(cmd.clone());
            self.composer_status_notice = Some(if self.loop_state.armed {
                "/loop armed".to_string()
            } else {
                "/loop disarmed".to_string()
            });
            self.composer_text.clear();
            self.local_echo_count += 1;
            return ComposerSubmitOutcome::LoopCommand(cmd);
        }
        let prompt = std::mem::take(&mut self.composer_text);
        self.local_echo_count += 1;
        ComposerSubmitOutcome::Prompt(prompt)
    }

    /// Feed bytes through a `t3_terminal::Terminal` (Ghostty VT) and update rendered lines.
    pub fn feed_terminal_bytes(
        &mut self,
        terminal: &mut dyn t3_terminal::Terminal,
        bytes: &[u8],
    ) -> Result<Vec<Vec<u8>>, String> {
        terminal.write(bytes).map_err(|e| e.to_string())?;
        let replies = terminal.take_replies();
        let snap = terminal.snapshot().map_err(|e| e.to_string())?;
        self.terminal_lines = snap
            .rows
            .iter()
            .map(|row| {
                row.iter()
                    .map(|cell| cell.text.as_str())
                    .collect::<String>()
                    .trim_end()
                    .to_string()
            })
            .filter(|line| !line.is_empty())
            .collect();
        self.workspace_panels.terminal.attached_terminal_id = Some("ghostty-vt".to_string());
        self.workspace_panels.terminal.running_command_count = 1;
        Ok(replies)
    }

    pub fn set_migration_summary(&mut self, migrated_drafts: usize, recovery_rows: usize) {
        self.migrated_draft_count = migrated_drafts;
        self.recovery_draft_count = recovery_rows;
        if recovery_rows > 0 {
            self.composer_status_notice = Some(sanitize_safe_ui_text(&format!(
                "Migrated {migrated_drafts} Tauri drafts ({recovery_rows} recovery rows preserved)"
            )));
        }
    }
}

impl Default for DesktopWorkspaceModel<CanicodeExtensionBundle> {
    fn default() -> Self {
        Self::new(
            CanicodeExtensionBundle,
            EnvironmentId::new("local").expect("valid default environment id"),
            ProjectId::new("default").expect("valid default project id"),
            Locale::En,
        )
    }
}

#[cfg(feature = "gpui")]
pub use native::{CanicodeWorkspaceView, LocalFeedbackCallback, QuitCallback, WorkspaceCallbacks};

#[cfg(feature = "gpui")]
mod native {
    use super::*;
    use crate::{
        canicode_ext::execution_plan::{
            ExecutionGraphCanvas, ExecutionSession, ExecutionSocket, HistoryFormat, InspectorAction,
        },
        perf_metrics::probe,
        sidebar_view::{SidebarRowKey, SidebarSlot, SidebarView},
        timeline_view::TimelineView,
    };
    use gpui::{
        App, Context, Entity, FocusHandle, Focusable, KeyDownEvent, Render, SharedString, Window,
        div, prelude::*, px, rgb,
    };
    use std::{
        cell::RefCell,
        rc::Rc,
        time::Instant,
    };

    pub type LocalFeedbackCallback = Rc<dyn Fn(&'static str, std::time::Duration)>;
    pub type QuitCallback = Rc<dyn Fn(bool, Instant) -> bool>;

    #[derive(Default, Clone)]
    pub struct WorkspaceCallbacks {
        pub on_select_thread: Option<Rc<dyn Fn(&SidebarRowKey, &mut Window, &mut App)>>,
        pub on_draft_change: Option<Rc<dyn Fn(&EnvironmentId, &ThreadId, &str)>>,
        pub on_submit_prompt: Option<Rc<dyn Fn(String, &mut Window, &mut App)>>,
        pub on_new_local_thread: Option<Rc<dyn Fn(&mut Window, &mut App)>>,
        pub on_quit_shortcut: Option<QuitCallback>,
        pub on_local_feedback: Option<LocalFeedbackCallback>,
        /// Opens a fresh, authenticated RPC socket on the host's runtime for this environment.
        pub execution_socket: Option<ExecutionSocket>,
        /// Read the cached orchestration-operate grant for the current environment.
        pub execution_can_operate: Option<Rc<dyn Fn(&EnvironmentId) -> bool>>,
    }

    fn hex_rgb(hex: &str, fallback: u32) -> u32 {
        let trimmed = hex.trim().trim_start_matches('#');
        if trimmed.len() == 6 {
            u32::from_str_radix(trimmed, 16).unwrap_or(fallback)
        } else {
            fallback
        }
    }

    #[cfg(target_family = "wasm")]
    use t3_client::browser_time_ms as now_ms;

    #[cfg(not(target_family = "wasm"))]
    fn now_ms() -> u64 {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum ExecutionField { Branch, RunId, Evidence, Note }

    struct ExecutionBinding {
        epoch: u64,
        commands: async_channel::Sender<ExecutionCommand>,
        _worker: gpui::Task<()>,
        _updates: gpui::Task<()>,
    }

    struct DisabledReason(&'static str);
    impl Render for DisabledReason {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().p_2().rounded_sm().bg(rgb(0x282d3a)).text_color(rgb(0xffffff)).child(self.0)
        }
    }

    pub struct CanicodeWorkspaceView {
        pub model: DesktopWorkspaceModel<CanicodeExtensionBundle>,
        pub sidebar: SidebarView,
        pub timeline: Entity<TimelineView>,
        focus_handle: FocusHandle,
        callbacks: WorkspaceCallbacks,
        pending_feedback: Vec<(&'static str, Instant)>,
        quit_timer: Option<gpui::Task<()>>,
        header_view_cache: Rc<RefCell<SidebarHeaderExtensionView>>,
        execution: Option<ExecutionBinding>,
        canvas: Option<(Entity<ExecutionGraphCanvas>, gpui::Subscription)>,
        execution_field: Option<ExecutionField>,
    }

    impl CanicodeWorkspaceView {
        pub fn new(
            model: DesktopWorkspaceModel<CanicodeExtensionBundle>,
            timeline: Entity<TimelineView>,
            callbacks: WorkspaceCallbacks,
            cx: &mut Context<Self>,
        ) -> Self {
            let focus_handle = cx.focus_handle();
            let header_view_cache = Rc::new(RefCell::new(model.sidebar_header_view()));
            let mut sidebar = SidebarView::default();
            let entity = cx.entity().downgrade();
            let cache_ref = header_view_cache.clone();
            let slot: SidebarSlot = Rc::new(move |_window, _app| {
                let header = cache_ref.borrow().clone();
                let entity_nav = entity.clone();
                let entity_new = entity.clone();
                div()
                    .id("canicode-ext-sidebar-header")
                    .w_full()
                    .px_2()
                    .py_1()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .border_b_1()
                    .border_color(rgb(0x2a2f3a))
                    .child(
                        div()
                            .id("ext-nav-execution-plans")
                            .px_2()
                            .py_1()
                            .rounded_sm()
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .justify_between()
                            .on_click(move |_, window, cx| {
                                let _ = entity_nav.update(cx, |this, cx| {
                                    this.record_local_input("nav_execution_plans", window, cx);
                                    let _ = this.model.open_execution_plans_route(
                                        this.model.active_environment_id.clone(),
                                        this.model.active_project_id.clone(),
                                        None,
                                        now_ms(),
                                    );
                                    cx.notify();
                                });
                            })
                            .child(SharedString::from(header.execution_plans_label.clone()))
                            .when(header.execution_plans_local_preview_only, |el| {
                                el.child(
                                    div()
                                        .px_1()
                                        .rounded_sm()
                                        .bg(rgb(0x3a2e14))
                                        .text_color(rgb(0xf6c453))
                                        .child("Local preview"),
                                )
                            }),
                    )
                    .child(
                        div()
                            .id("ext-btn-new-local")
                            .px_2()
                            .py_1()
                            .rounded_sm()
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .justify_between()
                            .on_click(move |_, window, cx| {
                                let _ = entity_new.update(cx, |this, cx| {
                                    this.record_local_input("new_local_thread", window, cx);
                                    this.model.new_local_thread();
                                    if let Some(cb) = this.callbacks.on_new_local_thread.clone() {
                                        cb(window, cx);
                                    }
                                    cx.notify();
                                });
                            })
                            .child(SharedString::from(header.new_local_label)),
                    )
                    .when(
                        header.pending_operator_request_count > 0 || header.autopilot_active,
                        |el| {
                            el.child(
                                div()
                                    .px_2()
                                    .flex()
                                    .gap_2()
                                    .when(header.pending_operator_request_count > 0, |row| {
                                        row.child(SharedString::from(format!(
                                            "OPs: {}",
                                            header.pending_operator_request_count
                                        )))
                                    })
                                    .when(header.autopilot_active, |row| {
                                        row.child(SharedString::from(format!(
                                            "{} active",
                                            header.autopilot_label
                                        )))
                                    }),
                            )
                        },
                    )
                    .into_any_element()
            });
            sidebar.extension = Some(slot);
            Self {
                model,
                sidebar,
                timeline,
                focus_handle,
                callbacks,
                pending_feedback: Vec::new(),
                quit_timer: None,
                header_view_cache,
                execution: None,
                canvas: None,
                execution_field: None,
            }
        }

        pub fn model_mut(&mut self) -> &mut DesktopWorkspaceModel<CanicodeExtensionBundle> {
            &mut self.model
        }

        pub fn timeline(&self) -> &Entity<TimelineView> {
            &self.timeline
        }

        fn refresh_execution_permission(&mut self) {
            let allowed = self.callbacks.execution_can_operate.as_ref()
                .is_some_and(|permission| permission(&self.model.active_environment_id));
            self.model.set_active_execution_permission(allowed);
        }

        fn bind_execution(&mut self, cx: &mut Context<Self>) {
            let epoch = self.model.execution_epoch;
            if self.execution.as_ref().is_some_and(|binding| binding.epoch != epoch)
                || !self.model.studio.run_drawer.is_supported() {
                self.execution = None;
                self.canvas = None;
                self.execution_field = None;
            }
            if !self.model.studio.run_drawer.is_supported()
                || !matches!(self.model.active_route, WorkspaceRoute::ExecutionPlans(_)) {
                return;
            }
            self.refresh_execution_permission();
            if self.execution.is_some() {
                return;
            }
            let Some(open) = self.callbacks.execution_socket.clone() else { return };
            let session = ExecutionSession::new(
                self.model.active_environment_id.clone(), self.model.active_project_id.clone(), open,
            );
            let (commands, requests) = async_channel::bounded(1);
            let (updates, results) = async_channel::bounded(1);
            #[cfg(not(target_family = "wasm"))]
            let worker = cx.background_spawn(session.drive(requests, updates));
            #[cfg(target_family = "wasm")]
            let worker = cx.spawn(async move |_, _| session.drive(requests, updates).await);
            let listener = cx.spawn(async move |view, cx| {
                while let Ok((reply, result)) = results.recv().await {
                    if view.update(cx, |this, cx| {
                        if this.model.execution_epoch != epoch { return; }
                        let refresh = matches!(result, Ok(ExecutionUpdate::Snapshot(..) | ExecutionUpdate::Prepared(_)));
                        let previous = this.model.studio.run_drawer.plan.clone();
                        if let Some(text) = this.model.receive_execution(reply, result) {
                            cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
                            this.model.studio.run_drawer.notice = Some("History copied to clipboard.".into());
                        }
                        if refresh {
                            let drawer = &this.model.studio.run_drawer;
                            if let Some(plan) = &drawer.plan {
                                if let Some((canvas, _)) = &this.canvas
                                    && previous.as_ref().is_some_and(|p| Arc::ptr_eq(p, plan)) {
                                    canvas.update(cx, |canvas, cx| {
                                        canvas.update_run(drawer.live.as_deref());
                                        cx.notify();
                                    });
                                } else {
                                    let canvas = cx.new(|_| ExecutionGraphCanvas::new(&plan.compiled, drawer.live.as_deref()));
                                    let selection = cx.subscribe(&canvas, |this, _, event, cx| {
                                        if let Some(action) = event.execution_action() {
                                            this.execute(action, cx);
                                        }
                                    });
                                    this.canvas = Some((canvas, selection));
                                }
                            }
                        }
                        cx.notify();
                    }).is_err() { break; }
                }
            });
            self.execution = Some(ExecutionBinding { epoch, commands, _worker: worker, _updates: listener });
        }

        fn execute(&mut self, action: ExecutionAction, cx: &mut Context<Self>) {
            use ExecutionAction::*;
            self.refresh_execution_permission();
            let request_id = if matches!(action, Prepare | Start) {
                format!("workspace-{}-{:?}", now_ms(), cx.entity().entity_id())
            } else {
                String::new()
            };
            match self.model.dispatch_execution(action.clone(), &request_id) {
                Ok(Some(command)) => {
                    if !self.execution.as_ref().is_some_and(|binding|
                        binding.epoch == self.model.execution_epoch && binding.commands.try_send(command).is_ok()) {
                        self.model.receive_execution(true, Err("Execution service unavailable.".into()));
                    }
                    self.execution_field = None;
                }
                Ok(None) => {
                    self.execution_field = matches!(action, OpenGate(_)).then_some(ExecutionField::Evidence);
                    if self.execution_field.is_some() {
                        self.model.search_focused = false;
                    }
                    if let InspectFailure(id) = action && let Some((canvas, _)) = &self.canvas {
                        canvas.update(cx, |canvas, cx| {
                            if let Some(node) = canvas.layout.nodes.iter().find(|n| n.id == id.as_str()) {
                                let [x, y] = canvas.viewport.project([node.bounds.x, node.bounds.y]);
                                canvas.viewport.pan([24. - x, 24. - y]);
                                cx.notify();
                            }
                        });
                    }
                }
                Err(reason) => self.model.studio.run_drawer.notice = Some(reason.into()),
            }
            cx.notify();
        }

        fn execution_input(&self, field: ExecutionField, label: &'static str, text: &str, cx: &Context<Self>) -> impl IntoElement + use<> {
            div().id(label).px_2().py_1().rounded_sm().border_1()
                .border_color(rgb(if self.execution_field == Some(field) { 0x79c6ff } else { 0x586579 }))
                .min_w(px(112.)).max_w(px(360.)).truncate().cursor_text()
                .child(format!("{label}: {text}"))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.model.search_focused = false;
                    this.execution_field = Some(field);
                    window.focus(&this.focus_handle, cx);
                    cx.notify();
                }))
        }

        fn run_drawer(&self, cx: &Context<Self>) -> impl IntoElement + use<> {
            use ExecutionAction::*;
            let drawer = &self.model.studio.run_drawer;
            let button = |label: &'static str, action: ExecutionAction| {
                let disabled = self.model.execution_blocked(&action)
                    .or_else(|| self.execution.is_none().then_some("No execution connection."));
                let label = if drawer.pending.as_ref() == Some(&action) { format!("{label}…") } else { label.to_owned() };
                let button = div().id(format!("run-{action:?}")).px_2().py_1().rounded_sm()
                    .child(label);
                if let Some(reason) = disabled {
                    button.opacity(0.55).tooltip(move |_, cx| cx.new(|_| DisabledReason(reason)).into())
                } else {
                    button.cursor_pointer().bg(rgb(0x274d77)).text_color(rgb(0xffffff))
                        .on_click(cx.listener(move |this, _, _, cx| this.execute(action.clone(), cx)))
                }
            };
            let row = || div().flex().flex_none().flex_wrap().items_center().gap_1();
            let mut panel = div().id("execution-run-drawer").text_sm().flex().flex_col().gap_1()
                .max_h(px(216.)).overflow_y_scroll();
            if let Some(dialog) = &drawer.dialog {
                panel = panel.child(format!("Resolve prerequisite: {}", dialog.gate_id))
                    .child(row()
                        .child(self.execution_input(ExecutionField::Evidence, "Evidence reference", &dialog.evidence_ref, cx))
                        .child(self.execution_input(ExecutionField::Note, "Operator note", &dialog.note, cx))
                        .child(button("Confirm resolution", ResolveGate))
                        .child(button("Dismiss", DismissGate)))
                    .when_some(self.model.execution_blocked(&ResolveGate), |el, reason| el.child(reason));
            } else {
                let adjust = |delta: i8, label: &'static str| {
                    let value = drawer.concurrency.saturating_add_signed(delta);
                    let enabled = drawer.pending.is_none() && ExecutionMaxConcurrency::new(value).is_ok();
                    div().id(label).px_2().py_1().child(label)
                        .when(!enabled, |el| el.opacity(0.4))
                        .when(enabled, |el| el.cursor_pointer().on_click(cx.listener(move |this, _, _, cx| {
                            this.model.studio.run_drawer.concurrency = value;
                            cx.notify();
                        })))
                };
                panel = panel.child(row()
                    .child(button("Validate & prepare", Prepare))
                    .child(self.execution_input(ExecutionField::Branch, "Branch", &drawer.branch, cx))
                    .child(adjust(-1, "−"))
                    .child(format!("Concurrency {}", drawer.concurrency))
                    .child(adjust(1, "+"))
                    .child(button("Start", Start))
                    .child(self.execution_input(ExecutionField::RunId, "Run ID", &drawer.run_id, cx))
                    .child(button("Reconnect", Reconnect)));
                if let Some(run) = &drawer.live {
                    panel = panel.child(row()
                        .child(format!("{} · {:?} · r{} · {:?}", run.id, run.status, run.revision, drawer.connection))
                        .child(button("Pause", Pause)).child(button("Resume", Resume)).child(button("Cancel run", Cancel))
                        .child(button("Copy JSON", Export(HistoryFormat::Json)))
                        .child(button("Copy Markdown", Export(HistoryFormat::Markdown))));
                    for (id, node) in &run.nodes {
                        if node.node.status == canicode_protocol::p5::ExecutionNodeStatus::Failed {
                            panel = panel.child(row().child(format!("{id} failed"))
                                .child(button("Inspect failure evidence", InspectFailure(id.clone())))
                                .child(button("Retry", Retry(id.clone()))));
                        }
                    }
                    if let Some(plan) = &drawer.plan {
                        for gate in &plan.compiled.external_gates {
                            if !run_drawer::gate_satisfied(run, gate) {
                                panel = panel.child(row().child(gate.label.clone())
                                    .child(button("Resolve prerequisite", OpenGate(gate.gate_id.clone()))));
                            }
                        }
                    }
                }
            }
            panel.when_some(drawer.notice.clone(), |el, notice| el.child(notice))
        }

        fn record_local_input(
            &mut self,
            kind: &'static str,
            _window: &mut Window,
            _cx: &mut Context<Self>,
        ) {
            if self.callbacks.on_local_feedback.is_some() || cfg!(feature = "perf-probe") {
                self.pending_feedback.push((kind, Instant::now()));
            }
        }

        fn composer_changed(&self, cx: &mut Context<Self>) {
            if let (Some(save), Some(thread)) = (
                &self.callbacks.on_draft_change,
                &self.model.active_thread_id,
            ) {
                save(&self.model.active_environment_id, thread, &self.model.composer_text);
            }
            cx.notify();
        }

        fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
            let text = self.model.composer_text.trim();
            if self.callbacks.on_submit_prompt.is_none()
                && !text.is_empty()
                && parse_loop_slash_command(text).is_none()
            {
                self.model.composer_status_notice = Some("Not sent: sending unavailable".into());
            } else if !text.is_empty() {
                if let ComposerSubmitOutcome::Prompt(prompt) = self.model.submit_composer()
                    && let Some(cb) = &self.callbacks.on_submit_prompt
                {
                    cb(prompt, window, cx);
                }
                self.composer_changed(cx);
                return;
            }
            cx.notify();
        }

        fn handle_key_up(&mut self, event: &gpui::KeyUpEvent, _: &mut Window, _: &mut Context<Self>) {
            if event.keystroke.key.eq_ignore_ascii_case("q")
                && self.quit_timer.take().is_some()
                && let Some(cb) = &self.callbacks.on_quit_shortcut
            {
                cb(false, Instant::now());
            }
        }

        fn handle_key_down(
            &mut self,
            event: &KeyDownEvent,
            window: &mut Window,
            cx: &mut Context<Self>,
        ) {
            let mods = &event.keystroke.modifiers;
            let ctrl_or_cmd = mods.control || mods.platform;
            let key = event.keystroke.key.as_str();

            if ctrl_or_cmd && !mods.shift && !mods.alt && key.eq_ignore_ascii_case("q") {
                if self.quit_timer.is_none()
                    && let Some(cb) = self.callbacks.on_quit_shortcut.clone()
                {
                    if cb(true, Instant::now()) {
                        cx.quit();
                    } else {
                        self.quit_timer = Some(cx.spawn(async move |_, cx| {
                            cx.background_executor().timer(std::time::Duration::from_secs(1)).await;
                            if cb(true, Instant::now()) {
                                cx.update(|cx| cx.quit());
                            }
                        }));
                    }
                }
                return;
            }

            if matches!(self.model.active_route, WorkspaceRoute::ExecutionPlans(_))
                && let Some(field) = self.execution_field && !mods.alt
                && (!ctrl_or_cmd || key.eq_ignore_ascii_case("v")) {
                let drawer = &mut self.model.studio.run_drawer;
                let input = match field {
                    ExecutionField::Branch => Some(&mut drawer.branch),
                    ExecutionField::RunId => Some(&mut drawer.run_id),
                    ExecutionField::Evidence => drawer.dialog.as_mut().map(|d| &mut d.evidence_ref),
                    ExecutionField::Note => drawer.dialog.as_mut().map(|d| &mut d.note),
                };
                if let Some(input) = input {
                    match key {
                        "escape" => self.execution_field = None,
                        "tab" | "enter" => self.execution_field = match field {
                            ExecutionField::Evidence => Some(ExecutionField::Note),
                            ExecutionField::Note => Some(ExecutionField::Evidence),
                            _ => None,
                        },
                        "backspace" => { input.pop(); }
                        _ if ctrl_or_cmd => {
                            if let Some(text) = cx.read_from_clipboard().and_then(|i| i.text()) {
                                input.push_str(text.trim());
                            }
                        }
                        _ => if let Some(text) = &event.keystroke.key_char { input.push_str(text); },
                    }
                    cx.notify();
                    return;
                }
            }

            if self.model.search_focused && !mods.alt
                && (!ctrl_or_cmd || key.eq_ignore_ascii_case("v"))
            {
                if ctrl_or_cmd && key.eq_ignore_ascii_case("v") {
                    if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                        self.model.search_query.push_str(&text);
                    }
                } else {
                    match key {
                        "enter" => return,
                        "escape" => {
                            self.model.search_focused = false;
                            self.model.search_query.clear();
                        }
                        "backspace" => {
                            self.model.search_query.pop();
                        }
                        _ => {
                            let Some(ch) = event.keystroke.key_char.as_deref() else { return };
                            self.model.search_query.push_str(ch);
                        }
                    }
                }
                self.record_local_input("sidebar_search", window, cx);
                cx.notify();
                return;
            }

            if ctrl_or_cmd && !mods.alt && key.eq_ignore_ascii_case("v")
                && matches!(self.model.active_route, WorkspaceRoute::Thread)
                && let Some(text) = cx.read_from_clipboard().and_then(|item| item.text())
            {
                self.record_local_input("composer_paste", window, cx);
                self.model.composer_text.push_str(&text);
                self.composer_changed(cx);
                return;
            }

            let shortcut = self
                .model
                .handle_shortcut(ctrl_or_cmd, mods.shift, mods.alt, key);
            match shortcut {
                WorkspaceShortcutAction::NewLocalThread => {
                    self.record_local_input("shortcut_new_local", window, cx);
                    if let Some(cb) = self.callbacks.on_new_local_thread.clone() {
                        cb(window, cx);
                    }
                    cx.notify();
                    return;
                }
                WorkspaceShortcutAction::PreviewMultiThreadPlan => {
                    self.record_local_input("shortcut_preview_plan", window, cx);
                    let _ = self.model.trigger_preview_multi_thread_plan(now_ms());
                    cx.notify();
                    return;
                }
                WorkspaceShortcutAction::FocusSearch
                | WorkspaceShortcutAction::OpenSettings
                | WorkspaceShortcutAction::OpenExecutionPlans => {
                    self.execution_field = None;
                    self.record_local_input("shortcut_nav", window, cx);
                    cx.notify();
                    return;
                }
                WorkspaceShortcutAction::None => {}
            }

            if !ctrl_or_cmd && !mods.alt {
                if key != "escape" && !matches!(self.model.active_route, WorkspaceRoute::Thread) {
                    return;
                }
                match key {
                    "backspace" => {
                        self.record_local_input("composer_backspace", window, cx);
                        self.model.composer_text.pop();
                        self.composer_changed(cx);
                    }
                    "enter" if mods.shift => {
                        self.record_local_input("composer_newline", window, cx);
                        self.model.composer_text.push('\n');
                        self.composer_changed(cx);
                    }
                    "enter" => {
                        self.record_local_input("composer_submit", window, cx);
                        self.submit(window, cx);
                    }
                    "escape" => {
                        self.record_local_input("escape", window, cx);
                        self.model.search_focused = false;
                        self.model.active_route = WorkspaceRoute::Thread;
                        cx.notify();
                    }
                    _ => {
                        if let Some(ch) = event.keystroke.key_char.as_deref()
                            && !ch.is_empty()
                        {
                            self.record_local_input("composer_type", window, cx);
                            self.model.composer_text.push_str(ch);
                            self.composer_changed(cx);
                        }
                    }
                }
            }
        }
    }

    impl Focusable for CanicodeWorkspaceView {
        fn focus_handle(&self, _cx: &App) -> FocusHandle {
            self.focus_handle.clone()
        }
    }

    impl Render for CanicodeWorkspaceView {
        fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            self.bind_execution(cx);
            *self.header_view_cache.borrow_mut() = self.model.sidebar_header_view();
            let colors = &self.model.theme.colors;
            let bg_canvas = hex_rgb(&colors.canvas, 0x0e1116);
            let bg_sidebar = hex_rgb(&colors.sidebar, 0x131720);
            let bg_surface = hex_rgb(&colors.surface, 0x181d27);
            let bg_toolbar = hex_rgb(&colors.toolbar, 0x151923);
            let fg_text = hex_rgb(&colors.text, 0xe6edf3);
            let fg_muted = hex_rgb(&colors.text_muted, 0x8b949e);
            let border_col = hex_rgb(&colors.border, 0x2a2f3a);
            let accent_col = hex_rgb(&colors.accent, 0x4f46e5);
            let accent_fg = hex_rgb(&colors.accent_foreground, 0xffffff);
            let tab = |selected| {
                if selected {
                    div().bg(rgb(accent_col)).text_color(rgb(accent_fg))
                } else {
                    div().bg(rgb(bg_surface)).text_color(rgb(fg_text))
                }
            };

            let commissioning = self.model.commissioning_banner();
            let thread_panels = self.model.thread_panels_view();

            let top_bar = div()
                .id("workspace-topbar")
                .h(px(40.))
                .w_full()
                .px_3()
                .bg(rgb(bg_toolbar))
                .border_b_1()
                .border_color(rgb(border_col))
                .flex()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(
                            tab(matches!(self.model.active_route, WorkspaceRoute::Thread))
                                .id("nav-tab-thread")
                                .px_2()
                                .py_1()
                                .rounded_sm()
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.record_local_input("tab_thread", window, cx);
                                    this.model.active_route = WorkspaceRoute::Thread;
                                    cx.notify();
                                }))
                                .child("Chat"),
                        )
                        .child(
                            tab(matches!(self.model.active_route, WorkspaceRoute::ExecutionPlans(_)))
                                .id("nav-tab-plans")
                                .px_2()
                                .py_1()
                                .rounded_sm()
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.record_local_input("tab_plans", window, cx);
                                    let _ = this.model.open_execution_plans_route(
                                        this.model.active_environment_id.clone(),
                                        this.model.active_project_id.clone(),
                                        None,
                                        now_ms(),
                                    );
                                    cx.notify();
                                }))
                                .child("Execution Plans"),
                        )
                        .child(
                            tab(matches!(self.model.active_route, WorkspaceRoute::Settings { .. }))
                                .id("nav-tab-settings")
                                .px_2()
                                .py_1()
                                .rounded_sm()
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.record_local_input("tab_settings", window, cx);
                                    this.model.active_route = WorkspaceRoute::Settings {
                                        tab: "tools".to_string(),
                                    };
                                    cx.notify();
                                }))
                                .child("Settings"),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .when(commissioning.visible, |el| {
                            el.child(
                                div()
                                    .id("commissioning-status-pill")
                                    .px_2()
                                    .py_1()
                                    .rounded_sm()
                                    .bg(rgb(if commissioning.commissioned {
                                        0x163827
                                    } else {
                                        0x3a2e14
                                    }))
                                    .text_color(rgb(if commissioning.commissioned { 0x86efac } else { 0xf6c453 }))
                                    .child(SharedString::from(format!(
                                        "{}: {}",
                                        commissioning.title, commissioning.status_label
                                    ))),
                            )
                        })
                        .child(SharedString::from(format!("Theme: {}", self.model.theme.label))),
                );

            let center_pane = match &self.model.active_route {
                WorkspaceRoute::Thread => {
                    let composer_ext = self.model.composer_action_bar_view();
                    let plan_btn = composer_ext.plan_preview_action;
                    let plan_disabled = plan_btn.disabled;
                    div()
                        .id("center-thread-pane")
                        .flex_1()
                        .min_w_0()
                        .h_full()
                        .flex()
                        .flex_col()
                        .when_some(self.model.connection_banner.clone(), |el, banner| {
                            el.child(
                                div()
                                    .id("connection-banner")
                                    .px_3()
                                    .py_1()
                                    .bg(rgb(hex_rgb(&colors.error_surface, 0x4a221d)))
                                    .text_color(rgb(hex_rgb(&colors.error_foreground, 0xffc7be)))
                                    .child(SharedString::from(banner)),
                            )
                        })
                        .child(div().id("timeline-viewport").flex_1().min_h_0().w_full().child(self.timeline.clone()))
                        .child(
                            div()
                                .id("composer-bar")
                                .w_full()
                                .p_2()
                                .bg(rgb(bg_surface))
                                .border_t_1()
                                .border_color(rgb(border_col))
                                .flex()
                                .flex_col()
                                .gap_2()
                                .child(
                                    div()
                                        .id("composer-input")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            if this.model.search_focused {
                                                this.model.search_focused = false;
                                                this.model.search_query.clear();
                                                cx.notify();
                                            }
                                        }))
                                        .w_full()
                                        .min_h(px(36.))
                                        .max_h(px(180.))
                                        .overflow_y_scroll()
                                        .px_2()
                                        .py_1()
                                        .rounded_sm()
                                        .bg(rgb(bg_canvas))
                                        .border_1()
                                        .border_color(rgb(border_col))
                                        .child(SharedString::from(if self.model.composer_text.is_empty() {
                                            "Type message, /loop N, or multi-thread plan...".to_string()
                                        } else {
                                            self.model.composer_text.clone()
                                        })),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .gap_2()
                                        .child(
                                            div()
                                                .text_color(rgb(fg_muted))
                                                .child(SharedString::from(
                                                    self.model
                                                        .composer_status_notice
                                                        .clone()
                                                        .unwrap_or_else(|| {
                                                            format!(
                                                                "Local echoes: {}",
                                                                self.model.local_echo_count
                                                            )
                                                        }),
                                                )),
                                        )
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .gap_2()
                                                .when_some(composer_ext.loop_control_label, |el, lbl| {
                                                    el.child(
                                                        div()
                                                            .id("composer-loop-pill")
                                                            .px_2()
                                                            .py_1()
                                                            .rounded_sm()
                                                            .bg(rgb(hex_rgb(&colors.secondary, bg_toolbar)))
                                                            .text_color(rgb(hex_rgb(&colors.secondary_foreground, fg_text)))
                                                            .child(SharedString::from(lbl)),
                                                    )
                                                })
                                                .when(plan_btn.visible, |el| {
                                                    el.child(
                                                        div()
                                                            .id("composer-preview-plan-btn")
                                                            .px_2()
                                                            .py_1()
                                                            .rounded_sm()
                                                            .when(plan_disabled, |el| {
                                                                el.bg(rgb(hex_rgb(&colors.muted, bg_toolbar)))
                                                                    .text_color(rgb(hex_rgb(&colors.muted_foreground, fg_muted)))
                                                            })
                                                            .when(!plan_disabled, |el| {
                                                                el.cursor_pointer()
                                                                    .bg(rgb(hex_rgb(&colors.accent_surface, accent_col)))
                                                                    .text_color(rgb(hex_rgb(&colors.accent_surface_foreground, accent_fg)))
                                                                    .on_click(cx.listener(|this, _, window, cx| {
                                                                        this.record_local_input("preview_multi_thread_plan", window, cx);
                                                                        let _ = this.model.trigger_preview_multi_thread_plan(now_ms());
                                                                        cx.notify();
                                                                    }))
                                                            })
                                                            .child(SharedString::from(plan_btn.label)),
                                                    )
                                                })
                                                .child(
                                                    div()
                                                        .id("composer-submit-btn")
                                                        .px_3()
                                                        .py_1()
                                                        .rounded_sm()
                                                        .cursor_pointer()
                                                        .bg(rgb(accent_col))
                                                        .text_color(rgb(accent_fg))
                                                        .on_click(cx.listener(|this, _, window, cx| {
                                                            this.record_local_input(
                                                                "composer_submit_click",
                                                                window,
                                                                cx,
                                                            );
                                                            this.submit(window, cx);
                                                        }))
                                                        .child("Send"),
                                                ),
                                        ),
                                ),
                        )
                        .into_any_element()
                }
                WorkspaceRoute::ExecutionPlans(_) => {
                    let readiness = self.model.readiness_bar();
                    let snap = self.model.studio.coordinator.snapshot();
                    let drawer = &self.model.studio.run_drawer;
                    let node_count = drawer.plan.as_ref().map(|p| p.compiled.plan.threads.len())
                        .or_else(|| snap.view_model.as_ref().map(|vm| vm.layout.cards.len())).unwrap_or(0);
                    let pane = self.model.studio.active_pane;
                    let preview = div()
                        .id("plan-preview")
                        .flex_1()
                        .min_h_0()
                        .overflow_y_scroll()
                        .p_3()
                        .rounded_sm()
                        .bg(rgb(bg_surface));
                    let preview = if pane == StudioPane::Source {
                        preview.child(drawer.plan.as_ref().map_or(snap.source, |p| p.source.clone())).into_any_element()
                    } else if let Some((canvas, _)) = &self.canvas {
                        let inspector = self.model.execution_inspector();
                        let view = cx.entity().downgrade();
                        div().flex().flex_1().min_h_0().gap_2()
                            .child(div().flex_1().min_w_0().h_full().child(canvas.clone()))
                            .when_some(inspector, |el, inspector| {
                                el.child(div().w(px(340.)).max_w(gpui::relative(0.5)).h_full().bg(rgb(bg_surface))
                                    .child(inspector.render(move |action, window, cx| {
                                        let _ = view.update(cx, |this, cx| match action {
                                            InspectorAction::OpenResolveGate(id) =>
                                                this.execute(ExecutionAction::OpenGate(id), cx),
                                            InspectorAction::OpenSession(thread_id) => {
                                                let environment_id = this.model.active_environment_id.clone();
                                                this.model.select_thread(environment_id.clone(), thread_id.clone());
                                                if let Some(callback) = &this.callbacks.on_select_thread {
                                                    callback(&SidebarRowKey(canicode_protocol::environment::ScopedThreadRef {
                                                        environment_id, thread_id,
                                                    }), window, cx);
                                                }
                                                cx.notify();
                                            }
                                        });
                                    })))
                            }).into_any_element()
                    } else {
                        let threads = snap.view_model.into_iter().flat_map(|vm| vm.graph.document.threads);
                        preview
                            .when(snap.source.is_empty(), |el| {
                                el.child("Paste a multi-thread plan in Chat and choose Preview multi-thread plan.")
                            })
                            .children(threads.map(|thread| {
                                div()
                                    .mb_2()
                                    .p_3()
                                    .rounded_sm()
                                    .border_1()
                                    .border_color(rgb(border_col))
                                    .child(format!("{} · {}", thread.id.as_str(), thread.title))
                                    .when(!thread.depends_on.is_empty(), |el| {
                                        let ids = thread.depends_on.iter().map(|id| id.as_str()).collect::<Vec<_>>();
                                        el.child(div().text_color(rgb(fg_muted)).child(format!("Depends on {}", ids.join(", "))))
                                    })
                            }))
                            .children(readiness.diagnostics.into_iter().map(|diagnostic| {
                                div().mb_2().child(format!(
                                    "{}:{} · {} {}",
                                    diagnostic.line, diagnostic.column, diagnostic.message, diagnostic.fix
                                ))
                            }))
                            .into_any_element()
                    };
                    div()
                        .id("center-execution-plans-pane")
                        .flex_1()
                        .min_w_0()
                        .h_full()
                        .p_3()
                        .flex()
                        .flex_col()
                        .gap_2()
                        .when_some(readiness.local_preview_banner, |el, banner| {
                            el.child(
                                div()
                                    .id("plans-local-preview-banner")
                                    .px_3()
                                    .py_2()
                                    .rounded_sm()
                                    .bg(rgb(0x3a2e14))
                                    .text_color(rgb(0xf6c453))
                                    .child(SharedString::from(banner)),
                            )
                        })
                        .when(commissioning.visible, |el| {
                            el.child(
                                div()
                                    .id("plans-commissioning-banner")
                                    .px_3()
                                    .py_2()
                                    .rounded_sm()
                                    .bg(rgb(bg_surface))
                                    .border_1()
                                    .border_color(rgb(border_col))
                                    .child(SharedString::from(format!(
                                        "{}: {} · {} · {}",
                                        commissioning.title,
                                        commissioning.status_label,
                                        commissioning.policy_pack_id.as_deref().unwrap_or("No policy pack"),
                                        commissioning.routing_mode.as_deref().unwrap_or("No routing mode")
                                    ))),
                            )
                        })
                        .child(
                            div()
                                .id("plans-readiness-summary")
                                .px_3()
                                .py_2()
                                .rounded_sm()
                                .bg(rgb(bg_surface))
                                .child(SharedString::from(if drawer.plan.is_some() {
                                    format!("{node_count} threads · Prepared plan")
                                } else {
                                    format!("{} threads · {} errors · {} warnings",
                                        node_count, readiness.error_count, readiness.warning_count)
                                })),
                        )
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(
                                    tab(pane == StudioPane::Canvas)
                                        .id("studio-pane-canvas")
                                        .px_2()
                                        .py_1()
                                        .rounded_sm()
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.record_local_input("studio_canvas", window, cx);
                                            this.model.studio.active_pane = StudioPane::Canvas;
                                            cx.notify();
                                        }))
                                        .child("Canvas"),
                                )
                                .child(
                                    tab(pane == StudioPane::Source)
                                        .id("studio-pane-source")
                                        .px_2()
                                        .py_1()
                                        .rounded_sm()
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.record_local_input("studio_source", window, cx);
                                            this.model.studio.active_pane = StudioPane::Source;
                                            cx.notify();
                                        }))
                                        .child("Source"),
                                ),
                        )
                        .when(drawer.is_supported(), |el| el.child(self.run_drawer(cx)))
                        .child(preview)
                        .into_any_element()
                }
                WorkspaceRoute::Settings { tab: active_tab } => {
                    let settings_tabs = self.model.settings_tabs();
                    let tools_panel = self.model.tools_settings_panel();
                    let autopilot_view = self.model.autopilot_settings_view();
                    div()
                        .id("center-settings-pane")
                        .flex_1()
                        .min_w_0()
                        .h_full()
                        .p_3()
                        .flex()
                        .flex_col()
                        .gap_2()
                        .child(
                            div().flex().gap_2().children(settings_tabs.into_iter().map(|t| {
                                let tid = t.id.clone();
                                tab(active_tab.as_str() == t.id)
                                    .id(SharedString::from(format!("settings-tab-{}", t.id)))
                                    .px_2()
                                    .py_1()
                                    .rounded_sm()
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.record_local_input("settings_tab", window, cx);
                                        this.model.active_route = WorkspaceRoute::Settings {
                                            tab: tid.clone(),
                                        };
                                        cx.notify();
                                    }))
                                    .child(SharedString::from(t.title))
                            })),
                        )
                        .child(
                            div()
                                .id("settings-panel-body")
                                .p_3()
                                .rounded_sm()
                                .bg(rgb(bg_surface))
                                .child(SharedString::from(format!(
                                    "Tools ready={} blocked={} unknown={} · Autopilot enabled={} · Synced env themes={}",
                                    tools_panel.groups.ready.len(),
                                    tools_panel.groups.blocked.len(),
                                    tools_panel.groups.unknown.len(),
                                    autopilot_view.enabled,
                                    self.model.environment_themes.len()
                                ))),
                        )
                        .into_any_element()
                }
            };

            let right_panel = div()
                .id("right-thread-panels")
                .w(px(260.))
                .h_full()
                .p_2()
                .bg(rgb(bg_sidebar))
                .border_l_1()
                .border_color(rgb(border_col))
                .flex()
                .flex_col()
                .gap_2()
                .child(SharedString::from(format!(
                    "Work Panels · Active: {} · Settled: {}",
                    thread_panels.work_panels.active_delegations.len(),
                    thread_panels.work_panels.settled_delegations.len()
                )))
                .when_some(thread_panels.work_panels.tasks, |el, tasks| {
                    el.child(SharedString::from(format!(
                        "{}: {}",
                        tasks.title, tasks.summary
                    )))
                })
                .when_some(thread_panels.loop_banner, |el, banner| {
                    el.child(SharedString::from(banner.control_label))
                })
                .when(!self.model.terminal_lines.is_empty(), |el| {
                    el.child(
                        div()
                            .id("terminal-panel-preview")
                            .p_2()
                            .rounded_sm()
                            .bg(rgb(hex_rgb(&colors.terminal_background, 0x0b0e14)))
                            .text_color(rgb(hex_rgb(&colors.terminal_foreground, 0xe6edf3)))
                            .children(
                                self.model
                                    .terminal_lines
                                    .iter()
                                    .take(8)
                                    .cloned()
                                    .map(SharedString::from),
                            ),
                    )
                });

            let key_listener = cx.listener(Self::handle_key_down);
            let key_up_listener = cx.listener(Self::handle_key_up);
            let entity = cx.entity();
            let on_select = self.callbacks.on_select_thread.clone();
            let select_entity = entity.clone();
            let rows = if self.model.search_query.is_empty() {
                self.model.sidebar_rows.clone()
            } else {
                let query = self.model.search_query.to_lowercase();
                self.model.sidebar_rows.iter().filter(|row| {
                    row.title.to_lowercase().contains(&query)
                        || row.project_label.to_lowercase().contains(&query)
                        || row.branch.as_ref().is_some_and(|s| s.to_lowercase().contains(&query))
                }).cloned().collect()
            };
            let title = if self.model.search_focused {
                format!("Search: {} · {} matches", self.model.search_query, rows.len())
            } else {
                format!("Canicode · {} ({} threads)", self.model.server_label, rows.len())
            };
            let sidebar_element = self.sidebar.render(
                rows,
                div()
                    .id("sidebar-title")
                    .px_2()
                    .py_2()
                    .text_color(rgb(fg_text))
                    .child(SharedString::from(title)),
                div()
                    .id("sidebar-footer")
                    .px_2()
                    .py_1()
                    .text_color(rgb(fg_muted))
                    .child(SharedString::from(format!(
                        "Drafts migrated: {} · Recovery: {}",
                        self.model.migrated_draft_count, self.model.recovery_draft_count
                    ))),
                move |key, window, app| {
                    select_entity.update(app, |this, cx| {
                        this.record_local_input("sidebar_select", window, cx);
                        this.model.select_thread(key.0.environment_id.clone(), key.0.thread_id.clone());
                        cx.notify();
                    });
                    if let Some(cb) = on_select.as_ref() {
                        cb(key, window, app);
                    }
                },
                window,
                cx,
            );

            for (event_kind, t0) in self.pending_feedback.drain(..) {
                let elapsed = t0.elapsed();
                probe!("local_feedback_ns", elapsed.as_nanos());
                if let Some(cb) = &self.callbacks.on_local_feedback {
                    cb(event_kind, elapsed);
                }
            }

            div()
                .id("canicode-desktop-root")
                .track_focus(&self.focus_handle)
                .on_key_down(key_listener)
                .on_key_up(key_up_listener)
                .size_full()
                .bg(rgb(bg_canvas))
                .text_color(rgb(fg_text))
                .flex()
                .flex_col()
                .child(top_bar)
                .child(
                    div()
                        .flex_1()
                        .min_h_0()
                        .w_full()
                        .flex()
                        .flex_row()
                        .child(
                            div()
                                .w(px(260.))
                                .h_full()
                                .bg(rgb(bg_sidebar))
                                .border_r_1()
                                .border_color(rgb(border_col))
                                .child(sidebar_element),
                        )
                        .child(center_pane)
                        .child(right_panel),
                )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use t3_terminal::{NativeRuntime, TerminalRuntime};

    #[test]
    fn mounts_all_five_extension_slots_and_previews_multi_thread_plan() {
        let mut ws = DesktopWorkspaceModel::default();
        let header = ws.sidebar_header_view();
        assert_eq!(header.execution_plans_route, "/execution-plans");
        assert!(header.execution_plans_local_preview_only);
        assert_eq!(ws.registered_routes().len(), 1);
        assert_eq!(ws.settings_tabs().len(), 2);

        // Composer "Preview multi-thread plan" disabled when empty, enabled with plan text.
        assert!(ws.composer_action_bar_view().plan_preview_action.disabled);
        ws.composer_text =
            "## Thread 1\n- id: alpha\n- title: Alpha\n- prompt: Build desktop\n".to_string();
        assert!(!ws.composer_action_bar_view().plan_preview_action.disabled);

        let outcome = ws.trigger_preview_multi_thread_plan(1_000);
        assert!(matches!(outcome, ComposerPlanTriggerOutcome::Navigate(_)));
        assert!(matches!(ws.active_route, WorkspaceRoute::ExecutionPlans(_)));

        // Bridge mode degradation: absent executionPlansV1 -> Local preview only, Run Drawer hidden.
        let readiness = ws.readiness_bar();
        assert!(readiness.local_preview_only);
        assert!(readiness.local_preview_banner.is_some());
        assert!(!ws.studio.run_drawer.is_supported());
    }

    #[test]
    fn server_config_syncs_themes_capabilities_and_commissioning_status() {
        let mut ws = DesktopWorkspaceModel::default();
        let config: ServerConfig = serde_json::from_value(json!({
            "environment": {
                "environmentId": "local",
                "label": "Local",
                "platform": { "os": "linux", "arch": "x64" },
                "serverVersion": "0.1.0",
                "capabilities": { "repositoryIdentity": true }
            },
            "auth": { "policy": "loopback-browser", "bootstrapMethods": [], "sessionMethods": [], "sessionCookieName": "t3_session" },
            "cwd": "/tmp",
            "keybindingsConfigPath": "/tmp/keybindings.json",
            "keybindings": [],
            "issues": [],
            "providers": [],
            "availableEditors": [],
            "observability": {},
            "settings": {},
            "executionPlansV1": true,
            "executionRunsV1": true,
            "environmentThemes": [
                serde_json::to_value(default_dark_theme()).unwrap()
            ]
        }))
        .unwrap();

        let report: PolicyCommissioningReport = serde_json::from_value(json!({
            "policyPackId": "canix-default",
            "enabled": true,
            "commissioned": true,
            "routingMode": "strict",
            "modelSlugMismatches": [],
            "readOnlyProfile": {
                "available": true,
                "model": "openai-codex/gpt-6.3-astra", "efforts": ["high", "xhigh"],
                "reason": null
            },
            "scopedProfile": {
                "available": true,
                "model": "antigravity/gemini-4-neon", "efforts": ["high", "xhigh"],
                "reason": null
            }
        }))
        .unwrap();
        ws.apply_server_config(&config, Some(report));
        assert!(ws.capabilities.execution_plans_v1);
        assert!(ws.capabilities.execution_runs_v1);
        assert!(ws.studio.run_drawer.is_supported());
        assert_eq!(ws.environment_themes.len(), 1);
        let banner = ws.commissioning_banner();
        assert!(banner.visible);
        assert!(banner.commissioned);
        assert!(banner.read_only);

        ws.open_execution_plans_route(
            ws.active_environment_id.clone(), ProjectId::new("other").unwrap(), None, 1,
        ).unwrap();
        assert!(ws.commissioning_banner().commissioned);
        let other = EnvironmentId::new("other-server").unwrap();
        ws.select_thread(other.clone(), ThreadId::new("thread-1").unwrap());
        ws.apply_server_config(&config, None);
        ws.open_execution_plans_route(other, ws.active_project_id.clone(), None, 2).unwrap();
        assert!(ws.studio.commissioning.is_none());
        assert!(!ws.studio.connected && !ws.studio.can_operate);
        assert!(!ws.capabilities.execution_plans_v1);
        assert!(!ws.studio.run_drawer.is_supported());
        assert!(ws.environment_themes.is_empty());
    }

    #[test]
    fn shortcuts_and_terminal_runtime_integrate_cleanly() {
        let mut ws = DesktopWorkspaceModel::default();
        ws.terminal_focused = true;
        assert_eq!(
            ws.handle_shortcut(true, true, false, "n"),
            WorkspaceShortcutAction::None
        );
        ws.terminal_focused = false;
        assert_eq!(
            ws.handle_shortcut(true, true, false, "n"),
            WorkspaceShortcutAction::NewLocalThread
        );

        let mut vt = NativeRuntime.spawn_vt(80, 24).expect("spawn vt");
        let replies = ws
            .feed_terminal_bytes(vt.as_mut(), b"hello ghostty\r\n")
            .expect("write vt");
        assert!(replies.is_empty());
        assert!(ws.terminal_lines.iter().any(|l| l.contains("hello ghostty")));
    }
}
