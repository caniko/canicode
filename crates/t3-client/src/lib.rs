#![forbid(unsafe_code)]

//! Cross-platform client core shared by GPUI Desktop, Web, and Android UniFFI.
//!
//! Platform boundaries are strictly one-way:
//! - [`transport`] defines [`transport::PlatformFuture`], [`transport::Transport`], and
//!   [`transport::WebSocketStream`] without `unsafe impl Send`.
//! - [`cache_store`] defines [`cache_store::CacheStore`] for platform-backed offline storage.
//! - [`draft_sync`] is the sole shared composer draft convergence engine using JavaScript UTF-16
//!   code-unit tie-breaking.
//! - [`actions`], [`reducers`], [`row_models`], [`theme`], and [`fixtures`] stay view-independent
//!   so desktop, web, and mobile clients share behavior without UI framework coupling.

pub mod actions;
pub mod cache_store;
pub mod draft_sync;
pub mod error;
pub mod execution_runs {
    pub mod store;
    pub mod sync;

    pub use store::{ConnectionState, DeltaOutcome, ExecutionRunStore, RunSelection, RunState};
    pub use sync::ExecutionRunSync;
}
pub mod fixtures;
#[cfg(not(target_family = "wasm"))]
pub mod native_transport;
pub mod reducers;
pub mod row_models;
pub mod theme;
pub mod transport;
#[cfg(target_family = "wasm")]
pub mod wasm_transport;

pub use cache_store::{
    CacheEntry, CacheError, CacheScope, CacheStore, CacheWriteOp, MemoryCacheStore,
};
pub use draft_sync::{
    AttachmentReconciliationResult, COMPOSER_DRAFT_SYNC_BATCH_LIMIT,
    COMPOSER_DRAFT_TOMBSTONE_TTL_MS, ComposerDraftSyncEngine, DeferredLaunchState,
    DraftConvergenceStep, EnvironmentComposerDraftsState, LocalDraftEdit, LocalDraftTombstone,
    MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES, MAX_SYNCED_COMPOSER_DRAFTS, MergeDraftResult,
    PayloadLimitStatus, PendingAttachmentUpload, PendingUploadStatus, PruneSummary,
    SeedLocalResult, apply_stream_event, canonical_json_value, canonical_record_json,
    chunk_sync_batches, cmp_utf16, compare_draft_records, is_tombstone_expired,
    is_within_payload_limit, merge_draft_record, payload_utf8_bytes,
};
pub use error::{T3Error, err, err_exit, exit};
pub use transport::{
    HttpMethod, HttpRequest, HttpResponse, PlatformFuture, PlatformSend, PlatformSendSync,
    Transport, TransportError, WEBSOCKET_TICKET_QUERY_PARAM, WebSocketCloseFrame,
    WebSocketConnectRequest, WebSocketMessage, WebSocketPurpose, WebSocketStream,
    boxed_platform_future, ensure_same_origin,
};

/// Browser wall clock for staged import expiry and execution request IDs.
#[cfg(target_family = "wasm")]
pub fn browser_time_ms() -> u64 {
    js_sys::Date::now() as u64
}
