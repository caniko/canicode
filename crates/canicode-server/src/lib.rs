//! Canicode Rust server core runtime (P4A + P5).
//!
//! Exports frozen Wave 4 internal traits (`traits`), SQLite storage & SI 1 migration
//! convergence (`storage`), read-only database auditing (`audit`), authentication &
//! MCP OAuth (`auth`), HTTP asset/upload/network/TLS handlers (`http`), Linux systemd
//! socket activation & idle management (`systemd`), audited outbound egress (`egress`),
//! and the execution services shared by [`ws::UnifiedServerState`] and
//! [`mcp::ExecutionRunsTools`]. The CLI connects to those services over WebSocket.

pub mod audit;
pub mod auth;
pub mod capabilities;
pub mod egress;
pub mod execution_plans;
pub mod execution_runs;
pub mod http;
pub mod prompts;
pub mod storage;
pub mod systemd;
pub mod traits;
pub mod android_share;
pub mod cli;
pub mod devices;
pub mod fleetix;
pub mod preview;
pub mod scm;
pub mod orchestration;
pub mod providers;
pub mod terminal;
pub mod mcp;
pub mod policy;
pub mod ws;

pub use execution_plans::ExecutionPlansService;
pub use execution_runs::ExecutionRunsService;
