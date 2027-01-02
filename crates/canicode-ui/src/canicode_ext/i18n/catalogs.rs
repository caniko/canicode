use super::{Locale, MessageKey};

pub(super) fn lookup(locale: Locale, key: MessageKey) -> &'static str {
    match locale {
        Locale::En => en(key),
        Locale::De => de(key),
        Locale::Es => es(key),
        Locale::Fr => fr(key),
        Locale::Ja => ja(key),
        Locale::Ko => ko(key),
        Locale::Pl => pl(key),
        Locale::PtBr => pt_br(key),
        Locale::Ru => ru(key),
        Locale::Sv => sv(key),
        Locale::Zh => zh(key),
    }
}

fn en(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "Preview multi-thread plan",
        MessageKey::PlanExceedsLimit => "The plan exceeds 512 KiB. Shorten it and try again.",
        MessageKey::PlanInvalidUtf8 => "Could not read the file as UTF-8.",
        MessageKey::PlanEmpty => "This file is empty.",
        MessageKey::ExecutionPlansNav => "Execution plans…",
        MessageKey::ExecutionPlanTitle => "Execution plan",
        MessageKey::LocalPreviewOnlyBanner => {
            "Local preview only. Editing is available, but this environment cannot check or save plans."
        }
        MessageKey::PreparePlan => "Prepare plan",
        MessageKey::CheckingPlan => "Checking plan…",
        MessageKey::WaitingForGraph => "Waiting for an up-to-date graph.",
        MessageKey::ResolveErrorsBeforePreparing => "Resolve errors before preparing.",
        MessageKey::ApplyOrDiscardInspectorEdits => "Apply or discard inspector edits.",
        MessageKey::ReconnectToPreparePlan => "Reconnect to prepare this plan.",
        MessageKey::EnvironmentCannotPreparePlans => "This environment cannot prepare plans.",
        MessageKey::PermissionRequiredToOperatePlan => "You need permission to operate this plan.",
        MessageKey::RefreshSummary => "Refresh summary",
        MessageKey::PreparedPlansTitle => "Prepared plans",
        MessageKey::PreparedPlansEmpty => "Prepare a plan to save a read-only snapshot here.",
        MessageKey::CommissioningBannerTitle => "Policy commissioning",
        MessageKey::CommissionedStatus => "Commissioned",
        MessageKey::NotCommissionedStatus => "Not commissioned",
        MessageKey::RunDrawerTitle => "Execution run",
        MessageKey::StartRun => "Start run",
        MessageKey::PauseRun => "Pause",
        MessageKey::ResumeRun => "Resume",
        MessageKey::CancelRun => "Cancel",
        MessageKey::RetryNode => "Retry node",
        MessageKey::ToolsTabTitle => "Tools",
        MessageKey::ToolsReadyGroup => "Ready",
        MessageKey::ToolsBlockedGroup => "Blocked",
        MessageKey::ToolsUnknownGroup => "Unknown",
        MessageKey::NativeProviderActionsSection => "Native provider actions",
        MessageKey::McpServersSection => "MCP servers",
        MessageKey::ScopeLive => "Live",
        MessageKey::ScopePredicted => "Predicted",
        MessageKey::FreshnessFresh => "Fresh",
        MessageKey::FreshnessStale => "Stale",
        MessageKey::FreshnessUnknown => "Unknown",
        MessageKey::TasksPanelTitle => "Tasks",
        MessageKey::ShowAllTasks => "Show all tasks",
        MessageKey::SubagentsPanelTitle => "Agents",
        MessageKey::OriginAppOwned => "app-owned",
        MessageKey::OriginNative => "native",
        MessageKey::ModelUnverified => "unverified",
        MessageKey::DenialPreflightLabel => "Denied before start",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "New local thread (Ctrl+Shift+N)",
        MessageKey::AutopilotBatchNotificationsToggle => "Batch desktop notifications",
        MessageKey::LoopInfiniteLabel => "Loop ∞",
        MessageKey::LoopStoppedLabel => "Loop stopped",
        MessageKey::LoopUnavailableAutopilot => {
            "Loop is unavailable while Autopilot manages this thread."
        }
        MessageKey::OperatorRequestsTitle => "Operator requests",
        MessageKey::OperatorRequestsEmpty => "No pending operator requests.",
    }
}

