//! HTTP layer (design 2026-12-26 §5.2): axum router, shared state and the
//! error-response helper. Routes:
//! - `GET /healthz` → `{"status":"ok"}` (compose healthcheck, ADR-010);
//! - `GET /v1/billing/parsers` → open registry + cached health status (no
//!   auth — owner decision: open access);
//! - admin `POST/PATCH/DELETE /v1/billing/admin/parsers[/{id}]` guarded by
//!   the `X-Billing-Admin-Key` header (constant-time compare; rejected while
//!   the key is unset). Admin routes are NOT proxied by nginx (design §5.1).

use std::sync::Arc;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

use crate::domain::health::HealthCache;
use crate::store::ParserStore;

mod routes;
pub use routes::router;

/// Shared application state. Generic over the store so tests can run against
/// the in-memory fake while production runs against pgrust.
pub struct AppState<S: ParserStore> {
    pub store: Arc<S>,
    pub health: Arc<HealthCache>,
    /// Configured admin key; `None` = admin endpoints reject (design §5.2).
    /// NEVER logged.
    pub admin_key: Option<String>,
}

/// Error responses follow the backend format `{"error":"<code>"}`
/// (billing spec §5.4 precedent: invalid_body / unauthorized / internal).
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = serde_json::json!({ "error": self.code });
        (self.status, axum::Json(body)).into_response()
    }
}
