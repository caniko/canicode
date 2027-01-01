//! Signed asset delivery (`/api/assets/<ticket>/<file>`), signed attachment uploads
//! (`/api/attachments/upload/<token>`), and static web asset serving.
//!
//! Mirrors `apps/server/src/assets/AssetAccess.ts`, `apps/server/src/assets/AttachmentUpload.ts`,
//! `apps/server/src/assets/AssetSigner.ts`, and `apps/server/src/http.ts`.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use axum::body::Body;
use axum::http::header::{
    ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_SECURITY_POLICY, CONTENT_TYPE, ETAG, LAST_MODIFIED, HeaderName, HeaderValue,
};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use canicode_protocol::composer_draft::PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

use crate::auth::{PayloadSigner, SecretStoreError, ServerSecretStore};

pub const ASSET_SIGNING_SECRET_NAME: &str = "asset-access-signing-key";
pub const ASSET_ROUTE_PREFIX: &str = "/api/assets";
pub const ATTACHMENT_UPLOAD_ROUTE_PREFIX: &str = "/api/attachments/upload";

/// Signed attachment upload URL TTL (10 minutes, matching `ATTACHMENT_UPLOAD_URL_TTL_MS`).
pub const ATTACHMENT_UPLOAD_URL_TTL_MS: i64 = 10 * 60 * 1_000;

/// Signed asset download URL TTL (1 hour, matching `ASSET_TOKEN_TTL_MS`).
pub const ASSET_TOKEN_TTL_MS: i64 = 60 * 60 * 1_000;

/// Maximum upload size (50 MiB, matching `PROVIDER_SEND_TURN_MAX_FILE_BYTES`).
pub const MAX_ATTACHMENT_UPLOAD_BYTES: u64 = 50 * 1024 * 1024;

const SVG_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const HTML_CSP: &str = "sandbox allow-scripts allow-forms allow-popups allow-downloads";
const DOWNLOAD_CSP: &str = "default-src 'none'; sandbox";
const X_CONTENT_TYPE_OPTIONS: HeaderName = HeaderName::from_static("x-content-type-options");

