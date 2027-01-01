//! Canicode-specific interactive UI extensions isolated behind 5 narrow slot traits.
//!
//! Extension slots mounted into generic `canicode-ui` chrome:
//! 1. [`SidebarHeaderSlot`] — Execution Plans nav item, pending OP badge, Autopilot pill, `Ctrl+Shift+N`.
//! 2. [`ComposerActionBarSlot`] — `"Preview multi-thread plan"` WorkflowIcon trigger + `/loop N` pill.
//! 3. [`RouteRegistrySlot`] — `/execution-plans` studio route & opaque `importToken` consumption.
//! 4. [`SettingsTabSlot`] — `Tools` (`ToolsSettingsPanel`) and `Autopilot` (`AutopilotSettingsPanel`) tabs.
//! 5. [`ThreadPanelSlot`] — `ThreadWorkPanels`, `/loop` banner, pending OPs, and Git/PR/File/Terminal panels.

pub mod autopilot;
pub mod composer_plan_action;
pub mod execution_plan;
pub mod i18n;
pub mod thread_work_panels;
pub mod tools_settings;

use canicode_protocol::primitives::{EnvironmentId, ProjectId};
use serde::{Deserialize, Serialize};

use crate::canicode_ext::autopilot::{
    AutopilotSettingsModel, KeyShortcut, LoopBannerView, LoopModeState, WorkspaceSidePanelsState,
    ctrl_shift_n_new_local,
};
use crate::canicode_ext::composer_plan_action::{
    ComposerPlanActionController, ComposerPlanActionInput, ComposerPlanActionView,
};
use crate::canicode_ext::execution_plan::{
    ExecutionPlanCapabilities, PlanImportStore, StagedPlanImport, is_opaque_import_token,
};
use crate::canicode_ext::i18n::{Locale, MessageKey, translate};
use crate::canicode_ext::thread_work_panels::{
    DelegationWorkInput, PendingThreadWorkflow, ThreadWorkPanelsModel, TodoStep,
};
use crate::canicode_ext::tools_settings::{ToolCapabilityEntry, ToolsSettingsPanelModel};

/// Item mounted into the sidebar header by [`SidebarHeaderSlot`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarHeaderExtensionView {
    pub execution_plans_label: String,
    pub execution_plans_route: String,
    pub execution_plans_local_preview_only: bool,
    pub new_local_shortcut: KeyShortcut,
    pub new_local_label: String,
    pub pending_operator_request_count: usize,
    pub autopilot_active: bool,
    pub autopilot_label: String,
}

/// Narrow slot 1: Sidebar header contributions.
pub trait SidebarHeaderSlot {
    fn sidebar_header_view(
        &self,
        locale: Locale,
        capabilities: ExecutionPlanCapabilities,
        pending_op_count: usize,
        autopilot_active: bool,
    ) -> SidebarHeaderExtensionView;
}

/// Items mounted into the composer action bar by [`ComposerActionBarSlot`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerActionBarExtensionView {
    pub plan_preview_action: ComposerPlanActionView,
    pub loop_control_label: Option<String>,
}

/// Narrow slot 2: Composer action bar contributions (adjacent to Submit).
pub trait ComposerActionBarSlot {
    fn composer_action_bar_view(
        &self,
        plan_input: &ComposerPlanActionInput,
        loop_state: &LoopModeState,
        autopilot_managed: bool,
    ) -> ComposerActionBarExtensionView;
}

/// Route descriptor registered by [`RouteRegistrySlot`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionRouteDescriptor {
    pub id: String,
    pub path: String,
    pub title: String,
    pub accepts_import_token: bool,
}

/// Parsed `/execution-plans` route parameters (strictly opaque token, zero raw plan text).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlanRouteMatch {
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub import_token: Option<String>,
}

/// Narrow slot 3: Extension route registry (`/execution-plans`).
pub trait RouteRegistrySlot {
    fn registered_routes(&self, locale: Locale) -> Vec<ExtensionRouteDescriptor>;

