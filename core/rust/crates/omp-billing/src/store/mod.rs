//! Persistence layer (design 2026-12-26 §5.2): the `ParserStore` trait, the
//! in-memory fake for tests (`store::memory`) and the pgrust/Postgres-wire
//! store with embedded migrations (`store::postgres`).

#[cfg(test)]
pub mod memory;
pub mod postgres;

use crate::domain::parsers::{NewParser, ParserPatch, ParserRecord};

/// Storage-level failure, domain-agnostic. `Backend` carries the driver
/// message — never secrets (design §5.2: secrets are not logged).
#[derive(Debug)]
pub enum StoreError {
    /// No row with the given id.
    NotFound,
    /// Id already exists (create).
    Duplicate,
    /// Backend failure.
    Backend(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::NotFound => f.write_str("not found"),
            StoreError::Duplicate => f.write_str("duplicate id"),
            StoreError::Backend(msg) => write!(f, "store backend: {msg}"),
        }
    }
}

impl std::error::Error for StoreError {}

/// Registry persistence. Native async fns in traits (edition 2024); handlers
/// are generic over `S: ParserStore`, so no dyn/async-trait needed.
pub trait ParserStore: Send + Sync {
    /// All registry rows, ordered by id.
    fn list_parsers(
        &self,
    ) -> impl std::future::Future<Output = Result<Vec<ParserRecord>, StoreError>> + Send;

    /// One row by id; `NotFound` when missing.
    fn get_parser(
        &self,
        id: &str,
    ) -> impl std::future::Future<Output = Result<ParserRecord, StoreError>> + Send;

    /// Registry size (used by the first-boot seed, design §5.2 Q3).
    fn count_parsers(&self) -> impl std::future::Future<Output = Result<i64, StoreError>> + Send;

    /// Insert a new row; `Duplicate` when the id exists.
    fn insert_parser(
        &self,
        input: &NewParser,
    ) -> impl std::future::Future<Output = Result<ParserRecord, StoreError>> + Send;

    /// Apply a partial update (refreshes `updated_at`); `NotFound` when the
    /// id is missing.
    fn update_parser(
        &self,
        id: &str,
        patch: &ParserPatch,
    ) -> impl std::future::Future<Output = Result<ParserRecord, StoreError>> + Send;

    /// Delete a row; `NotFound` when the id is missing.
    fn delete_parser(
        &self,
        id: &str,
    ) -> impl std::future::Future<Output = Result<(), StoreError>> + Send;
}
