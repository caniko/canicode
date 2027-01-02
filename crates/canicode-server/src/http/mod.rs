//! HTTP transport, signed asset/attachment handlers, static SPA serving,
//! private-network/WireGuard/TLS helpers, and P4A Axum router.

pub mod assets;
pub mod network;
pub mod p4a_cli;
#[path = "router.rs"]
mod transport;

// Both the unified server and the standalone HTTP server enter through this module.
pub mod router {
    pub(crate) use super::transport::{apply_browser_cors_headers, ensure_non_101_date_header};
    pub use super::transport::{
        P4aHttpState, P4aServeConfig, build_environment_descriptor, load_or_create_environment_id,
    };
    use axum::{
        Router,
        http::Method,
        routing::{get, post},
    };
    use tower_http::cors::{Any, CorsLayer};

    pub fn build_p4a_router(state: P4aHttpState) -> Router {
        use super::projects::handle;
        let projects = Router::new()
            .route(
                "/api/projects",
                get(handle).post(handle).patch(handle).delete(handle),
            )
            .route("/api/projects/mutate", post(handle))
            .route("/api/projects/import", post(handle))
            .layer(
                CorsLayer::new()
                    .allow_origin(Any)
                    .allow_headers(Any)
                    .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE]),
            )
            .with_state(state.clone());
        super::transport::build_p4a_router(state)
            .merge(projects)
            .layer(axum::middleware::from_fn(ensure_non_101_date_header))
    }
}

pub use assets::{
    ASSET_ROUTE_PREFIX, ASSET_SIGNING_SECRET_NAME, ASSET_TOKEN_TTL_MS,
    ATTACHMENT_UPLOAD_ROUTE_PREFIX, ATTACHMENT_UPLOAD_URL_TTL_MS, AssetError, AssetService,
    AttachmentAssetClaims, AttachmentUploadClaims, IssuedAssetUrl, IssuedAttachmentUploadUrl,
    MAX_ATTACHMENT_UPLOAD_BYTES, attachment_file_extension, build_asset_headers,
    create_pending_attachment_id, download_content_disposition, is_valid_attachment_id,
    parse_attachment_id_extension,
};
pub use network::{
    HttpTransportPolicy, NetworkError, NetworkZone, accepts_private_network_connection,
    canonical_ip, classify_ip, format_host_for_url, generate_and_load_tls_acceptor, is_cgnat_ip,
    is_lan_ip, is_link_local_ip, is_loopback_ip, is_private_network_ip, is_tailscale_ipv6,
    is_wildcard_host, load_tls_acceptor, load_wg_route_options, loopback_connect_ip,
    query_wireguard_status, verify_peer_route,
};
pub use p4a_cli::{run_p4a_cli, run_p4a_cli_main};
pub use router::{
    P4aHttpState, P4aServeConfig, build_environment_descriptor, build_p4a_router,
    load_or_create_environment_id,
};

pub(crate) mod projects {
    use std::{fs, path::Path};

    use axum::{
        Json,
        extract::{FromRequest, Request, State},
        http::{HeaderMap, Method, StatusCode, Uri},
        response::{IntoResponse, Response},
    };
    use canicode_protocol::auth::AuthEnvironmentScope;
    use chrono::{Duration, Utc};
    use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
    use serde::Deserialize;
    use serde_json::{Value, json};
    use uuid::Uuid;

    use super::P4aHttpState;
    use crate::auth::{AuthError, RequestAuthContext, fmt_iso, parse_iso, scope_to_str};
    use crate::orchestration::store::ProjectChange;
    use tokio::sync::broadcast;
    use crate::storage::StorageError;

