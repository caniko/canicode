#![forbid(unsafe_code)]

//! Paperclip Ed25519 admission authentication, route/effort binding, checkout checks,
//! and durable cancellation receipt replay / process-loss recovery.
//!
//! Parity with `apps/server/src/orchestration-v2/PaperclipDispatchPolicy.ts` and
//! delegates controller snapshot evaluation to [`canicode_native::paperclip_lib`].

use std::fs;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use canicode_native::paperclip_lib;
use canicode_protocol::orchestration::{
    OrchestrationV2PaperclipPolicy, PaperclipAdmissionRequestId, PaperclipSandbox,
};
use canicode_protocol::primitives::{
    EnvironmentId, ModelSelection, ProjectId, ProviderDriverKind, ProviderInstanceId,
    ProviderOptionSelection, ProviderOptionSelectionValue, ProviderOptionSelections, RuntimeMode,
    Sha256Hex, ThreadId, TrimmedNonEmptyString,
};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::policy::core_ledger::{
    CancellationReceiptRequest, CoreLedger, DurableCancellationReceipt, ProcessLossRecoveryReport,
};
use crate::traits::TraitError;

pub const ADMISSION_HEADER: &str = "canicode-paperclip-admission";
pub const ADMITTED_LAUNCH_TOOL: &str = "t3_paperclip_thread_launch";
pub const ADMISSION_PUBLIC_KEY_FILE_ENV: &str = "CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE";
pub const ADMISSION_PURPOSE_LAUNCH: &str = "canicode-paperclip-launch-v1";
pub const ADMISSION_PURPOSE_SANDBOX: &str = "canicode-paperclip-sandbox-v1";
pub const ADMISSION_MAX_FRESHNESS_SECS: i64 = 300;
pub const ADMISSION_MAX_CHILDREN: usize = 6;
const ADMISSION_NAMESPACE: &str = "m3-paperclip-launch-v1";

/// Standard Ed25519 SubjectPublicKeyInfo ASN.1 DER prefix (12 bytes + 32-byte key = 44 bytes).
const ED25519_SPKI_DER_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

