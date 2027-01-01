//! Internationalization catalogs for Canicode-specific UI surfaces.
//!
//! Covers English (`en`) plus all 10 non-English Canicode locales:
//! `de`, `es`, `fr`, `ja`, `ko`, `pl`, `pt-BR`, `ru`, `sv`, `zh`.

mod catalogs;

use serde::{Deserialize, Serialize};

/// All 11 supported UI locales matching `apps/web/src/i18n/translations/*.json`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Locale {
    #[default]
    #[serde(rename = "en")]
    En,
    #[serde(rename = "de")]
    De,
    #[serde(rename = "es")]
    Es,
    #[serde(rename = "fr")]
    Fr,
    #[serde(rename = "ja")]
    Ja,
    #[serde(rename = "ko")]
    Ko,
    #[serde(rename = "pl")]
    Pl,
    #[serde(rename = "pt-BR")]
    PtBr,
    #[serde(rename = "ru")]
    Ru,
    #[serde(rename = "sv")]
    Sv,
    #[serde(rename = "zh")]
    Zh,
}

impl Locale {
    pub const ALL: [Self; 11] = [
        Self::En,
        Self::De,
        Self::Es,
        Self::Fr,
        Self::Ja,
        Self::Ko,
        Self::Pl,
        Self::PtBr,
        Self::Ru,
        Self::Sv,
        Self::Zh,
    ];

    pub const fn code(self) -> &'static str {
        match self {
            Self::En => "en",
            Self::De => "de",
            Self::Es => "es",
            Self::Fr => "fr",
            Self::Ja => "ja",
            Self::Ko => "ko",
            Self::Pl => "pl",
            Self::PtBr => "pt-BR",
            Self::Ru => "ru",
            Self::Sv => "sv",
            Self::Zh => "zh",
        }
    }

    /// Resolves a BCP-47 locale tag (exact or primary-language match) with fallback to `en`.
    pub fn resolve(tag: &str) -> Self {
        let normalized = tag.trim().replace('_', "-").to_ascii_lowercase();
        match normalized.as_str() {
            "en" => Self::En,
            "de" => Self::De,
            "es" => Self::Es,
            "fr" => Self::Fr,
            "ja" => Self::Ja,
            "ko" => Self::Ko,
            "pl" => Self::Pl,
            "pt-br" => Self::PtBr,
            "ru" => Self::Ru,
            "sv" => Self::Sv,
            "zh" => Self::Zh,
            _ => match normalized.split('-').next().unwrap_or("") {
                "de" => Self::De,
                "es" => Self::Es,
                "fr" => Self::Fr,
                "ja" => Self::Ja,
                "ko" => Self::Ko,
                "pl" => Self::Pl,
                "pt" => Self::PtBr,
                "ru" => Self::Ru,
                "sv" => Self::Sv,
                "zh" => Self::Zh,
                _ => Self::En,
            },
        }
    }
}

/// Exhaustive message key enum for Canicode extension surfaces.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MessageKey {
    PreviewMultiThreadPlan,
    PlanExceedsLimit,
    PlanInvalidUtf8,
    PlanEmpty,
    ExecutionPlansNav,
    ExecutionPlanTitle,
    LocalPreviewOnlyBanner,
    PreparePlan,
    CheckingPlan,
    WaitingForGraph,
    ResolveErrorsBeforePreparing,
    ApplyOrDiscardInspectorEdits,
    ReconnectToPreparePlan,
    EnvironmentCannotPreparePlans,
    PermissionRequiredToOperatePlan,
    RefreshSummary,
    PreparedPlansTitle,
    PreparedPlansEmpty,
    CommissioningBannerTitle,
    CommissionedStatus,
    NotCommissionedStatus,
    RunDrawerTitle,
    StartRun,
    PauseRun,
    ResumeRun,
    CancelRun,
    RetryNode,
    ToolsTabTitle,
    ToolsReadyGroup,
    ToolsBlockedGroup,
    ToolsUnknownGroup,
    NativeProviderActionsSection,
    McpServersSection,
    ScopeLive,
    ScopePredicted,
    FreshnessFresh,
    FreshnessStale,
    FreshnessUnknown,
    TasksPanelTitle,
    ShowAllTasks,
    SubagentsPanelTitle,
    OriginAppOwned,
    OriginNative,
    ModelUnverified,
    DenialPreflightLabel,
    AutopilotTitle,
    AutopilotTabTitle,
    AutopilotNewLocalShortcut,
    AutopilotBatchNotificationsToggle,
    LoopInfiniteLabel,
    LoopStoppedLabel,
    LoopUnavailableAutopilot,
    OperatorRequestsTitle,
    OperatorRequestsEmpty,
}

