//! Route handlers: healthz, open registry read, admin registry writes.

use std::sync::Arc;

use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use tracing::{error, warn};

use crate::domain::parsers::{
    NewParser, ParserPatch, ParserRecord, ParserStatus, ParserView, admin_key_matches,
};
use crate::http::{ApiError, AppState};
use crate::store::{ParserStore, StoreError};

/// Build the full router. `S` is generic so tests drive the same handlers
/// against the in-memory fake.
pub fn router<S: ParserStore + 'static>(state: Arc<AppState<S>>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/billing/parsers", get(list_parsers))
        .route("/v1/billing/admin/parsers", post(create_parser))
        .route(
            "/v1/billing/admin/parsers/{id}",
            patch(update_parser).delete(delete_parser),
        )
        .with_state(state)
}

/// Compose healthcheck (design §5.2): `{"status":"ok"}`.
async fn healthz() -> Response {
    (
        StatusCode::OK,
        axum::Json(serde_json::json!({ "status": "ok" })),
    )
        .into_response()
}

/// Open registry endpoint (design §5.2: registry + cached health status, no
/// auth — owner decision: open access). Response: `{"parsers":[...]}` with
/// camelCase fields mirroring the mobile ParserEntry contract (§5.4).
async fn list_parsers<S: ParserStore>(State(state): State<Arc<AppState<S>>>) -> Response {
    match state.store.list_parsers().await {
        Ok(records) => {
            let parsers: Vec<ParserView> = records
                .iter()
                .map(|record| ParserView::from_record(record, status_of(&state, record)))
                .collect();
            (
                StatusCode::OK,
                axum::Json(serde_json::json!({ "parsers": parsers })),
            )
                .into_response()
        }
        Err(err) => {
            error!(error = %err, "registry read failed");
            ApiError {
                status: StatusCode::INTERNAL_SERVER_ERROR,
                code: "internal",
            }
            .into_response()
        }
    }
}

/// Admin create (design §5.2): guarded, returns 201 + `{"parser":{...}}`.
async fn create_parser<S: ParserStore>(
    State(state): State<Arc<AppState<S>>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if let Err(err) = require_admin(&state, &headers) {
        return err.into_response();
    }
    let input: NewParser = match parse_body(&body) {
        Ok(input) => input,
        Err(err) => return err.into_response(),
    };
    if !valid_new(&input) {
        return invalid_body();
    }
    match state.store.insert_parser(&input).await {
        Ok(record) => {
            let view = ParserView::from_record(&record, ParserStatus::Unknown);
            (
                StatusCode::CREATED,
                axum::Json(serde_json::json!({ "parser": view })),
            )
                .into_response()
        }
        Err(StoreError::Duplicate) => ApiError {
            status: StatusCode::CONFLICT,
            code: "conflict",
        }
        .into_response(),
        Err(err) => {
            error!(error = %err, "parser create failed");
            internal()
        }
    }
}

/// Admin update (design §5.2): guarded partial update.
async fn update_parser<S: ParserStore>(
    State(state): State<Arc<AppState<S>>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: String,
) -> Response {
    if let Err(err) = require_admin(&state, &headers) {
        return err.into_response();
    }
    let patch: ParserPatch = match parse_body(&body) {
        Ok(patch) => patch,
        Err(err) => return err.into_response(),
    };
    if !valid_patch(&patch) {
        return invalid_body();
    }
    match state.store.update_parser(&id, &patch).await {
        Ok(record) => {
            let view = ParserView::from_record(&record, status_of(&state, &record));
            (
                StatusCode::OK,
                axum::Json(serde_json::json!({ "parser": view })),
            )
                .into_response()
        }
        Err(StoreError::NotFound) => ApiError {
            status: StatusCode::NOT_FOUND,
            code: "not_found",
        }
        .into_response(),
        Err(err) => {
            error!(error = %err, "parser update failed");
            internal()
        }
    }
}

/// Admin delete (design §5.2): guarded; 204 on success, 404 when missing.
async fn delete_parser<S: ParserStore>(
    State(state): State<Arc<AppState<S>>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(err) = require_admin(&state, &headers) {
        return err.into_response();
    }
    match state.store.delete_parser(&id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(StoreError::NotFound) => ApiError {
            status: StatusCode::NOT_FOUND,
            code: "not_found",
        }
        .into_response(),
        Err(err) => {
            error!(error = %err, "parser delete failed");
            internal()
        }
    }
}

