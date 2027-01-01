//! Native GPUI desktop shell (`canicode-desktop`) wiring `canicode-ui`, `t3-client`,
//! `t3-terminal`, off-thread WAL SQLite caching, connection catalog CLI, Tauri draft migration,
//! single-instance activation, tray, and `gpui-kit` window hosting.

pub mod catalog;
pub mod client_cache;
pub mod lifecycle;
pub mod runtime;
pub mod tauri_import;
