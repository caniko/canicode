#![forbid(unsafe_code)]

//! Pure wire protocol constants and schemas shared across Canicode clients and server.
//! Contains zero host services, OS bindings, or async futures.
//!
//! Policy pack and hook schemas (`canicode_policy.v1`) remain owned by
//! `native/canicode-native/src/contracts/canicode_policy/` and are never duplicated here.

pub mod android_share;
pub mod auth;
pub mod composer_draft;
pub mod environment;
pub mod orchestration;
pub mod p5;
pub mod primitives;
pub mod rpc;
pub mod wire;

pub mod execution_plans;
pub mod execution_runs;

pub use wire::{
    CAPABILITY_HTTP_USAGE_LIMIT_SOURCES, CAPABILITY_SETTINGS_SECRET_REFERENCES,
    CLIENT_CAPABILITIES, CLIENT_CAPABILITIES_QUERY_PARAM, ClientCapabilities, ClientCapability,
    PROTOCOL_HEADER, PROTOCOL_QUERY_PARAM, PROTOCOL_VERSION, PROTOCOL_VERSION_TEXT,
};
