//! pgrust/Postgres-wire store + embedded-migrations runner.
//!
//! Driver choice (tokio-postgres, not sqlx) is justified in Cargo.toml;
//! wire compatibility with pgrust v0.4-beta is verified by the
//! `OMP_BILLING_TEST_DATABASE_URL`-gated test at the bottom of this file.
//!
//! Migration runner mirrors `backend/internal/db/migrate.go`: runner-owned
//! bookkeeping table, session advisory lock serializing concurrent runners,
//! ONE transaction per file (bookkeeping row + file commit together).
//! Bookkeeping table is `billing_schema_migrations` — prefixed `billing_` so
//! it does NOT collide with the Go backend's `schema_migrations` in the
//! shared pgrust instance (ADR-037 decision 1: billing migrations are
//! separate for the service).

use tokio_postgres::{Client, NoTls, Row};

use crate::domain::parsers::{NewParser, ParserKind, ParserPatch, ParserRecord};
use crate::store::{ParserStore, StoreError};

/// Runner-owned bookkeeping table (see module doc).
const BOOKKEEPING_DDL: &str = "CREATE TABLE IF NOT EXISTS billing_schema_migrations (\
     name text PRIMARY KEY,\
     applied_at timestamptz NOT NULL DEFAULT now())";

/// Advisory-lock key serializing migration runners. Any fixed int64 works;
/// it must be unique among this project's lock users — the Go backend uses
/// 72657833 (backend/internal/db/migrate.go), billing uses a different one.
const MIGRATE_LOCK_KEY: i64 = 83417265;

/// Embedded migrations (include_str! — zero extra dependencies; same
/// "embedded in the binary" pattern as backend/migrations/embed.go).
/// Order = application order. pgrust v0.4-beta shapes: plain DDL only, no
/// DELETE ... USING / UPDATE ... FROM (ADR-034).
const MIGRATIONS: &[(&str, &str)] = &[
    (
        "0001_billing_schema.sql",
        include_str!("../../migrations/0001_billing_schema.sql"),
    ),
    (
        "0002_billing_parsers.sql",
        include_str!("../../migrations/0002_billing_parsers.sql"),
    ),
];

/// Column list shared by read queries; timestamps are read as Unix epoch
/// milliseconds (bigint) so no time-crate type mapping is needed.
/// `EXTRACT(EPOCH FROM ...)` returns SECONDS — multiply by 1000 before the
/// cast so created_ms/updated_ms honor the millisecond contract of the domain
/// (Greptile/CodeRabbit PR #86; memory store and mobile fixtures are ms).
const PARSER_COLUMNS: &str = "id, kind, name, internal_base_url, public_base_url, enabled, \
     (extract(epoch from created_at) * 1000)::bigint AS created_ms, \
     (extract(epoch from updated_at) * 1000)::bigint AS updated_ms";

fn backend(err: tokio_postgres::Error) -> StoreError {
    StoreError::Backend(err.to_string())
}

fn is_unique_violation(err: &tokio_postgres::Error) -> bool {
    // SQLSTATE 23505 = unique_violation.
    err.code() == Some(&tokio_postgres::error::SqlState::UNIQUE_VIOLATION)
}

fn row_to_record(row: &Row) -> Result<ParserRecord, StoreError> {
    let kind_raw: String = row.try_get("kind").map_err(backend)?;
    let kind = match kind_raw.as_str() {
        "ulov" => ParserKind::Ulov,
        "jackett" => ParserKind::Jackett,
        other => {
            return Err(StoreError::Backend(format!(
                "unexpected parser kind in registry: {other}"
            )));
        }
    };
    Ok(ParserRecord {
        id: row.try_get("id").map_err(backend)?,
        kind,
        name: row.try_get("name").map_err(backend)?,
        internal_base_url: row.try_get("internal_base_url").map_err(backend)?,
        public_base_url: row.try_get("public_base_url").map_err(backend)?,
        enabled: row.try_get("enabled").map_err(backend)?,
        created_at: row.try_get("created_ms").map_err(backend)?,
        updated_at: row.try_get("updated_ms").map_err(backend)?,
    })
}

