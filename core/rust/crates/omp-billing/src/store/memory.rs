//! In-memory `ParserStore` fake — tests only (design §5.5: contract tests of
//! registry handlers run against this fake; NO real DB in tests). Thread-safe
//! via a Mutex; rows are ordered by id like the Postgres store.

use std::sync::Mutex;

use crate::domain::parsers::{NewParser, ParserPatch, ParserRecord, now_ms};
use crate::store::{ParserStore, StoreError};

pub struct MemoryStore {
    rows: Mutex<Vec<ParserRecord>>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self {
            rows: Mutex::new(Vec::new()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<ParserRecord>> {
        match self.rows.lock() {
            Ok(guard) => guard,
            Err(err) => {
                // A panic while holding the lock must not wedge the fake.
                tracing::warn!(error = %err, "memory store lock poisoned; recovering");
                self.rows.lock().unwrap_or_else(|e| e.into_inner())
            }
        }
    }
}

impl Default for MemoryStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ParserStore for MemoryStore {
    async fn list_parsers(&self) -> Result<Vec<ParserRecord>, StoreError> {
        let mut rows = self.lock();
        rows.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(rows.clone())
    }

    async fn get_parser(&self, id: &str) -> Result<ParserRecord, StoreError> {
        let rows = self.lock();
        rows.iter()
            .find(|row| row.id == id)
            .cloned()
            .ok_or(StoreError::NotFound)
    }

    async fn count_parsers(&self) -> Result<i64, StoreError> {
        Ok(self.lock().len() as i64)
    }

    async fn insert_parser(&self, input: &NewParser) -> Result<ParserRecord, StoreError> {
        let mut rows = self.lock();
        if rows.iter().any(|row| row.id == input.id) {
            return Err(StoreError::Duplicate);
        }
        let at = now_ms();
        let record = ParserRecord {
            id: input.id.clone(),
            kind: input.kind,
            name: input.name.clone(),
            internal_base_url: input.internal_base_url.clone(),
            public_base_url: input.public_base_url.clone(),
            enabled: input.enabled,
            created_at: at,
            updated_at: at,
        };
        rows.push(record.clone());
        Ok(record)
    }

    async fn update_parser(
        &self,
        id: &str,
        patch: &ParserPatch,
    ) -> Result<ParserRecord, StoreError> {
        let mut rows = self.lock();
        let row = rows
            .iter_mut()
            .find(|row| row.id == id)
            .ok_or(StoreError::NotFound)?;
        if let Some(name) = &patch.name {
            row.name = name.clone();
        }
        if let Some(url) = &patch.internal_base_url {
            row.internal_base_url = url.clone();
        }
        if let Some(url) = &patch.public_base_url {
            row.public_base_url = url.clone();
        }
        if let Some(enabled) = patch.enabled {
            row.enabled = enabled;
        }
        row.updated_at = now_ms();
        Ok(row.clone())
    }

    async fn delete_parser(&self, id: &str) -> Result<(), StoreError> {
        let mut rows = self.lock();
        let before = rows.len();
        rows.retain(|row| row.id != id);
        if rows.len() == before {
            Err(StoreError::NotFound)
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::parsers::ParserKind;

    fn input(id: &str) -> NewParser {
        NewParser {
            id: id.to_string(),
            kind: ParserKind::Ulov,
            name: format!("Parser {id}"),
            internal_base_url: format!("http://{id}:9117"),
            public_base_url: format!("http://proxy.example/{id}"),
            enabled: true,
        }
    }

    #[tokio::test]
    async fn crud_roundtrip() {
        let store = MemoryStore::new();
        assert_eq!(store.count_parsers().await.unwrap(), 0);

        let created = store.insert_parser(&input("ulov")).await.unwrap();
        assert_eq!(created.id, "ulov");
        assert_eq!(store.count_parsers().await.unwrap(), 1);

        // Duplicate id rejected.
        assert!(matches!(
            store.insert_parser(&input("ulov")).await,
            Err(StoreError::Duplicate)
        ));

        // Get + list (ordered by id).
        store.insert_parser(&input("jackett")).await.unwrap();
        let listed = store.list_parsers().await.unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, "jackett");
        assert_eq!(listed[1].id, "ulov");

        // Patch.
        let patched = store
            .update_parser(
                "ulov",
                &ParserPatch {
                    enabled: Some(false),
                    name: Some("Ulov main".to_string()),
                    ..ParserPatch::default()
                },
            )
            .await
            .unwrap();
        assert!(!patched.enabled);
        assert_eq!(patched.name, "Ulov main");
        assert!(patched.updated_at >= patched.created_at);

        // Delete + missing-id errors.
        store.delete_parser("ulov").await.unwrap();
        assert!(matches!(
            store.delete_parser("ulov").await,
            Err(StoreError::NotFound)
        ));
        assert!(matches!(
            store.get_parser("ulov").await,
            Err(StoreError::NotFound)
        ));
        assert!(matches!(
            store.update_parser("nope", &ParserPatch::default()).await,
            Err(StoreError::NotFound)
        ));
    }
}
