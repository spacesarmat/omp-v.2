//! `LibrqbitEngine`: the engine lifecycle (plan Phase 5, task 5).
//!
//! The engine owns a multi-thread tokio runtime (spike pattern) and drives
//! every librqbit future through `block_on` - the FFI surface stays
//! synchronous (ADR-025 decision 6 / ADR-026 decision 2). The lifecycle
//! rules mirror `StubEngine` (pinned by the tests below; parity with
//! `crates/omp-ffi/tests/stub_engine.rs`):
//!
//! - `new`: no session; state `Stopped`;
//! - `initialize`: empty `data_dir`/`downloads_dir` -> `InvalidInput`;
//!   `create_dir_all` error -> `IoError`; config saved; state
//!   `Initializing`. NO session is created here - D-1 deviation: the design
//!   (line 108) puts the `Session` in `initialize`, but librqbit 9.1.0 has
//!   no `Session::start()` and network activity before `start()` is
//!   unacceptable, so the session is created in `start()`;
//! - `start`: never initialized -> `InvalidInput`; already `Ready` ->
//!   `InvalidInput`; else create the session (`Session::new_with_opts` +
//!   the in-process `Api` facade, D5: no HTTP API in Phase 5); state
//!   `Ready`. Session-creation error -> state `Error` + `IoError` with the
//!   message;
//! - `stop`: not `Ready` -> `EngineStopped`; `session.stop()`; drop the
//!   session handles; state `Stopped`; config preserved. A restart after
//!   `stop` re-creates the session (fastresume restores the persisted state
//!   - a librqbit session is not resumable after `stop()`);
//! - torrent operations outside `Ready` -> `EngineStopped` via the
//!   ready-guard [`require_ready`](LibrqbitEngine::require_ready) (task 6
//!   builds on it);
//! - `engine_status`: state + message (in `Error` state - the message of
//!   the last error); never panics.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use librqbit::api::TorrentIdOrHash;
use librqbit::{
    AddTorrent, AddTorrentOptions as LibrqbitAddTorrentOptions, AddTorrentResponse, Api,
    DhtSessionConfig, Session, SessionOptions, SessionPersistenceConfig, dht::DhtPersistenceConfig,
};

use crate::librqbit::error::EngineFailure;
use crate::librqbit::registry::HashRegistry;
use crate::librqbit::state_map::to_torrent_status;
use crate::models::{AddTorrentRequest, EngineState, EngineStatus, TorrentStatus, Validate};

// CPU/RAM mitigation limits (design lines 124-126; spike reference on S21:
// CPU ~90-98% of one core, RAM ~38 MB with librqbit defaults). All three
// are BELOW the librqbit 9.1.0 defaults (concurrent init default 3,
// blocking-thread default 8, per-torrent peer limit default 128). FINALIZED
// by the plan task 15 device measurement (S21 Ultra, Android 15, 2026-12-13,
// feature-on .so, 5-minute active Ubuntu-ISO download window): CPU mean
// ~48-65% of one core across 3 runs (47.6 / 64.1 / 57.1%; interval peaks up
// to 100% at 35+ MB/s) vs the ~90-98% spike baseline, native heap +10-17 MB
// then plateau, battery flat at 79%. Values confirmed as final; full
// evidence in task-15-report.md.
const CONCURRENT_INIT_LIMIT: usize = 2;
const RUNTIME_WORKER_THREADS: usize = 2;
const PEER_LIMIT_PER_TORRENT: usize = 50;

/// Cap on the metadata wait in `add_torrent` (design variant (a), lines
/// 132-136): the add future - which resolves magnet metadata internally - is
/// capped at this; on expiry the future is dropped and the caller gets
/// `EngineFailure::unknown`.
///
/// FINALIZED by the plan task 15 device measurement (S21, 2026-12-13): the
/// provisional 10 s proved too tight - the SAME DHT-only magnet resolved in
/// ~2.5 s on the first add but exceeded 10 s on a re-add minutes later
/// (DHT latency variance), and the phase-3 spike measured a cold DHT
/// bootstrap of ~2 min (148 nodes) before metadata. 180 s covers the cold
/// spike case with ~50% margin while still bounding a pathological wait.
/// The timeout error message in `add_torrent` was updated together with this
/// finalization (owner byte-protocol, 2026-12-13).
const METADATA_TIMEOUT: Duration = Duration::from_secs(180);

/// Engine configuration for the librqbit adapter (mirrors the contract
/// `EngineConfig` shape: `data_dir` + `downloads_dir`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LibrqbitEngineConfig {
    /// Session state dir (persistence JSON + DHT config live here).
    pub data_dir: String,
    /// Torrent download folder (the session's default output folder).
    pub downloads_dir: String,
}

/// Handle to a live session, handed to torrent operations (task 6+).
pub struct RunningSession {
    /// The librqbit session.
    pub session: Arc<Session>,
    /// The in-process Api facade (D5: no HTTP API in Phase 5).
    pub api: Api,
}

/// Internal mutable state of [`LibrqbitEngine`].
struct EngineInner {
    initialized: bool,
    state: EngineState,
    config: Option<LibrqbitEngineConfig>,
    /// Live session handles; `Some` exactly while `state == Ready`.
    session: Option<Arc<Session>>,
    api: Option<Api>,
    /// Message of the last session-creation error (shown while `state == Error`).
    last_error: Option<String>,
    /// Lifecycle generation (PR #28 review, architecture Major): bumped
    /// whenever the live session is torn down or replaced (`stop()`,
    /// `initialize()`). `add_torrent` binds itself to the generation it
    /// observed BEFORE queueing on `add_serial`, and `admit_add` rejects
    /// the add when that generation ended - a successful `stop()` is a
    /// fence for QUEUED adds too, not just for admitted ones (a queued
    /// add can never land on a successor session, e.g. one initialized
    /// with a different data dir).
    generation: u64,
}

impl EngineInner {
    fn new() -> Self {
        Self {
            initialized: false,
            state: EngineState::Stopped,
            config: None,
            session: None,
            api: None,
            last_error: None,
            generation: 0,
        }
    }
}

/// The librqbit-backed torrent engine: lifecycle + status, sync-first
/// (ADR-025 decision 6 / ADR-026 decision 2).
pub struct LibrqbitEngine {
    /// Multi-thread runtime (spike pattern); every librqbit future is driven
    /// through `block_on` - the FFI surface stays synchronous.
    runtime: tokio::runtime::Runtime,
    inner: Mutex<EngineInner>,
    /// Serializes concurrent `add_torrent` calls (KX, PR #28 review):
    /// librqbit's `next_id()` is `max(persisted_ids) + 1` computed from the
    /// in-memory JSON mirror WITHOUT reserving, so two concurrent adds can
    /// allocate the SAME ID and the second add gets `AlreadyManaged` even
    /// for a DIFFERENT info-hash. This mutex closes that window.
    add_serial: Mutex<()>,
    /// Number of in-flight `add_torrent` calls (KX/KW, PR #28 review):
    /// `stop()` and `initialize()` wait for this to drain to 0 BEFORE
    /// stopping/replacing the session - an add still in flight against the
    /// OLD session must not flush its persistence snapshot over the new
    /// session's `session.json` after restart.
    in_flight_adds: Mutex<usize>,
    /// Condvar signalled when `in_flight_adds` reaches 0 (KW).
    drain_condvar: Condvar,
    /// Test-only admission-checkpoint hook (PR #28 review, nitpick):
    /// invoked after a SUCCESSFUL admission (in-flight counter armed,
    /// `inner` released), so a test can hold an add in flight at a
    /// deterministic point and exercise the `stop()`/`initialize()`
    /// drain path instead of relying on incidental timing. The hook runs
    /// without holding `inner`, but MUST NOT block on engine locks (it
    /// can interleave with `drain_in_flight_adds`, which holds the
    /// counter lock). Production (`new`) never sets it.
    #[cfg(test)]
    on_admitted: Option<Box<dyn Fn() + Send + Sync>>,
    /// Test-only drain-entry hook (PR #28 review, nitpick): invoked by
    /// `drain_in_flight_adds` when it is about to wait with adds in
    /// flight. Same constraints as `on_admitted` (MUST NOT block).
    #[cfg(test)]
    on_draining: Option<Box<dyn Fn() + Send + Sync>>,
    /// Test-only generation-capture hook (PR #28 review, architecture
    /// Major): invoked by `add_torrent` with the lifecycle generation the
    /// caller observed, right after capture and BEFORE queueing on
    /// `add_serial`. Lets a test deterministically pin the moment a queued
    /// add is bound to its generation, then end that generation while the
    /// add waits. Runs without holding any engine lock; MUST NOT block.
    /// Production (`new`) never sets it.
    #[cfg(test)]
    on_generation_captured: Option<Box<dyn Fn(u64) + Send + Sync>>,
    /// Test-only flag (set by `new_offline`): keeps session creation fully
    /// offline. Production (`new`) never sets it.
    #[cfg(test)]
    offline: bool,
}

