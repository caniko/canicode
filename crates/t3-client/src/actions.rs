use canicode_protocol::environment::ScopedThreadRef;
use canicode_protocol::primitives::EnvironmentId;
use serde::{Deserialize, Serialize};

/// Default composer action when a turn is already running on the active thread.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActiveTurnDefault {
    Steer,
    Queue,
}

/// Resolved composer send behavior verified against `composer-dispatch.json`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ComposerDispatchDecision {
    Auto,
    Steer,
    Queue,
}

/// Pure dispatch rule shared by desktop, web, and mobile composers.
pub const fn resolve_composer_dispatch(
    running: bool,
    alternate_modifier: bool,
    active_turn_default: ActiveTurnDefault,
    can_steer: bool,
) -> ComposerDispatchDecision {
    if !running {
        return ComposerDispatchDecision::Auto;
    }
    let wants_steer = match (active_turn_default, alternate_modifier) {
        (ActiveTurnDefault::Steer, false) | (ActiveTurnDefault::Queue, true) => true,
        (ActiveTurnDefault::Steer, true) | (ActiveTurnDefault::Queue, false) => false,
    };
    if wants_steer && can_steer {
        ComposerDispatchDecision::Steer
    } else {
        ComposerDispatchDecision::Queue
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionPhase {
    Disconnected,
    Connecting,
    Authenticating,
    Connected,
    Reconnecting,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DialogKind {
    Settings,
    CommandPalette,
    ConfirmClose { thread_title: String },
    SessionAuth { reason: String },
}

/// View-independent client actions processed by [`crate::reducers::reduce`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClientAction {
    SetConnectionPhase {
        environment_id: EnvironmentId,
        phase: ConnectionPhase,
    },
    SelectThread(ScopedThreadRef),
    UpdateComposerPrompt {
        text: String,
    },
    SubmitComposer {
        alternate_modifier: bool,
        can_steer: bool,
    },
    ToggleSearch {
        open: bool,
    },
    SetSearchQuery {
        query: String,
    },
    StepSearchMatch {
        forward: bool,
    },
    OpenDialog(DialogKind),
    CloseTopDialog,
    AttachTerminal {
        terminal_id: String,
    },
    DetachTerminal,
    SelectTheme {
        theme_id: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct DispatchOracle {
        cases: Vec<DispatchCase>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct DispatchCase {
        running: bool,
        alternate_modifier: bool,
        active_turn_default: ActiveTurnDefault,
        can_steer: bool,
        result: ComposerDispatchDecision,
    }

    #[test]
    fn composer_dispatch_matches_all_oracle_cases() {
        let raw = include_str!("../../canicode-gpui/tests/fixtures/composer-dispatch.json");
        let oracle: DispatchOracle = serde_json::from_str(raw).expect("parse oracle");
        assert_eq!(oracle.cases.len(), 16);
        for case in oracle.cases {
            assert_eq!(
                resolve_composer_dispatch(
                    case.running,
                    case.alternate_modifier,
                    case.active_turn_default,
                    case.can_steer,
                ),
                case.result
            );
        }
    }
}