fn de(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "Multi-Thread-Plan anzeigen",
        MessageKey::PlanExceedsLimit => {
            "Der Plan überschreitet 512 KiB. Kürzen Sie ihn und versuchen Sie es erneut."
        }
        MessageKey::PlanInvalidUtf8 => "Die Datei konnte nicht als UTF-8 gelesen werden.",
        MessageKey::PlanEmpty => "Diese Datei ist leer.",
        MessageKey::ExecutionPlansNav => "Ausführungspläne…",
        MessageKey::ExecutionPlanTitle => "Ausführungsplan",
        MessageKey::LocalPreviewOnlyBanner => {
            "Nur lokale Vorschau. Bearbeitung ist möglich, aber diese Umgebung kann Pläne weder prüfen noch speichern."
        }
        MessageKey::PreparePlan => "Plan vorbereiten",
        MessageKey::CheckingPlan => "Plan wird geprüft…",
        MessageKey::WaitingForGraph => "Warte auf einen aktuellen Graphen.",
        MessageKey::ResolveErrorsBeforePreparing => "Beheben Sie Fehler vor der Vorbereitung.",
        MessageKey::ApplyOrDiscardInspectorEdits => {
            "Inspektor-Änderungen anwenden oder verwerfen."
        }
        MessageKey::ReconnectToPreparePlan => {
            "Verbindung wiederherstellen, um diesen Plan vorzubereiten."
        }
        MessageKey::EnvironmentCannotPreparePlans => {
            "Diese Umgebung kann keine Pläne vorbereiten."
        }
        MessageKey::PermissionRequiredToOperatePlan => {
            "Sie benötigen eine Berechtigung, um diesen Plan auszuführen."
        }
        MessageKey::RefreshSummary => "Übersicht aktualisieren",
        MessageKey::PreparedPlansTitle => "Vorbereitete Pläne",
        MessageKey::PreparedPlansEmpty => {
            "Bereiten Sie einen Plan vor, um hier einen schreibgeschützten Schnappschuss zu speichern."
        }
        MessageKey::CommissioningBannerTitle => "Richtlinien-Freigabe",
        MessageKey::CommissionedStatus => "Freigegeben",
        MessageKey::NotCommissionedStatus => "Nicht freigegeben",
        MessageKey::RunDrawerTitle => "Ausführungslauf",
        MessageKey::StartRun => "Lauf starten",
        MessageKey::PauseRun => "Pausieren",
        MessageKey::ResumeRun => "Fortsetzen",
        MessageKey::CancelRun => "Abbrechen",
        MessageKey::RetryNode => "Knoten wiederholen",
        MessageKey::ToolsTabTitle => "Werkzeuge",
        MessageKey::ToolsReadyGroup => "Bereit",
        MessageKey::ToolsBlockedGroup => "Blockiert",
        MessageKey::ToolsUnknownGroup => "Unbekannt",
        MessageKey::NativeProviderActionsSection => "Native Anbieteraktionen",
        MessageKey::McpServersSection => "MCP-Server",
        MessageKey::ScopeLive => "Live",
        MessageKey::ScopePredicted => "Vorhergesagt",
        MessageKey::FreshnessFresh => "Aktuell",
        MessageKey::FreshnessStale => "Veraltet",
        MessageKey::FreshnessUnknown => "Unbekannt",
        MessageKey::TasksPanelTitle => "Aufgaben",
        MessageKey::ShowAllTasks => "Alle Aufgaben anzeigen",
        MessageKey::SubagentsPanelTitle => "Agenten",
        MessageKey::OriginAppOwned => "App-verwaltet",
        MessageKey::OriginNative => "Nativ",
        MessageKey::ModelUnverified => "nicht verifiziert",
        MessageKey::DenialPreflightLabel => "Vor dem Start abgelehnt",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "Neuer lokaler Thread (Strg+Umschalt+N)",
        MessageKey::AutopilotBatchNotificationsToggle => "Desktop-Benachrichtigungen bündeln",
        MessageKey::LoopInfiniteLabel => "Schleife ∞",
        MessageKey::LoopStoppedLabel => "Schleife angehalten",
        MessageKey::LoopUnavailableAutopilot => {
            "Die Schleife ist nicht verfügbar, solange Autopilot diesen Thread verwaltet."
        }
        MessageKey::OperatorRequestsTitle => "Operator-Anfragen",
        MessageKey::OperatorRequestsEmpty => "Keine ausstehenden Operator-Anfragen.",
    }
}

fn es(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "Previsualizar plan multihilo",
        MessageKey::PlanExceedsLimit => {
            "El plan supera los 512 KiB. Acórtalo e inténtalo de nuevo."
        }
        MessageKey::PlanInvalidUtf8 => "No se pudo leer el archivo como UTF-8.",
        MessageKey::PlanEmpty => "Este archivo está vacío.",
        MessageKey::ExecutionPlansNav => "Planes de ejecución…",
        MessageKey::ExecutionPlanTitle => "Plan de ejecución",
        MessageKey::LocalPreviewOnlyBanner => {
            "Solo vista previa local. Puedes editar, pero este entorno no puede verificar ni guardar planes."
        }
        MessageKey::PreparePlan => "Preparar plan",
        MessageKey::CheckingPlan => "Comprobando plan…",
        MessageKey::WaitingForGraph => "Esperando un grafo actualizado.",
        MessageKey::ResolveErrorsBeforePreparing => "Resuelve los errores antes de preparar.",
        MessageKey::ApplyOrDiscardInspectorEdits => {
            "Aplica o descarta los cambios del inspector."
        }
        MessageKey::ReconnectToPreparePlan => "Vuelve a conectarte para preparar este plan.",
        MessageKey::EnvironmentCannotPreparePlans => "Este entorno no puede preparar planes.",
        MessageKey::PermissionRequiredToOperatePlan => {
            "Necesitas permiso para operar este plan."
        }
        MessageKey::RefreshSummary => "Actualizar resumen",
        MessageKey::PreparedPlansTitle => "Planes preparados",
        MessageKey::PreparedPlansEmpty => {
            "Prepara un plan para guardar aquí una instantánea de solo lectura."
        }
        MessageKey::CommissioningBannerTitle => "Aprovisionamiento de políticas",
        MessageKey::CommissionedStatus => "Habilitado",
        MessageKey::NotCommissionedStatus => "No habilitado",
        MessageKey::RunDrawerTitle => "Ejecución del plan",
        MessageKey::StartRun => "Iniciar ejecución",
        MessageKey::PauseRun => "Pausar",
        MessageKey::ResumeRun => "Reanudar",
        MessageKey::CancelRun => "Cancelar",
        MessageKey::RetryNode => "Reintentar nodo",
        MessageKey::ToolsTabTitle => "Herramientas",
        MessageKey::ToolsReadyGroup => "Listo",
        MessageKey::ToolsBlockedGroup => "Bloqueado",
        MessageKey::ToolsUnknownGroup => "Desconocido",
        MessageKey::NativeProviderActionsSection => "Acciones nativas del proveedor",
        MessageKey::McpServersSection => "Servidores MCP",
        MessageKey::ScopeLive => "En vivo",
        MessageKey::ScopePredicted => "Previsto",
        MessageKey::FreshnessFresh => "Reciente",
        MessageKey::FreshnessStale => "Desactualizado",
        MessageKey::FreshnessUnknown => "Desconocido",
        MessageKey::TasksPanelTitle => "Tareas",
        MessageKey::ShowAllTasks => "Mostrar todas las tareas",
        MessageKey::SubagentsPanelTitle => "Agentes",
        MessageKey::OriginAppOwned => "gestionado por la app",
        MessageKey::OriginNative => "nativo",
        MessageKey::ModelUnverified => "sin verificar",
        MessageKey::DenialPreflightLabel => "Denegado antes de iniciar",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "Nuevo hilo local (Ctrl+Mayús+N)",
        MessageKey::AutopilotBatchNotificationsToggle => "Agrupar notificaciones de escritorio",
        MessageKey::LoopInfiniteLabel => "Bucle ∞",
        MessageKey::LoopStoppedLabel => "Bucle detenido",
        MessageKey::LoopUnavailableAutopilot => {
            "El bucle no está disponible mientras Autopilot administra este hilo."
        }
        MessageKey::OperatorRequestsTitle => "Solicitudes del operador",
        MessageKey::OperatorRequestsEmpty => "No hay solicitudes pendientes del operador.",
    }
}