    #[derive(Debug, thiserror::Error)]
    pub(crate) enum Error {
        #[error("{0}")]
        Invalid(String),
        #[error("ProjectAlreadyExistsError: An active project already exists for '{0}'.")]
        Duplicate(String),
        #[error("Project not found")]
        Missing,
        #[error("Project still has threads")]
        NotEmpty,
        #[error("Session not present in the project environment")]
        WrongEnvironment,
        #[error(transparent)]
        Sql(#[from] rusqlite::Error),
        #[error(transparent)]
        Storage(#[from] StorageError),
    }

    impl IntoResponse for Error {
        fn into_response(self) -> Response {
            let status = match self {
                Self::Invalid(_) => StatusCode::BAD_REQUEST,
                Self::Duplicate(_) | Self::NotEmpty => StatusCode::CONFLICT,
                Self::Missing => StatusCode::NOT_FOUND,
                Self::WrongEnvironment => StatusCode::UNAUTHORIZED,
                Self::Sql(_) | Self::Storage(_) => {
                    tracing::error!("project storage: {self}");
                    return failure(StatusCode::INTERNAL_SERVER_ERROR, "project_storage_failed");
                }
            };
            failure(status, &self.to_string())
        }
    }

    fn failure(status: StatusCode, error: &str) -> Response {
        (status, Json(json!({"error":error}))).into_response()
    }

    async fn authorize(
        state: &P4aHttpState,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
    ) -> Result<String, Response> {
        let header = |key: &str| headers.get(key)?.to_str().ok();
        let forwarded = |key: &str| header(key)?.split(',').next().map(str::trim);
        let proto = forwarded("x-forwarded-proto")
            .filter(|p| matches!(*p, "http" | "https"))
            .unwrap_or("http");
        let host = forwarded("x-forwarded-host")
            .or_else(|| header("host"))
            .unwrap_or("127.0.0.1");
        let url = format!(
            "{proto}://{host}{}",
            uri.path_and_query().map_or("/", |p| p.as_str())
        );
        let ctx = RequestAuthContext {
            method: method.as_str(),
            url: &url,
            authorization: header("authorization"),
            dpop_header: header("dpop"),
            cookie_header: header("cookie"),
            origin: header("origin"),
            sec_fetch_site: header("sec-fetch-site"),
            host: header("host"),
            x_forwarded_host: header("x-forwarded-host"),
        };
        let session =
            state
                .auth
                .authenticate_http_request(&ctx)
                .await
                .map_err(|err| match err {
                    AuthError::Internal(_) => {
                        failure(StatusCode::INTERNAL_SERVER_ERROR, "auth_failed")
                    }
                    _ => failure(StatusCode::UNAUTHORIZED, "auth_invalid"),
                })?;
        let required = if matches!(*method, Method::GET | Method::HEAD) {
            AuthEnvironmentScope::OrchestrationRead
        } else {
            AuthEnvironmentScope::OrchestrationOperate
        };
        if !session.has_scope(required) {
            return Err((StatusCode::FORBIDDEN, Json(json!({
                "_tag":"EnvironmentScopeRequiredError", "code":"insufficient_scope",
                "requiredScope":scope_to_str(required), "requiredPermission":scope_to_str(required),
                "traceId":"unavailable"
            }))).into_response());
        }
        Ok(session.session_id)
    }

    pub(super) async fn handle(State(state): State<P4aHttpState>, req: Request) -> Response {
        let session_id = match authorize(&state, req.method(), req.uri(), req.headers()).await {
            Ok(id) => id,
            Err(response) => return response,
        };
        let method = req.method().clone();
        let path = req.uri().path().to_owned();
        let updates = req.extensions().get::<broadcast::Sender<u64>>().cloned();
        let payload = if matches!(method, Method::GET | Method::HEAD) {
            Value::Null
        } else if method == Method::DELETE && req.uri().query().is_some() {
            url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes())
                .map(|(key, value)| (key.into_owned(), Value::String(value.into_owned())))
                .collect()
        } else {
            let Ok(Json(body)) = Json::from_request(req, &state).await else {
                return failure(StatusCode::BAD_REQUEST, "invalid_json");
            };
            body
        };
        let status = if method == Method::POST && path == "/api/projects" {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        };
        // P4aHttpState carries the environment's secret store, not its private Storage handle.
        // Only open its existing sibling database; never create, migrate or take another owner lock.
        let Some(dir) = state.auth.secrets().dir().parent() else {
            return failure(StatusCode::INTERNAL_SERVER_ERROR, "missing_state_directory");
        };
        let db = dir.join("statev2.sqlite");
        let result = tokio::task::spawn_blocking(move || {
            let mut conn = open_existing(&db)?;
            // Fail closed if auth and the on-disk project catalog belong to different environments.
            if !conn
                .prepare("SELECT 1 FROM auth_sessions WHERE session_id=? AND revoked_at IS NULL")?
                .exists([session_id])?
            {
                return Err(Error::WrongEnvironment);
            }
            execute_and_notify(&mut conn, &method, &path, payload, updates.as_ref())
        })
        .await;
        match result {
            Ok(Ok(value)) => (status, [("cache-control", "no-store")], Json(value)).into_response(),
            Ok(Err(err)) => err.into_response(),
            Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, "project_worker_failed"),
        }
    }

