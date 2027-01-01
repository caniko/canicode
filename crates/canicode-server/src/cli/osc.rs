//! Lightweight `herdr.dev` terminal status seam: OSC 7501 implementation of
//! [`crate::traits::OscStatusSink`].
//!
//! Emits `\x1b]7501;state=working|blocked|done|idle:app=canicode\x1b\\` ONLY when
//! attached to a real TTY or `CANICODE_OSC_STATUS=1`, and NEVER when `--json` is active.

use std::io::{IsTerminal, Write};
use std::sync::{Arc, Mutex};

use crate::traits::{OscStatusKind, OscStatusSink, OscStatusUpdate};

pub const ENV_CANICODE_OSC_STATUS: &str = "CANICODE_OSC_STATUS";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Osc7501State {
    Working,
    Blocked,
    Done,
    Idle,
}

impl Osc7501State {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::Blocked => "blocked",
            Self::Done => "done",
            Self::Idle => "idle",
        }
    }
}

/// Formats one OSC 7501 escape sequence for Canicode.
pub fn format_osc_7501(state: Osc7501State) -> String {
    format!("\x1b]7501;state={}:app=canicode\x1b\\", state.as_str())
}

/// Maps a frozen [`OscStatusUpdate`] to its OSC 7501 state.
pub fn map_update_to_osc_7501(update: &OscStatusUpdate) -> Osc7501State {
    match update.kind {
        OscStatusKind::Running | OscStatusKind::Progress => Osc7501State::Working,
        OscStatusKind::Attention | OscStatusKind::Error => Osc7501State::Blocked,
        OscStatusKind::Idle => {
            if update.progress_percent == Some(100)
                || update
                    .message
                    .as_deref()
                    .is_some_and(|m| m.eq_ignore_ascii_case("done"))
            {
                Osc7501State::Done
            } else {
                Osc7501State::Idle
            }
        }
    }
}

/// Policy deciding whether OSC 7501 sequences may be written to the output stream.
///
/// Rule: `--json` ALWAYS suppresses OSC 7501 regardless of TTY or `CANICODE_OSC_STATUS=1`.
pub fn should_emit_osc_7501(is_tty: bool, env_osc_status: Option<&str>, json_mode: bool) -> bool {
    if json_mode {
        return false;
    }
    if is_tty {
        return true;
    }
    env_osc_status.map(str::trim) == Some("1")
}

/// Terminal OSC 7501 implementation of [`OscStatusSink`].
pub struct TerminalOscStatusSink<W: Write + Send + 'static> {
    enabled: bool,
    writer: Arc<Mutex<W>>,
}

impl TerminalOscStatusSink<std::io::Stderr> {
    /// Creates a production sink writing to stderr (or suppressed when `--json` or non-TTY).
    pub fn stderr(json_mode: bool) -> Self {
        let is_tty = std::io::stderr().is_terminal() && std::io::stdout().is_terminal();
        let env_val = std::env::var(ENV_CANICODE_OSC_STATUS).ok();
        Self::with_writer(
            should_emit_osc_7501(is_tty, env_val.as_deref(), json_mode),
            std::io::stderr(),
        )
    }
}

impl<W: Write + Send + 'static> TerminalOscStatusSink<W> {
    pub fn new(
        is_tty: bool,
        env_osc_status: Option<&str>,
        json_mode: bool,
        writer: W,
    ) -> Self {
        Self::with_writer(
            should_emit_osc_7501(is_tty, env_osc_status, json_mode),
            writer,
        )
    }

    pub fn with_writer(enabled: bool, writer: W) -> Self {
        Self {
            enabled,
            writer: Arc::new(Mutex::new(writer)),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    pub fn emit_state(&self, state: Osc7501State) {
        if !self.enabled {
            return;
        }
        let seq = format_osc_7501(state);
        if let Ok(mut guard) = self.writer.lock() {
            let _ = guard.write_all(seq.as_bytes());
            let _ = guard.flush();
        }
    }
}

impl<W: Write + Send + 'static> OscStatusSink for TerminalOscStatusSink<W> {
    fn emit_status(&self, update: OscStatusUpdate) {
        self.emit_state(map_update_to_osc_7501(&update));
    }

    fn clear_status(&self, _scope_id: &str) {
        self.emit_state(Osc7501State::Idle);
    }
}