fn fr(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "Aperçu du plan multi-fils",
        MessageKey::PlanExceedsLimit => {
            "Le plan dépasse 512 Kio. Raccourcissez-le et réessayez."
        }
        MessageKey::PlanInvalidUtf8 => "Impossible de lire le fichier en UTF-8.",
        MessageKey::PlanEmpty => "Ce fichier est vide.",
        MessageKey::ExecutionPlansNav => "Plans d’exécution…",
        MessageKey::ExecutionPlanTitle => "Plan d’exécution",
        MessageKey::LocalPreviewOnlyBanner => {
            "Aperçu local uniquement. L’édition est possible, mais cet environnement ne peut ni vérifier ni enregistrer les plans."
        }
        MessageKey::PreparePlan => "Préparer le plan",
        MessageKey::CheckingPlan => "Vérification du plan…",
        MessageKey::WaitingForGraph => "En attente d’un graphe à jour.",
        MessageKey::ResolveErrorsBeforePreparing => {
            "Corrigez les erreurs avant la préparation."
        }
        MessageKey::ApplyOrDiscardInspectorEdits => {
            "Appliquez ou annulez les modifications de l’inspecteur."
        }
        MessageKey::ReconnectToPreparePlan => "Reconnectez-vous pour préparer ce plan.",
        MessageKey::EnvironmentCannotPreparePlans => {
            "Cet environnement ne peut pas préparer de plans."
        }
        MessageKey::PermissionRequiredToOperatePlan => {
            "Vous devez disposer des droits nécessaires pour exploiter ce plan."
        }
        MessageKey::RefreshSummary => "Actualiser le résumé",
        MessageKey::PreparedPlansTitle => "Plans préparés",
        MessageKey::PreparedPlansEmpty => {
            "Préparez un plan pour enregistrer ici un instantané en lecture seule."
        }
        MessageKey::CommissioningBannerTitle => "Mise en service des politiques",
        MessageKey::CommissionedStatus => "Opérationnel",
        MessageKey::NotCommissionedStatus => "Non opérationnel",
        MessageKey::RunDrawerTitle => "Exécution du plan",
        MessageKey::StartRun => "Démarrer l’exécution",
        MessageKey::PauseRun => "Mettre en pause",
        MessageKey::ResumeRun => "Reprendre",
        MessageKey::CancelRun => "Annuler",
        MessageKey::RetryNode => "Réessayer le nœud",
        MessageKey::ToolsTabTitle => "Outils",
        MessageKey::ToolsReadyGroup => "Prêt",
        MessageKey::ToolsBlockedGroup => "Bloqué",
        MessageKey::ToolsUnknownGroup => "Inconnu",
        MessageKey::NativeProviderActionsSection => "Actions natives du fournisseur",
        MessageKey::McpServersSection => "Serveurs MCP",
        MessageKey::ScopeLive => "En direct",
        MessageKey::ScopePredicted => "Prévu",
        MessageKey::FreshnessFresh => "À jour",
        MessageKey::FreshnessStale => "Périmé",
        MessageKey::FreshnessUnknown => "Inconnu",
        MessageKey::TasksPanelTitle => "Tâches",
        MessageKey::ShowAllTasks => "Afficher toutes les tâches",
        MessageKey::SubagentsPanelTitle => "Agents",
        MessageKey::OriginAppOwned => "géré par l’app",
        MessageKey::OriginNative => "natif",
        MessageKey::ModelUnverified => "non vérifié",
        MessageKey::DenialPreflightLabel => "Refusé avant le démarrage",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "Nouveau fil local (Ctrl+Maj+N)",
        MessageKey::AutopilotBatchNotificationsToggle => {
            "Regrouper les notifications de bureau"
        }
        MessageKey::LoopInfiniteLabel => "Boucle ∞",
        MessageKey::LoopStoppedLabel => "Boucle arrêtée",
        MessageKey::LoopUnavailableAutopilot => {
            "La boucle est indisponible tant qu’Autopilot gère ce fil."
        }
        MessageKey::OperatorRequestsTitle => "Demandes opérateur",
        MessageKey::OperatorRequestsEmpty => "Aucune demande opérateur en attente.",
    }
}

