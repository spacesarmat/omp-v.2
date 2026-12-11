//! FFI error type.
//!
//! Variants mirror `omp_engine::models::EngineErrorCode` (contract:
//! `contracts/torrent-engine/schemas/torrent-engine.schema.json`,
//! `error.code` oneOf `not_found|invalid_input|io_error|network_error|
//! engine_stopped|unknown`). The `code()` mapping keeps the FFI surface
//! semantically identical to the contract instead of re-inventing codes.
//!
//! `#[derive(uniffi::Error)]` generates only the FFI traits (verified against
//! the uniffi_macros 0.33.0 source: `expand_error` emits `LowerError`/
//! `ConvertError`/lift, not `std::error::Error`), so `Display` and
//! `std::error::Error` are implemented manually.

/// Error thrown across the FFI boundary.
///
/// This is a *rich* error in UniFFI terms (variants carry a `String`): the
/// message survives the FFI boundary intact. `#[uniffi(error)]` variant
/// attributes do NOT exist in 0.33.0 (only `#[uniffi(name = "...")]`, verified
/// against uniffi_macros-0.33.0 `VariantAttr`); flat errors (which would
/// reduce to `to_string()` only) are opt-in via `#[uniffi(flat_error)]`.
#[derive(uniffi::Error, Debug, Clone, PartialEq, Eq)]
pub enum FfiError {
    /// A requested entity (e.g. torrent by info-hash) does not exist.
    NotFound(String),
    /// The input failed validation (contract `Validate` or FFI-bound rules).
    InvalidInput(String),
    /// Local I/O failure (filesystem, persistence).
    IoError(String),
    /// Network failure (trackers, DHT, peers).
    NetworkError(String),
    /// The operation requires a running engine, but the engine is stopped.
    EngineStopped(String),
    /// Anything not covered by the variants above.
    Unknown(String),
}

impl FfiError {
    /// Contract error code for this variant (1:1 with `EngineErrorCode`).
    pub fn code(&self) -> omp_engine::models::EngineErrorCode {
        match self {
            Self::NotFound(_) => omp_engine::models::EngineErrorCode::NotFound,
            Self::InvalidInput(_) => omp_engine::models::EngineErrorCode::InvalidInput,
            Self::IoError(_) => omp_engine::models::EngineErrorCode::IoError,
            Self::NetworkError(_) => omp_engine::models::EngineErrorCode::NetworkError,
            Self::EngineStopped(_) => omp_engine::models::EngineErrorCode::EngineStopped,
            Self::Unknown(_) => omp_engine::models::EngineErrorCode::Unknown,
        }
    }
}

impl std::fmt::Display for FfiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound(m) => write!(f, "not found: {m}"),
            Self::InvalidInput(m) => write!(f, "invalid input: {m}"),
            Self::IoError(m) => write!(f, "io error: {m}"),
            Self::NetworkError(m) => write!(f, "network error: {m}"),
            Self::EngineStopped(m) => write!(f, "engine stopped: {m}"),
            Self::Unknown(m) => write!(f, "unknown error: {m}"),
        }
    }
}

impl std::error::Error for FfiError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variant_maps_to_contract_code() {
        assert_eq!(
            FfiError::NotFound("x".into()).code(),
            omp_engine::models::EngineErrorCode::NotFound
        );
        assert_eq!(
            FfiError::InvalidInput("x".into()).code(),
            omp_engine::models::EngineErrorCode::InvalidInput
        );
        assert_eq!(
            FfiError::IoError("x".into()).code(),
            omp_engine::models::EngineErrorCode::IoError
        );
        assert_eq!(
            FfiError::NetworkError("x".into()).code(),
            omp_engine::models::EngineErrorCode::NetworkError
        );
        assert_eq!(
            FfiError::EngineStopped("x".into()).code(),
            omp_engine::models::EngineErrorCode::EngineStopped
        );
        assert_eq!(
            FfiError::Unknown("x".into()).code(),
            omp_engine::models::EngineErrorCode::Unknown
        );
    }

    #[test]
    fn display_is_human_readable() {
        let e = FfiError::InvalidInput("bad infoHash".into());
        assert_eq!(e.to_string(), "invalid input: bad infoHash");
    }
}