pub struct PostgresStore {
    client: Client,
}

impl PostgresStore {
    /// Connect to pgrust. NoTls: the database is internal-network only and
    /// plaintext by design (ADR-032/ADR-034; the DB is never published).
    /// Spawns the connection driver task (tokio-postgres requirement).
    ///
    /// FAILOVER POLICY (Greptile/CodeRabbit PR #86): when the driver task
    /// ends — the connection is closed, for any reason — the process exits
    /// with code 1 instead of keeping a dead `Client` (tokio-postgres fails
    /// every subsequent query on a closed client, and /healthz would keep
    /// reporting 200 while all registry IO fails). Compose's
    /// `restart: unless-stopped` then restarts billing and it reconnects
    /// cleanly. Chosen over in-process reconnect: one connection, no retry
    /// machinery, and the failure is visible to the supervisor + healthcheck.
    pub async fn connect(database_url: &str) -> Result<Self, StoreError> {
        let (client, connection) = tokio_postgres::connect(database_url, NoTls)
            .await
            .map_err(|err| StoreError::Backend(format!("connect: {err}")))?;
        tokio::spawn(async move {
            if let Err(err) = connection.await {
                // Never log the URL (it carries the password).
                tracing::error!(error = %err, "postgres connection driver finished");
            }
            // Graceful completion of the driver task ALSO means the session
            // is gone: fail fast so the supervisor restarts the service.
            tracing::error!("postgres connection closed; exiting for supervisor restart");
            std::process::exit(1);
        });
        Ok(Self { client })
    }

    /// Mutable client handle for the migration runner (`build_transaction`
    /// needs `&mut Client`; tokio_postgres::Client is intentionally not
    /// Clone). Boot-time use only.
    pub fn client_mut(&mut self) -> &mut Client {
        &mut self.client
    }
}

/// Apply every embedded migration not yet recorded in
/// `billing_schema_migrations`, in order. Concurrency: session advisory lock
/// (released when this connection dies). Atomicity: each file's bookkeeping
/// INSERT and the file itself commit in ONE transaction; a failing file
/// rolls back and is NOT recorded (fix-forward on the next run). Re-running
/// against a fully migrated database is a no-op.
pub async fn migrate(client: &mut Client) -> Result<(), StoreError> {
    let result = migrate_inner(client).await;
    // Best-effort unlock; a session lock dies with the connection anyway.
    let unlock = format!("SELECT pg_advisory_unlock({MIGRATE_LOCK_KEY})");
    let _ = client.simple_query(&unlock).await;
    result
}

async fn migrate_inner(client: &mut Client) -> Result<(), StoreError> {
    client
        .simple_query(BOOKKEEPING_DDL)
        .await
        .map_err(|err| backend_with("create billing_schema_migrations", err))?;

    // Session advisory lock on THIS connection for the whole run: with a
    // single client there is a single backend, so lock, bookkeeping and file
    // DDL all run on the same session (mirrors the Go runner).
    let lock = format!("SELECT pg_advisory_lock({MIGRATE_LOCK_KEY})");
    client
        .simple_query(&lock)
        .await
        .map_err(|err| backend_with("acquire migration lock", err))?;

    for &(name, sql) in MIGRATIONS {
        let recorded: i64 = client
            .query_one(
                "SELECT count(*) FROM billing_schema_migrations WHERE name = $1",
                &[&name],
            )
            .await
            .map(|row| row.get(0))
            .map_err(|err| backend_with(&format!("check {name}"), err))?;
        if recorded > 0 {
            continue;
        }
        let tx = client
            .build_transaction()
            .start()
            .await
            .map_err(|err| backend_with(&format!("begin {name}"), err))?;
        if let Err(err) = tx
            .execute(
                "INSERT INTO billing_schema_migrations (name) VALUES ($1)",
                &[&name],
            )
            .await
        {
            let _ = tx.rollback().await;
            return Err(backend_with(&format!("record {name}"), err));
        }
        if let Err(err) = tx.simple_query(sql).await {
            let _ = tx.rollback().await;
            return Err(backend_with(&format!("apply {name}"), err));
        }
        if let Err(err) = tx.commit().await {
            // commit consumes the transaction; nothing left to roll back.
            return Err(backend_with(&format!("commit {name}"), err));
        }
        tracing::info!(migration = name, "billing migration applied");
    }
    Ok(())
}