fn ja(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "マルチスレッド計画をプレビュー",
        MessageKey::PlanExceedsLimit => {
            "計画が 512 KiB を超えています。短くして再試行してください。"
        }
        MessageKey::PlanInvalidUtf8 => "ファイルを UTF-8 として読み取れませんでした。",
        MessageKey::PlanEmpty => "このファイルは空です。",
        MessageKey::ExecutionPlansNav => "実行計画…",
        MessageKey::ExecutionPlanTitle => "実行計画",
        MessageKey::LocalPreviewOnlyBanner => {
            "ローカルプレビューのみ。編集は可能ですが、この環境では計画の検証や保存はできません。"
        }
        MessageKey::PreparePlan => "計画を準備",
        MessageKey::CheckingPlan => "計画を確認中…",
        MessageKey::WaitingForGraph => "最新のグラフを待機しています。",
        MessageKey::ResolveErrorsBeforePreparing => "準備する前にエラーを解決してください。",
        MessageKey::ApplyOrDiscardInspectorEdits => {
            "インスペクターの編集を適用または破棄してください。"
        }
        MessageKey::ReconnectToPreparePlan => "この計画を準備するには再接続してください。",
        MessageKey::EnvironmentCannotPreparePlans => "この環境では計画を準備できません。",
        MessageKey::PermissionRequiredToOperatePlan => {
            "この計画を操作する権限が必要です。"
        }
        MessageKey::RefreshSummary => "サマリーを更新",
        MessageKey::PreparedPlansTitle => "準備済みの計画",
        MessageKey::PreparedPlansEmpty => {
            "計画を準備すると、読み取り専用スナップショットがここに保存されます。"
        }
        MessageKey::CommissioningBannerTitle => "ポリシー構成状態",
        MessageKey::CommissionedStatus => "構成済み",
        MessageKey::NotCommissionedStatus => "未構成",
        MessageKey::RunDrawerTitle => "実行ラン",
        MessageKey::StartRun => "実行を開始",
        MessageKey::PauseRun => "一時停止",
        MessageKey::ResumeRun => "再開",
        MessageKey::CancelRun => "キャンセル",
        MessageKey::RetryNode => "ノードを再試行",
        MessageKey::ToolsTabTitle => "工具",
        MessageKey::ToolsReadyGroup => "準備完了",
        MessageKey::ToolsBlockedGroup => "ブロック中",
        MessageKey::ToolsUnknownGroup => "不明",
        MessageKey::NativeProviderActionsSection => "ネイティブプロバイダー操作",
        MessageKey::McpServersSection => "MCP サーバー",
        MessageKey::ScopeLive => "ライブ",
        MessageKey::ScopePredicted => "予測",
        MessageKey::FreshnessFresh => "最新",
        MessageKey::FreshnessStale => "古い",
        MessageKey::FreshnessUnknown => "不明",
        MessageKey::TasksPanelTitle => "タスク",
        MessageKey::ShowAllTasks => "すべてのタスクを表示",
        MessageKey::SubagentsPanelTitle => "エージェント",
        MessageKey::OriginAppOwned => "アプリ管理",
        MessageKey::OriginNative => "ネイティブ",
        MessageKey::ModelUnverified => "未検証",
        MessageKey::DenialPreflightLabel => "開始前に拒否",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "新しいローカルスレッド (Ctrl+Shift+N)",
        MessageKey::AutopilotBatchNotificationsToggle => "デスクトップ通知をまとめる",
        MessageKey::LoopInfiniteLabel => "ループ ∞",
        MessageKey::LoopStoppedLabel => "ループを停止しました",
        MessageKey::LoopUnavailableAutopilot => {
            "Autopilot がこのスレッドを管理している間はループを使用できません。"
        }
        MessageKey::OperatorRequestsTitle => "オペレーターリクエスト",
        MessageKey::OperatorRequestsEmpty => "保留中のオペレーターリクエストはありません。",
    }
}