/// KW (PR #28 review): RAII guard that decrements `in_flight_adds` and
/// notifies the drain condvar when the count reaches 0. Ensures the counter
/// is released on ALL exit paths of an admitted add (success, error,
/// timeout).
struct InFlightGuard<'a> {
    count: &'a Mutex<usize>,
    condvar: &'a Condvar,
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        let mut count = self.count.lock().expect("in_flight_adds mutex poisoned");
        *count -= 1;
        if *count == 0 {
            self.condvar.notify_all();
        }
    }
}

impl Default for LibrqbitEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl LibrqbitEngine {
    /// Creates an empty, not-initialized engine (no session; state `Stopped`).
    #[must_use]
    pub fn new() -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("error building tokio runtime");
        Self {
            runtime,
            inner: Mutex::new(EngineInner::new()),
            add_serial: Mutex::new(()),
            in_flight_adds: Mutex::new(0),
            drain_condvar: Condvar::new(),
            #[cfg(test)]
            on_admitted: None,
            #[cfg(test)]
            on_draining: None,
            #[cfg(test)]
            on_generation_captured: None,
            #[cfg(test)]
            offline: false,
        }
    }

    /// Test-only constructor: same as [`new`](Self::new) but session
    /// creation runs fully offline (tests must not touch the network).
    #[cfg(test)]
    fn new_offline() -> Self {
        let mut engine = Self::new();
        engine.offline = true;
        engine
    }

    fn lock(&self) -> MutexGuard<'_, EngineInner> {
        // No method panics while holding the lock in a way that can happen
        // in practice (all failures are `Err`; the `Ready`-state invariants
        // are structural), so poisoning cannot happen in practice.
        self.inner.lock().expect("LibrqbitEngine mutex poisoned")
    }

    /// Builds the `SessionOptions` for `config` (production profile).
    fn session_options(&self, config: &LibrqbitEngineConfig) -> SessionOptions {
        let data_dir = PathBuf::from(&config.data_dir);
        let opts = SessionOptions {
            // Explicit DHT config (Android finding, spike main.rs:228-242):
            // `DhtSessionConfig::default()` resolves the routing-table path
            // via the `directories` crate; on Android HOME is unset, so it
            // resolves to read-only "/.cache" and session init fails. An
            // explicit `config_filename` bypasses home-dir resolution.
            dht: Some(DhtSessionConfig {
                persistence: Some(DhtPersistenceConfig {
                    config_filename: Some(data_dir.join("dht.json")),
                    ..Default::default()
                }),
                ..Default::default()
            }),
            // fastresume + JSON persistence with files in data_dir (brief):
            // the persisted torrent list restores on restart.
            fastresume: true,
            persistence: Some(SessionPersistenceConfig::Json {
                folder: Some(data_dir),
            }),
            // Provisional limits (constants above; fixed by task 15).
            concurrent_init_limit: Some(CONCURRENT_INIT_LIMIT),
            runtime_worker_threads: Some(RUNTIME_WORKER_THREADS),
            // Connection-limit knob: `SessionOptions::peer_limit` (the
            // per-torrent peer/connection limit). The brief routes limits
            // "через SessionOptions.connect", but ConnectionOptions /
            // PeerConnectionOptions carry no count limit in 9.1.0 (only
            // proxy_url / enable_tcp / timeouts / request window - verified
            // against the crate sources), so the count limit lives here.
            peer_limit: Some(PEER_LIMIT_PER_TORRENT),
            ..Default::default()
        };
        #[cfg(test)]
        let opts = self.apply_test_overrides(opts);
        // TEST-ONLY (feature `offline-tests`, plan Phase 5 task 9 / ruling
        // R20): forces the offline profile on EVERY session so integration
        // tests in other crates (omp-ffi) can drive the full lifecycle
        // through the public `RustEngine::new()` without network. Double
        // application with the test path above is idempotent; with the
        // feature off (the default everywhere) this line is not compiled
        // and the behaviour is identical to the pre-feature code.
        #[cfg(feature = "offline-tests")]
        let opts = apply_offline_profile(opts);
        opts
    }

    /// Test-only: applies the offline overrides to `opts` (brief: tests run
    /// WITHOUT network - `dht: None`, no trackers, no LSD multicast;
    /// `listen` stays None (default), so no listener is bound either -
    /// session creation is fully offline).
    #[cfg(test)]
    fn apply_test_overrides(&self, opts: SessionOptions) -> SessionOptions {
        if self.offline {
            apply_offline_profile(opts)
        } else {
            opts
        }
    }

    /// Validates and stores the configuration; moves the engine to
    /// `Initializing`. No session is created here (D-1 deviation - see the
    /// module docs). Re-initialize while `Ready` stops the live session
    /// first (StubEngine parity: re-initialize resets the state; stopping
    /// keeps the single-session-per-data_dir invariant).
    ///
    /// KW (PR #28 review): waits for all in-flight `add_torrent` calls to
    /// drain BEFORE stopping the live session (same rationale as `stop()`).
    pub fn initialize(&self, config: LibrqbitEngineConfig) -> Result<(), EngineFailure> {
        if config.data_dir.is_empty() || config.downloads_dir.is_empty() {
            return Err(EngineFailure::invalid_input(
                "data_dir and downloads_dir must not be empty".to_string(),
            ));
        }
        std::fs::create_dir_all(&config.data_dir).map_err(|e| {
            EngineFailure::io(format!("error creating data dir {}: {e}", config.data_dir))
        })?;
        std::fs::create_dir_all(&config.downloads_dir).map_err(|e| {
            EngineFailure::io(format!(
                "error creating downloads dir {}: {e}",
                config.downloads_dir
            ))
        })?;

        let mut state = self.lock();
        // Re-initialize while Ready: stop the live session first so exactly
        // one session ever exists per data_dir.
        if state.state == EngineState::Ready {
            // KW: drain in-flight adds before stopping the session.
            self.drain_in_flight_adds();
            let session = state
                .session
                .take()
                .expect("Ready invariant: session handle is set");
            state.api = None;
            self.runtime.block_on(session.stop());
        }
        state.initialized = true;
        state.state = EngineState::Initializing;
        state.config = Some(config);
        state.last_error = None;
        // PR #28 review (architecture Major): initialize() ends the current
        // lifecycle generation (the Ready branch above may have replaced
        // the session; a queued add bound to the old generation must be
        // rejected by `admit_add`, never admitted against the successor).
        state.generation += 1;
        Ok(())
    }

    /// Starts the engine: creates the librqbit session (the D-1 point where
    /// the session comes into existence) + the in-process `Api` facade
    /// (D5); moves the engine to `Ready`.
    pub fn start(&self) -> Result<(), EngineFailure> {
        let mut state = self.lock();
        if !state.initialized {
            return Err(EngineFailure::invalid_input(
                "engine not initialized".to_string(),
            ));
        }
        if state.state == EngineState::Ready {
            return Err(EngineFailure::invalid_input(
                "engine already started".to_string(),
            ));
        }
        let config = state
            .config
            .clone()
            .expect("initialized invariant: config is set");
        let opts = self.session_options(&config);
        match self.runtime.block_on(Session::new_with_opts(
            config.downloads_dir.clone().into(),
            opts,
        )) {
            Ok(session) => {
                // In-process Api facade (D5: no HTTP API in Phase 5); task
                // 6's torrent operations go through it. Api is Clone and a
                // thin wrapper over Arc<Session>.
                let api = Api::new(session.clone(), None);
                state.session = Some(session);
                state.api = Some(api);
                state.state = EngineState::Ready;
                state.last_error = None;
                Ok(())
            }
            Err(e) => {
                // Full anyhow chain ({:#}): session-creation failures are
                // often nested (persistence store, listeners, ...).
                let message = format!("error initializing librqbit session: {e:#}");
                state.state = EngineState::Error;
                state.last_error = Some(message.clone());
                Err(EngineFailure::io(message))
            }
        }
    }

    /// Stops the engine (`Ready` -> `Stopped`); the configuration is kept,
    /// so `start` can run again (a fresh session; fastresume restores the
    /// persisted state - a librqbit session is not resumable after
    /// `stop()`).
    ///
    /// KW (PR #28 review): waits for all in-flight `add_torrent` calls to
    /// drain BEFORE stopping the session. An add still in flight against
    /// the OLD session could otherwise flush its persistence snapshot over
    /// the new session's `session.json` after restart.
    pub fn stop(&self) -> Result<(), EngineFailure> {
        let mut state = self.lock();
        if state.state != EngineState::Ready {
            return Err(EngineFailure::engine_stopped(
                "engine is not running".to_string(),
            ));
        }
        // KW: drain in-flight adds before taking the session handles.
        self.drain_in_flight_adds();
        // Take the handles out first: the engine must not observe a
        // half-stopped session, and stop() below needs the Arc alive.
        let session = state
            .session
            .take()
            .expect("Ready invariant: session handle is set");
        state.api = None;
        self.runtime.block_on(session.stop());
        state.state = EngineState::Stopped;
        // PR #28 review (architecture Major): leaving `Ready` ends the
        // lifecycle generation - adds queued on `add_serial` with an
        // older generation are rejected by `admit_add` instead of landing
        // on a successor session.
        state.generation += 1;
        Ok(())
    }

    /// Returns the engine status snapshot (never fails). In `Error` state
    /// the `message` is the message of the last error.
    pub fn engine_status(&self) -> EngineStatus {
        let state = self.lock();
        EngineStatus {
            state: state.state,
            message: match state.state {
                EngineState::Error => state.last_error.clone(),
                _ => None,
            },
        }
    }

    /// Ready-guard for torrent operations (task 6+): returns the live
    /// session handles, or `EngineStopped` when the engine is not `Ready`.
    pub fn require_ready(&self) -> Result<RunningSession, EngineFailure> {
        let state = self.lock();
        if state.state != EngineState::Ready {
            return Err(EngineFailure::engine_stopped(
                "engine is not running".to_string(),
            ));
        }
        // Invariant: Ready implies both handles are set (start sets them
        // together; stop clears them together).
        let session = state
            .session
            .clone()
            .expect("Ready invariant: session handle is set");
        let api = state
            .api
            .clone()
            .expect("Ready invariant: api handle is set");
        Ok(RunningSession { session, api })
    }

    /// KW (PR #28 review): waits for all in-flight `add_torrent` calls to
    /// drain to 0. Called by `stop()` and `initialize()` BEFORE stopping or
    /// replacing the session - an add still in flight against the OLD session
    /// could otherwise flush its persistence snapshot over the new session's
    /// `session.json` after restart.
    fn drain_in_flight_adds(&self) {
        let mut count = self
            .in_flight_adds
            .lock()
            .expect("in_flight_adds mutex poisoned");
        #[cfg(test)]
        if *count > 0 {
            // Test-only (PR #28 review, nitpick): signal that the drain is
            // about to wait with adds in flight, so a test can release a
            // held admission deterministically. Runs while the counter
            // lock is held - the hook MUST NOT block.
            if let Some(hook) = &self.on_draining {
                hook();
            }
        }
        while *count > 0 {
            count = self
                .drain_condvar
                .wait(count)
                .expect("drain_condvar wait poisoned");
        }
    }

    /// KW (PR #28 review, deadlock follow-up): atomically ADMIT an add -
    /// the readiness check, the in-flight counter increment and the session
    /// capture all happen under ONE `inner` critical section.
    ///
    /// Why atomic: `stop()`/`initialize()` hold `inner` while draining (a
    /// session replacement must not interleave with an admitting add). If
    /// admission were split (increment the counter, THEN `require_ready()`),
    /// a draining lifecycle call holding `inner` would block the add on
    /// `inner` inside `require_ready()` while waiting for the counter the
    /// add could then never decrement - a deadlock. An admitted add never
    /// re-acquires `inner` (the rest of `add_torrent` drives the librqbit
    /// future through the runtime only), so the drain always settles.
    ///
    /// Lock order: `inner` -> `in_flight_adds` (short, non-blocking).
    /// `drain_in_flight_adds` follows the same order (it is called while
    /// holding `inner`); no path acquires `inner` while holding
    /// `in_flight_adds` (the guard's Drop locks only `in_flight_adds`).
    ///
    /// PR #28 review (architecture Major): the caller passes the lifecycle
    /// `generation` it observed BEFORE queueing on `add_serial`. If
    /// `stop()`/`initialize()` ended that generation while the add waited
    /// for the serial slot, the add is REJECTED (`engine_stopped`) instead
    /// of being admitted against a successor session (possibly one with a
    /// different data dir) - a successful `stop()` fences queued adds too.
    fn admit_add(
        &self,
        generation: u64,
    ) -> Result<(RunningSession, InFlightGuard<'_>), EngineFailure> {
        let admitted = {
            let state = self.lock();
            if state.state != EngineState::Ready {
                return Err(EngineFailure::engine_stopped(
                    "engine is not running".to_string(),
                ));
            }
            if state.generation != generation {
                return Err(EngineFailure::engine_stopped(
                    "engine is not running (the add was queued across a lifecycle change)"
                        .to_string(),
                ));
            }
            // Invariant: Ready implies both handles are set (start sets them
            // together; stop clears them together).
            let session = state
                .session
                .clone()
                .expect("Ready invariant: session handle is set");
            let api = state
                .api
                .clone()
                .expect("Ready invariant: api handle is set");
            // Count as in-flight under the SAME lock, then arm the guard.
            {
                let mut count = self
                    .in_flight_adds
                    .lock()
                    .expect("in_flight_adds mutex poisoned");
                *count += 1;
            }
            let guard = InFlightGuard {
                count: &self.in_flight_adds,
                condvar: &self.drain_condvar,
            };
            (RunningSession { session, api }, guard)
        };
        // `inner` is released here. Test-only checkpoint hook (PR #28
        // review, nitpick): lets a test hold the admitted add in flight at
        // a deterministic point. The hook runs without `inner`; it MUST
        // not block on engine locks.
        #[cfg(test)]
        if let Some(hook) = &self.on_admitted {
            hook();
        }
        Ok(admitted)
    }

    /// Adds a torrent (design lines 112-136, variant (a): sync-first, the
    /// real info hash from librqbit).
    ///
    /// Flow (brief):
    /// 1. contract validation -> [`EngineFailure::invalid_input`];
    /// 2. source: an existing local file -> read its bytes ->
    ///    [`AddTorrent::from_bytes`]; anything else (magnet / http(s) / path)
    ///    -> [`AddTorrent::from_url`];
    /// 3. `session.add_torrent` with `output_folder = save_path`. The
    ///    in-process `Api::api_add_torrent` is deliberately NOT used: it
    ///    converts `AlreadyManaged` into a normal response (librqbit 9.1.0
    ///    src/api.rs:385-405), hiding the duplicate signal that the
    ///    StubEngine-parity test requires;
    /// 4. the add future resolves magnet metadata internally; it is capped at
    ///    [`METADATA_TIMEOUT`] (180 s) - on expiry the future is dropped and
    ///    `EngineFailure::unknown("infoHash metadata not received within 180s")`
    ///    is returned (design variant (a));
    /// 5. `AlreadyManaged` -> `InvalidInput` whose message contains
    ///    "already exists" (StubEngine parity);
    /// 6. a set `request.info_hash` that differs from the real hash ->
    ///    `InvalidInput` ("infoHash не соответствует torrent"); the torrent
    ///    REMAINS added (no rollback; the brief does not require one).
    ///
    /// # Deviations
    ///
    /// - D-2/D-3: the contract `options` (`seed_ratio` / `sequential` /
    ///   `initial_seeding`) and `name` have no per-torrent analogue in
    ///   librqbit 9.1.0 (`AddTorrentOptions` carries neither; the torrent name
    ///   comes from the metadata). The contract fields are preserved and the
    ///   mapping is documented here.
    /// - Brief step 3 names `api.api_add_torrent`, but step 5 requires
    ///   `AlreadyManaged` detection, which `api_add_torrent` hides - so
    ///   `session.add_torrent` is called directly (the same future, with the
    ///   observable `AddTorrentResponse` enum).
    pub fn add_torrent(&self, request: &AddTorrentRequest) -> Result<String, EngineFailure> {
        // 1. Contract validation first (parity: empty uri -> InvalidInput).
        request
            .validate()
            .map_err(|error| EngineFailure::invalid_input(error.to_string()))?;

        // PR #28 review (architecture Major): bind the add to the lifecycle
        // generation the caller observed, BEFORE queueing on `add_serial`.
        // `stop()`/`initialize()` end a generation; `admit_add` rejects an
        // add whose generation ended while it waited for the serial slot,
        // so a queued add can never register/persist against a successor
        // session (e.g. one initialized with a different data dir).
        let generation = self.lock().generation;
        #[cfg(test)]
        if let Some(hook) = &self.on_generation_captured {
            hook(generation);
        }

        // KX (PR #28 review): serialize concurrent adds. librqbit's
        // `next_id()` computes `max(persisted_ids) + 1` from the in-memory
        // JSON mirror WITHOUT reserving, so two concurrent adds can
        // allocate the SAME ID and the second gets `AlreadyManaged` even
        // for a DIFFERENT info-hash. This mutex closes that window.
        let _serial = self.add_serial.lock().expect("add_serial mutex poisoned");

        // KW (PR #28 review) + deadlock follow-up: admit the add ATOMICALLY
        // under `inner` (readiness check + generation check + in-flight
        // increment + session capture in one critical section - see
        // `admit_add`). An admitted add never re-acquires `inner`, so
        // `stop()`/`initialize()` can hold `inner` while draining without
        // deadlocking against this add, and a lifecycle change can never
        // interleave with an uncounted add.
        let (running, _guard) = self.admit_add(generation)?;

        // 2. Source selection (brief step 2): an existing local file -> bytes;
        // otherwise -> from_url (magnet / http(s) / path; librqbit parses it).
        let uri = request.uri.as_str();
        let add = if Path::new(uri).is_file() {
            let bytes = std::fs::read(uri)
                .map_err(|e| EngineFailure::io(format!("error reading torrent file {uri}: {e}")))?;
            AddTorrent::from_bytes(bytes)
        } else {
            AddTorrent::from_url(uri.to_string())
        };

        // 3. Only `output_folder` maps from the contract (deviations D-2/D-3).
        let opts = LibrqbitAddTorrentOptions {
            output_folder: Some(request.save_path.clone()),
            ..Default::default()
        };

        // 4. Run the add on the runtime, capped at METADATA_TIMEOUT.
        //
        // `tokio::time` is not in the workspace-pinned tokio feature set
        // (`rt-multi-thread` only), but it IS enabled in the resolved graph
        // (librqbit 9.1.0 -> axum -> tokio/time; verified with
        // `cargo tree -e features -i tokio`). The `=9.1.0` pin makes the graph
        // deterministic; if the feature ever disappeared this would fail to
        // compile (loud, not silent). Follow-up: declare `time` in the
        // workspace tokio features when Cargo.toml is in scope.
        let session = running.session.clone();
        let outcome = self.runtime.block_on(async {
            tokio::time::timeout(METADATA_TIMEOUT, session.add_torrent(add, Some(opts))).await
        });
        let response = match outcome {
            Ok(result) => result.map_err(|e| {
                // Full anyhow chain ({:#}): add failures are often nested.
                EngineFailure::unknown(format!("error adding torrent: {e:#}"))
            })?,
            Err(_elapsed) => {
                return Err(EngineFailure::unknown(
                    "infoHash metadata not received within 180s".to_string(),
                ));
            }
        };

        // 5-6. Match the `session.add_torrent` response (NOT api_add_torrent -
        // see the method docs).
        let info_hash = match response {
            AddTorrentResponse::Added(_id, handle) => handle.shared().info_hash.as_string(),
            AddTorrentResponse::AlreadyManaged(_id, _handle) => {
                // StubEngine parity (stub_engine.rs
                // duplicate_info_hash_rejected): the message must contain
                // "already exists".
                return Err(EngineFailure::invalid_input(
                    "torrent with this infoHash already exists".to_string(),
                ));
            }
            AddTorrentResponse::ListOnly(_list_only) => {
                // Unreachable: list_only is never requested.
                return Err(EngineFailure::unknown(
                    "unexpected list-only add response".to_string(),
                ));
            }
        };

        if let Some(expected) = &request.info_hash
            && !expected.eq_ignore_ascii_case(&info_hash)
        {
            // The torrent REMAINS added (no rollback; the brief does not
            // require one) - the mismatch is reported, the state not undone.
            return Err(EngineFailure::invalid_input(
                "infoHash не соответствует torrent".to_string(),
            ));
        }

        Ok(info_hash)
    }

    /// Lists every torrent as a contract status.
    ///
    /// `api_torrent_list` (with_stats: false) provides the torrent list; per
    /// torrent, `api_torrent_details` fills files/name/output_folder (the list
    /// entries carry `files: None`) and `mgr_handle(..).stats()` provides the
    /// runtime stats (the details response never fills `stats`). The N+1
    /// detail calls are acceptable: N is small (registry docs, task 4).
    pub fn list_torrents(&self) -> Result<Vec<TorrentStatus>, EngineFailure> {
        let running = self.require_ready()?;
        let list = running.api.api_torrent_list();
        let mut statuses = Vec::with_capacity(list.torrents.len());
        for torrent in &list.torrents {
            // Invariant: api_torrent_list_ext always sets id: Some(id)
            // (librqbit 9.1.0 src/api.rs:215).
            let id = torrent
                .id
                .expect("api_torrent_list_ext always sets the torrent id");
            statuses.push(self.torrent_status_for(&running, id)?);
        }
        Ok(statuses)
    }

    /// Returns the status of the torrent with the given info hash.
    ///
    /// The registry (task 4) is rebuilt from the current list on every call
    /// (stateless - no persistent cache): ids may change between sessions
    /// (fastresume), the info hash is stable. Unknown hash ->
    /// [`EngineFailure::not_found`].
    pub fn torrent_status(&self, info_hash: &str) -> Result<TorrentStatus, EngineFailure> {
        let running = self.require_ready()?;
        let list = running.api.api_torrent_list();
        let registry = HashRegistry::from_list(&list.torrents);
        let id = registry
            .get(info_hash)
            .ok_or_else(|| EngineFailure::not_found(format!("torrent not found: {info_hash}")))?;
        self.torrent_status_for(&running, id)
    }

    /// Assembles the contract status for one torrent id: full details
    /// (files/name) via the Api facade + runtime stats via the managed handle.
    fn torrent_status_for(
        &self,
        running: &RunningSession,
        id: usize,
    ) -> Result<TorrentStatus, EngineFailure> {
        let idx = TorrentIdOrHash::Id(id);
        let details = running.api.api_torrent_details(idx).map_err(|e| {
            EngineFailure::unknown(format!("error reading torrent {id} details: {e}"))
        })?;
        let stats = running
            .api
            .mgr_handle(idx)
            .map_err(|e| EngineFailure::unknown(format!("error reading torrent {id} stats: {e}")))?
            .stats();
        to_torrent_status(&details, &stats)
    }
}