fn backend_with(context: &str, err: tokio_postgres::Error) -> StoreError {
    StoreError::Backend(format!("{context}: {err}"))
}

impl ParserStore for PostgresStore {
    async fn list_parsers(&self) -> Result<Vec<ParserRecord>, StoreError> {
        let sql = format!("SELECT {PARSER_COLUMNS} FROM billing_parsers ORDER BY id");
        let rows = self.client.query(&sql, &[]).await.map_err(backend)?;
        rows.iter().map(row_to_record).collect()
    }

    async fn get_parser(&self, id: &str) -> Result<ParserRecord, StoreError> {
        let sql = format!("SELECT {PARSER_COLUMNS} FROM billing_parsers WHERE id = $1");
        // Params are `&(dyn ToSql + Sync)`; a borrowed &str binds through the
        // blanket `ToSql for &T` impl (double reference), since `str: ToSql`
        // is NOT implemented by postgres-types.
        let row = self
            .client
            .query_opt(&sql, &[&id])
            .await
            .map_err(backend)?
            .ok_or(StoreError::NotFound)?;
        row_to_record(&row)
    }

    async fn count_parsers(&self) -> Result<i64, StoreError> {
        let row = self
            .client
            .query_one("SELECT count(*) FROM billing_parsers", &[])
            .await
            .map_err(backend)?;
        row.try_get(0).map_err(backend)
    }

    async fn insert_parser(&self, input: &NewParser) -> Result<ParserRecord, StoreError> {
        let sql = format!(
            "INSERT INTO billing_parsers (id, kind, name, internal_base_url, public_base_url, enabled) \
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING {PARSER_COLUMNS}"
        );
        let row = self
            .client
            .query_one(
                &sql,
                &[
                    &input.id,
                    &input.kind.as_str(),
                    &input.name,
                    &input.internal_base_url,
                    &input.public_base_url,
                    &input.enabled,
                ],
            )
            .await
            .map_err(|err| {
                if is_unique_violation(&err) {
                    StoreError::Duplicate
                } else {
                    backend(err)
                }
            })?;
        row_to_record(&row)
    }

    async fn update_parser(
        &self,
        id: &str,
        patch: &ParserPatch,
    ) -> Result<ParserRecord, StoreError> {
        // Dynamic SET over provided fields only; plain UPDATE ... SET col = $n
        // WHERE id = $n (no USING/FROM shapes — pgrust v0.4-beta, ADR-034).
        let mut sets: Vec<String> = Vec::new();
        let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = Vec::new();
        if let Some(name) = &patch.name {
            params.push(name);
            sets.push(format!("name = ${}", params.len()));
        }
        if let Some(url) = &patch.internal_base_url {
            params.push(url);
            sets.push(format!("internal_base_url = ${}", params.len()));
        }
        if let Some(url) = &patch.public_base_url {
            params.push(url);
            sets.push(format!("public_base_url = ${}", params.len()));
        }
        if patch.enabled.is_some() {
            // &Option<bool> binds through postgres-types' Option<T: ToSql>
            // impl; borrowing from `patch` keeps the reference alive for the
            // whole query.
            params.push(&patch.enabled);
            sets.push(format!("enabled = ${}", params.len()));
        }
        if sets.is_empty() {
            // Empty patch: no-op write, but still verify existence.
            return self.get_parser(id).await;
        }
        sets.push("updated_at = now()".to_string());
        params.push(&id);
        let sql = format!(
            "UPDATE billing_parsers SET {} WHERE id = ${} RETURNING {PARSER_COLUMNS}",
            sets.join(", "),
            params.len()
        );
        let row = self
            .client
            .query_opt(&sql, &params)
            .await
            .map_err(backend)?
            .ok_or(StoreError::NotFound)?;
        row_to_record(&row)
    }