fn ko(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "멀티 스레드 계획 미리보기",
        MessageKey::PlanExceedsLimit => {
            "계획이 512 KiB를 초과합니다. 줄인 뒤 다시 시도하세요."
        }
        MessageKey::PlanInvalidUtf8 => "파일을 UTF-8로 읽을 수 없습니다.",
        MessageKey::PlanEmpty => "이 파일은 비어 있습니다.",
        MessageKey::ExecutionPlansNav => "실행 계획…",
        MessageKey::ExecutionPlanTitle => "실행 계획",
        MessageKey::LocalPreviewOnlyBanner => {
            "로컬 미리보기 전용. 편집은 가능하지만 이 환경에서는 계획을 검사하거나 저장할 수 없습니다."
        }
        MessageKey::PreparePlan => "계획 준비",
        MessageKey::CheckingPlan => "계획 확인 중…",
        MessageKey::WaitingForGraph => "최신 그래프를 기다리는 중입니다.",
        MessageKey::ResolveErrorsBeforePreparing => "준비하기 전에 오류를 해결하세요.",
        MessageKey::ApplyOrDiscardInspectorEdits => {
            "인스펙터 편집 내용을 적용하거나 취소하세요."
        }
        MessageKey::ReconnectToPreparePlan => "이 계획을 준비하려면 다시 연결하세요.",
        MessageKey::EnvironmentCannotPreparePlans => "이 환경에서는 계획을 준비할 수 없습니다.",
        MessageKey::PermissionRequiredToOperatePlan => "이 계획을 실행할 권한이 필요합니다.",
        MessageKey::RefreshSummary => "요약 새로고침",
        MessageKey::PreparedPlansTitle => "준비된 계획",
        MessageKey::PreparedPlansEmpty => {
            "계획을 준비하면 읽기 전용 스냅샷이 여기에 저장됩니다."
        }
        MessageKey::CommissioningBannerTitle => "정책 구성 상태",
        MessageKey::CommissionedStatus => "구성됨",
        MessageKey::NotCommissionedStatus => "미구성",
        MessageKey::RunDrawerTitle => "실행 런",
        MessageKey::StartRun => "실행 시작",
        MessageKey::PauseRun => "일시 중지",
        MessageKey::ResumeRun => "재개",
        MessageKey::CancelRun => "취소",
        MessageKey::RetryNode => "노드 재시도",
        MessageKey::ToolsTabTitle => "도구",
        MessageKey::ToolsReadyGroup => "준비됨",
        MessageKey::ToolsBlockedGroup => "차단됨",
        MessageKey::ToolsUnknownGroup => "알 수 없음",
        MessageKey::NativeProviderActionsSection => "네이티브 공급자 작업",
        MessageKey::McpServersSection => "MCP 서버",
        MessageKey::ScopeLive => "실시간",
        MessageKey::ScopePredicted => "예측됨",
        MessageKey::FreshnessFresh => "최신",
        MessageKey::FreshnessStale => "오래됨",
        MessageKey::FreshnessUnknown => "알 수 없음",
        MessageKey::TasksPanelTitle => "작업",
        MessageKey::ShowAllTasks => "모든 작업 표시",
        MessageKey::SubagentsPanelTitle => "에이전트",
        MessageKey::OriginAppOwned => "앱 관리",
        MessageKey::OriginNative => "네이티브",
        MessageKey::ModelUnverified => "미검증",
        MessageKey::DenialPreflightLabel => "시작 전 거부됨",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "새 로컬 스레드 (Ctrl+Shift+N)",
        MessageKey::AutopilotBatchNotificationsToggle => "데스크톱 알림 일괄 전송",
        MessageKey::LoopInfiniteLabel => "반복 ∞",
        MessageKey::LoopStoppedLabel => "반복이 중지되었습니다",
        MessageKey::LoopUnavailableAutopilot => {
            "Autopilot이 이 스레드를 관리하는 동안 반복을 사용할 수 없습니다."
        }
        MessageKey::OperatorRequestsTitle => "운영자 요청",
        MessageKey::OperatorRequestsEmpty => "대기 중인 운영자 요청이 없습니다.",
    }
}

fn pl(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "Podgląd planu wielowątkowego",
        MessageKey::PlanExceedsLimit => {
            "Plan przekracza 512 KiB. Skróć go i spróbuj ponownie."
        }
        MessageKey::PlanInvalidUtf8 => "Nie można odczytać pliku jako UTF-8.",
        MessageKey::PlanEmpty => "Ten plik jest pusty.",
        MessageKey::ExecutionPlansNav => "Plany wykonania…",
        MessageKey::ExecutionPlanTitle => "Plan wykonania",
        MessageKey::LocalPreviewOnlyBanner => {
            "Tylko podgląd lokalny. Edycja jest dostępna, ale to środowisko nie może sprawdzać ani zapisywać planów."
        }
        MessageKey::PreparePlan => "Przygotuj plan",
        MessageKey::CheckingPlan => "Sprawdzanie planu…",
        MessageKey::WaitingForGraph => "Oczekiwanie na aktualny graf.",
        MessageKey::ResolveErrorsBeforePreparing => "Usuń błędy przed przygotowaniem.",
        MessageKey::ApplyOrDiscardInspectorEdits => {
            "Zastosuj lub odrzuć zmiany w inspektorze."
        }
        MessageKey::ReconnectToPreparePlan => {
            "Połącz ponownie, aby przygotować ten plan."
        }
        MessageKey::EnvironmentCannotPreparePlans => {
            "To środowisko nie może przygotowywać planów."
        }
        MessageKey::PermissionRequiredToOperatePlan => {
            "Potrzebujesz uprawnień do obsługi tego planu."
        }
        MessageKey::RefreshSummary => "Odśwież podsumowanie",
        MessageKey::PreparedPlansTitle => "Przygotowane plany",
        MessageKey::PreparedPlansEmpty => {
            "Przygotuj plan, aby zapisać tutaj migawkę tylko do odczytu."
        }
        MessageKey::CommissioningBannerTitle => "Gotowość polityk",
        MessageKey::CommissionedStatus => "Uruchomiono",
        MessageKey::NotCommissionedStatus => "Nie uruchomiono",
        MessageKey::RunDrawerTitle => "Przebieg wykonania",
        MessageKey::StartRun => "Rozpocznij przebieg",
        MessageKey::PauseRun => "Wstrzymaj",
        MessageKey::ResumeRun => "Wznów",
        MessageKey::CancelRun => "Anuluj",
        MessageKey::RetryNode => "Ponów węzeł",
        MessageKey::ToolsTabTitle => "Narzędzia",
        MessageKey::ToolsReadyGroup => "Gotowe",
        MessageKey::ToolsBlockedGroup => "Zablokowane",
        MessageKey::ToolsUnknownGroup => "Nieznane",
        MessageKey::NativeProviderActionsSection => "Natywne akcje dostawcy",
        MessageKey::McpServersSection => "Serwery MCP",
        MessageKey::ScopeLive => "Na żywo",
        MessageKey::ScopePredicted => "Przewidywane",
        MessageKey::FreshnessFresh => "Aktualne",
        MessageKey::FreshnessStale => "Nieaktualne",
        MessageKey::FreshnessUnknown => "Nieznane",
        MessageKey::TasksPanelTitle => "Zadania",
        MessageKey::ShowAllTasks => "Pokaż wszystkie zadania",
        MessageKey::SubagentsPanelTitle => "Agenci",
        MessageKey::OriginAppOwned => "zarządzany przez aplikację",
        MessageKey::OriginNative => "natywny",
        MessageKey::ModelUnverified => "niezweryfikowany",
        MessageKey::DenialPreflightLabel => "Odrzucono przed uruchomieniem",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "Nowy wątek lokalny (Ctrl+Shift+N)",
        MessageKey::AutopilotBatchNotificationsToggle => "Grupuj powiadomienia pulpitu",
        MessageKey::LoopInfiniteLabel => "Pętla ∞",
        MessageKey::LoopStoppedLabel => "Pętla zatrzymana",
        MessageKey::LoopUnavailableAutopilot => {
            "Pętla jest niedostępna, gdy Autopilot zarządza tym wątkiem."
        }
        MessageKey::OperatorRequestsTitle => "Żądania operatora",
        MessageKey::OperatorRequestsEmpty => "Brak oczekujących żądań operatora.",
    }
}

