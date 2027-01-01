pub mod contracts;
#[cfg(target_os = "macos")]
mod darwin_process;
mod hard_delete_thread;
pub mod ipc;
pub mod orchestration;
pub mod pairing;
pub mod paperclip_lib;
pub mod peer_mesh;
pub mod policy;
pub mod provider;
pub mod process_monitor;
#[cfg(unix)]
pub mod product_home;
pub mod pty;
#[cfg(unix)]
mod pty_tree;
#[cfg(windows)]
mod pty_windows;
pub mod sqlite_maint;
pub mod supervisor;
pub mod tls;
pub mod wg_edge;
pub mod wg_route;
pub mod workspace;