#[derive(Debug, Error)]
pub enum AssetError {
    #[error("secret store error: {0}")]
    SecretStore(#[from] SecretStoreError),
    #[error("invalid upload request: {0}")]
    InvalidRequest(String),
    #[error("normalized image exceeds the size limit")]
    ImageTooLarge,
    #[error("asset not found")]
    NotFound,
    #[error("invalid or expired asset token")]
    InvalidToken,
    #[error("asset I/O error: {0}")]
    Io(#[from] std::io::Error),
}

/// Signed claims for `/api/attachments/upload/<token>` matching `AttachmentUpload.ts`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentUploadClaims {
    pub version: u32,
    pub kind: String,
    #[serde(rename = "type")]
    pub upload_type: String,
    pub attachment_id: String,
    pub name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub expires_at: i64,
}

/// Signed claims for `/api/assets/<ticket>/<file>` (attachment variant) matching `AssetAccess.ts`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentAssetClaims {
    pub version: u32,
    pub kind: String,
    pub attachment_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render_intent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_app_document_id: Option<String>,
    pub expires_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedAttachmentUploadUrl {
    pub attachment_id: String,
    pub relative_url: String,
    pub expires_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedAssetUrl {
    pub relative_url: String,
    pub expires_at: i64,
}

/// Manages signed asset & attachment upload tokens plus on-disk `<stateDir>/attachments` storage.
#[derive(Clone)]
pub struct AssetService {
    secrets: Arc<ServerSecretStore>,
    attachments_dir: PathBuf,
    static_dir: Option<PathBuf>,
}

impl AssetService {
    pub fn new(
        secrets: Arc<ServerSecretStore>,
        attachments_dir: impl Into<PathBuf>,
        static_dir: Option<PathBuf>,
    ) -> Result<Self, AssetError> {
        let attachments_dir = attachments_dir.into();
        crate::storage::bootstrap::ensure_private_state_dir(&attachments_dir)?;
        Ok(Self {
            secrets,
            attachments_dir,
            static_dir,
        })
    }

    pub fn attachments_dir(&self) -> &Path {
        &self.attachments_dir
    }

    pub fn static_dir(&self) -> Option<&Path> {
        self.static_dir.as_deref()
    }

    /// Loads `asset-access-signing-key.bin` lazily on first use (matching `AssetSigner.ts`!).
    fn signer(&self) -> Result<PayloadSigner, AssetError> {
        let key = self
            .secrets
            .get_or_create_random(ASSET_SIGNING_SECRET_NAME, 32)?;
        Ok(PayloadSigner::from_secret(key.to_vec()))
    }

    /// Issues a signed upload URL for `/api/attachments/upload/<token>`.
    pub fn issue_attachment_upload_url(
        &self,
        upload_type: Option<&str>,
        name: &str,
        mime_type: &str,
        size_bytes: u64,
    ) -> Result<IssuedAttachmentUploadUrl, AssetError> {
        if name.trim().is_empty() || mime_type.trim().is_empty() {
            return Err(AssetError::InvalidRequest(
                "name and mimeType must be non-empty".to_string(),
            ));
        }
        if size_bytes > MAX_ATTACHMENT_UPLOAD_BYTES {
            return Err(AssetError::InvalidRequest(format!(
                "sizeBytes exceeds maximum {MAX_ATTACHMENT_UPLOAD_BYTES}"
            )));
        }
        let kind = upload_type.unwrap_or("image");
        if !matches!(kind, "image" | "file" | "normalized-image") {
            return Err(AssetError::InvalidRequest(format!(
                "unsupported attachment upload type `{kind}`"
            )));
        }
        if kind == "normalized-image" && mime_type != "image/jxl" {
            return Err(AssetError::InvalidRequest("expected image/jxl".into()));
        }

        let ext = if kind == "file" {
            Some(attachment_file_extension(name))
        } else {
            None
        };
        let attachment_id = create_pending_attachment_id(ext.as_deref());
        let now_ms = Utc::now().timestamp_millis();
        let expires_at = now_ms + ATTACHMENT_UPLOAD_URL_TTL_MS;

        let claims = AttachmentUploadClaims {
            version: 1,
            kind: "attachment-upload".to_string(),
            upload_type: kind.to_string(),
            attachment_id: attachment_id.clone(),
            name: if kind == "normalized-image" {
                normalized_png_name(name)
            } else {
                name.to_string()
            },
            mime_type: mime_type.to_string(),
            size_bytes,
            expires_at,
        };
        let token = self
            .signer()?
            .sign_json(&claims)
            .map_err(|e| AssetError::InvalidRequest(e.to_string()))?;

        Ok(IssuedAttachmentUploadUrl {
            attachment_id,
            relative_url: format!("{ATTACHMENT_UPLOAD_ROUTE_PREFIX}/{token}"),
            expires_at,
        })
    }

    /// Validates signature, schema, and expiry of an attachment upload token.
    pub fn validate_attachment_upload_token(
        &self,
        token: &str,
    ) -> Result<AttachmentUploadClaims, AssetError> {
        let signer = self.signer()?;
        let claims: AttachmentUploadClaims = signer
            .verify_and_decode_json(token)
            .map_err(|_| AssetError::InvalidToken)?;
        if claims.version != 1
            || claims.kind != "attachment-upload"
            || claims.expires_at <= Utc::now().timestamp_millis()
            || !is_valid_attachment_id(&claims.attachment_id)
        {
            return Err(AssetError::InvalidToken);
        }
        Ok(claims)
    }

    /// Returns the published size, which differs from the signed input size after normalization.
    pub fn store_attachment_upload(
        &self,
        claims: &AttachmentUploadClaims,
        bytes: &[u8],
    ) -> Result<u64, AssetError> {
        if bytes.len() as u64 != claims.size_bytes {
            return Err(AssetError::InvalidRequest(format!(
                "Body was {} bytes, expected {}.",
                bytes.len(),
                claims.size_bytes
            )));
        }
        let png;
        let bytes = if claims.upload_type == "normalized-image" {
            png = normalize_jxl(bytes)?;
            png.as_slice()
        } else {
            bytes
        };
        let ext = match claims.upload_type.as_str() {
            "normalized-image" => ".png".to_string(),
            "file" => parse_attachment_id_extension(&claims.attachment_id)
                .map(|e| format!(".{e}"))
                .unwrap_or_else(|| attachment_file_extension(&claims.name)),
            _ => infer_image_extension(&claims.mime_type, &claims.name),
        };
        let dest = self
            .attachments_dir
            .join(format!("{}{}", claims.attachment_id, ext));
        if dest.parent() != Some(self.attachments_dir.as_path()) {
            return Err(AssetError::InvalidRequest(
                "attachment path escaped attachments directory".to_string(),
            ));
        }

        let tmp = self
            .attachments_dir
            .join(format!(".{}.{}.part", claims.attachment_id, Uuid::new_v4()));
        let res = (|| -> std::io::Result<()> {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            fs::rename(&tmp, &dest)?;
            Ok(())
        })();
        if let Err(err) = res {
            let _ = fs::remove_file(&tmp);
            return Err(AssetError::Io(err));
        }
        Ok(bytes.len() as u64)
    }

    /// Issues a signed asset URL (`/api/assets/<ticket>/<fileName>`), applying `AssetAccess.ts`
    /// download/sandbox defaults so generic uploaded files default to `download: true` unless an
    /// explicitly safe inline preview or video type applies.
    pub fn issue_attachment_asset_url(
        &self,
        attachment_id: &str,
        file_name: Option<&str>,
        mime_type: Option<&str>,
        disposition: Option<&str>,
    ) -> Result<IssuedAssetUrl, AssetError> {
        self.issue_attachment_asset_url_with_intent(
            attachment_id,
            file_name,
            mime_type,
            disposition,
            None,
            None,
        )
    }

    /// Issues a signed attachment asset URL with optional `renderIntent` / `mcpAppDocumentId`.
    pub fn issue_attachment_asset_url_with_intent(
        &self,
        attachment_id: &str,
        file_name: Option<&str>,
        mime_type: Option<&str>,
        disposition: Option<&str>,
        render_intent: Option<&str>,
        mcp_app_document_id: Option<&str>,
    ) -> Result<IssuedAssetUrl, AssetError> {
        if !is_valid_attachment_id(attachment_id) {
            return Err(AssetError::InvalidRequest(
                "invalid attachmentId".to_string(),
            ));
        }
        let resolved_path = self
            .resolve_attachment_path(attachment_id)
            .ok_or(AssetError::NotFound)?;

        let display_name = file_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                resolved_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_else(|| attachment_id.to_string());

        let extension = parse_attachment_id_extension(attachment_id);
        let is_generic_file = extension.is_some();
        let video_mime = mime_type
            .and_then(|m| m.split(';').next())
            .map(str::trim)
            .unwrap_or("");
        let is_video = is_inline_video_mime(video_mime);
        let inline_preview_mime = if disposition == Some("inline") {
            extension
                .as_deref()
                .and_then(inline_preview_mime_type_for_extension)
        } else {
            None
        };
        let download = is_generic_file && !is_video && inline_preview_mime.is_none();
        // Keep a client-named MIME type only where it cannot make bytes render as an active document.
        let effective_mime = inline_preview_mime.map(str::to_string).or_else(|| {
            if is_video {
                Some(video_mime.to_string())
            } else if download {
                mime_type.map(ToOwned::to_owned)
            } else {
                None
            }
        });
        let (kept_render_intent, kept_doc_id) =
            if render_intent == Some("mcp-app") && inline_preview_mime == Some("text/html") {
                (
                    Some("mcp-app".to_string()),
                    mcp_app_document_id.map(ToOwned::to_owned),
                )
            } else {
                (None, None)
            };

        let now_ms = Utc::now().timestamp_millis();
        let expires_at = now_ms + ASSET_TOKEN_TTL_MS;
        let claims = AttachmentAssetClaims {
            version: 1,
            kind: "attachment".to_string(),
            attachment_id: attachment_id.to_string(),
            download: download.then_some(true),
            file_name: file_name.map(ToOwned::to_owned),
            mime_type: effective_mime,
            render_intent: kept_render_intent,
            mcp_app_document_id: kept_doc_id,
            expires_at,
        };
        let token = self
            .signer()?
            .sign_json(&claims)
            .map_err(|e| AssetError::InvalidRequest(e.to_string()))?;

        let encoded_name = percent_encode_path_segment(&display_name);
        Ok(IssuedAssetUrl {
            relative_url: format!("{ASSET_ROUTE_PREFIX}/{token}/{encoded_name}"),
            expires_at,
        })
    }

    /// Validates an asset ticket and resolves the underlying attachment file on disk.
    pub fn resolve_signed_asset(
        &self,
        ticket: &str,
    ) -> Result<(AttachmentAssetClaims, PathBuf), AssetError> {
        let signer = self.signer()?;
        let claims: AttachmentAssetClaims = signer
            .verify_and_decode_json(ticket)
            .map_err(|_| AssetError::InvalidToken)?;
        if claims.version != 1
            || claims.kind != "attachment"
            || claims.expires_at <= Utc::now().timestamp_millis()
            || !is_valid_attachment_id(&claims.attachment_id)
        {
            return Err(AssetError::InvalidToken);
        }
        let path = self
            .resolve_attachment_path(&claims.attachment_id)
            .ok_or(AssetError::NotFound)?;
        Ok((claims, path))
    }

    /// Resolves `<attachmentsDir>/<attachmentId>.<ext>` safely without directory traversal.
    pub fn resolve_attachment_path(&self, attachment_id: &str) -> Option<PathBuf> {
        if !is_valid_attachment_id(attachment_id) {
            return None;
        }
        if let Some(ext) = parse_attachment_id_extension(attachment_id) {
            let candidate = self.attachments_dir.join(format!("{attachment_id}.{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        for ext in [".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".svg", ".bin"] {
            let candidate = self.attachments_dir.join(format!("{attachment_id}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    /// Serves a verified signed asset file with exact security headers, ETag, Last-Modified, and Range support.
    pub fn serve_asset_file(
        &self,
        claims: &AttachmentAssetClaims,
        file_path: &Path,
        method: &Method,
        range_header: Option<&str>,
    ) -> Response {
        let Ok(mut file) = File::open(file_path) else {
            return (StatusCode::NOT_FOUND, "Asset not found.").into_response();
        };
        let Ok(meta) = file.metadata() else {
            return (StatusCode::NOT_FOUND, "Asset not found.").into_response();
        };
        let total_size = meta.len();
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or_else(|| Utc::now().timestamp_millis());
        let last_modified_dt =
            DateTime::from_timestamp_millis(mtime).unwrap_or_else(Utc::now);

        let mut headers = build_asset_headers(
            file_path,
            claims.download.unwrap_or(false),
            claims.file_name.as_deref(),
            claims.mime_type.as_deref(),
        );
        if claims.mime_type.as_deref().is_some_and(is_audio_or_video_mime) {
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
        }
        headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        if let Ok(etag) = HeaderValue::from_str(&format!("\"{total_size:x}-{mtime:x}\"")) {
            headers.insert(ETAG, etag);
        }
        let lm_str = last_modified_dt.format("%a, %d %b %Y %H:%M:%S GMT").to_string();
        if let Ok(lm) = HeaderValue::from_str(&lm_str) {
            headers.insert(LAST_MODIFIED, lm);
        }

        let (status, start, end_inclusive) =
            if *method == Method::GET && let Some(raw_range) = range_header {
                match parse_byte_range(raw_range, total_size) {
                    ByteRange::None => (StatusCode::OK, 0, total_size.saturating_sub(1)),
                    ByteRange::Unsatisfiable => {
                        if let Ok(cr) = HeaderValue::from_str(&format!("bytes */{total_size}")) {
                            headers.insert(CONTENT_RANGE, cr);
                        }
                        return (StatusCode::RANGE_NOT_SATISFIABLE, headers, Body::empty())
                            .into_response();
                    }
                    ByteRange::Valid { start, end } => {
                        if let Ok(cr) =
                            HeaderValue::from_str(&format!("bytes {start}-{end}/{total_size}"))
                        {
                            headers.insert(CONTENT_RANGE, cr);
                        }
                        (StatusCode::PARTIAL_CONTENT, start, end)
                    }
                }
            } else {
                (StatusCode::OK, 0, total_size.saturating_sub(1))
            };

        let slice_len = if total_size == 0 {
            0
        } else {
            end_inclusive - start + 1
        };
        if let Ok(cl) = HeaderValue::from_str(&slice_len.to_string()) {
            headers.insert(CONTENT_LENGTH, cl);
        }

        if *method == Method::HEAD || slice_len == 0 {
            return (status, headers, Body::empty()).into_response();
        }

        if file.seek(SeekFrom::Start(start)).is_err() {
            return (StatusCode::NOT_FOUND, "Asset not found.").into_response();
        }
        let cap = usize::try_from(slice_len).unwrap_or(0).min(MAX_ATTACHMENT_UPLOAD_BYTES as usize);
        let mut buf = Vec::with_capacity(cap);
        if file.take(slice_len).read_to_end(&mut buf).is_err() {
            return (StatusCode::INTERNAL_SERVER_ERROR, "Failed to read asset.").into_response();
        }
        if let Ok(cl) = HeaderValue::from_str(&buf.len().to_string()) {
            headers.insert(CONTENT_LENGTH, cl);
        }
        (status, headers, Body::from(buf)).into_response()
    }

    /// Serves a static SPA asset from `static_dir` with traversal protection and `index.html` fallback.
    pub fn serve_static(&self, req_path: &str, method: &Method) -> Response {
        let trimmed = req_path.trim_start_matches('/');
        if matches!(
            trimmed.split('/').next(),
            Some("api" | "mcp" | "oauth" | "device-hub" | "android-share" | ".well-known")
        ) {
            return (
                StatusCode::NOT_FOUND,
                axum::Json(serde_json::json!({"error": "not_found"})),
            )
                .into_response();
        }
        if *method != Method::GET && *method != Method::HEAD {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
        let Some(root) = &self.static_dir else {
            return (StatusCode::NOT_FOUND, "Static assets are not configured.").into_response();
        };

        let candidate = if trimmed.is_empty() {
            root.join("index.html")
        } else {
            match safe_join(root, trimmed) {
                Some(p) if p.is_file() => p,
                Some(_) if !trimmed.contains('.') => root.join("index.html"),
                _ => return (StatusCode::NOT_FOUND, "Not found.").into_response(),
            }
        };

        let not_found = || (StatusCode::NOT_FOUND, "Not found.").into_response();
        let (body, len) = if *method == Method::HEAD {
            let Ok(meta) = fs::metadata(&candidate) else {
                return not_found();
            };
            (Body::empty(), meta.len())
        } else {
            let Ok(bytes) = fs::read(&candidate) else {
                return not_found();
            };
            let len = bytes.len() as u64;
            (Body::from(bytes), len)
        };
        let mime = mime_guess::from_path(&candidate)
            .first_or_octet_stream()
            .essence_str()
            .to_string();
        let mut headers = HeaderMap::new();
        if let Ok(ct) = HeaderValue::from_str(&mime) {
            headers.insert(CONTENT_TYPE, ct);
        }
        headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
        let cache = if trimmed.starts_with("assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        headers.insert(CACHE_CONTROL, HeaderValue::from_static(cache));
        headers.insert(CONTENT_LENGTH, HeaderValue::from(len));
        (StatusCode::OK, headers, body).into_response()
    }
}

/// Constructs exact asset response headers with SVG/XML/HTML sandboxing CSP matching `http.ts`.
pub fn build_asset_headers(
    file_path: &Path,
    download: bool,
    file_name: Option<&str>,
    claimed_mime: Option<&str>,
) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));

    if download {
        if let Ok(cd) = HeaderValue::from_str(&download_content_disposition(file_name)) {
            headers.insert(CONTENT_DISPOSITION, cd);
        }
        headers.insert(
            CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(DOWNLOAD_CSP),
        );
        let safe_ct = claimed_mime
            .filter(|m| is_safe_download_mime(m))
            .unwrap_or("application/octet-stream");
        if let Ok(ct) = HeaderValue::from_str(safe_ct) {
            headers.insert(CONTENT_TYPE, ct);
        }
        return headers;
    }

    let mime = inline_asset_mime_type(file_path, claimed_mime);
    if mime == "text/html" {
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(HTML_CSP));
    } else {
        if let Ok(ct) = HeaderValue::from_str(&mime) {
            headers.insert(CONTENT_TYPE, ct);
        }
        if is_xml_document_mime(&mime) {
            headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(SVG_CSP));
        }
    }
    headers
}

pub fn download_content_disposition(file_name: Option<&str>) -> String {
    let Some(name) = file_name else {
        return "attachment".to_string();
    };
    let sanitized: String = name
        .chars()
        .map(|c| {
            if c.is_control() || c == '"' || c == '\\' {
                '_'
            } else {
                c
            }
        })
        .collect();
    let ascii: String = sanitized
        .chars()
        .map(|c| if (' '..='~').contains(&c) { c } else { '_' })
        .collect();
    if ascii == sanitized {
        format!("attachment; filename=\"{ascii}\"")
    } else {
        let encoded = percent_encode_path_segment(&sanitized);
        format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
    }
}

fn is_inline_video_mime(mime: &str) -> bool {
    let Some((top, sub)) = mime.split_once('/') else {
        return false;
    };
    top.eq_ignore_ascii_case("video")
        && !sub.is_empty()
        && sub.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'!' | b'#' | b'$' | b'&' | b'^' | b'.' | b'+' | b'-' | b'_')
        })
}

fn is_audio_or_video_mime(mime: &str) -> bool {
    mime.trim().split_once('/').is_some_and(|(top, _)| {
        top.eq_ignore_ascii_case("audio") || top.eq_ignore_ascii_case("video")
    })
}

fn inline_preview_mime_type_for_extension(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "svg" => Some("image/svg+xml"),
        "pdf" => Some("application/pdf"),
        "html" | "htm" => Some("text/html"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "jxl" => Some("image/jxl"),
        "tif" | "tiff" => Some("image/tiff"),
        "heic" => Some("image/heic"),
        "heif" => Some("image/heif"),
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "ogg" | "oga" | "opus" => Some("audio/ogg"),
        "flac" => Some("audio/flac"),
        "aac" => Some("audio/aac"),
        "m4a" => Some("audio/mp4"),
        "aiff" => Some("audio/aiff"),
        "weba" => Some("audio/webm"),
        "mp4" | "m4v" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "ogv" => Some("video/ogg"),
        "mov" => Some("video/quicktime"),
        "ttf" => Some("font/ttf"),
        "otf" => Some("font/otf"),
        "woff" => Some("font/woff"),
        "woff2" => Some("font/woff2"),
        _ => None,
    }
}

fn is_xml_document_mime(mime: &str) -> bool {
    let lower = mime.trim().to_ascii_lowercase();
    lower.ends_with("/xml") || lower.contains("/xml-") || lower.ends_with("+xml")
}

fn is_safe_download_mime(mime: &str) -> bool {
    let trimmed = mime.trim();
    is_valid_mime_type(trimmed)
        && !trimmed.eq_ignore_ascii_case("text/html")
        && !is_xml_document_mime(trimmed)
}

fn is_valid_mime_type(mime: &str) -> bool {
    let Some((top, sub)) = mime.split_once('/') else {
        return false;
    };
    let ok = |s: &str| {
        !s.is_empty()
            && s.bytes().all(|b| {
                b.is_ascii_alphanumeric() || matches!(b, b'!' | b'#' | b'$' | b'&' | b'^' | b'.' | b'+' | b'-' | b'_')
            })
    };
    ok(top) && ok(sub)
}

fn inline_asset_mime_type(file_path: &Path, claimed: Option<&str>) -> String {
    if let Some(raw) = claimed {
        let base = raw.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if is_valid_mime_type(&base) {
            return base;
        }
    }
    mime_guess::from_path(file_path)
        .first_or_octet_stream()
        .essence_str()
        .to_string()
}

pub fn attachment_file_extension(file_name: &str) -> String {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase);
    match ext {
        Some(e)
            if e != "part"
                && (1..=10).contains(&e.len())
                && e.bytes().all(|b| b.is_ascii_alphanumeric()) =>
        {
            format!(".{e}")
        }
        _ => ".bin".to_string(),
    }
}

pub fn create_pending_attachment_id(extension: Option<&str>) -> String {
    let uuid = Uuid::new_v4();
    match extension {
        Some(raw) => {
            let trimmed = raw.trim_start_matches('.').to_ascii_lowercase();
            let suffix = if (1..=10).contains(&trimmed.len())
                && trimmed.bytes().all(|b| b.is_ascii_alphanumeric())
            {
                trimmed
            } else {
                "bin".to_string()
            };
            format!("pending-{uuid}-{suffix}")
        }
        None => format!("pending-{uuid}"),
    }
}

pub fn is_valid_attachment_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 140
        && !id.contains('/')
        && !id.contains('\\')
        && !id.contains('.')
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn parse_attachment_id_extension(id: &str) -> Option<String> {
    // Format: `<thread>-<uuid>-<ext>` where uuid has 5 hyphen-separated groups (36 chars).
    if id.len() < 40 {
        return None;
    }
    let last_dash = id.rfind('-')?;
    let ext = &id[last_dash + 1..];
    if !(1..=10).contains(&ext.len()) || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    let prefix = &id[..last_dash];
    if prefix.len() >= 36 && Uuid::try_parse(&prefix[prefix.len() - 36..]).is_ok() {
        Some(ext.to_ascii_lowercase())
    } else {
        None
    }
}

fn normalized_png_name(name: &str) -> String {
    let stem = name
        .rsplit_once('.')
        .filter(|(_, ext)| ext.eq_ignore_ascii_case("jxl"))
        .map_or(name, |(stem, _)| stem);
    let mut units = 0;
    let mut name: String = stem
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 251
        })
        .collect();
    name.push_str(".png");
    name
}