fn pt_br(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "Visualizar plano multithread",
        MessageKey::PlanExceedsLimit => {
            "O plano excede 512 KiB. Encurte-o e tente novamente."
        }
        MessageKey::PlanInvalidUtf8 => "Não foi possível ler o arquivo como UTF-8.",
        MessageKey::PlanEmpty => "Este arquivo está vazio.",
        MessageKey::ExecutionPlansNav => "Planos de execução…",
        MessageKey::ExecutionPlanTitle => "Plano de execução",
        MessageKey::LocalPreviewOnlyBanner => {
            "Somente visualização local. A edição está disponível, mas este ambiente não pode verificar nem salvar planos."
        }
        MessageKey::PreparePlan => "Preparar plano",
        MessageKey::CheckingPlan => "Verificando plano…",
        MessageKey::WaitingForGraph => "Aguardando um grafo atualizado.",
        MessageKey::ResolveErrorsBeforePreparing => "Resolva os erros antes de preparar.",
        MessageKey::ApplyOrDiscardInspectorEdits => {
            "Aplique ou descarte as edições do inspetor."
        }
        MessageKey::ReconnectToPreparePlan => "Reconecte-se para preparar este plano.",
        MessageKey::EnvironmentCannotPreparePlans => {
            "Este ambiente não pode preparar planos."
        }
        MessageKey::PermissionRequiredToOperatePlan => {
            "Você precisa de permissão para operar este plano."
        }
        MessageKey::RefreshSummary => "Atualizar resumo",
        MessageKey::PreparedPlansTitle => "Planos preparados",
        MessageKey::PreparedPlansEmpty => {
            "Prepare um plano para salvar um instantâneo somente leitura aqui."
        }
        MessageKey::CommissioningBannerTitle => "Comissionamento de política",
        MessageKey::CommissionedStatus => "Comissionado",
        MessageKey::NotCommissionedStatus => "Não comissionado",
        MessageKey::RunDrawerTitle => "Execução do plano",
        MessageKey::StartRun => "Iniciar execução",
        MessageKey::PauseRun => "Pausar",
        MessageKey::ResumeRun => "Retomar",
        MessageKey::CancelRun => "Cancelar",
        MessageKey::RetryNode => "Tentar nó novamente",
        MessageKey::ToolsTabTitle => "Ferramentas",
        MessageKey::ToolsReadyGroup => "Pronto",
        MessageKey::ToolsBlockedGroup => "Bloqueado",
        MessageKey::ToolsUnknownGroup => "Desconhecido",
        MessageKey::NativeProviderActionsSection => "Ações nativas do provedor",
        MessageKey::McpServersSection => "Servidores MCP",
        MessageKey::ScopeLive => "Ao vivo",
        MessageKey::ScopePredicted => "Previsto",
        MessageKey::FreshnessFresh => "Atualizado",
        MessageKey::FreshnessStale => "Desatualizado",
        MessageKey::FreshnessUnknown => "Desconhecido",
        MessageKey::TasksPanelTitle => "Tarefas",
        MessageKey::ShowAllTasks => "Mostrar todas as tarefas",
        MessageKey::SubagentsPanelTitle => "Agentes",
        MessageKey::OriginAppOwned => "gerenciado pelo app",
        MessageKey::OriginNative => "nativo",
        MessageKey::ModelUnverified => "não verificado",
        MessageKey::DenialPreflightLabel => "Negado antes de iniciar",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "Nova thread local (Ctrl+Shift+N)",
        MessageKey::AutopilotBatchNotificationsToggle => {
            "Agrupar notificações da área de trabalho"
        }
        MessageKey::LoopInfiniteLabel => "Repetição ∞",
        MessageKey::LoopStoppedLabel => "Repetição interrompida",
        MessageKey::LoopUnavailableAutopilot => {
            "A repetição fica indisponível enquanto o Autopilot gerencia esta thread."
        }
        MessageKey::OperatorRequestsTitle => "Solicitações do operador",
        MessageKey::OperatorRequestsEmpty => "Nenhuma solicitação pendente do operador.",
    }
}

