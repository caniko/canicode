#![forbid(unsafe_code)]

//! Canicode web client backed by Dioxus Web 0.7.10 (locked by P2.3 browser renderer gate).
//!
//! Dependency law: depends on `{dioxus/web = 0.7.10, t3-client, t3-terminal, canicode-plan}`
//! with neither `canicode-ui` nor GPUI transitively.

pub const PLAN_MAX_THREADS: usize = canicode_plan::PLAN_LIMITS.max_threads;

mod source;
mod locale;

#[cfg(target_family = "wasm")]
mod indexeddb_cache;
#[cfg(target_family = "wasm")]
mod drafts;
#[cfg(target_family = "wasm")]
mod lazy_vt;
#[cfg(target_family = "wasm")]
mod app;
#[cfg(target_family = "wasm")]
mod rpc;
#[cfg(target_family = "wasm")]
mod composer;
#[cfg(target_family = "wasm")]
mod plans;
#[cfg(target_family = "wasm")]
mod panels;
#[cfg(target_family = "wasm")]
mod timeline;
#[cfg(target_family = "wasm")]
mod terminal;
#[cfg(target_family = "wasm")]
mod preview;
#[cfg(target_family = "wasm")]
mod math;