    pub(crate) fn open_existing(db: &Path) -> rusqlite::Result<Connection> {
        Connection::open_with_flags(
            db,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
    }

    pub(crate) fn workspace(path: &Path) -> Result<String, Error> {
        let invalid = || {
            Error::Invalid(format!(
                "Invalid or inaccessible project directory: {}",
                path.display()
            ))
        };
        if path.as_os_str().is_empty() {
            return Err(invalid());
        }
        for component in path.ancestors() {
            crate::cli::reject_symlink(component).map_err(Error::Invalid)?;
        }
        let path = fs::canonicalize(path).map_err(|_| invalid())?;
        if !path.is_dir() || path.parent().is_none() {
            return Err(invalid());
        }
        #[cfg(unix)]
        {
            use nix::unistd::{AccessFlags, access};
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path)
                .map_err(|_| invalid())?
                .permissions()
                .mode();
            if mode & 0o444 == 0
                || mode & 0o111 == 0
                || access(&path, AccessFlags::R_OK | AccessFlags::X_OK).is_err()
            {
                return Err(invalid());
            }
        }
        path.into_os_string().into_string().map_err(|_| invalid())
    }

    // Keep tracked folders and archive state visible: pinned clients reject non-single-root projects.
    const SELECT: &str = "SELECT json_object(
        'id',project_id, 'title',title, 'workspaceRoot',workspace_root,
        'scripts',json(scripts_json), 'trackedFolders',json(tracked_folders_json),
        'defaultModelSelection',json(default_model_selection_json),
        'createdAt',created_at, 'updatedAt',updated_at, 'archivedAt',archived_at, 'deletedAt',deleted_at
    ) FROM projection_projects";

    fn row_json(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
        let text: String = row.get(0)?;
        serde_json::from_str(&text).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
        })
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Mutation {
        #[serde(alias = "id")]
        project_id: Option<String>,
        title: Option<String>,
        workspace_root: Option<String>,
        archived: Option<bool>,
        command_id: Option<String>,
        #[serde(rename = "type")]
        kind: Option<String>,
        #[serde(default)]
        force: bool,
    }

    fn invalid() -> Error {
        Error::Invalid("Invalid project command".into())
    }

    pub(crate) fn execute(
        conn: &mut Connection,
        method: &Method,
        path: &str,
        body: Value,
    ) -> Result<Value, Error> {
        execute_and_notify(conn, method, path, body, None)
    }

    pub(crate) fn execute_and_notify(
        conn: &mut Connection,
        method: &Method,
        path: &str,
        body: Value,
        updates: Option<&broadcast::Sender<u64>>,
    ) -> Result<Value, Error> {
        if matches!(*method, Method::GET | Method::HEAD) {
            let mut stmt = conn.prepare(&format!(
                "{SELECT} WHERE deleted_at IS NULL ORDER BY created_at, project_id"
            ))?;
            let projects = stmt
                .query_map([], row_json)?
                .collect::<Result<Vec<_>, _>>()?;
            return Ok(json!({"projects":projects, "updatedAt":fmt_iso(Utc::now())}));
        }
        if path == "/api/projects/import" {
            return import(conn, body, updates);
        }
        let change: Mutation = serde_json::from_value(body).map_err(|_| invalid())?;
        let mut kind = match (path, method) {
            ("/api/projects/mutate", &Method::POST) => {
                change.kind.as_deref().ok_or_else(invalid)?
            }
            (_, &Method::POST) => "project.create",
            (_, &Method::PATCH) => "project.update",
            (_, &Method::DELETE) => "project.delete",
            _ => return Err(invalid()),
        };
        if change.kind.as_deref().is_some_and(|k| k != kind)
            || (change.force && kind != "project.delete")
        {
            return Err(invalid());
        }
        let root = change
            .workspace_root
            .as_deref()
            .map(|p| workspace(Path::new(p)))
            .transpose()?;
        let title = change.title.as_deref().map(str::trim);
        if title == Some("") {
            return Err(invalid());
        }
        let add_by_path =
            kind == "project.create" && change.project_id.is_none() && change.kind.is_none();
        let mut archived = change.archived;
        let mut id = match change.project_id {
            Some(id) if !id.trim().is_empty() => id,
            None if kind == "project.create" => Uuid::new_v4().to_string(),
            _ => return Err(invalid()),
        };
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let command = change
            .command_id
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        if command.trim().is_empty() {
            return Err(invalid());
        }
        let change_kind = |kind: &str| match kind {
            "project.create" => Ok(ProjectChange::Create),
            "project.update" => Ok(ProjectChange::Update),
            "project.delete" => Ok(ProjectChange::Delete),
            _ => Err(invalid()),
        };
        if let Some((previous, previous_type)) = tx
            .query_row(
                "SELECT aggregate_id, command_type FROM orchestration_command_receipts
             WHERE command_id=? AND aggregate_kind='project' AND status='accepted'",
                [&command],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?
        {
            if (!add_by_path && id != previous)
                || previous_type != change_kind(kind)?.command_type()
            {
                return Err(invalid());
            }
            return Ok(tx.query_row(
                &format!("{SELECT} WHERE project_id=?"),
                [&previous],
                row_json,
            )?);
        }
        if let Some(root) = &root {
            let existing = tx.query_row("SELECT project_id,archived_at IS NOT NULL FROM projection_projects WHERE workspace_root=? AND deleted_at IS NULL",
                [root], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?))).optional()?;
            if let Some((other, is_archived)) = existing {
                if add_by_path && is_archived {
                    id = other;
                    kind = "project.update";
                    archived = Some(false);
                } else if other != id || kind == "project.create" {
                    return Err(Error::Duplicate(root.clone()));
                }
            }
        }
        let event = change_kind(kind)?;
        match event {
            ProjectChange::Create => {
                let root = root.as_deref().ok_or_else(invalid)?;
                let title = title
                    .or_else(|| Path::new(&root).file_name()?.to_str())
                    .ok_or_else(invalid)?;
                let count = tx.execute(
                    "INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
                     VALUES (?1,?2,?3,'[]',?4,?4) ON CONFLICT(project_id) DO NOTHING",
                    params![id,title,root,fmt_iso(Utc::now())])?;
                if count == 0 {
                    return Err(Error::Invalid("Project ID already exists".into()));
                }
            }
            ProjectChange::Update | ProjectChange::Delete => {
                let prev: String = tx.query_row("SELECT updated_at FROM projection_projects WHERE project_id=? AND deleted_at IS NULL",
                    [&id], |r| r.get(0)).optional()?.ok_or(Error::Missing)?;
                // Paperclip signs this revision, so two writes within a millisecond must differ.
                let now = fmt_iso(
                    Utc::now()
                        .max(parse_iso(&prev).ok_or_else(invalid)? + Duration::milliseconds(1)),
                );
                if kind == "project.delete" {
                    if tx.prepare("SELECT 1 FROM orchestration_v2_projection_threads WHERE project_id=?1 AND deleted_at IS NULL
                        UNION ALL SELECT 1 FROM projection_threads WHERE project_id=?1 AND deleted_at IS NULL")?.exists([&id])? {
                        return Err(Error::NotEmpty);
                    }
                    tx.execute("UPDATE projection_projects SET deleted_at=?1,updated_at=?1 WHERE project_id=?2", params![now,id])?;
                } else {
                    if title.is_none() && root.is_none() && archived.is_none() {
                        return Err(invalid());
                    }
                    tx.execute("UPDATE projection_projects SET title=coalesce(?1,title), workspace_root=coalesce(?2,workspace_root),
                        has_custom_title=CASE WHEN ?1 IS NULL THEN has_custom_title ELSE 1 END,
                        archived_at=CASE ?3 WHEN 1 THEN ?4 WHEN 0 THEN NULL ELSE archived_at END, updated_at=?4 WHERE project_id=?5",
                        params![title,root,archived,now,id])?;
                }
            }
        }
        let project = tx.query_row(&format!("{SELECT} WHERE project_id=?"), [&id], row_json)?;
        let now = project["updatedAt"].as_str().ok_or_else(invalid)?;
        let payload = match event {
            ProjectChange::Create => json!({
                "projectId": id, "title": project["title"], "workspaceRoot": project["workspaceRoot"],
                "defaultModelSelection": null, "faviconPath": null, "projectIcon": null,
                "scripts": [], "createdAt": now, "updatedAt": now
            }),
            ProjectChange::Update => {
                let mut payload = json!({"projectId": id, "updatedAt": now});
                if let Some(title) = title {
                    payload["title"] = json!(title);
                }
                if let Some(root) = root {
                    payload["workspaceRoot"] = Value::String(root);
                }
                if archived.is_some() {
                    payload["archivedAt"] = project["archivedAt"].clone();
                }
                payload
            }
            ProjectChange::Delete => json!({"projectId": id, "deletedAt": now}),
        };
        let sequence = event.append(&tx, &id, &command, now, &payload)?;
        tx.commit()?;
        if let Some(updates) = updates {
            let _ = updates.send(sequence);
        }
        Ok(project)
    }

    fn import(
        conn: &mut Connection,
        body: Value,
        updates: Option<&broadcast::Sender<u64>>,
    ) -> Result<Value, Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Item {
            title: String,
            workspace_root: String,
        }
        #[derive(Deserialize)]
        struct Batch {
            projects: Vec<Item>,
        }
        let batch: Batch = serde_json::from_value(body).map_err(|_| invalid())?;
        let mut results = Vec::with_capacity(batch.projects.len());
        let (mut created, mut existing, mut failed) = (0, 0, 0);
        for item in batch.projects {
            let root = item.workspace_root;
            let payload = json!({"type":"project.create","title":item.title,"workspaceRoot":root});
            let mut result = json!({"workspaceRoot":root});
            let status = match execute_and_notify(conn, &Method::POST, "/api/projects", payload, updates) {
                Ok(_) => {
                    created += 1;
                    "created"
                }
                Err(Error::Duplicate(_)) => {
                    existing += 1;
                    "existing"
                }
                Err(e @ Error::Invalid(_)) => {
                    failed += 1;
                    result["error"] = json!(e.to_string());
                    "failed"
                }
                Err(e) => return Err(e),
            };
            result["status"] = json!(status);
            results.push(result);
        }
        Ok(
            json!({"created":created, "existing":existing,"moved":0,"skipped":0,"failed":failed,"results":results}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{AuthService, AuthServiceConfig, ServerMode, ServerSecretStore};
    use crate::storage::{Storage, StorageConfig};
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use canicode_native::wg_route::{RouteOptions, Transport};
    use std::net::{IpAddr, SocketAddr};
    use std::sync::Arc;
    use tempfile::TempDir;
    use tower::ServiceExt;

    #[test]
    fn network_classification_handles_loopback_lan_link_local_cgnat_and_wg_cidrs() {
        let lo: IpAddr = "127.0.0.1".parse().unwrap();
        let lan: IpAddr = "192.168.1.42".parse().unwrap();
        let ll: IpAddr = "169.254.10.20".parse().unwrap();
        let cgnat: IpAddr = "100.88.1.5".parse().unwrap();
        let public: IpAddr = "203.0.113.5".parse().unwrap();
        let mapped_lan: IpAddr = "::ffff:10.0.0.5".parse().unwrap();

        assert!(is_loopback_ip(lo));
        assert!(is_lan_ip(lan));
        assert!(is_lan_ip(mapped_lan));
        assert!(is_link_local_ip(ll));
        assert!(is_cgnat_ip(cgnat));

        assert!(is_private_network_ip(lo));
        assert!(is_private_network_ip(lan));
        assert!(is_private_network_ip(cgnat));
        assert!(is_private_network_ip(mapped_lan));
        assert!(!is_private_network_ip(ll));
        assert!(!is_private_network_ip(public));

        // Private-network socket gate rejects public or link-local peers, accepts LAN/loopback.
        let local_lan: SocketAddr = "192.168.1.10:3773".parse().unwrap();
        let remote_lan: SocketAddr = "192.168.1.55:50000".parse().unwrap();
        let remote_pub: SocketAddr = "203.0.113.9:50000".parse().unwrap();
        let remote_ll: SocketAddr = "169.254.1.2:50000".parse().unwrap();
        assert!(accepts_private_network_connection(local_lan, remote_lan, None));
        assert!(!accepts_private_network_connection(local_lan, remote_pub, None));
        assert!(!accepts_private_network_connection(local_lan, remote_ll, None));

        // Explicit WireGuard CIDR allowlist permits configured WG peer subnet.
        let wg_opts = RouteOptions {
            interface: Some("wg0".to_string()),
            cidrs: vec!["203.0.113.0/24".parse().unwrap()],
        };
        assert_eq!(classify_ip(public, Some(&wg_opts)), NetworkZone::WireguardAllowed);
        assert!(accepts_private_network_connection(
            local_lan,
            remote_pub,
            Some(&wg_opts)
        ));

        // Peer route verification allows HTTPS and loopback, rejects unrouted plaintext public HTTP.
        assert!(verify_peer_route("https://peer.example.com", &RouteOptions::default()).allowed);
        assert_eq!(
            verify_peer_route("http://127.0.0.1:3773", &RouteOptions::default()).transport,
            Transport::Loopback
        );
        assert!(!verify_peer_route("http://203.0.113.5:3773", &RouteOptions::default()).allowed);
    }

    #[test]
    fn tls_cert_generation_and_rustls_acceptor_load() {
        let dir = TempDir::new().unwrap();
        let (files, _acceptor) =
            generate_and_load_tls_acceptor(dir.path(), &[], 7, false).unwrap();
        assert!(files.ca_cert.is_file());
        assert!(files.server_cert.is_file());
        assert!(files.server_key.is_file());
        let _reloaded = load_tls_acceptor(&files.server_cert, &files.server_key).unwrap();
    }

    #[tokio::test]
    async fn http_router_serves_descriptor_signed_upload_asset_range_and_static_spa() {
        let dir = TempDir::new().unwrap();
        let state_dir = dir.path().join("userdata");
        std::fs::create_dir_all(&state_dir).unwrap();
        let static_dir = dir.path().join("web");
        std::fs::create_dir_all(static_dir.join("assets")).unwrap();
        std::fs::write(static_dir.join("index.html"), "<html>canicode</html>").unwrap();
        std::fs::write(static_dir.join("assets/app.js"), "console.log(1);").unwrap();
        std::fs::write(static_dir.join("app.txt"), vec![b'x'; 16 * 1024]).unwrap();

        let storage =
            Storage::open(StorageConfig::file(state_dir.join("statev2.sqlite")).with_reader_count(2))
                .unwrap();
        let secrets = Arc::new(ServerSecretStore::new(state_dir.join("secrets")).unwrap());
        let env_id = load_or_create_environment_id(&state_dir).unwrap();
        let auth = Arc::new(
            AuthService::new(
                storage,
                Arc::clone(&secrets),
                AuthServiceConfig {
                    mode: ServerMode::Web,
                    host: Some("127.0.0.1".to_string()),
                    port: 3773,
                    state_dir: state_dir.clone(),
                    environment_id: env_id.clone(),
                    development: false,
                    extra_trusted_origins: vec![],
                },
            )
            .unwrap(),
        );
        let assets = Arc::new(
            AssetService::new(
                Arc::clone(&secrets),
                state_dir.join("attachments"),
                Some(static_dir),
            )
            .unwrap(),
        );
        let descriptor = Arc::new(build_environment_descriptor(
            env_id,
            "test-host".to_string(),
            "0.1.13".to_string(),
        ));
        let app = build_p4a_router(P4aHttpState {
            auth,
            assets: Arc::clone(&assets),
            descriptor,
        });

        for method in [Method::HEAD, Method::GET] {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method.clone())
                        .uri("/app.txt")
                        .header("accept-encoding", "gzip")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(resp.headers()["content-encoding"], "gzip");
            let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024)
                .await
                .unwrap();
            if method == Method::HEAD {
                assert!(bytes.is_empty());
            } else {
                use std::io::Read;
                let mut decoded = Vec::new();
                flate2::read::GzDecoder::new(bytes.as_ref())
                    .read_to_end(&mut decoded)
                    .unwrap();
                assert_eq!(decoded, vec![b'x'; 16 * 1024]);
            }
        }

        // 1. Descriptor
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/.well-known/t3/environment")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["orchestrationProtocolVersion"], 2);
        assert_eq!(json["databaseMigration"], 142);

        // 2. Signed attachment upload + byte-size mismatch rejection + valid upload
        let payload = b"canicode asset bytes\n";
        let upload = assets
            .issue_attachment_upload_url(Some("file"), "note.txt", "text/plain", payload.len() as u64)
            .unwrap();

        let bad_len = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(&upload.relative_url)
                    .body(Body::from("short"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_len.status(), StatusCode::BAD_REQUEST);

        let ok_up = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(&upload.relative_url)
                    .body(Body::from(&payload[..]))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_up.status(), StatusCode::NO_CONTENT);
        assert_eq!(ok_up.headers().get("vary").unwrap(), "Origin");

        use base64::Engine;
        let jxl = base64::engine::general_purpose::STANDARD
            .decode("/woAcLASCAgQAGAASxKlQoUkloGNGwAMAA6eDwDKxT9jRswX")
            .unwrap();
        let image = assets
            .issue_attachment_upload_url(
                Some("normalized-image"), "photo.JXL", "image/jxl", jxl.len() as u64,
            )
            .unwrap();
        let post = |bytes| {
            app.clone().oneshot(
                Request::post(&image.relative_url).body(Body::from(bytes)).unwrap(),
            )
        };
        let invalid = post(vec![0u8; jxl.len()]).await.unwrap();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
        assert!(assets.resolve_attachment_path(&image.attachment_id).is_none());
        let normalized = post(jxl).await.unwrap();
        assert_eq!(normalized.status(), StatusCode::OK);
        let body = axum::body::to_bytes(normalized.into_body(), 4096).await.unwrap();
        let result: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let png = std::fs::read(assets.resolve_attachment_path(&image.attachment_id).unwrap()).unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert_eq!(result["attachment"], serde_json::json!({
            "type": "image", "id": image.attachment_id, "name": "photo.png",
            "mimeType": "image/png", "sizeBytes": png.len()
        }));

        // 3. Signed asset download (generic file defaults to download + sandbox CSP) + Range + forged rejection
        let asset_url = assets
            .issue_attachment_asset_url(&upload.attachment_id, Some("note.txt"), Some("text/plain"), None)
            .unwrap();
        let got = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&asset_url.relative_url)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(got.status(), StatusCode::OK);
        assert_eq!(
            got.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
        assert_eq!(
            got.headers().get("content-disposition").unwrap(),
            "attachment; filename=\"note.txt\""
        );
        assert_eq!(
            got.headers().get("content-security-policy").unwrap(),
            "default-src 'none'; sandbox"
        );
        let got_bytes = axum::body::to_bytes(got.into_body(), 1024).await.unwrap();
        assert_eq!(&got_bytes[..], payload);
        let partial = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&asset_url.relative_url)
                    .header("range", "bytes=0-7")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        let partial_bytes = axum::body::to_bytes(partial.into_body(), 1024).await.unwrap();
        assert_eq!(&partial_bytes[..], b"canicode");

        let forged = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/assets/forged.sig/note.txt")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(forged.status(), StatusCode::UNAUTHORIZED);

        // 4. Static SPA fallback + traversal defense
        let spa = app
            .clone()
            .oneshot(Request::builder().uri("/threads/abc").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(spa.status(), StatusCode::OK);
        let js = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/assets/app.js")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(js.status(), StatusCode::OK);
        assert_eq!(
            js.headers().get("cache-control").unwrap(),
            "public, max-age=31536000, immutable"
        );
    }

    #[tokio::test]
    async fn projects_and_fallback_routes_carry_date_header_without_breaking_api_404() {
        let dir = TempDir::new().unwrap();
        let state_dir = dir.path().join("userdata");
        std::fs::create_dir_all(&state_dir).unwrap();
        let static_dir = dir.path().join("web");
        std::fs::create_dir_all(&static_dir).unwrap();
        std::fs::write(static_dir.join("index.html"), "<html>canicode</html>").unwrap();

        let storage = Storage::open(StorageConfig::file(state_dir.join("statev2.sqlite"))).unwrap();
        let secrets = Arc::new(ServerSecretStore::new(state_dir.join("secrets")).unwrap());
        let env_id = load_or_create_environment_id(&state_dir).unwrap();
        let auth = Arc::new(
            AuthService::new(
                storage,
                Arc::clone(&secrets),
                AuthServiceConfig {
                    mode: ServerMode::Web,
                    host: Some("127.0.0.1".to_string()),
                    port: 3773,
                    state_dir: state_dir.clone(),
                    environment_id: env_id.clone(),
                    development: false,
                    extra_trusted_origins: vec![],
                },
            )
            .unwrap(),
        );
        let pair = auth.issue_startup_pairing_credential().await.unwrap();
        let exchanged = auth
            .exchange_bootstrap_for_access_token(
                &pair.credential,
                None,
                crate::auth::ClientPresentation::default(),
                None,
            )
            .await
            .unwrap();
        let assets = Arc::new(
            AssetService::new(
                Arc::clone(&secrets),
                state_dir.join("attachments"),
                Some(static_dir),
            )
            .unwrap(),
        );
        let descriptor = Arc::new(build_environment_descriptor(
            env_id,
            "test-host".to_string(),
            "0.1.13".to_string(),
        ));
        let app = build_p4a_router(P4aHttpState {
            auth,
            assets,
            descriptor,
        });

        let unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/projects")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
        assert!(unauth.headers().get(axum::http::header::DATE).is_some());

        let authed = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/projects")
                    .header(
                        axum::http::header::AUTHORIZATION,
                        format!("Bearer {}", exchanged.access_token),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(authed.status(), StatusCode::OK);
        assert!(authed.headers().get(axum::http::header::DATE).is_some());

        let unknown_api = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/unknown-endpoint")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unknown_api.status(), StatusCode::NOT_FOUND);
        assert!(unknown_api.headers().get(axum::http::header::DATE).is_some());
        let body = axum::body::to_bytes(unknown_api.into_body(), 4096)
            .await
            .unwrap();
        assert!(!String::from_utf8_lossy(&body).contains("<html>"));

        let spa = app
            .oneshot(
                Request::builder()
                    .uri("/threads/abc")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(spa.status(), StatusCode::OK);
        assert!(spa.headers().get(axum::http::header::DATE).is_some());
    }
}