#[derive(Debug, Error)]
pub enum PaperclipAdmissionError {
    #[error("Expected a Paperclip admission public key path.")]
    EmptyPublicKeyPath,
    #[error("The configured Paperclip admission public key is unreadable or invalid.")]
    InvalidPublicKey,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperclipAdmissionStatus {
    pub admission_required: bool,
    pub public_key_fingerprint: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StrictPaperclipOptionValue {
    String(String),
    Boolean(bool),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StrictPaperclipOption {
    pub id: String,
    pub value: StrictPaperclipOptionValue,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PaperclipAdmissionPrimary {
    pub provider_instance_id: String,
    pub model: String,
    pub options: Vec<StrictPaperclipOption>,
}

impl PaperclipAdmissionPrimary {
    pub fn to_model_selection(&self) -> Option<ModelSelection> {
        let instance_id = ProviderInstanceId::new_strict(self.provider_instance_id.clone()).ok()?;
        if self.model.trim() != self.model || self.model.is_empty() {
            return None;
        }
        let model = TrimmedNonEmptyString::new(self.model.clone()).ok()?;
        let mut converted = Vec::with_capacity(self.options.len());
        for opt in &self.options {
            if opt.id.trim() != opt.id || opt.id.is_empty() {
                return None;
            }
            let id = TrimmedNonEmptyString::new(opt.id.clone()).ok()?;
            let value = match &opt.value {
                StrictPaperclipOptionValue::String(s) => {
                    if s.trim() != s || s.is_empty() {
                        return None;
                    }
                    ProviderOptionSelectionValue::String(
                        TrimmedNonEmptyString::new(s.clone()).ok()?,
                    )
                }
                StrictPaperclipOptionValue::Boolean(b) => ProviderOptionSelectionValue::Boolean(*b),
            };
            converted.push(ProviderOptionSelection { id, value });
        }
        Some(ModelSelection {
            instance_id,
            model,
            options: Some(ProviderOptionSelections(converted)),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", deny_unknown_fields)]
pub enum PaperclipAdmission {
    #[serde(rename = "start", rename_all = "camelCase")]
    Start {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        environment_id: Option<EnvironmentId>,
        project_id: ProjectId,
        project_updated_at: String,
        workspace_root: String,
        primary: PaperclipAdmissionPrimary,
        request_id: PaperclipAdmissionRequestId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        can_delegate: Option<bool>,
        expires_at: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_snapshot: Option<Sha256Hex>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sandbox: Option<PaperclipSandbox>,
    },
    #[serde(rename = "send", rename_all = "camelCase")]
    Send {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        environment_id: Option<EnvironmentId>,
        project_id: ProjectId,
        project_updated_at: String,
        workspace_root: String,
        primary: PaperclipAdmissionPrimary,
        request_id: PaperclipAdmissionRequestId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        can_delegate: Option<bool>,
        expires_at: i64,
        thread_id: ThreadId,
    },
}

impl PaperclipAdmission {
    pub fn environment_id(&self) -> Option<&EnvironmentId> {
        match self {
            Self::Start { environment_id, .. } | Self::Send { environment_id, .. } => {
                environment_id.as_ref()
            }
        }
    }

    pub fn project_id(&self) -> &ProjectId {
        match self {
            Self::Start { project_id, .. } | Self::Send { project_id, .. } => project_id,
        }
    }

    pub fn project_updated_at(&self) -> &str {
        match self {
            Self::Start {
                project_updated_at, ..
            }
            | Self::Send {
                project_updated_at, ..
            } => project_updated_at,
        }
    }

    pub fn workspace_root(&self) -> &str {
        match self {
            Self::Start { workspace_root, .. } | Self::Send { workspace_root, .. } => {
                workspace_root
            }
        }
    }

    pub fn primary(&self) -> &PaperclipAdmissionPrimary {
        match self {
            Self::Start { primary, .. } | Self::Send { primary, .. } => primary,
        }
    }

    pub fn request_id(&self) -> &PaperclipAdmissionRequestId {
        match self {
            Self::Start { request_id, .. } | Self::Send { request_id, .. } => request_id,
        }
    }

    pub fn can_delegate(&self) -> Option<bool> {
        match self {
            Self::Start { can_delegate, .. } | Self::Send { can_delegate, .. } => *can_delegate,
        }
    }

    pub fn expires_at(&self) -> i64 {
        match self {
            Self::Start { expires_at, .. } | Self::Send { expires_at, .. } => *expires_at,
        }
    }

    pub fn task_snapshot(&self) -> Option<&Sha256Hex> {
        match self {
            Self::Start { task_snapshot, .. } => task_snapshot.as_ref(),
            Self::Send { .. } => None,
        }
    }

    pub fn sandbox(&self) -> Option<&PaperclipSandbox> {
        match self {
            Self::Start { sandbox, .. } => sandbox.as_ref(),
            Self::Send { .. } => None,
        }
    }
}

/// Encodes an Ed25519 verifying key to SPKI DER bytes.
pub fn ed25519_spki_der(key: &VerifyingKey) -> [u8; 44] {
    let mut der = [0u8; 44];
    der[..12].copy_from_slice(&ED25519_SPKI_DER_PREFIX);
    der[12..].copy_from_slice(key.as_bytes());
    der
}

/// Formats an Ed25519 verifying key as an SPKI PEM block (`-----BEGIN PUBLIC KEY-----`).
pub fn ed25519_spki_pem(key: &VerifyingKey) -> String {
    let der = ed25519_spki_der(key);
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    format!("-----BEGIN PUBLIC KEY-----\n{b64}\n-----END PUBLIC KEY-----\n")
}

/// Computes the SHA-256 hex fingerprint of the Ed25519 key's SPKI DER encoding.
pub fn spki_fingerprint_hex(key: &VerifyingKey) -> String {
    hex::encode(Sha256::digest(ed25519_spki_der(key)))
}

/// Parses an Ed25519 SPKI PEM public key strictly (`-----BEGIN PUBLIC KEY-----`).
pub fn parse_ed25519_spki_pem(pem: &str) -> Result<VerifyingKey, PaperclipAdmissionError> {
    const BEGIN: &str = "-----BEGIN PUBLIC KEY-----";
    const END: &str = "-----END PUBLIC KEY-----";
    let lines: Vec<&str> = pem.trim().lines().map(str::trim).collect();
    if lines.len() < 3 || lines.first() != Some(&BEGIN) || lines.last() != Some(&END) {
        return Err(PaperclipAdmissionError::InvalidPublicKey);
    }
    let mut inner = String::new();
    for line in &lines[1..lines.len() - 1] {
        if line.is_empty()
            || line.contains('-')
            || !line
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
        {
            return Err(PaperclipAdmissionError::InvalidPublicKey);
        }
        inner.push_str(line);
    }
    let der = base64::engine::general_purpose::STANDARD
        .decode(inner)
        .map_err(|_| PaperclipAdmissionError::InvalidPublicKey)?;
    if der.len() != 44 || der[..12] != ED25519_SPKI_DER_PREFIX {
        return Err(PaperclipAdmissionError::InvalidPublicKey);
    }
    let mut raw = [0u8; 32];
    raw.copy_from_slice(&der[12..]);
    VerifyingKey::from_bytes(&raw).map_err(|_| PaperclipAdmissionError::InvalidPublicKey)
}

/// Loads the configured Paperclip Ed25519 public key from a file path.
pub fn load_admission_public_key_from_path(
    path: Option<&str>,
) -> Result<Option<VerifyingKey>, PaperclipAdmissionError> {
    let Some(raw) = path else {
        return Ok(None);
    };
    if raw.trim().is_empty() {
        return Err(PaperclipAdmissionError::EmptyPublicKeyPath);
    }
    let pem = fs::read_to_string(raw).map_err(|_| PaperclipAdmissionError::InvalidPublicKey)?;
    parse_ed25519_spki_pem(&pem).map(Some)
}

/// Reads `CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE` from the process environment.
pub fn load_admission_public_key_from_env()
-> Result<Option<VerifyingKey>, PaperclipAdmissionError> {
    match std::env::var(ADMISSION_PUBLIC_KEY_FILE_ENV) {
        Ok(val) => load_admission_public_key_from_path(Some(&val)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err(PaperclipAdmissionError::InvalidPublicKey),
    }
}

pub fn admission_status_for_path(
    path: Option<&str>,
) -> Result<PaperclipAdmissionStatus, PaperclipAdmissionError> {
    let key = load_admission_public_key_from_path(path)?;
    Ok(PaperclipAdmissionStatus {
        admission_required: key.is_some(),
        public_key_fingerprint: key.as_ref().map(spki_fingerprint_hex),
    })
}

fn is_base64url_token_part(s: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Returns the pinned runtime mode ceiling from `canicode_native::paperclip_lib`.
pub fn pinned_runtime_mode() -> RuntimeMode {
    let route = paperclip_lib::pinned_route().expect("valid pinned paperclip route");
    serde_json::from_value(serde_json::Value::String(route.runtime_mode))
        .expect("valid pinned runtimeMode")
}

fn matches_route(
    selection: &ModelSelection,
    effort: &str,
    driver_kind: Option<&ProviderDriverKind>,
) -> bool {
    let Ok(route) = paperclip_lib::pinned_route() else {
        return false;
    };
    let Some(options) = selection.options.as_ref().map(|o| o.0.as_slice()) else {
        return false;
    };
    if options.len() != 1 {
        return false;
    }
    let opt = &options[0];
    let opt_matches = opt.id.as_str() == route.option
        && matches!(&opt.value, ProviderOptionSelectionValue::String(s) if s.as_str() == effort);
    selection.instance_id.as_str() == route.provider
        && selection.model.as_str() == route.model
        && opt_matches
        && driver_kind.is_none_or(|d| d.as_str() == route.driver)
}

pub fn allowed_child(
    selection: &ModelSelection,
    driver_kind: Option<&ProviderDriverKind>,
) -> bool {
    let Ok(route) = paperclip_lib::pinned_route() else {
        return false;
    };
    matches_route(selection, &route.effort, driver_kind)
}

pub fn allowed_primary(
    selection: &ModelSelection,
    driver_kind: Option<&ProviderDriverKind>,
    task_snapshot: Option<&Sha256Hex>,
    can_delegate: Option<bool>,
    sandbox: Option<&PaperclipSandbox>,
) -> bool {
    let Ok(route) = paperclip_lib::pinned_route() else {
        return false;
    };
    if sandbox.is_some() {
        return task_snapshot.is_some()
            && can_delegate != Some(true)
            && (allowed_child(selection, driver_kind)
                || route
                    .sandbox_efforts
                    .iter()
                    .any(|effort| matches_route(selection, effort, driver_kind)));
    }
    match task_snapshot {
        None => allowed_child(selection, driver_kind),
        Some(_) => {
            can_delegate != Some(true)
                && matches_route(selection, &route.justified_effort, driver_kind)
        }
    }
}

pub fn matches_primary(
    admission: &PaperclipAdmission,
    selection: &ModelSelection,
    driver_kind: Option<&ProviderDriverKind>,
) -> bool {
    let Some(admitted) = admission.primary().to_model_selection() else {
        return false;
    };
    allowed_primary(
        selection,
        driver_kind,
        admission.task_snapshot(),
        admission.can_delegate(),
        admission.sandbox(),
    ) && admitted == *selection
}

pub fn allowed_thread_selection(
    thread_id: &ThreadId,
    policy: Option<&OrchestrationV2PaperclipPolicy>,
    selection: &ModelSelection,
    driver_kind: Option<&ProviderDriverKind>,
) -> bool {
    let Some(policy) = policy else {
        return true;
    };
    if policy.primary != *selection {
        return false;
    }
    if thread_id == &policy.root_thread_id {
        allowed_primary(
            selection,
            driver_kind,
            policy.task_snapshot.as_ref(),
            policy.can_delegate,
            policy.sandbox.as_ref(),
        )
    } else {
        policy.task_snapshot.is_none()
            && policy.can_delegate == Some(true)
            && allowed_child(selection, driver_kind)
    }
}

/// Verifies a signed Paperclip Ed25519 admission token with strict purpose separation,
/// 300-second freshness window (`now < expiresAt <= now + 300`), and closed schema validation.
pub fn verify_admission(
    token: &str,
    key: &VerifyingKey,
    now_epoch_secs: i64,
) -> Option<PaperclipAdmission> {
    let (payload, sig_b64) = token.split_once('.')?;
    if payload.is_empty()
        || payload.len() > 4096
        || sig_b64.len() != 86
        || !is_base64url_token_part(payload)
        || !is_base64url_token_part(sig_b64)
    {
        return None;
    }
    let sig_bytes = URL_SAFE_NO_PAD.decode(sig_b64).ok()?;
    let signature = Signature::from_slice(&sig_bytes).ok()?;

    let verify_purpose = |purpose: &str| {
        let msg = format!("{purpose}.{payload}");
        key.verify(msg.as_bytes(), &signature).is_ok()
    };

    let sandboxed = verify_purpose(ADMISSION_PURPOSE_SANDBOX);
    if !sandboxed && !verify_purpose(ADMISSION_PURPOSE_LAUNCH) {
        return None;
    }

    let payload_bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
    let admission: PaperclipAdmission = serde_json::from_slice(&payload_bytes).ok()?;

    if sandboxed != admission.sandbox().is_some() {
        return None;
    }
    if admission.project_updated_at().is_empty()
        || admission.project_updated_at().trim() != admission.project_updated_at()
        || admission.workspace_root().is_empty()
        || admission.workspace_root().trim() != admission.workspace_root()
        || admission.workspace_root().contains('\0')
    {
        return None;
    }
    if admission.expires_at() <= now_epoch_secs
        || admission.expires_at() > now_epoch_secs.saturating_add(ADMISSION_MAX_FRESHNESS_SECS)
    {
        return None;
    }

    let selection = admission.primary().to_model_selection()?;
    if !allowed_primary(
        &selection,
        None,
        admission.task_snapshot(),
        admission.can_delegate(),
        admission.sandbox(),
    ) {
        return None;
    }

    Some(admission)
}

/// Checks canonical checkout identity parity with `PaperclipDispatchPolicy.ts:matchesCheckout`.
pub fn matches_checkout(
    admission: &PaperclipAdmission,
    project_id: &ProjectId,
    project_updated_at: &str,
    workspace_root: &Path,
) -> bool {
    if admission.project_id() != project_id || admission.project_updated_at() != project_updated_at
    {
        return false;
    }
    match fs::canonicalize(workspace_root) {
        Ok(real) => real.to_string_lossy() == admission.workspace_root(),
        Err(_) => false,
    }
}

pub fn launch_command_id(namespace: &str, request_id: &str) -> String {
    let input = serde_json::to_string(&[namespace, request_id]).expect("valid string tuple");
    format!("mcp:launch:{}", hex::encode(Sha256::digest(input.as_bytes())))
}

pub fn start_admission_command_id(request_id: &str) -> String {
    launch_command_id(ADMISSION_NAMESPACE, request_id)
}

pub fn initial_message_command_id(command_id: &str) -> String {
    format!("{command_id}:initial-message")
}

/// High-level Paperclip dispatch policy service combining Ed25519 admission verification,
/// native snapshot evaluation (`canicode_native::paperclip_lib`), and durable cancellation receipts.
#[derive(Clone)]
pub struct PaperclipDispatchPolicy {
    verifying_key: Option<VerifyingKey>,
    ledger: Option<CoreLedger>,
}

impl PaperclipDispatchPolicy {
    pub fn disabled() -> Self {
        Self {
            verifying_key: None,
            ledger: None,
        }
    }

    pub fn with_key(key: VerifyingKey) -> Self {
        Self {
            verifying_key: Some(key),
            ledger: None,
        }
    }

    pub fn from_public_key_path(path: Option<&str>) -> Result<Self, PaperclipAdmissionError> {
        let verifying_key = load_admission_public_key_from_path(path)?;
        Ok(Self {
            verifying_key,
            ledger: None,
        })
    }

    pub fn with_ledger(mut self, ledger: CoreLedger) -> Self {
        self.ledger = Some(ledger);
        self
    }

    pub fn admission_status(&self) -> PaperclipAdmissionStatus {
        PaperclipAdmissionStatus {
            admission_required: self.verifying_key.is_some(),
            public_key_fingerprint: self.verifying_key.as_ref().map(spki_fingerprint_hex),
        }
    }

    pub fn authenticate(
        &self,
        token: &str,
        now_epoch_secs: i64,
    ) -> Option<PaperclipAdmission> {
        let key = self.verifying_key.as_ref()?;
        verify_admission(token, key, now_epoch_secs)
    }

    /// Evaluates a pinned Paperclip controller policy snapshot in-process via `canicode-native`.
    pub fn evaluate_controller_snapshot(
        &self,
        policy_json: &[u8],
        request_json: &[u8],
    ) -> Result<serde_json::Value, TraitError> {
        paperclip_lib::evaluate_policy_json(policy_json, request_json)
            .map_err(|e| TraitError::Unauthorized(format!("paperclip policy denied: {e}")))
    }

    /// Records a durable cancellation receipt; idempotent on exact replay, fail-closed on mutation.
    pub async fn record_cancellation(
        &self,
        req: CancellationReceiptRequest,
    ) -> Result<DurableCancellationReceipt, TraitError> {
        let ledger = self.ledger.as_ref().ok_or_else(|| {
            TraitError::Unavailable("CoreLedger required for durable cancellation receipts".to_string())
        })?;
        ledger.record_cancellation_receipt(req).await
    }

    pub async fn is_run_cancelled(
        &self,
        thread_id: &str,
        run_id: &str,
    ) -> Result<bool, TraitError> {
        let ledger = self.ledger.as_ref().ok_or_else(|| {
            TraitError::Unavailable("CoreLedger required for durable cancellation lookup".to_string())
        })?;
        ledger.is_run_cancelled(thread_id, run_id).await
    }

    pub async fn recover_after_process_loss(&self) -> Result<ProcessLossRecoveryReport, TraitError> {
        let ledger = self.ledger.as_ref().ok_or_else(|| {
            TraitError::Unavailable("CoreLedger required for process-loss recovery".to_string())
        })?;
        ledger.recover_after_process_loss().await
    }
}
