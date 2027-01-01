//! RFC 9449 DPoP proof verification (ES256 / P-256) and single-use replay prevention.
//!
//! Mirrors `packages/shared/src/dpop.ts` and `apps/server/src/auth/dpop.ts` byte-for-byte,
//! including JWK thumbprint canonicalization, `htu` normalization, `ath` validation,
//! ±300s `iat` clock window, and atomic `dpop-proof-<sha256(jkt:jti)>.bin` replay markers.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use canicode_protocol::primitives::DpopFailureReason;
use chrono::{DateTime, SecondsFormat, Utc};
use p256::EncodedPoint;
use p256::ecdsa::{Signature, VerifyingKey, signature::hazmat::PrehashVerifier};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use url::Url;

use crate::auth::secrets::{DPOP_REPLAY_MARKER_PREFIX, SecretStoreError, ServerSecretStore};

pub const DPOP_TYP: &str = "dpop+jwt";
pub const DPOP_ALG: &str = "ES256";
pub const DPOP_MAX_CLOCK_SKEW_SECONDS: i64 = 300;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedDpopProof {
    pub thumbprint: String,
    pub jti: String,
    pub iat: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DpopVerifyError {
    pub failure_reason: DpopFailureReason,
    pub diagnostic: String,
}

#[derive(Deserialize)]
struct DpopJwk {
    kty: String,
    crv: String,
    x: String,
    y: String,
    #[serde(default)]
    d: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct DpopHeader {
    typ: String,
    alg: String,
    jwk: DpopJwk,
}

#[derive(Deserialize)]
struct DpopPayload {
    htm: String,
    htu: String,
    jti: String,
    iat: i64,
    #[serde(default)]
    ath: Option<String>,
}

/// Normalizes a request URL for DPoP `htu` comparison (strips query & fragment, canonicalizes).
pub fn normalize_dpop_htu(raw: &str) -> Option<String> {
    let mut parsed = Url::parse(raw).ok()?;
    parsed.set_query(None);
    parsed.set_fragment(None);
    Some(parsed.to_string())
}

/// Computes the RFC 7638 SHA-256 JWK thumbprint for a P-256 EC public JWK.
pub fn compute_jwk_thumbprint(crv: &str, kty: &str, x: &str, y: &str) -> String {
    let canonical = format!(
        r#"{{"crv":{},"kty":{},"x":{},"y":{}}}"#,
        serde_json::to_string(crv).expect("json str"),
        serde_json::to_string(kty).expect("json str"),
        serde_json::to_string(x).expect("json str"),
        serde_json::to_string(y).expect("json str"),
    );
    B64URL.encode(Sha256::digest(canonical.as_bytes()))
}

/// Computes `ath = base64url(sha256(access_token))`.
pub fn compute_access_token_hash(token: &str) -> String {
    B64URL.encode(Sha256::digest(token.as_bytes()))
}

/// Verifies a DPoP proof JWT without recording its replay marker yet.
/// Call [`consume_dpop_replay_marker`] once the enclosing credential check succeeds.
pub fn verify_dpop_proof(
    proof: Option<&str>,
    method: &str,
    request_url: &str,
    now_epoch_seconds: i64,
    expected_thumbprint: Option<&str>,
    expected_access_token: Option<&str>,
) -> Result<VerifiedDpopProof, DpopVerifyError> {
    let Some(proof) = proof.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err(DpopVerifyError {
            failure_reason: DpopFailureReason::InvalidProof,
            diagnostic: "Missing DPoP proof.".to_string(),
        });
    };

    let parts: Vec<&str> = proof.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|p| p.is_empty()) {
        return Err(DpopVerifyError {
            failure_reason: DpopFailureReason::InvalidProof,
            diagnostic: "Invalid DPoP compact JWT.".to_string(),
        });
    }

    let header_bytes = B64URL.decode(parts[0]).map_err(|_| DpopVerifyError {
        failure_reason: DpopFailureReason::InvalidProof,
        diagnostic: "Invalid DPoP JWT header encoding.".to_string(),
    })?;
    let header: DpopHeader = serde_json::from_slice(&header_bytes).map_err(|_| DpopVerifyError {
        failure_reason: DpopFailureReason::InvalidProof,
        diagnostic: "Invalid DPoP JWT header.".to_string(),
    })?;
    if header.typ != DPOP_TYP
        || header.alg != DPOP_ALG
        || header.jwk.kty != "EC"
        || header.jwk.crv != "P-256"
        || header.jwk.x.is_empty()
        || header.jwk.y.is_empty()
        || header.jwk.d.is_some()
    {
        return Err(DpopVerifyError {
            failure_reason: DpopFailureReason::InvalidProof,
            diagnostic: "Invalid DPoP JWT header claims or JWK.".to_string(),
        });
    }

    let payload_bytes = B64URL.decode(parts[1]).map_err(|_| DpopVerifyError {
        failure_reason: DpopFailureReason::InvalidProof,
        diagnostic: "Invalid DPoP JWT payload encoding.".to_string(),
    })?;
    let payload: DpopPayload =
        serde_json::from_slice(&payload_bytes).map_err(|_| DpopVerifyError {
            failure_reason: DpopFailureReason::InvalidProof,
            diagnostic: "Invalid DPoP JWT payload.".to_string(),
        })?;
    if payload.htm.is_empty() || payload.htu.is_empty() || payload.jti.is_empty() {
        return Err(DpopVerifyError {
            failure_reason: DpopFailureReason::InvalidProof,
            diagnostic: "Empty DPoP JWT payload claim.".to_string(),
        });
    }

    let thumbprint = compute_jwk_thumbprint(
        &header.jwk.crv,
        &header.jwk.kty,
        &header.jwk.x,
        &header.jwk.y,
    );
    if let Some(expected) = expected_thumbprint
        && thumbprint != expected
    {
        return Err(DpopVerifyError {
            failure_reason: DpopFailureReason::KeyMismatch,
            diagnostic: "DPoP key thumbprint mismatch.".to_string(),
        });
    }

    if !payload.htm.eq_ignore_ascii_case(method) {
        return Err(DpopVerifyError {
            failure_reason: DpopFailureReason::RequestMismatch,
            diagnostic: "DPoP method mismatch.".to_string(),
        });
    }

    let normalized_htu = normalize_dpop_htu(request_url);
    if normalized_htu.as_deref() != Some(payload.htu.as_str()) {
        return Err(DpopVerifyError {
            failure_reason: DpopFailureReason::RequestMismatch,
            diagnostic: "DPoP URL mismatch.".to_string(),
        });
    }

    if let Some(token) = expected_access_token {
        let expected_ath = compute_access_token_hash(token);
        if payload.ath.as_deref() != Some(expected_ath.as_str()) {
            return Err(DpopVerifyError {
                failure_reason: DpopFailureReason::TokenMismatch,
                diagnostic: "DPoP access token hash mismatch.".to_string(),
            });
        }
    }

    let x_bytes = B64URL.decode(&header.jwk.x).map_err(|_| DpopVerifyError {
        failure_reason: DpopFailureReason::InvalidProof,
        diagnostic: "Invalid P-256 x coordinate.".to_string(),
    })?;
    let y_bytes = B64URL.decode(&header.jwk.y).map_err(|_| DpopVerifyError {
        failure_reason: DpopFailureReason::InvalidProof,
        diagnostic: "Invalid P-256 y coordinate.".to_string(),
    })?;
    if x_bytes.len() != 32 || y_bytes.len() != 32 {
        return Err(DpopVerifyError {
            failure_reason: DpopFailureReason::InvalidProof,
            diagnostic: "Invalid P-256 public key coordinate length.".to_string(),
        });
    }
    let mut uncompressed = [0u8; 65];
    uncompressed[0] = 0x04;
    uncompressed[1..33].copy_from_slice(&x_bytes);
    uncompressed[33..65].copy_from_slice(&y_bytes);
    let point = EncodedPoint::from_bytes(uncompressed).map_err(|_| DpopVerifyError {
        failure_reason: DpopFailureReason::InvalidProof,
        diagnostic: "Invalid P-256 public key point.".to_string(),
    })?;
    let verifying_key = VerifyingKey::from_encoded_point(&point).map_err(|_| DpopVerifyError {
        failure_reason: DpopFailureReason::InvalidProof,
        diagnostic: "Invalid P-256 verifying key.".to_string(),
    })?;

    let sig_bytes = B64URL.decode(parts[2]).map_err(|_| DpopVerifyError {
        failure_reason: DpopFailureReason::InvalidProof,
        diagnostic: "Invalid DPoP signature encoding.".to_string(),
    })?;
    let signature = Signature::from_slice(&sig_bytes).map_err(|_| DpopVerifyError {
        failure_reason: DpopFailureReason::InvalidProof,
        diagnostic: "Invalid DPoP ES256 signature length.".to_string(),
    })?;

    let signing_input = format!("{}.{}", parts[0], parts[1]);
    let digest = Sha256::digest(signing_input.as_bytes());
    let verified = verifying_key.verify_prehash(&digest, &signature).is_ok()
        || signature
            .normalize_s()
            .is_some_and(|norm| verifying_key.verify_prehash(&digest, &norm).is_ok());
    if !verified {
        return Err(DpopVerifyError {
            failure_reason: DpopFailureReason::InvalidProof,
            diagnostic: "Invalid DPoP signature.".to_string(),
        });
    }

    if (now_epoch_seconds - payload.iat).abs() > DPOP_MAX_CLOCK_SKEW_SECONDS {
        return Err(DpopVerifyError {
            failure_reason: DpopFailureReason::TimeWindow,
            diagnostic: "DPoP proof is outside the allowed time window.".to_string(),
        });
    }

    Ok(VerifiedDpopProof {
        thumbprint,
        jti: payload.jti,
        iat: payload.iat,
    })
}

/// Atomically records the DPoP replay marker in `secrets`, returning `DpopFailureReason::Replay`
/// if `(thumbprint, jti)` was already consumed.
pub fn consume_dpop_replay_marker(
    secrets: &ServerSecretStore,
    proof: &VerifiedDpopProof,
    now: DateTime<Utc>,
) -> Result<(), Result<DpopVerifyError, SecretStoreError>> {
    let replay_key = B64URL.encode(Sha256::digest(
        format!("{}:{}", proof.thumbprint, proof.jti).as_bytes(),
    ));
    let name = format!("{DPOP_REPLAY_MARKER_PREFIX}{replay_key}");
    let body = format!(
        "thumbprint={}\njti={}\niat={}\nconsumedAt={}",
        proof.thumbprint,
        proof.jti,
        proof.iat,
        now.to_rfc3339_opts(SecondsFormat::Millis, true),
    );
    match secrets.create(&name, body.as_bytes()) {
        Ok(()) => Ok(()),
        Err(SecretStoreError::AlreadyExists(_)) => Err(Ok(DpopVerifyError {
            failure_reason: DpopFailureReason::Replay,
            diagnostic: "DPoP proof replayed.".to_string(),
        })),
        Err(err) => Err(Err(err)),
    }
}