impl MessageKey {
    pub const ALL: [Self; 54] = [
        Self::PreviewMultiThreadPlan,
        Self::PlanExceedsLimit,
        Self::PlanInvalidUtf8,
        Self::PlanEmpty,
        Self::ExecutionPlansNav,
        Self::ExecutionPlanTitle,
        Self::LocalPreviewOnlyBanner,
        Self::PreparePlan,
        Self::CheckingPlan,
        Self::WaitingForGraph,
        Self::ResolveErrorsBeforePreparing,
        Self::ApplyOrDiscardInspectorEdits,
        Self::ReconnectToPreparePlan,
        Self::EnvironmentCannotPreparePlans,
        Self::PermissionRequiredToOperatePlan,
        Self::RefreshSummary,
        Self::PreparedPlansTitle,
        Self::PreparedPlansEmpty,
        Self::CommissioningBannerTitle,
        Self::CommissionedStatus,
        Self::NotCommissionedStatus,
        Self::RunDrawerTitle,
        Self::StartRun,
        Self::PauseRun,
        Self::ResumeRun,
        Self::CancelRun,
        Self::RetryNode,
        Self::ToolsTabTitle,
        Self::ToolsReadyGroup,
        Self::ToolsBlockedGroup,
        Self::ToolsUnknownGroup,
        Self::NativeProviderActionsSection,
        Self::McpServersSection,
        Self::ScopeLive,
        Self::ScopePredicted,
        Self::FreshnessFresh,
        Self::FreshnessStale,
        Self::FreshnessUnknown,
        Self::TasksPanelTitle,
        Self::ShowAllTasks,
        Self::SubagentsPanelTitle,
        Self::OriginAppOwned,
        Self::OriginNative,
        Self::ModelUnverified,
        Self::DenialPreflightLabel,
        Self::AutopilotTitle,
        Self::AutopilotTabTitle,
        Self::AutopilotNewLocalShortcut,
        Self::AutopilotBatchNotificationsToggle,
        Self::LoopInfiniteLabel,
        Self::LoopStoppedLabel,
        Self::LoopUnavailableAutopilot,
        Self::OperatorRequestsTitle,
        Self::OperatorRequestsEmpty,
    ];
}

/// Resolves a localized string for `(locale, key)`.
pub fn translate(locale: Locale, key: MessageKey) -> &'static str {
    catalogs::lookup(locale, key)
}

/// Formats the `/loop` banner title (`Loop · run 2` or `Loop · run 2 of 5`).
pub fn format_loop_banner(locale: Locale, iteration: u32, remaining: Option<u32>) -> String {
    match remaining {
        None => match locale {
            Locale::En => format!("Loop · run {iteration}"),
            Locale::De => format!("Schleife · Durchlauf {iteration}"),
            Locale::Es => format!("Bucle · ejecución {iteration}"),
            Locale::Fr => format!("Boucle · exécution {iteration}"),
            Locale::Ja => format!("ループ · 実行 {iteration}"),
            Locale::Ko => format!("반복 · 실행 {iteration}"),
            Locale::Pl => format!("Pętla · przebieg {iteration}"),
            Locale::PtBr => format!("Repetição · execução {iteration}"),
            Locale::Ru => format!("Цикл · запуск {iteration}"),
            Locale::Sv => format!("Upprepning · körning {iteration}"),
            Locale::Zh => format!("循环 · 第 {iteration} 次运行"),
        },
        Some(rem) => {
            let total = iteration.saturating_add(rem);
            match locale {
                Locale::En => format!("Loop · run {iteration} of {total}"),
                Locale::De => format!("Schleife · Durchlauf {iteration} von {total}"),
                Locale::Es => format!("Bucle · ejecución {iteration} de {total}"),
                Locale::Fr => format!("Boucle · exécution {iteration} sur {total}"),
                Locale::Ja => format!("ループ · 実行 {iteration}/{total}"),
                Locale::Ko => format!("반복 · 실행 {iteration}/{total}"),
                Locale::Pl => format!("Pętla · przebieg {iteration} z {total}"),
                Locale::PtBr => format!("Repetição · execução {iteration} de {total}"),
                Locale::Ru => format!("Цикл · запуск {iteration} из {total}"),
                Locale::Sv => format!("Upprepning · körning {iteration} av {total}"),
                Locale::Zh => format!("循环 · 第 {iteration}/{total} 次运行"),
            }
        }
    }
}