/// Cached health status for a record; disabled parsers report `unknown`
/// (the poller skips them, design §5.2). The cache is keyed by the record's
/// CURRENT target (CodeRabbit PR #86): after a PATCH changes
/// `internal_base_url`, the old target's cached status is unreachable.
fn status_of<S: ParserStore>(state: &AppState<S>, record: &ParserRecord) -> ParserStatus {
    if record.enabled {
        state.health.get(&record.id, &record.internal_base_url)
    } else {
        ParserStatus::Unknown
    }
}

/// Admin guard (design §5.2): `X-Billing-Admin-Key` header, constant-time
/// compare; reject while the configured key is unset (fail-closed).
fn require_admin<S: ParserStore>(state: &AppState<S>, headers: &HeaderMap) -> Result<(), ApiError> {
    if state.admin_key.is_none() {
        // Configured key missing: admin surface disabled until configured.
        warn!("admin request rejected: BILLING_ADMIN_KEY is not configured");
        return Err(ApiError {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "internal",
        });
    }
    let supplied = headers
        .get("x-billing-admin-key")
        .and_then(|value| value.to_str().ok());
    if !admin_key_matches(state.admin_key.as_deref(), supplied) {
        warn!("admin request rejected: bad or missing X-Billing-Admin-Key");
        return Err(ApiError {
            status: StatusCode::UNAUTHORIZED,
            code: "unauthorized",
        });
    }
    Ok(())
}

fn parse_body<T: serde::de::DeserializeOwned>(body: &str) -> Result<T, ApiError> {
    serde_json::from_str(body).map_err(|_| ApiError {
        status: StatusCode::BAD_REQUEST,
        code: "invalid_body",
    })
}

fn valid_new(input: &NewParser) -> bool {
    !input.id.trim().is_empty()
        && !input.name.trim().is_empty()
        && valid_base_url(&input.internal_base_url)
        && valid_base_url(&input.public_base_url)
}

fn valid_patch(patch: &ParserPatch) -> bool {
    patch
        .name
        .as_deref()
        .is_none_or(|name| !name.trim().is_empty())
        && patch
            .internal_base_url
            .as_deref()
            .is_none_or(valid_base_url)
        && patch.public_base_url.as_deref().is_none_or(valid_base_url)
}

/// Strict base-URL validation (CodeRabbit PR #86): the old prefix check
/// accepted malformed authorities (`http://[bad` passed and was persisted —
/// reqwest only fails later, at probe time). Parse the URL, require an
/// http/https scheme and a non-empty host.
fn valid_base_url(url: &str) -> bool {
    match url::Url::parse(url) {
        Ok(parsed) => {
            matches!(parsed.scheme(), "http" | "https")
                && parsed.host_str().is_some_and(|host| !host.is_empty())
        }
        Err(_) => false,
    }
}

fn invalid_body() -> Response {
    ApiError {
        status: StatusCode::BAD_REQUEST,
        code: "invalid_body",
    }
    .into_response()
}

