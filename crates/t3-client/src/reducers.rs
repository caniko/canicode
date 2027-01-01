use std::collections::BTreeMap;

use canicode_protocol::environment::ScopedThreadRef;
use canicode_protocol::primitives::EnvironmentId;

use crate::actions::{
    ActiveTurnDefault, ClientAction, ComposerDispatchDecision, ConnectionPhase, DialogKind,
    resolve_composer_dispatch,
};
use crate::row_models::{SearchMatch, SidebarRowModel, SidebarThreadStatus, TimelineRowModel};

/// Pure view-independent client state reduced across desktop, web, and mobile clients.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClientState {
    pub connections: BTreeMap<EnvironmentId, ConnectionPhase>,
    pub sidebar_rows: Vec<SidebarRowModel>,
    pub selected_thread: Option<ScopedThreadRef>,
    pub timeline_rows: Vec<TimelineRowModel>,
    pub composer_prompt: String,
    pub active_turn_default: ActiveTurnDefault,
    pub search_open: bool,
    pub search_query: String,
    pub search_matches: Vec<SearchMatch>,
    pub active_search_index: usize,
    pub dialogs: Vec<DialogKind>,
    pub attached_terminal_id: Option<String>,
    pub active_theme_id: String,
}

impl Default for ClientState {
    fn default() -> Self {
        Self {
            connections: BTreeMap::new(),
            sidebar_rows: Vec::new(),
            selected_thread: None,
            timeline_rows: Vec::new(),
            composer_prompt: String::new(),
            active_turn_default: ActiveTurnDefault::Steer,
            search_open: false,
            search_query: String::new(),
            search_matches: Vec::new(),
            active_search_index: 0,
            dialogs: Vec::new(),
            attached_terminal_id: None,
            active_theme_id: "canicode-dark".to_owned(),
        }
    }
}

/// Side-effect intents emitted by [`reduce`] for the host runtime to execute.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClientEffect {
    DispatchTurn {
        thread_ref: ScopedThreadRef,
        prompt: String,
        decision: ComposerDispatchDecision,
    },
    PersistDraft {
        thread_ref: ScopedThreadRef,
        prompt: String,
    },
    AttachTerminal {
        terminal_id: String,
    },
    DetachTerminal,
}

/// Computes case-insensitive timeline matches for `Ctrl+F` search.
pub fn compute_search_matches(rows: &[TimelineRowModel], query: &str) -> Vec<SearchMatch> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Vec::new();
    }
    let mut matches = Vec::new();
    for row in rows {
        let haystack = row.searchable_text().to_lowercase();
        let mut offset = 0;
        while let Some(pos) = haystack[offset..].find(&needle) {
            let start = offset + pos;
            let end = start + needle.len();
            matches.push(SearchMatch {
                row_id: row.id.clone(),
                byte_start: start,
                byte_end: end,
            });
            offset = end;
        }
    }
    matches
}

/// Pure state transition function for view-independent client actions.
pub fn reduce(state: &mut ClientState, action: ClientAction) -> Vec<ClientEffect> {
    let mut effects = Vec::new();
    match action {
        ClientAction::SetConnectionPhase {
            environment_id,
            phase,
        } => {
            state.connections.insert(environment_id, phase);
        }
        ClientAction::SelectThread(thread_ref) => {
            for row in &mut state.sidebar_rows {
                if row.thread_ref == thread_ref {
                    row.unread = false;
                }
            }
            state.selected_thread = Some(thread_ref);
        }
        ClientAction::UpdateComposerPrompt { text } => {
            state.composer_prompt = text.clone();
            if let Some(thread_ref) = &state.selected_thread {
                effects.push(ClientEffect::PersistDraft {
                    thread_ref: thread_ref.clone(),
                    prompt: text,
                });
            }
        }
        ClientAction::SubmitComposer {
            alternate_modifier,
            can_steer,
        } => {
            let trimmed = state.composer_prompt.trim().to_owned();
            if !trimmed.is_empty()
                && let Some(thread_ref) = state.selected_thread.clone()
            {
                let running = state
                    .sidebar_rows
                    .iter()
                    .find(|row| row.thread_ref == thread_ref)
                    .is_some_and(|row| {
                        matches!(
                            row.status,
                            SidebarThreadStatus::Preparing | SidebarThreadStatus::Working
                        )
                    });
                let decision = resolve_composer_dispatch(
                    running,
                    alternate_modifier,
                    state.active_turn_default,
                    can_steer,
                );
                state.composer_prompt.clear();
                effects.push(ClientEffect::DispatchTurn {
                    thread_ref,
                    prompt: trimmed,
                    decision,
                });
            }
        }
        ClientAction::ToggleSearch { open } => {
            state.search_open = open;
            if !open {
                state.search_query.clear();
                state.search_matches.clear();
                state.active_search_index = 0;
            }
        }
        ClientAction::SetSearchQuery { query } => {
            state.search_open = true;
            state.search_matches = compute_search_matches(&state.timeline_rows, &query);
            state.search_query = query;
            state.active_search_index = 0;
        }
        ClientAction::StepSearchMatch { forward } => {
            let len = state.search_matches.len();
            if len > 0 {
                state.active_search_index = if forward {
                    (state.active_search_index + 1) % len
                } else {
                    (state.active_search_index + len - 1) % len
                };
            }
        }
        ClientAction::OpenDialog(dialog) => {
            state.dialogs.push(dialog);
        }
        ClientAction::CloseTopDialog => {
            state.dialogs.pop();
        }
        ClientAction::AttachTerminal { terminal_id } => {
            state.attached_terminal_id = Some(terminal_id.clone());
            effects.push(ClientEffect::AttachTerminal { terminal_id });
        }
        ClientAction::DetachTerminal => {
            state.attached_terminal_id = None;
            effects.push(ClientEffect::DetachTerminal);
        }
        ClientAction::SelectTheme { theme_id } => {
            state.active_theme_id = theme_id;
        }
    }
    effects
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::sample_authenticated_state;

    #[test]
    fn reducer_handles_search_dialogs_and_composer_dispatch() {
        let mut state = sample_authenticated_state();

        reduce(
            &mut state,
            ClientAction::SetSearchQuery {
                query: "PlatformFuture".to_owned(),
            },
        );
        assert!(state.search_open);
        assert!(!state.search_matches.is_empty());

        let total = state.search_matches.len();
        reduce(&mut state, ClientAction::StepSearchMatch { forward: true });
        assert_eq!(state.active_search_index, 1 % total);

        reduce(&mut state, ClientAction::OpenDialog(DialogKind::Settings));
        assert_eq!(state.dialogs, vec![DialogKind::Settings]);
        reduce(&mut state, ClientAction::CloseTopDialog);
        assert!(state.dialogs.is_empty());

        let edit_effects = reduce(
            &mut state,
            ClientAction::UpdateComposerPrompt {
                text: "Ship P2.3".to_owned(),
            },
        );
        assert!(matches!(
            edit_effects.as_slice(),
            [ClientEffect::PersistDraft { prompt, .. }] if prompt == "Ship P2.3"
        ));

        let submit_effects = reduce(
            &mut state,
            ClientAction::SubmitComposer {
                alternate_modifier: false,
                can_steer: true,
            },
        );
        assert!(matches!(
            submit_effects.as_slice(),
            [ClientEffect::DispatchTurn {
                decision: ComposerDispatchDecision::Steer,
                ..
            }]
        ));
        assert!(state.composer_prompt.is_empty());
    }
}