/// Formats the `/loop` compact control pill (`Loop ∞` or `Loop ×5`).
pub fn format_loop_control_label(locale: Locale, iteration: u32, remaining: Option<u32>) -> String {
    match remaining {
        None => translate(locale, MessageKey::LoopInfiniteLabel).to_string(),
        Some(rem) => {
            let total = iteration.saturating_add(rem);
            match locale {
                Locale::En => format!("Loop ×{total}"),
                Locale::De => format!("Schleife ×{total}"),
                Locale::Es => format!("Bucle ×{total}"),
                Locale::Fr => format!("Boucle ×{total}"),
                Locale::Ja => format!("ループ ×{total}"),
                Locale::Ko => format!("반복 ×{total}"),
                Locale::Pl => format!("Pętla ×{total}"),
                Locale::PtBr => format!("Repetição ×{total}"),
                Locale::Ru => format!("Цикл ×{total}"),
                Locale::Sv => format!("Upprepning ×{total}"),
                Locale::Zh => format!("循环 ×{total}"),
            }
        }
    }
}

/// Formats the Tasks card summary (`3/5 complete`).
pub fn format_tasks_progress(locale: Locale, completed: usize, total: usize) -> String {
    match locale {
        Locale::En => format!("{completed}/{total} complete"),
        Locale::De => format!("{completed}/{total} abgeschlossen"),
        Locale::Es => format!("{completed}/{total} completadas"),
        Locale::Fr => format!("{completed}/{total} terminées"),
        Locale::Ja => format!("{completed}/{total} 完了"),
        Locale::Ko => format!("{completed}/{total} 완료"),
        Locale::Pl => format!("{completed}/{total} ukończono"),
        Locale::PtBr => format!("{completed}/{total} concluídas"),
        Locale::Ru => format!("{completed}/{total} завершено"),
        Locale::Sv => format!("{completed}/{total} slutförda"),
        Locale::Zh => format!("已完成 {completed}/{total}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_eleven_locales_have_non_empty_strings_for_every_key() {
        assert_eq!(Locale::ALL.len(), 11);
        for locale in Locale::ALL {
            for key in MessageKey::ALL {
                let text = translate(locale, key);
                assert!(
                    !text.trim().is_empty(),
                    "missing or blank translation for locale={} key={key:?}",
                    locale.code()
                );
            }
        }
    }

    #[test]
    fn preview_multi_thread_plan_present_and_localized_across_all_11_locales() {
        assert_eq!(
            translate(Locale::En, MessageKey::PreviewMultiThreadPlan),
            "Preview multi-thread plan"
        );
        for locale in Locale::ALL {
            let label = translate(locale, MessageKey::PreviewMultiThreadPlan);
            assert!(
                !label.trim().is_empty(),
                "empty PreviewMultiThreadPlan for {}",
                locale.code()
            );
            if locale != Locale::En {
                assert_ne!(
                    label, "Preview multi-thread plan",
                    "expected localized PreviewMultiThreadPlan for {}",
                    locale.code()
                );
            }
        }
    }

    #[test]
    fn locale_resolution_handles_exact_regional_and_unknown_tags() {
        assert_eq!(Locale::resolve("pt-BR"), Locale::PtBr);
        assert_eq!(Locale::resolve("pt_BR"), Locale::PtBr);
        assert_eq!(Locale::resolve("de-AT"), Locale::De);
        assert_eq!(Locale::resolve("zh-Hans-CN"), Locale::Zh);
        assert_eq!(Locale::resolve("en-US"), Locale::En);
        assert_eq!(Locale::resolve("xx-UNKNOWN"), Locale::En);
    }
}