/// Single source of truth for the offline session profile: no DHT, no
/// trackers, no LSD multicast; `listen` stays `None` (default), so no
/// listener is bound either - session creation is fully offline.
///
/// Shared by BOTH the engine's own test mode (`new_offline` ->
/// `apply_test_overrides`, cfg(test)) and the feature-gated path in
/// [`LibrqbitEngine::session_options`] (`offline-tests` feature), so the
/// two can never diverge (plan Phase 5, task 9; owner ruling R20).
///
/// TEST-ONLY: the `offline-tests` feature exists so the omp-ffi
/// integration tests can drive the FULL lifecycle through
/// `RustEngine::new()` without network. Production builds never enable
/// it; with the feature off this function is not compiled at all and the
/// behaviour is identical to the pre-feature code.
#[cfg(any(test, feature = "offline-tests"))]
fn apply_offline_profile(mut opts: SessionOptions) -> SessionOptions {
    opts.dht = None;
    opts.disable_trackers = true;
    opts.disable_local_service_discovery = true;
    opts
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::{EngineFailure, LibrqbitEngine, LibrqbitEngineConfig};
    use crate::models::{EngineErrorCode, EngineState};

    /// Per-test unique temp dirs: `std::env::temp_dir()` + unique suffix
    /// (brief: no new dependencies). Removed on drop (best effort).
    struct TempDirs {
        base: PathBuf,
    }

    static NEXT_ID: AtomicUsize = AtomicUsize::new(0);

    impl TempDirs {
        fn new(tag: &str) -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let base = std::env::temp_dir().join(format!(
                "omp-engine-task5-{tag}-{}-{id}",
                std::process::id()
            ));
            Self { base }
        }

        fn config(&self) -> LibrqbitEngineConfig {
            LibrqbitEngineConfig {
                data_dir: self.base.join("data").to_string_lossy().into_owned(),
                downloads_dir: self.base.join("downloads").to_string_lossy().into_owned(),
            }
        }
    }

    impl Drop for TempDirs {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    /// An engine brought up to `Ready` (offline test profile).
    fn running_engine(dirs: &TempDirs) -> LibrqbitEngine {
        let engine = LibrqbitEngine::new_offline();
        engine.initialize(dirs.config()).expect("initialize");
        engine.start().expect("start");
        engine
    }

    #[test]
    fn new_starts_stopped() {
        let engine = LibrqbitEngine::new();
        let status = engine.engine_status();
        assert_eq!(status.state, EngineState::Stopped);
        assert!(status.message.is_none());
    }

    #[test]
    fn initialize_with_empty_dirs_rejected() {
        let dirs = TempDirs::new("empty-dirs");
        let engine = LibrqbitEngine::new_offline();
        let valid = dirs.config();

        let bad_data = LibrqbitEngineConfig {
            data_dir: String::new(),
            downloads_dir: valid.downloads_dir,
        };
        let err = engine
            .initialize(bad_data)
            .expect_err("empty data_dir must fail");
        assert_eq!(err.code, EngineErrorCode::InvalidInput);

        let bad_downloads = LibrqbitEngineConfig {
            data_dir: valid.data_dir,
            downloads_dir: String::new(),
        };
        let err = engine
            .initialize(bad_downloads)
            .expect_err("empty downloads_dir must fail");
        assert_eq!(err.code, EngineErrorCode::InvalidInput);

        // Rejected initialize must not leave the engine initialized.
        assert_eq!(engine.engine_status().state, EngineState::Stopped);
        let err = engine.start().expect_err("start after rejected initialize");
        assert_eq!(err.code, EngineErrorCode::InvalidInput);
    }

    #[test]
    fn initialize_then_start_reaches_ready() {
        let dirs = TempDirs::new("init-start");
        let engine = LibrqbitEngine::new_offline();
        // Before anything: not initialized -> Stopped.
        assert_eq!(engine.engine_status().state, EngineState::Stopped);

        engine.initialize(dirs.config()).expect("initialize");
        let status = engine.engine_status();
        assert_eq!(status.state, EngineState::Initializing);
        assert!(status.message.is_none());
        // D-1 deviation: NO session is created in initialize.
        {
            let inner = engine.inner.lock().expect("mutex poisoned");
            assert!(inner.session.is_none());
            assert!(inner.api.is_none());
        }

        engine.start().expect("start");
        let status = engine.engine_status();
        assert_eq!(status.state, EngineState::Ready);
        assert!(status.message.is_none());

        engine.stop().expect("cleanup stop");
    }

    #[test]
    fn start_before_initialize_rejected() {
        let engine = LibrqbitEngine::new_offline();
        let err = engine.start().expect_err("start before init must fail");
        assert_eq!(err.code, EngineErrorCode::InvalidInput);
        assert!(
            err.message.contains("not initialized"),
            "expected 'not initialized', got {:?}",
            err.message
        );
    }

    #[test]
    fn start_twice_from_ready_rejected() {
        let dirs = TempDirs::new("start-twice");
        let engine = running_engine(&dirs);
        let err = engine.start().expect_err("second start must fail");
        assert_eq!(err.code, EngineErrorCode::InvalidInput);
        assert!(
            err.message.contains("already started"),
            "expected 'already started', got {:?}",
            err.message
        );
        engine.stop().expect("cleanup stop");
    }

    #[test]
    fn stop_when_not_running_rejected() {
        let dirs = TempDirs::new("stop-not-running");
        let engine = LibrqbitEngine::new_offline();
        // Fresh (Stopped) -> EngineStopped.
        let err = engine.stop().expect_err("stop before start must fail");
        assert_eq!(err.code, EngineErrorCode::EngineStopped);
        // Initializing (not Ready) -> EngineStopped.
        engine.initialize(dirs.config()).expect("initialize");
        let err = engine
            .stop()
            .expect_err("stop while Initializing must fail");
        assert_eq!(err.code, EngineErrorCode::EngineStopped);
    }

    #[test]
    fn stop_then_restart_reaches_ready() {
        let dirs = TempDirs::new("restart");
        let engine = running_engine(&dirs);
        engine.stop().expect("stop");
        assert_eq!(engine.engine_status().state, EngineState::Stopped);
        // Config preserved; a restart re-creates the session (fastresume
        // restores the persisted state - a librqbit session is not resumable
        // after stop()).
        engine.start().expect("start after stop");
        assert_eq!(engine.engine_status().state, EngineState::Ready);
        engine.stop().expect("stop after restart");
        assert_eq!(engine.engine_status().state, EngineState::Stopped);
    }

    #[test]
    fn torrent_ops_outside_ready_stopped() {
        let dirs = TempDirs::new("ops-outside-ready");
        let engine = LibrqbitEngine::new_offline();
        // Fresh (Stopped) -> EngineStopped from the ready guard.
        let err = engine.require_ready().err().expect("guard on fresh engine");
        assert_eq!(err.code, EngineErrorCode::EngineStopped);
        // Initializing (not Ready) -> EngineStopped.
        engine.initialize(dirs.config()).expect("initialize");
        let err = engine
            .require_ready()
            .err()
            .expect("guard while Initializing");
        assert_eq!(err.code, EngineErrorCode::EngineStopped);
    }

    #[test]
    fn engine_status_walks_all_states_without_panicking() {
        let dirs = TempDirs::new("status-walk");
        let engine = LibrqbitEngine::new_offline();
        assert_eq!(engine.engine_status().state, EngineState::Stopped);
        engine.initialize(dirs.config()).expect("initialize");
        assert_eq!(engine.engine_status().state, EngineState::Initializing);
        engine.start().expect("start");
        let status = engine.engine_status();
        assert_eq!(status.state, EngineState::Ready);
        assert!(status.message.is_none());
        engine.stop().expect("stop");
        let status = engine.engine_status();
        assert_eq!(status.state, EngineState::Stopped);
        assert!(status.message.is_none());
    }

    #[test]
    fn session_creation_failure_reports_error_state_with_message() {
        let dirs = TempDirs::new("error-state");
        let engine = LibrqbitEngine::new_offline();
        engine.initialize(dirs.config()).expect("initialize");

        // Corrupt the persisted session database so session creation fails
        // deterministically and offline: the JSON persistence store reads
        // <data_dir>/session.json (librqbit 9.1.0
        // src/session_persistence/json.rs).
        let session_db = PathBuf::from(dirs.config().data_dir).join("session.json");
        std::fs::write(&session_db, b"not a valid session database")
            .expect("write corrupt session.json");

        let err = engine.start().expect_err("session creation must fail");
        assert_eq!(err.code, EngineErrorCode::IoError);

        // engine_status: Error state + the message of the last error; never
        // panics.
        let status = engine.engine_status();
        assert_eq!(status.state, EngineState::Error);
        assert_eq!(status.message.as_deref(), Some(err.message.as_str()));

        // A retry after the failure is allowed (Error is not Ready): with the
        // corrupt file gone, start succeeds.
        std::fs::remove_file(&session_db).expect("remove corrupt session.json");
        engine
            .start()
            .expect("start after fixing the persistence file");
        assert_eq!(engine.engine_status().state, EngineState::Ready);

        engine.stop().expect("cleanup stop");
    }

    // ---------------------------------------------------------------------
    // Task 6: torrent operations (add / list / status).
    // ---------------------------------------------------------------------

    use crate::models::{AddTorrentOptions, AddTorrentRequest, TorrentState};

    /// Contract add options that pass validation (`seedRatio` finite and
    /// non-negative). The librqbit adapter maps none of these fields
    /// (deviations D-2/D-3), but the contract requires them to be present
    /// and valid.
    fn add_options() -> AddTorrentOptions {
        AddTorrentOptions {
            seed_ratio: 0.0,
            sequential: false,
            initial_seeding: false,
        }
    }

    /// Builds an [`AddTorrentRequest`] with the given uri/name/save_path/
    /// info_hash and valid default options.
    fn add_request(
        uri: String,
        name: &str,
        save_path: String,
        info_hash: Option<String>,
    ) -> AddTorrentRequest {
        AddTorrentRequest {
            info_hash,
            uri,
            name: name.to_string(),
            save_path,
            options: add_options(),
        }
    }

    /// Creates a REAL `.torrent` file (via `librqbit::create_torrent`, R13
    /// #12) from a tiny payload under `dirs` and returns
    /// `(torrent file path, real lowercase info hash)`. The payload is 16
    /// bytes, so the torrent holds one 16-byte file named `payload.bin`.
    fn write_torrent_file(engine: &LibrqbitEngine, dirs: &TempDirs) -> (PathBuf, String) {
        let payload = dirs.base.join("payload.bin");
        std::fs::write(&payload, b"hello omp task 6").expect("write payload");
        let created = engine
            .runtime
            .block_on(async {
                // BlockingSpawner needs a current runtime handle -> build it
                // inside block_on (R13 #12).
                let spawner = librqbit::spawn_utils::BlockingSpawner::new(2);
                librqbit::create_torrent(
                    &payload,
                    librqbit::CreateTorrentOptions::default(),
                    &spawner,
                )
                .await
            })
            .expect("create_torrent");
        let expected_hash = created.info_hash().as_string();
        // Id20::as_string is hex::encode -> lowercase (R13).
        assert_eq!(expected_hash, expected_hash.to_ascii_lowercase());
        let torrent_path = dirs.base.join("payload.torrent");
        std::fs::write(&torrent_path, created.as_bytes().expect("torrent bytes"))
            .expect("write .torrent file");
        (torrent_path, expected_hash)
    }

    #[test]
    fn add_magnet_offline_reports_peer_resolution_error() {
        // DEVIATION from the brief's test (a) - see the task report. The brief
        // expected a magnet add to return the real hash + a state. Observed
        // reality (librqbit 9.1.0 src/session.rs:1267-1270): in the offline
        // test profile (dht: None, disable_trackers: true) a metadata-less
        // torrent has NO peer source, so `session.add_torrent` fails BEFORE
        // any registration with "no known way to resolve peers (no DHT, no
        // trackers, no initial_peers)". The real-hash + observed-state
        // requirement is pinned by the .torrent-bytes test below (the
        // metadata-carrying path); this test pins the offline error mapping.
        let dirs = TempDirs::new("add-magnet");
        let engine = running_engine(&dirs);
        let hash = "b".repeat(40);
        let request = add_request(
            format!("magnet:?xt=urn:btih:{hash}"),
            "magnet-torrent",
            dirs.base.join("downloads").to_string_lossy().into_owned(),
            Some(hash),
        );
        let err = engine
            .add_torrent(&request)
            .expect_err("offline magnet add must fail");
        assert_eq!(err.code, EngineErrorCode::Unknown);
        assert!(
            err.message.contains("no known way to resolve peers"),
            "expected the librqbit peer-resolution error, got: {}",
            err.message
        );
        // Nothing was added (the add failed before registration).
        assert!(engine.list_torrents().expect("list").is_empty());
        engine.stop().expect("cleanup stop");
    }

    #[test]
    fn add_torrent_file_returns_real_hash_and_observed_state() {
        let dirs = TempDirs::new("add-bytes");
        let engine = running_engine(&dirs);
        let (torrent_path, expected_hash) = write_torrent_file(&engine, &dirs);

        let request = add_request(
            torrent_path.to_string_lossy().into_owned(),
            "payload",
            dirs.base.join("downloads").to_string_lossy().into_owned(),
            None,
        );
        let returned = engine.add_torrent(&request).expect("add .torrent file");
        // The real, lowercase hash from librqbit (design variant (a)).
        assert_eq!(returned, expected_hash);

        // Observed state (R13 #13 - do NOT force). A freshly added offline
        // .torrent evolves: at t~0 `Initializing { paused: false }` with
        // total_bytes > 0 -> mapped `Checking`; by t~200ms `Live` -> mapped
        // `Downloading` (stable offline: no peers, no error). Assert the
        // observed set, plus the deterministic metadata fields.
        let status = engine.torrent_status(&returned).expect("status");
        assert_eq!(status.info_hash, expected_hash);
        assert_eq!(status.name, "payload.bin");
        assert!(
            matches!(
                status.state,
                TorrentState::Checking | TorrentState::Downloading
            ),
            "expected Checking or Downloading (observed evolution), got {:?}",
            status.state
        );
        assert_eq!(status.total_size_bytes, 16);
        assert_eq!(status.progress_bytes, 0);
        assert_eq!(status.progress, 0.0);
        assert_eq!(status.files.len(), 1);
        assert_eq!(status.files[0].path, "payload.bin");
        assert_eq!(status.files[0].size_bytes, 16);
        engine.stop().expect("cleanup stop");
    }

    #[test]
    fn list_torrents_contains_added() {
        let dirs = TempDirs::new("list");
        let engine = running_engine(&dirs);
        assert!(engine.list_torrents().expect("empty list").is_empty());

        let (torrent_path, expected_hash) = write_torrent_file(&engine, &dirs);
        let request = add_request(
            torrent_path.to_string_lossy().into_owned(),
            "payload",
            dirs.base.join("downloads").to_string_lossy().into_owned(),
            None,
        );
        engine.add_torrent(&request).expect("add");

        let list = engine.list_torrents().expect("list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].info_hash, expected_hash);
        assert_eq!(list[0].name, "payload.bin");
        assert_eq!(list[0].total_size_bytes, 16);
        engine.stop().expect("cleanup stop");
    }

    #[test]
    fn torrent_status_unknown_hash_not_found() {
        let dirs = TempDirs::new("status-unknown");
        let engine = running_engine(&dirs);
        let err = engine
            .torrent_status(&"a".repeat(40))
            .expect_err("unknown hash must be NotFound");
        assert_eq!(err.code, EngineErrorCode::NotFound);
        assert!(
            err.message.contains("torrent not found"),
            "expected 'torrent not found', got: {}",
            err.message
        );
        engine.stop().expect("cleanup stop");
    }

    #[test]
    fn duplicate_torrent_rejected_with_already_exists() {
        let dirs = TempDirs::new("duplicate");
        let engine = running_engine(&dirs);
        let (torrent_path, expected_hash) = write_torrent_file(&engine, &dirs);
        let save_path = dirs.base.join("downloads").to_string_lossy().into_owned();

        let first = add_request(
            torrent_path.to_string_lossy().into_owned(),
            "payload",
            save_path.clone(),
            None,
        );
        engine.add_torrent(&first).expect("first add");

        // Second add of the same .torrent -> librqbit AlreadyManaged ->
        // InvalidInput containing "already exists" (StubEngine parity,
        // stub_engine.rs duplicate_info_hash_rejected lines 174-189).
        let second = add_request(
            torrent_path.to_string_lossy().into_owned(),
            "payload",
            save_path,
            None,
        );
        let err = engine
            .add_torrent(&second)
            .expect_err("duplicate must fail");
        assert_eq!(err.code, EngineErrorCode::InvalidInput);
        assert!(
            err.message.contains("already exists"),
            "expected 'already exists', got: {}",
            err.message
        );
        // The list is unchanged (still exactly one torrent).
        assert_eq!(engine.list_torrents().expect("list").len(), 1);
        assert_eq!(expected_hash.len(), 40);
        engine.stop().expect("cleanup stop");
    }

    #[test]
    fn torrent_ops_when_stopped_return_engine_stopped() {
        let dirs = TempDirs::new("ops-stopped");
        let engine = running_engine(&dirs);
        let (_torrent_path, hash) = write_torrent_file(&engine, &dirs);
        engine.stop().expect("stop");

        let request = add_request(
            dirs.base
                .join("payload.torrent")
                .to_string_lossy()
                .into_owned(),
            "payload",
            dirs.base.join("downloads").to_string_lossy().into_owned(),
            None,
        );
        let err = engine.add_torrent(&request).expect_err("add while stopped");
        assert_eq!(err.code, EngineErrorCode::EngineStopped);

        let err = engine.list_torrents().expect_err("list while stopped");
        assert_eq!(err.code, EngineErrorCode::EngineStopped);

        let err = engine
            .torrent_status(&hash)
            .expect_err("status while stopped");
        assert_eq!(err.code, EngineErrorCode::EngineStopped);
    }

    #[test]
    fn add_torrent_empty_uri_invalid_input() {
        let dirs = TempDirs::new("empty-uri");
        let engine = running_engine(&dirs);
        let request = add_request(
            String::new(),
            "payload",
            dirs.base.join("downloads").to_string_lossy().into_owned(),
            None,
        );
        let err = engine
            .add_torrent(&request)
            .expect_err("empty uri must fail");
        assert_eq!(err.code, EngineErrorCode::InvalidInput);
        // Rejected request adds nothing.
        assert!(engine.list_torrents().expect("list").is_empty());
        engine.stop().expect("cleanup stop");
    }

    #[test]
    fn add_torrent_info_hash_mismatch_invalid_input() {
        let dirs = TempDirs::new("mismatch");
        let engine = running_engine(&dirs);
        let (torrent_path, expected_hash) = write_torrent_file(&engine, &dirs);

        // A 40-hex value guaranteed to differ from the real hash (flip the
        // first character) - deterministic, never flaky.
        let first = if expected_hash.starts_with('0') {
            '1'
        } else {
            '0'
        };
        let wrong_hash = format!("{first}{}", &expected_hash[1..]);

        let request = add_request(
            torrent_path.to_string_lossy().into_owned(),
            "payload",
            dirs.base.join("downloads").to_string_lossy().into_owned(),
            Some(wrong_hash),
        );
        let err = engine
            .add_torrent(&request)
            .expect_err("mismatched infoHash must fail");
        assert_eq!(err.code, EngineErrorCode::InvalidInput);
        assert!(
            err.message.contains("не соответствует"),
            "expected the mismatch message, got: {}",
            err.message
        );
        // No rollback: the torrent REMAINS added (the brief does not require
        // undoing the add on a mismatch).
        assert_eq!(engine.list_torrents().expect("list").len(), 1);
        engine.stop().expect("cleanup stop");
    }

    #[test]
    fn reinitialize_while_ready_stops_session_and_resets() {
        let dirs = TempDirs::new("reinit");
        let engine = running_engine(&dirs);
        // StubEngine parity (reinitialize_resets_state): re-initialize resets
        // to Initializing; the live session is stopped first so exactly one
        // session ever exists per data_dir.
        engine.initialize(dirs.config()).expect("re-initialize");
        assert_eq!(engine.engine_status().state, EngineState::Initializing);
        {
            let inner = engine.inner.lock().expect("mutex poisoned");
            assert!(inner.session.is_none());
            assert!(inner.api.is_none());
        }
        engine.start().expect("start after re-init");
        assert_eq!(engine.engine_status().state, EngineState::Ready);
        engine.stop().expect("cleanup stop");
    }

    /// KW (PR #28 review): `stop()` waits for in-flight adds to drain before
    /// stopping the session. This test simulates a slow add (via a thread
    /// that adds while `stop()` is called) and verifies that `stop()` does
    /// not return until the add completes - preventing the old session from
    /// flushing its persistence snapshot over the new session's `session.json`
    /// after restart.
    #[test]
    fn stop_drains_in_flight_adds_before_stopping_session() {
        let dirs = TempDirs::new("drain-stop");
        let engine = std::sync::Arc::new(running_engine(&dirs));
        let (torrent_path, _hash) = {
            let engine_ref = &*engine;
            write_torrent_file(engine_ref, &dirs)
        };

        // Spawn a thread that adds a torrent (this will be in-flight when
        // stop() is called). The add is slow (magnet metadata wait), but we
        // use a local .torrent file so it completes quickly - the point is to
        // verify the drain logic, not the metadata timeout.
        let engine_ref = std::sync::Arc::clone(&engine);
        let torrent_path_clone = torrent_path.to_string_lossy().into_owned();
        let save_path = dirs.base.join("downloads").to_string_lossy().into_owned();
        let add_handle = std::thread::spawn(move || {
            let request = add_request(torrent_path_clone, "payload", save_path, None);
            engine_ref.add_torrent(&request)
        });

        // Give the add thread a moment to start and increment in_flight_adds.
        std::thread::sleep(std::time::Duration::from_millis(50));

        // stop() should wait for the add to complete (drain).
        engine.stop().expect("stop");

        // The add thread should have completed successfully.
        add_handle
            .join()
            .expect("add thread panicked")
            .expect("add should succeed");
    }

    /// Deadlock regression (PR #28 review, follow-up on KW): an `add_torrent`
    /// racing with `stop()` must ALWAYS settle.
    ///
    /// The previous (broken) admission - increment `in_flight_adds`, THEN
    /// call `require_ready()` - deadlocked when `stop()` acquired `inner`
    /// and drained while the add waited for `inner` inside `require_ready()`:
    /// stop waited for a counter the add could then never decrement. The
    /// atomic `admit_add` closes the window: an admitted add never
    /// re-acquires `inner`, and an add arriving after the lifecycle change
    /// sees the new state and is rejected with `engine_stopped`.
    ///
    /// NO sleep between spawning the add and calling `stop()` - the race IS
    /// the point. Several iterations raise the chance of hitting both
    /// outcomes (add admitted before stop -> drain path; add rejected after
    /// stop -> stopped-state path). Both must settle: stop returns Ok, the
    /// add succeeds or reports `engine_stopped` - never hangs.
    #[test]
    fn add_racing_with_stop_always_settles() {
        for iteration in 0..5 {
            let dirs = TempDirs::new("add-stop-race");
            let engine = std::sync::Arc::new(running_engine(&dirs));
            let (torrent_path, _hash) = {
                let engine_ref = &*engine;
                write_torrent_file(engine_ref, &dirs)
            };

            let engine_ref = std::sync::Arc::clone(&engine);
            let torrent_path_clone = torrent_path.to_string_lossy().into_owned();
            let save_path = dirs.base.join("downloads").to_string_lossy().into_owned();
            let add_handle = std::thread::spawn(move || {
                let request = add_request(torrent_path_clone, "payload", save_path, None);
                engine_ref.add_torrent(&request)
            });

            // Race stop() against the add with NO sleep.
            engine.stop().expect("stop must settle");

            let add_result = add_handle
                .join()
                .expect("add thread must settle (no deadlock)");
            // Both outcomes are correct: admitted before the lifecycle
            // change (success), or rejected after it (engine_stopped).
            if let Err(e) = add_result {
                assert_eq!(
                    e.code,
                    EngineErrorCode::EngineStopped,
                    "iteration {iteration}: unexpected add failure: {e:?}",
                );
            }
        }
    }

    /// Deterministic drain exercise (PR #28 review, nitpick on
    /// `add_racing_with_stop_always_settles`): test-only synchronization
    /// pins an add AT the admission checkpoint (counted in-flight, `inner`
    /// released), then `stop()` MUST drain it - not reject it, not race it.
    /// Every wait is bounded (`recv_timeout`); both calls must settle with
    /// `Ok` (the add was admitted before the lifecycle change, so it
    /// succeeds via the drain path).
    #[test]
    fn stop_drains_an_add_held_at_the_admission_checkpoint() {
        let dirs = TempDirs::new("drain-checkpoint");
        let (admitted_tx, admitted_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let (draining_tx, draining_rx) = std::sync::mpsc::channel::<()>();
        let release_rx = std::sync::Mutex::new(release_rx);

        let mut engine = running_engine(&dirs);
        engine.on_admitted = Some(Box::new(move || {
            let _ = admitted_tx.send(());
            // Hold the add AT the checkpoint until the test releases it.
            let _ = release_rx.lock().expect("release mutex poisoned").recv();
        }));
        engine.on_draining = Some(Box::new(move || {
            // Non-blocking: the channel is unbounded (std mpsc), so `send`
            // never waits. Runs while drain holds the counter lock.
            let _ = draining_tx.send(());
        }));
        let engine = std::sync::Arc::new(engine);
        let (torrent_path, _hash) = {
            let engine_ref = &*engine;
            write_torrent_file(engine_ref, &dirs)
        };

        let engine_ref = std::sync::Arc::clone(&engine);
        let torrent_path_clone = torrent_path.to_string_lossy().into_owned();
        let save_path = dirs.base.join("downloads").to_string_lossy().into_owned();
        let (add_tx, add_rx) = std::sync::mpsc::channel::<Result<String, EngineFailure>>();
        let add_handle = std::thread::spawn(move || {
            let request = add_request(torrent_path_clone, "payload", save_path, None);
            let _ = add_tx.send(engine_ref.add_torrent(&request));
        });

        // 1. Bounded: the add must reach the admission checkpoint (counted
        //    in-flight, `inner` released, `add_serial` held by the add).
        admitted_rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("add must reach the admission checkpoint");

        // 2. stop() now: it must drain the held add.
        let (stop_tx, stop_rx) = std::sync::mpsc::channel::<Result<(), EngineFailure>>();
        let engine_ref = std::sync::Arc::clone(&engine);
        std::thread::spawn(move || {
            let _ = stop_tx.send(engine_ref.stop());
        });

        // 3. Bounded: stop() must actually be draining (add in flight).
        draining_rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("stop() must reach the drain with the add in flight");

        // 4. Release the held add: both calls must settle with Ok.
        release_tx.send(()).expect("release receiver alive");
        let stop_result = stop_rx
            .recv_timeout(std::time::Duration::from_secs(30))
            .expect("stop() must settle");
        stop_result.expect("stop() must succeed after draining");
        let add_result = add_rx
            .recv_timeout(std::time::Duration::from_secs(30))
            .expect("the add must settle");
        add_result.expect("the admitted add must succeed (drain, not rejection)");
        add_handle.join().expect("add thread panicked");
    }

    /// PR #28 review (nitpick): the separate, deterministic case - an add
    /// arriving AFTER `stop()` is rejected with `engine_stopped` (no race,
    /// no hooks).
    #[test]
    fn add_after_stop_is_rejected() {
        let dirs = TempDirs::new("add-after-stop");
        let engine = running_engine(&dirs);
        let (torrent_path, _hash) = {
            let engine_ref = &engine;
            write_torrent_file(engine_ref, &dirs)
        };
        engine.stop().expect("stop");

        let request = add_request(
            torrent_path.to_string_lossy().into_owned(),
            "payload",
            dirs.base.join("downloads").to_string_lossy().into_owned(),
            None,
        );
        let err = engine
            .add_torrent(&request)
            .expect_err("add after stop must be rejected");
        assert_eq!(err.code, EngineErrorCode::EngineStopped);
    }

    /// PR #28 review (architecture Major): an add QUEUED on `add_serial`
    /// is bound to the lifecycle generation its caller observed. If
    /// `stop()` + `initialize()` (successor config, DIFFERENT data dir) +
    /// `start()` end that generation while the add waits, the add is
    /// REJECTED (`engine_stopped`) - it can never register/persist against
    /// the successor session. A fresh add after the lifecycle change (new
    /// generation) is still admitted: the fence rejects STALE adds, not
    /// all adds.
    #[test]
    fn queued_add_is_rejected_after_lifecycle_change() {
        let dirs = TempDirs::new("gen-fence");
        let mut engine = running_engine(&dirs);
        let (torrent_path, _hash) = {
            let engine_ref = &engine;
            write_torrent_file(engine_ref, &dirs)
        };

        // The engine is Ready at generation 1 (initialize bumped it once;
        // start does not).
        let (captured_tx, captured_rx) = std::sync::mpsc::channel::<u64>();
        engine.on_generation_captured = Some(Box::new(move |generation| {
            let _ = captured_tx.send(generation);
        }));
        let engine = std::sync::Arc::new(engine);

        // The test holds the serial door: the queued add CANNOT reach
        // admission until released (tests live in the same module).
        let serial = engine.add_serial.lock().expect("add_serial poisoned");

        let engine_ref = std::sync::Arc::clone(&engine);
        let torrent_path_clone = torrent_path.to_string_lossy().into_owned();
        let save_path = dirs.base.join("downloads").to_string_lossy().into_owned();
        let (add_tx, add_rx) = std::sync::mpsc::channel::<Result<String, EngineFailure>>();
        let add_handle = std::thread::spawn(move || {
            let request = add_request(torrent_path_clone, "payload", save_path, None);
            let _ = add_tx.send(engine_ref.add_torrent(&request));
        });

        // Bounded: the add captured generation 1 BEFORE queueing.
        let captured = captured_rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the add must capture its generation");
        assert_eq!(
            captured, 1,
            "the add must bind to the generation its caller observed"
        );

        // Lifecycle change WHILE the add is queued: stop -> initialize
        // with a DIFFERENT data dir -> start (successor session).
        engine.stop().expect("stop");
        let successor = LibrqbitEngineConfig {
            data_dir: dirs
                .base
                .join("data-successor")
                .to_string_lossy()
                .into_owned(),
            downloads_dir: dirs
                .base
                .join("downloads-successor")
                .to_string_lossy()
                .into_owned(),
        };
        engine.initialize(successor).expect("initialize successor");
        engine.start().expect("start successor");

        // Release the queued add: REJECTED (its generation ended).
        drop(serial);
        let add_result = add_rx
            .recv_timeout(std::time::Duration::from_secs(30))
            .expect("the queued add must settle");
        let err = add_result.expect_err("the queued add must be rejected");
        assert_eq!(err.code, EngineErrorCode::EngineStopped);
        add_handle.join().expect("add thread panicked");

        // Sanity: a fresh add on the successor generation is admitted (the
        // successor data dir is fresh, so the same torrent is not
        // AlreadyManaged there).
        let engine_ref = std::sync::Arc::clone(&engine);
        let torrent_path_clone = torrent_path.to_string_lossy().into_owned();
        let save_path = dirs
            .base
            .join("downloads-successor")
            .to_string_lossy()
            .into_owned();
        let result = std::thread::spawn(move || {
            let request = add_request(torrent_path_clone, "payload", save_path, None);
            engine_ref.add_torrent(&request)
        })
        .join()
        .expect("successor add thread panicked");
        assert!(
            result.is_ok(),
            "an add on the successor generation must be admitted: {result:?}"
        );
    }

    /// KX (PR #28 review): concurrent `add_torrent` calls are serialized to
    /// prevent librqbit's `next_id()` race (two adds computing the same ID
    /// from the in-memory mirror without reserving, causing the second to get
    /// `AlreadyManaged` even for a different info-hash). This test creates
    /// TWO DIFFERENT torrents (different payloads -> different info-hashes)
    /// and adds them concurrently, verifying BOTH succeed.
    #[test]
    fn concurrent_adds_are_serialized_to_prevent_id_race() {
        let dirs = TempDirs::new("concurrent-adds");
        let engine = std::sync::Arc::new(running_engine(&dirs));

        // Create the first torrent (payload "hello omp task 6").
        let (torrent1, hash1) = {
            let engine_ref = &*engine;
            write_torrent_file(engine_ref, &dirs)
        };

        // Create a SECOND torrent with a DIFFERENT payload (different hash).
        let payload2 = dirs.base.join("payload2.bin");
        std::fs::write(&payload2, b"KX test different payload").expect("write payload2");
        let created2 = engine
            .runtime
            .block_on(async {
                let spawner = librqbit::spawn_utils::BlockingSpawner::new(2);
                librqbit::create_torrent(
                    &payload2,
                    librqbit::CreateTorrentOptions::default(),
                    &spawner,
                )
                .await
            })
            .expect("create_torrent 2");
        let hash2 = created2.info_hash().as_string();
        let torrent2 = dirs.base.join("payload2.torrent");
        std::fs::write(&torrent2, created2.as_bytes().expect("torrent bytes 2"))
            .expect("write .torrent file 2");

        // Verify the hashes are DIFFERENT.
        assert_ne!(hash1, hash2, "test requires two different torrents");

        // Spawn two threads that add concurrently.
        let engine_ref1 = std::sync::Arc::clone(&engine);
        let engine_ref2 = std::sync::Arc::clone(&engine);
        let torrent1_clone = torrent1.to_string_lossy().into_owned();
        let torrent2_clone = torrent2.to_string_lossy().into_owned();
        let save_path = dirs.base.join("downloads").to_string_lossy().into_owned();
        let save_path2 = save_path.clone();

        let handle1 = std::thread::spawn(move || {
            let request = add_request(torrent1_clone, "payload", save_path, None);
            engine_ref1.add_torrent(&request)
        });
        let handle2 = std::thread::spawn(move || {
            let request = add_request(torrent2_clone, "payload", save_path2, None);
            engine_ref2.add_torrent(&request)
        });

        // Both adds should succeed (serialized, no ID race).
        let result1 = handle1.join().expect("thread 1 panicked");
        let result2 = handle2.join().expect("thread 2 panicked");

        // If the race occurred, one would get AlreadyManaged (same ID allocated).
        // With serialization, both should succeed with different hashes.
        let _hash_result1 = result1.expect("add 1 should succeed");
        let _hash_result2 = result2.expect("add 2 should succeed");

        // Both torrents should be in the list.
        let list = engine.list_torrents().expect("list");
        assert_eq!(list.len(), 2, "both torrents should be added");

        engine.stop().expect("cleanup stop");
    }
}