    async fn delete_parser(&self, id: &str) -> Result<(), StoreError> {
        let result = self
            .client
            .execute("DELETE FROM billing_parsers WHERE id = $1", &[&id])
            .await
            .map_err(backend)?;
        if result == 0 {
            Err(StoreError::NotFound)
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Live pgrust/Postgres-wire verification — gated by
    /// `OMP_BILLING_TEST_DATABASE_URL`; when unset the test passes trivially,
    /// so CI (`cargo test`) never needs a DB (design §5.5). Local run:
    ///   docker run -d --name pgrust-billing-test -e POSTGRES_PASSWORD=<test-pass> \
    ///     -p 127.0.0.1:55432:5432 malisper/pgrust:v0.4-beta
    ///   (wait for ready) then set OMP_BILLING_TEST_DATABASE_URL to the
    ///   postgres wire URL for that container (user:<pass>@127.0.0.1:55432/postgres)
    ///   cargo test -p omp-billing live_postgres
    #[tokio::test]
    async fn live_postgres_wire_and_migrations() {
        let Ok(url) = std::env::var("OMP_BILLING_TEST_DATABASE_URL") else {
            eprintln!("skip: OMP_BILLING_TEST_DATABASE_URL not set");
            return;
        };
        let mut store = PostgresStore::connect(&url)
            .await
            .expect("connect to pgrust (wire compatibility)");
        migrate(store.client_mut())
            .await
            .expect("embedded migrations apply");
        // Idempotent re-run (bookkeeping records prevent re-application).
        migrate(store.client_mut())
            .await
            .expect("embedded migrations re-run is a no-op");

        // CRUD round-trip through the wire store.
        let ids = ["live-ulov", "live-jackett"];
        for id in ids {
            let _ = store.delete_parser(id).await; // clean previous run
        }
        let before_ms = crate::domain::parsers::now_ms();
        let created = store
            .insert_parser(&NewParser {
                id: ids[0].to_string(),
                kind: ParserKind::Ulov,
                name: "Live Ulov".to_string(),
                internal_base_url: "http://ulov:9117".to_string(),
                public_base_url: "http://proxy.example/ulov".to_string(),
                enabled: true,
            })
            .await
            .expect("insert via pgrust");
        assert_eq!(created.id, ids[0]);
        // Millisecond contract (Greptile/CodeRabbit PR #86): compare against
        // the current wall clock, not just "positive" — a seconds-based read
        // would land near 1970 and fail this window (60 s slack covers
        // clock skew between app host and DB).
        assert!(
            created.created_at >= before_ms - 60_000 && created.created_at <= before_ms + 60_000,
            "created_at {} is not a current epoch-ms timestamp (before={before_ms})",
            created.created_at
        );
        assert!(
            created.updated_at >= before_ms - 60_000 && created.updated_at <= before_ms + 60_000,
            "updated_at {} is not a current epoch-ms timestamp (before={before_ms})",
            created.updated_at
        );

        assert!(matches!(
            store
                .insert_parser(&NewParser {
                    id: ids[0].to_string(),
                    kind: ParserKind::Jackett,
                    name: "dup".to_string(),
                    internal_base_url: "http://x:1".to_string(),
                    public_base_url: "http://y:1".to_string(),
                    enabled: true,
                })
                .await,
            Err(StoreError::Duplicate)
        ));

        let patched = store
            .update_parser(
                ids[0],
                &ParserPatch {
                    enabled: Some(false),
                    ..ParserPatch::default()
                },
            )
            .await
            .expect("patch via pgrust");
        assert!(!patched.enabled);

        store
            .delete_parser(ids[0])
            .await
            .expect("delete via pgrust");
        assert!(matches!(
            store.delete_parser(ids[0]).await,
            Err(StoreError::NotFound)
        ));
        // Leave the registry clean for seed-logic expectations on re-runs.
    }
}