    fn match_execution_plans_route(
        &self,
        environment_id: EnvironmentId,
        project_id: ProjectId,
        import_token: Option<&str>,
    ) -> Result<ExecutionPlanRouteMatch, &'static str>;

    fn consume_route_import(
        &self,
        store: &mut PlanImportStore,
        route: &ExecutionPlanRouteMatch,
        now_ms: u64,
    ) -> Option<StagedPlanImport>;
}

/// Tab descriptor registered by [`SettingsTabSlot`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsTabDescriptor {
    pub id: String,
    pub title: String,
}

/// Narrow slot 4: Settings tabs (`Tools` + `Autopilot`).
pub trait SettingsTabSlot {
    fn settings_tabs(&self, locale: Locale) -> Vec<SettingsTabDescriptor>;

    fn build_tools_panel(
        &self,
        entries: &[ToolCapabilityEntry],
        locale: Locale,
    ) -> ToolsSettingsPanelModel;

    fn autopilot_settings_view(&self, settings: &AutopilotSettingsModel) -> AutopilotSettingsModel;
}

/// Combined thread-level panel contribution mounted by [`ThreadPanelSlot`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPanelExtensionView {
    pub work_panels: ThreadWorkPanelsModel,
    pub loop_banner: Option<LoopBannerView>,
    pub workspace_panels: WorkspaceSidePanelsState,
}

/// Narrow slot 5: Active thread panels (`ThreadWorkPanels`, `/loop`, OPs, Git/PR/File/Terminal).
pub trait ThreadPanelSlot {
    #[allow(clippy::too_many_arguments)]
    fn build_thread_panels(
        &self,
        todo_steps: Option<(&[TodoStep], Option<&str>, bool)>,
        pending_workflow: PendingThreadWorkflow,
        delegations: &[DelegationWorkInput],
        loop_state: &LoopModeState,
        autopilot_managed: bool,
        workspace_panels: WorkspaceSidePanelsState,
        locale: Locale,
    ) -> ThreadPanelExtensionView;
}

/// Default Canicode extension implementation binding all 5 narrow extension slots.
#[derive(Clone, Debug, Default)]
pub struct CanicodeExtensionBundle;

impl SidebarHeaderSlot for CanicodeExtensionBundle {
    fn sidebar_header_view(
        &self,
        locale: Locale,
        capabilities: ExecutionPlanCapabilities,
        pending_op_count: usize,
        autopilot_active: bool,
    ) -> SidebarHeaderExtensionView {
        SidebarHeaderExtensionView {
            execution_plans_label: translate(locale, MessageKey::ExecutionPlansNav).to_string(),
            execution_plans_route: "/execution-plans".to_string(),
            execution_plans_local_preview_only: !capabilities.execution_plans_v1,
            new_local_shortcut: ctrl_shift_n_new_local(),
            new_local_label: translate(locale, MessageKey::AutopilotNewLocalShortcut).to_string(),
            pending_operator_request_count: pending_op_count,
            autopilot_active,
            autopilot_label: translate(locale, MessageKey::AutopilotTitle).to_string(),
        }
    }
}

impl ComposerActionBarSlot for CanicodeExtensionBundle {
    fn composer_action_bar_view(
        &self,
        plan_input: &ComposerPlanActionInput,
        loop_state: &LoopModeState,
        autopilot_managed: bool,
    ) -> ComposerActionBarExtensionView {
        let plan_preview_action = ComposerPlanActionController::view(plan_input);
        let loop_control_label = loop_state
            .banner(plan_input.locale, autopilot_managed)
            .map(|b| b.control_label);
        ComposerActionBarExtensionView {
            plan_preview_action,
            loop_control_label,
        }
    }
}

impl RouteRegistrySlot for CanicodeExtensionBundle {
    fn registered_routes(&self, locale: Locale) -> Vec<ExtensionRouteDescriptor> {
        vec![ExtensionRouteDescriptor {
            id: "execution_plans".to_string(),
            path: "/execution-plans".to_string(),
            title: translate(locale, MessageKey::ExecutionPlanTitle).to_string(),
            accepts_import_token: true,
        }]
    }