fn normalize_jxl(bytes: &[u8]) -> Result<Vec<u8>, AssetError> {
    use jxl_oxide::{AllocTracker, JxlImage, PixelFormat};

    let invalid = || AssetError::InvalidRequest("Invalid or incomplete JPEG XL image.".into());
    let image = JxlImage::builder()
        .alloc_tracker(AllocTracker::with_limit(256 * 1024 * 1024))
        .read(bytes)
        .map_err(|_| invalid())?;
    let (width, height) = (image.width(), image.height());
    if width > 16_384 || height > 16_384 || width * height > 12_500_000 {
        return Err(AssetError::ImageTooLarge);
    }
    if !image.is_loading_done() || image.num_loaded_keyframes() == 0 {
        return Err(invalid());
    }
    let color = match image.pixel_format() {
        PixelFormat::Gray => png::ColorType::Grayscale,
        PixelFormat::Graya => png::ColorType::GrayscaleAlpha,
        PixelFormat::Rgb => png::ColorType::Rgb,
        PixelFormat::Rgba => png::ColorType::Rgba,
        PixelFormat::Cmyk | PixelFormat::Cmyka => return Err(invalid()),
    };
    let frame = image.render_frame(0).map_err(|_| invalid())?;
    let mut stream = frame.stream();
    let mut output = Vec::new();
    let mut encoder = png::Encoder::new(&mut output, width, height);
    encoder.set_color(color);
    let mut writer = encoder.write_header().map_err(|_| invalid())?;
    let mut data = writer.stream_writer().map_err(|_| invalid())?;
    let mut row = vec![0u8; width as usize * color.samples()];
    for _ in 0..height {
        if stream.write_to_buffer(&mut row) != row.len() {
            return Err(invalid());
        }
        data.write_all(&row)?;
    }
    data.finish().map_err(|_| invalid())?;
    writer.finish().map_err(|_| invalid())?;
    if output.len() as u64 > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES {
        return Err(AssetError::ImageTooLarge);
    }
    Ok(output)
}