fn ru(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "Предпросмотр многопоточного плана",
        MessageKey::PlanExceedsLimit => {
            "План превышает 512 КиБ. Сократите его и попробуйте снова."
        }
        MessageKey::PlanInvalidUtf8 => "Не удалось прочитать файл как UTF-8.",
        MessageKey::PlanEmpty => "Этот файл пуст.",
        MessageKey::ExecutionPlansNav => "Планы выполнения…",
        MessageKey::ExecutionPlanTitle => "План выполнения",
        MessageKey::LocalPreviewOnlyBanner => {
            "Только локальный предпросмотр. Редактирование доступно, но эта среда не может проверять или сохранять планы."
        }
        MessageKey::PreparePlan => "Подготовить план",
        MessageKey::CheckingPlan => "Проверка плана…",
        MessageKey::WaitingForGraph => "Ожидание актуального графа.",
        MessageKey::ResolveErrorsBeforePreparing => "Устраните ошибки перед подготовкой.",
        MessageKey::ApplyOrDiscardInspectorEdits => {
            "Примените или отмените правки в инспекторе."
        }
        MessageKey::ReconnectToPreparePlan => {
            "Переподключитесь, чтобы подготовить этот план."
        }
        MessageKey::EnvironmentCannotPreparePlans => {
            "Эта среда не может подготавливать планы."
        }
        MessageKey::PermissionRequiredToOperatePlan => {
            "Требуются права для управления этим планом."
        }
        MessageKey::RefreshSummary => "Обновить сводку",
        MessageKey::PreparedPlansTitle => "Подготовленные планы",
        MessageKey::PreparedPlansEmpty => {
            "Подготовьте план, чтобы сохранить здесь снимок только для чтения."
        }
        MessageKey::CommissioningBannerTitle => "Ввод политики в эксплуатацию",
        MessageKey::CommissionedStatus => "Готово к работе",
        MessageKey::NotCommissionedStatus => "Не настроено",
        MessageKey::RunDrawerTitle => "Запуск плана",
        MessageKey::StartRun => "Начать запуск",
        MessageKey::PauseRun => "Пауза",
        MessageKey::ResumeRun => "Продолжить",
        MessageKey::CancelRun => "Отменить",
        MessageKey::RetryNode => "Повторить узел",
        MessageKey::ToolsTabTitle => "Инструменты",
        MessageKey::ToolsReadyGroup => "Готово",
        MessageKey::ToolsBlockedGroup => "Заблокировано",
        MessageKey::ToolsUnknownGroup => "Неизвестно",
        MessageKey::NativeProviderActionsSection => "Встроенные действия провайдера",
        MessageKey::McpServersSection => "Серверы MCP",
        MessageKey::ScopeLive => "В реальном времени",
        MessageKey::ScopePredicted => "Прогноз",
        MessageKey::FreshnessFresh => "Актуально",
        MessageKey::FreshnessStale => "Устарело",
        MessageKey::FreshnessUnknown => "Неизвестно",
        MessageKey::TasksPanelTitle => "Задачи",
        MessageKey::ShowAllTasks => "Показать все задачи",
        MessageKey::SubagentsPanelTitle => "Агенты",
        MessageKey::OriginAppOwned => "управляется приложением",
        MessageKey::OriginNative => "встроенный",
        MessageKey::ModelUnverified => "не подтверждено",
        MessageKey::DenialPreflightLabel => "Отклонено до запуска",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "Новый локальный поток (Ctrl+Shift+N)",
        MessageKey::AutopilotBatchNotificationsToggle => {
            "Группировать системные уведомления"
        }
        MessageKey::LoopInfiniteLabel => "Цикл ∞",
        MessageKey::LoopStoppedLabel => "Цикл остановлен",
        MessageKey::LoopUnavailableAutopilot => {
            "Цикл недоступен, пока этим потоком управляет Autopilot."
        }
        MessageKey::OperatorRequestsTitle => "Запросы оператора",
        MessageKey::OperatorRequestsEmpty => "Нет ожидающих запросов оператора.",
    }
}

fn sv(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "Förhandsgranska flertrådsplan",
        MessageKey::PlanExceedsLimit => {
            "Planen överstiger 512 KiB. Korta ned den och försök igen."
        }
        MessageKey::PlanInvalidUtf8 => "Kunde inte läsa filen som UTF-8.",
        MessageKey::PlanEmpty => "Den här filen är tom.",
        MessageKey::ExecutionPlansNav => "Körningsplaner…",
        MessageKey::ExecutionPlanTitle => "Körningsplan",
        MessageKey::LocalPreviewOnlyBanner => {
            "Endast lokal förhandsgranskning. Redigering är tillgänglig, men den här miljön kan inte kontrollera eller spara planer."
        }
        MessageKey::PreparePlan => "Förbered plan",
        MessageKey::CheckingPlan => "Kontrollerar plan…",
        MessageKey::WaitingForGraph => "Väntar på en uppdaterad graf.",
        MessageKey::ResolveErrorsBeforePreparing => "Åtgärda fel innan förberedelse.",
        MessageKey::ApplyOrDiscardInspectorEdits => {
            "Tillämpa eller kasta ändringar i inspektören."
        }
        MessageKey::ReconnectToPreparePlan => "Återanslut för att förbereda den här planen.",
        MessageKey::EnvironmentCannotPreparePlans => {
            "Den här miljön kan inte förbereda planer."
        }
        MessageKey::PermissionRequiredToOperatePlan => {
            "Du behöver behörighet för att köra den här planen."
        }
        MessageKey::RefreshSummary => "Uppdatera sammanfattning",
        MessageKey::PreparedPlansTitle => "Förberedda planer",
        MessageKey::PreparedPlansEmpty => {
            "Förbered en plan för att spara en skrivskyddad ögonblicksbild här."
        }
        MessageKey::CommissioningBannerTitle => "Policy driftsättning",
        MessageKey::CommissionedStatus => "Driftsatt",
        MessageKey::NotCommissionedStatus => "Ej driftsatt",
        MessageKey::RunDrawerTitle => "Planexekvering",
        MessageKey::StartRun => "Starta körning",
        MessageKey::PauseRun => "Pausa",
        MessageKey::ResumeRun => "Återuppta",
        MessageKey::CancelRun => "Avbryt",
        MessageKey::RetryNode => "Försök nod igen",
        MessageKey::ToolsTabTitle => "Verktyg",
        MessageKey::ToolsReadyGroup => "Redo",
        MessageKey::ToolsBlockedGroup => "Blockerad",
        MessageKey::ToolsUnknownGroup => "Okänd",
        MessageKey::NativeProviderActionsSection => "Inbyggda leverantörsåtgärder",
        MessageKey::McpServersSection => "MCP-servrar",
        MessageKey::ScopeLive => "Live",
        MessageKey::ScopePredicted => "Förutsagd",
        MessageKey::FreshnessFresh => "Aktuell",
        MessageKey::FreshnessStale => "Inaktuell",
        MessageKey::FreshnessUnknown => "Okänd",
        MessageKey::TasksPanelTitle => "Uppgifter",
        MessageKey::ShowAllTasks => "Visa alla uppgifter",
        MessageKey::SubagentsPanelTitle => "Agenter",
        MessageKey::OriginAppOwned => "appstyrd",
        MessageKey::OriginNative => "inbyggd",
        MessageKey::ModelUnverified => "overifierad",
        MessageKey::DenialPreflightLabel => "Nekad före start",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "Ny lokal tråd (Ctrl+Skift+N)",
        MessageKey::AutopilotBatchNotificationsToggle => "Gruppera skrivbordsaviseringar",
        MessageKey::LoopInfiniteLabel => "Upprepning ∞",
        MessageKey::LoopStoppedLabel => "Upprepningen stoppades",
        MessageKey::LoopUnavailableAutopilot => {
            "Upprepning är inte tillgänglig medan Autopilot hanterar den här tråden."
        }
        MessageKey::OperatorRequestsTitle => "Operatörsförfrågningar",
        MessageKey::OperatorRequestsEmpty => "Inga väntande operatörsförfrågningar.",
    }
}