fn internal() -> Response {
    ApiError {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "internal",
    }
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::parsers::{NewParser, ParserKind, SeedConfig, seed_records};
    use crate::store::memory::MemoryStore;
    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use tower::ServiceExt;

    const ADMIN_KEY: &str = "test-admin-key";

    fn test_state(admin_key: Option<&str>) -> Arc<AppState<MemoryStore>> {
        Arc::new(AppState {
            store: Arc::new(MemoryStore::new()),
            health: Arc::new(crate::domain::health::HealthCache::new()),
            admin_key: admin_key.map(str::to_string),
        })
    }

    fn app(admin_key: Option<&str>) -> Router {
        router(test_state(admin_key))
    }

    async fn seeded_app(admin_key: Option<&str>) -> Router {
        let state = test_state(admin_key);
        let seed = SeedConfig {
            ulov_public: Some("http://proxy.example/v1/parsers/ulov".to_string()),
            jackett_public: Some("http://proxy.example/v1/parsers/jackett".to_string()),
            ulov_internal: "http://ulov:9117".to_string(),
            jackett_internal: "http://jackett:9117".to_string(),
        };
        for record in seed_records(&seed) {
            state
                .store
                .insert_parser(&record)
                .await
                .expect("seed insert");
        }
        router(state)
    }

    async fn body_json(response: Response) -> serde_json::Value {
        let bytes = to_bytes(response.into_body(), 64 * 1024)
            .await
            .expect("read body");
        serde_json::from_slice(&bytes).expect("json body")
    }

    fn request(method: &str, uri: &str, key: Option<&str>, body: Option<&str>) -> Request<Body> {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(key) = key {
            builder = builder.header("x-billing-admin-key", key);
        }
        builder
            .body(Body::from(body.unwrap_or("").to_string()))
            .expect("build request")
    }

    #[tokio::test]
    async fn healthz_is_open_and_ok() {
        let response = app(None)
            .oneshot(request("GET", "/healthz", None, None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            body_json(response).await,
            serde_json::json!({ "status": "ok" })
        );
    }

    #[tokio::test]
    async fn list_parsers_is_open_and_camel_case() {
        let response = app(None)
            .oneshot(request("GET", "/v1/billing/parsers", None, None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            body_json(response).await,
            serde_json::json!({ "parsers": [] })
        );

        // Seeded registry: entries carry camelCase fields + unknown status.
        let response = seeded_app(None)
            .await
            .oneshot(request("GET", "/v1/billing/parsers", None, None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let value = body_json(response).await;
        let parsers = value["parsers"].as_array().unwrap();
        assert_eq!(parsers.len(), 2);
        // Registry is ordered by id → jackett first.
        assert_eq!(parsers[0]["id"], serde_json::json!("jackett"));
        let ulov = parsers
            .iter()
            .find(|entry| entry["id"] == serde_json::json!("ulov"))
            .expect("ulov entry");
        assert_eq!(ulov["kind"], serde_json::json!("ulov"));
        assert_eq!(
            ulov["publicBaseUrl"],
            serde_json::json!("http://proxy.example/v1/parsers/ulov")
        );
        // Greptile PR #86: the open endpoint never leaks internal addresses.
        assert!(ulov.get("internalBaseUrl").is_none());
        assert_eq!(ulov["enabled"], serde_json::json!(true));
        assert_eq!(ulov["status"], serde_json::json!("unknown"));
        assert!(ulov.get("api_key").is_none(), "registry never exposes keys");
    }

    #[tokio::test]
    async fn admin_guard_rejects_missing_wrong_and_unconfigured_keys() {
        let body = serde_json::json!({
            "id": "ulov", "kind": "ulov", "name": "Ulov",
            "internalBaseUrl": "http://ulov:9117",
            "publicBaseUrl": "http://proxy.example/ulov"
        })
        .to_string();
        // Key configured: missing/wrong header → 401.
        let response = app(Some(ADMIN_KEY))
            .oneshot(request(
                "POST",
                "/v1/billing/admin/parsers",
                None,
                Some(&body),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let response = app(Some(ADMIN_KEY))
            .oneshot(request(
                "POST",
                "/v1/billing/admin/parsers",
                Some("wrong"),
                Some(&body),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            body_json(response).await,
            serde_json::json!({ "error": "unauthorized" })
        );
        // Key unconfigured → 503, even with a supplied header (fail-closed).
        let response = app(None)
            .oneshot(request(
                "POST",
                "/v1/billing/admin/parsers",
                Some(ADMIN_KEY),
                Some(&body),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn admin_create_duplicate_and_invalid_body() {
        let body = serde_json::json!({
            "id": "ulov", "kind": "ulov", "name": "Ulov",
            "internalBaseUrl": "http://ulov:9117",
            "publicBaseUrl": "http://proxy.example/ulov"
        })
        .to_string();
        // ONE app (shared store) across requests so the duplicate is visible.
        let router = app(Some(ADMIN_KEY));
        let response = router
            .clone()
            .oneshot(request(
                "POST",
                "/v1/billing/admin/parsers",
                Some(ADMIN_KEY),
                Some(&body),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let created = body_json(response).await;
        assert_eq!(created["parser"]["id"], serde_json::json!("ulov"));

        // Duplicate id → 409 conflict.
        let response = router
            .clone()
            .oneshot(request(
                "POST",
                "/v1/billing/admin/parsers",
                Some(ADMIN_KEY),
                Some(&body),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(
            body_json(response).await,
            serde_json::json!({ "error": "conflict" })
        );

        // Malformed JSON → 400 invalid_body.
        let response = router
            .clone()
            .oneshot(request(
                "POST",
                "/v1/billing/admin/parsers",
                Some(ADMIN_KEY),
                Some("{not json"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            body_json(response).await,
            serde_json::json!({ "error": "invalid_body" })
        );

        // Bad kind (deserialization) and empty id (validation) → 400.
        let response = router
            .clone()
            .oneshot(request(
                "POST",
                "/v1/billing/admin/parsers",
                Some(ADMIN_KEY),
                Some(r#"{"id":"x","kind":"socks","name":"X","internalBaseUrl":"http://a","publicBaseUrl":"http://b"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let response = router
            .oneshot(request(
                "POST",
                "/v1/billing/admin/parsers",
                Some(ADMIN_KEY),
                Some(r#"{"id":" ","kind":"ulov","name":"X","internalBaseUrl":"http://a","publicBaseUrl":"http://b"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn admin_patch_and_delete() {
        let state = test_state(Some(ADMIN_KEY));
        state
            .store
            .insert_parser(&NewParser {
                id: "jackett".to_string(),
                kind: ParserKind::Jackett,
                name: "Jackett".to_string(),
                internal_base_url: "http://jackett:9117".to_string(),
                public_base_url: "http://proxy.example/jackett".to_string(),
                enabled: true,
            })
            .await
            .expect("insert");
        let router = router(state);

        // PATCH name + enabled.
        let patch = serde_json::json!({ "name": "Jackett main", "enabled": false }).to_string();
        let response = router
            .clone()
            .oneshot(request(
                "PATCH",
                "/v1/billing/admin/parsers/jackett",
                Some(ADMIN_KEY),
                Some(&patch),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let patched = body_json(response).await;
        assert_eq!(patched["parser"]["name"], serde_json::json!("Jackett main"));
        assert_eq!(patched["parser"]["enabled"], serde_json::json!(false));

        // PATCH unknown id → 404.
        let response = router
            .clone()
            .oneshot(request(
                "PATCH",
                "/v1/billing/admin/parsers/nope",
                Some(ADMIN_KEY),
                Some(&patch),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);

        // DELETE existing → 204; unknown → 404; no key → 401.
        let response = router
            .clone()
            .oneshot(request(
                "DELETE",
                "/v1/billing/admin/parsers/jackett",
                Some(ADMIN_KEY),
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        let response = router
            .clone()
            .oneshot(request(
                "DELETE",
                "/v1/billing/admin/parsers/jackett",
                Some(ADMIN_KEY),
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let response = router
            .oneshot(request(
                "DELETE",
                "/v1/billing/admin/parsers/jackett",
                None,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    /// CodeRabbit PR #86: malformed base URLs (`http://[bad` — invalid
    /// authority) must be rejected with 400 invalid_body on BOTH POST and
    /// PATCH, not persisted (the old prefix check accepted them).
    #[tokio::test]
    async fn admin_rejects_malformed_base_urls() {
        let app_router = app(Some(ADMIN_KEY));
        let bad_post = serde_json::json!({
            "id": "x", "kind": "ulov", "name": "X",
            "internalBaseUrl": "http://[bad",
            "publicBaseUrl": "http://proxy.example/x"
        })
        .to_string();
        let response = app_router
            .clone()
            .oneshot(request(
                "POST",
                "/v1/billing/admin/parsers",
                Some(ADMIN_KEY),
                Some(&bad_post),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            body_json(response).await,
            serde_json::json!({ "error": "invalid_body" })
        );
        // Nothing persisted (same app/store as the rejected POST).
        let response = app_router
            .clone()
            .oneshot(request("GET", "/v1/billing/parsers", None, None))
            .await
            .unwrap();
        assert_eq!(
            body_json(response).await,
            serde_json::json!({ "parsers": [] })
        );

        // Same for PATCH on an existing record.
        let state = test_state(Some(ADMIN_KEY));
        state
            .store
            .insert_parser(&NewParser {
                id: "jackett".to_string(),
                kind: ParserKind::Jackett,
                name: "Jackett".to_string(),
                internal_base_url: "http://jackett:9117".to_string(),
                public_base_url: "http://proxy.example/jackett".to_string(),
                enabled: true,
            })
            .await
            .expect("insert");
        let store = Arc::clone(&state.store);
        let patch_router = router(state);
        let bad_patch = serde_json::json!({ "publicBaseUrl": "http://[bad" }).to_string();
        let response = patch_router
            .oneshot(request(
                "PATCH",
                "/v1/billing/admin/parsers/jackett",
                Some(ADMIN_KEY),
                Some(&bad_patch),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let stored = store.get_parser("jackett").await.expect("get");
        assert_eq!(stored.public_base_url, "http://proxy.example/jackett");
    }
}
