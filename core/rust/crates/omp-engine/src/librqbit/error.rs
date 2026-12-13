//! Adapter-internal error type (plan Phase 5, task 2).
//!
//! [`EngineFailure`] carries the contract's [`EngineErrorCode`] plus a
//! human-readable message. It is internal to the librqbit adapter: the
//! mapping from [`EngineFailure`] to the FFI-layer `FfiError` is performed
//! on the omp-ffi side (plan task 7), so the dependency direction
//! omp-ffi -> omp-engine is not broken.

use crate::models::EngineErrorCode;

/// Adapter-internal error: a contract [`EngineErrorCode`] plus a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineFailure {
    pub code: EngineErrorCode,
    pub message: String,
}

impl EngineFailure {
    /// Contract code `not_found`.
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            code: EngineErrorCode::NotFound,
            message: msg.into(),
        }
    }

    /// Contract code `invalid_input`.
    pub fn invalid_input(msg: impl Into<String>) -> Self {
        Self {
            code: EngineErrorCode::InvalidInput,
            message: msg.into(),
        }
    }

    /// Contract code `io_error`.
    pub fn io(msg: impl Into<String>) -> Self {
        Self {
            code: EngineErrorCode::IoError,
            message: msg.into(),
        }
    }

    /// Contract code `network_error`.
    pub fn network(msg: impl Into<String>) -> Self {
        Self {
            code: EngineErrorCode::NetworkError,
            message: msg.into(),
        }
    }

    /// Contract code `engine_stopped`.
    pub fn engine_stopped(msg: impl Into<String>) -> Self {
        Self {
            code: EngineErrorCode::EngineStopped,
            message: msg.into(),
        }
    }

    /// Contract code `unknown`.
    pub fn unknown(msg: impl Into<String>) -> Self {
        Self {
            code: EngineErrorCode::Unknown,
            message: msg.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::librqbit::error::EngineFailure;
    use crate::models::EngineErrorCode;

    #[test]
    fn not_found_helper_sets_not_found_code_and_passes_message_through() {
        let failure = EngineFailure::not_found("torrent 42 not found");
        assert_eq!(failure.code, EngineErrorCode::NotFound);
        assert_eq!(failure.message, "torrent 42 not found");
    }

    #[test]
    fn invalid_input_helper_sets_invalid_input_code_and_passes_message_through() {
        let failure = EngineFailure::invalid_input("uri is not a magnet or torrent file");
        assert_eq!(failure.code, EngineErrorCode::InvalidInput);
        assert_eq!(failure.message, "uri is not a magnet or torrent file");
    }

    #[test]
    fn io_helper_sets_io_error_code_and_passes_message_through() {
        let failure = EngineFailure::io("failed to read output folder");
        assert_eq!(failure.code, EngineErrorCode::IoError);
        assert_eq!(failure.message, "failed to read output folder");
    }

    #[test]
    fn network_helper_sets_network_error_code_and_passes_message_through() {
        let failure = EngineFailure::network("tracker unreachable");
        assert_eq!(failure.code, EngineErrorCode::NetworkError);
        assert_eq!(failure.message, "tracker unreachable");
    }

    #[test]
    fn engine_stopped_helper_sets_engine_stopped_code_and_passes_message_through() {
        let failure = EngineFailure::engine_stopped("session is shutting down");
        assert_eq!(failure.code, EngineErrorCode::EngineStopped);
        assert_eq!(failure.message, "session is shutting down");
    }

    #[test]
    fn unknown_helper_sets_unknown_code_and_passes_message_through() {
        let failure = EngineFailure::unknown("something went wrong");
        assert_eq!(failure.code, EngineErrorCode::Unknown);
        assert_eq!(failure.message, "something went wrong");
    }

    #[test]
    fn helpers_accept_owned_strings_via_into() {
        let failure = EngineFailure::not_found(String::from("owned message"));
        assert_eq!(failure.code, EngineErrorCode::NotFound);
        assert_eq!(failure.message, "owned message");
    }
}