fn zh(key: MessageKey) -> &'static str {
    match key {
        MessageKey::PreviewMultiThreadPlan => "预览多线程计划",
        MessageKey::PlanExceedsLimit => "计划超过 512 KiB，请精简后重试。",
        MessageKey::PlanInvalidUtf8 => "无法以 UTF-8 编码读取该文件。",
        MessageKey::PlanEmpty => "此文件为空。",
        MessageKey::ExecutionPlansNav => "执行计划…",
        MessageKey::ExecutionPlanTitle => "执行计划",
        MessageKey::LocalPreviewOnlyBanner => {
            "仅限本地预览。您可以编辑内容，但当前环境无法检查或保存计划。"
        }
        MessageKey::PreparePlan => "准备计划",
        MessageKey::CheckingPlan => "正在检查计划…",
        MessageKey::WaitingForGraph => "正在等待最新的计划图。",
        MessageKey::ResolveErrorsBeforePreparing => "请先解决错误再准备计划。",
        MessageKey::ApplyOrDiscardInspectorEdits => "请应用或放弃检查器中的更改。",
        MessageKey::ReconnectToPreparePlan => "请重新连接以准备此计划。",
        MessageKey::EnvironmentCannotPreparePlans => "当前环境无法准备计划。",
        MessageKey::PermissionRequiredToOperatePlan => "您需要相应权限才能操作此计划。",
        MessageKey::RefreshSummary => "刷新摘要",
        MessageKey::PreparedPlansTitle => "已准备的计划",
        MessageKey::PreparedPlansEmpty => "准备计划后，将在此保存只读快照。",
        MessageKey::CommissioningBannerTitle => "策略启用状态",
        MessageKey::CommissionedStatus => "已启用",
        MessageKey::NotCommissionedStatus => "未启用",
        MessageKey::RunDrawerTitle => "执行运行",
        MessageKey::StartRun => "开始运行",
        MessageKey::PauseRun => "暂停",
        MessageKey::ResumeRun => "继续",
        MessageKey::CancelRun => "取消",
        MessageKey::RetryNode => "重试节点",
        MessageKey::ToolsTabTitle => "工具",
        MessageKey::ToolsReadyGroup => "就绪",
        MessageKey::ToolsBlockedGroup => "已阻止",
        MessageKey::ToolsUnknownGroup => "未知",
        MessageKey::NativeProviderActionsSection => "原生提供方操作",
        MessageKey::McpServersSection => "MCP 服务器",
        MessageKey::ScopeLive => "实时",
        MessageKey::ScopePredicted => "预测",
        MessageKey::FreshnessFresh => "最新",
        MessageKey::FreshnessStale => "已过期",
        MessageKey::FreshnessUnknown => "未知",
        MessageKey::TasksPanelTitle => "任务",
        MessageKey::ShowAllTasks => "显示所有任务",
        MessageKey::SubagentsPanelTitle => "智能体",
        MessageKey::OriginAppOwned => "应用托管",
        MessageKey::OriginNative => "原生",
        MessageKey::ModelUnverified => "未验证",
        MessageKey::DenialPreflightLabel => "启动前已拒绝",
        MessageKey::AutopilotTitle => "Autopilot",
        MessageKey::AutopilotTabTitle => "Autopilot",
        MessageKey::AutopilotNewLocalShortcut => "新建本地线程 (Ctrl+Shift+N)",
        MessageKey::AutopilotBatchNotificationsToggle => "合并桌面通知",
        MessageKey::LoopInfiniteLabel => "循环 ∞",
        MessageKey::LoopStoppedLabel => "循环已停止",
        MessageKey::LoopUnavailableAutopilot => "当 Autopilot 管理此线程时无法使用循环。",
        MessageKey::OperatorRequestsTitle => "操作员请求",
        MessageKey::OperatorRequestsEmpty => "暂无待处理的操作员请求。",
    }
}