fn infer_image_extension(mime_type: &str, name: &str) -> String {
    match mime_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "image/png" => ".png".to_string(),
        "image/jpeg" | "image/jpg" => ".jpg".to_string(),
        "image/webp" => ".webp".to_string(),
        "image/gif" => ".gif".to_string(),
        "image/avif" => ".avif".to_string(),
        "image/svg+xml" => ".svg".to_string(),
        _ => attachment_file_extension(name),
    }
}

enum ByteRange {
    None,
    Unsatisfiable,
    Valid { start: u64, end: u64 },
}

fn parse_byte_range(header: &str, size: u64) -> ByteRange {
    let trimmed = header.trim();
    let Some(spec) = trimmed
        .strip_prefix("bytes=")
        .or_else(|| trimmed.strip_prefix("BYTES="))
    else {
        return ByteRange::None;
    };
    let Some((first_s, last_s)) = spec.split_once('-') else {
        return ByteRange::None;
    };
    if first_s.is_empty() && last_s.is_empty() {
        return ByteRange::None;
    }
    let first = if first_s.is_empty() {
        None
    } else {
        match first_s.parse::<u64>() {
            Ok(v) => Some(v),
            Err(_) => return ByteRange::None,
        }
    };
    let last = if last_s.is_empty() {
        None
    } else {
        match last_s.parse::<u64>() {
            Ok(v) => Some(v),
            Err(_) => return ByteRange::None,
        }
    };
    if let (Some(f), Some(l)) = (first, last)
        && l < f
    {
        return ByteRange::None;
    }
    if size == 0 || first.is_some_and(|f| f >= size) || (first.is_none() && last == Some(0)) {
        return ByteRange::Unsatisfiable;
    }
    let start = match first {
        Some(f) => f,
        None => {
            let suffix = last.unwrap_or(0);
            size.saturating_sub(suffix)
        }
    };
    let end = match (first, last) {
        (Some(_), Some(l)) if l < size => l,
        _ => size - 1,
    };
    ByteRange::Valid { start, end }
}

fn safe_join(root: &Path, relative: &str) -> Option<PathBuf> {
    let mut joined = root.to_path_buf();
    for component in Path::new(relative).components() {
        match component {
            Component::Normal(part) => joined.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(joined)
}

fn percent_encode_path_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}