    fn match_execution_plans_route(
        &self,
        environment_id: EnvironmentId,
        project_id: ProjectId,
        import_token: Option<&str>,
    ) -> Result<ExecutionPlanRouteMatch, &'static str> {
        let validated = match import_token {
            Some(tok) if is_opaque_import_token(tok) => Some(tok.to_string()),
            Some(_) => return Err("importToken must be an opaque ASCII token"),
            None => None,
        };
        Ok(ExecutionPlanRouteMatch {
            environment_id,
            project_id,
            import_token: validated,
        })
    }

    fn consume_route_import(
        &self,
        store: &mut PlanImportStore,
        route: &ExecutionPlanRouteMatch,
        now_ms: u64,
    ) -> Option<StagedPlanImport> {
        let token = route.import_token.as_deref()?;
        let scope = canicode_protocol::environment::ScopedProjectRef {
            environment_id: route.environment_id.clone(),
            project_id: route.project_id.clone(),
        };
        store.consume(token, &scope, now_ms)
    }
}

impl SettingsTabSlot for CanicodeExtensionBundle {
    fn settings_tabs(&self, locale: Locale) -> Vec<SettingsTabDescriptor> {
        vec![
            SettingsTabDescriptor {
                id: "tools".to_string(),
                title: translate(locale, MessageKey::ToolsTabTitle).to_string(),
            },
            SettingsTabDescriptor {
                id: "autopilot".to_string(),
                title: translate(locale, MessageKey::AutopilotTabTitle).to_string(),
            },
        ]
    }

    fn build_tools_panel(
        &self,
        entries: &[ToolCapabilityEntry],
        locale: Locale,
    ) -> ToolsSettingsPanelModel {
        ToolsSettingsPanelModel::build(entries, locale)
    }

    fn autopilot_settings_view(&self, settings: &AutopilotSettingsModel) -> AutopilotSettingsModel {
        settings.clone()
    }
}

impl ThreadPanelSlot for CanicodeExtensionBundle {
    fn build_thread_panels(
        &self,
        todo_steps: Option<(&[TodoStep], Option<&str>, bool)>,
        pending_workflow: PendingThreadWorkflow,
        delegations: &[DelegationWorkInput],
        loop_state: &LoopModeState,
        autopilot_managed: bool,
        workspace_panels: WorkspaceSidePanelsState,
        locale: Locale,
    ) -> ThreadPanelExtensionView {
        ThreadPanelExtensionView {
            work_panels: ThreadWorkPanelsModel::build(
                todo_steps,
                pending_workflow,
                delegations,
                locale,
            ),
            loop_banner: loop_state.banner(locale, autopilot_managed),
            workspace_panels,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundle_mounts_all_five_extension_slots_with_clean_route_validation() {
        let ext = CanicodeExtensionBundle;
        let sidebar = ext.sidebar_header_view(
            Locale::En,
            ExecutionPlanCapabilities::default(),
            2,
            true,
        );
        assert!(sidebar.execution_plans_local_preview_only);
        assert_eq!(sidebar.pending_operator_request_count, 2);
        assert!(sidebar.autopilot_active);

        let routes = ext.registered_routes(Locale::En);
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].path, "/execution-plans");

        let env = EnvironmentId::new("env-1").unwrap();
        let proj = ProjectId::new("proj-1").unwrap();
        assert!(
            ext.match_execution_plans_route(env.clone(), proj.clone(), Some("## Section A"))
                .is_err(),
            "raw Markdown must never be accepted in route params"
        );
        let ok_route = ext
            .match_execution_plans_route(env, proj, Some("deadbeef-00000001-00000002"))
            .expect("opaque token accepted");
        assert_eq!(
            ok_route.import_token.as_deref(),
            Some("deadbeef-00000001-00000002")
        );

        let tabs = ext.settings_tabs(Locale::De);
        assert_eq!(tabs.len(), 2);
        assert_eq!(tabs[0].id, "tools");
        assert_eq!(tabs[0].title, "Werkzeuge");
        assert_eq!(tabs[1].id, "autopilot");
    }
}
