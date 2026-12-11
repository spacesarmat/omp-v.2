package com.omp.torrent.engine

import uniffi.omp_ffi.AddTorrentRequest
import uniffi.omp_ffi.EngineConfig
import uniffi.omp_ffi.EngineStatus
import uniffi.omp_ffi.RustEngine
import uniffi.omp_ffi.TorrentStatus

/**
 * Hand-written TurboModule wrapper for the OMP torrent engine — STAGING.
 *
 * ## Status (read this first)
 *
 * - This file is a staging source under `core/rust/bindings/turbomodule/`.
 *   It is **not compiled in this PR**: the `apps/mobile` skeleton (gradle +
 *   RN + Codegen) does not exist yet (ADR-026 decision 6; owner decision
 *   2026-12-11). Kotlin compilation and the device smoke land together with
 *   `apps/mobile` (plan Phase 4 smoke / Phase 5).
 * - When `apps/mobile` appears, this class becomes the NativeModules
 *   implementation behind the TurboModule spec (Codegen):
 *   `class OmpTorrentEngineModule(reactContext: ReactApplicationContext) :
 *   NativeOmpTorrentEngineModule(reactContext)` plus a TS spec file. The
 *   wrapper deliberately imports no React Native classes, so the move is a
 *   base-class change, not a rewrite.
 * - Package `com.omp.torrent.engine` is provisional; the final Android
 *   package/namespace is decided with `apps/mobile`.
 *
 * ## Why hand-written (R-1)
 *
 * Generated UniFFI bindings are NOT TurboModules: they are a plain JNA
 * library facade with no ReactContext, no Codegen spec and no JS-bridge
 * types. The wrapper is the seam where RN concerns live (library loading,
 * JS-safe number mapping, spec types). Full rationale and the pitfall list:
 * `docs/knowledge/12-Development/UniFFI TurboModule Contour.md` (plan
 * Task 7, R1 doc).
 *
 * ## Sync-first (ADR-025 decision 6 / ADR-026 decision 2)
 *
 * Every method is a synchronous 1:1 delegation to the generated bindings.
 * No callbacks/events in the minimal contract (R-2). The JNI threading
 * rules below apply when the event/callback surface arrives (Phase 5).
 */
class OmpTorrentEngineModule {

    /**
     * The generated UniFFI object, created on first use under `lazy`
     * (thread-safe publication). Constructing `RustEngine` initializes the
     * JNA direct-mapping facade, which is why the native library must be
     * loaded first ([ensureNativeLibraryLoaded]).
     */
    private val engine: RustEngine by lazy {
        ensureNativeLibraryLoaded()
        RustEngine()
    }

    // --- FFI contract mirror (1:1 with the RustEngine UniFFI object) -------

    /** Validates and stores the configuration; moves the engine to `Initializing`. */
    fun initialize(config: EngineConfig) {
        engine.initialize(config)
    }

    /** Starts the engine (`Initializing`/`Stopped` -> `Ready`). */
    fun start() {
        engine.start()
    }

    /** Stops the engine (`Ready` -> `Stopped`). */
    fun stop() {
        engine.stop()
    }

    /**
     * Adds a torrent; returns its info-hash (40 hex chars).
     *
     * @throws uniffi.omp_ffi.FfiException.InvalidInput when the request fails
     *   contract validation or the torrent already exists.
     */
    fun addTorrent(request: AddTorrentRequest): String = engine.addTorrent(request)

    /** Lists all torrents (empty when none added). */
    fun listTorrents(): List<TorrentStatus> = engine.listTorrents()

    /**
     * Returns the status snapshot of one torrent.
     *
     * @throws uniffi.omp_ffi.FfiException.NotFound when the info-hash is unknown.
     */
    fun getTorrentStatus(infoHash: String): TorrentStatus = engine.getTorrentStatus(infoHash)

    /** Returns the engine status snapshot (never throws). */
    fun getEngineStatus(): EngineStatus = engine.getEngineStatus()

    companion object {
        /** Native library base name (`libomp_ffi.so` on Android). */
        private const val NATIVE_LIBRARY_NAME = "omp_ffi"

        @Volatile private var nativeLibraryLoaded = false

        /**
         * Loads `libomp_ffi.so` before the first use of the generated
         * bindings (idempotent, thread-safe).
         *
         * The bindings use JNA direct mapping (`Native.register`) and resolve
         * the library by name. On Android the `.so` must be registered with
         * the classloader first — `System.loadLibrary` does that (the library
         * is packaged under `jniLibs/<abi>/` in `apps/mobile`). Alternative
         * for tests/desktop: `-Duniffi.component.omp_ffi.libraryOverride=<name-or-path>`.
         */
        @JvmStatic
        fun ensureNativeLibraryLoaded() {
            if (nativeLibraryLoaded) return
            synchronized(this) {
                if (!nativeLibraryLoaded) {
                    System.loadLibrary(NATIVE_LIBRARY_NAME)
                    nativeLibraryLoaded = true
                }
            }
        }
    }
}

/*
 * JNI / threading notes — the pitfall list (R-1), pinned here so the rules
 * survive the move to `apps/mobile`:
 *
 * 1. **AttachCurrentThread on every Rust -> JVM path.** The current
 *    sync-first contract has no Rust-initiated callbacks, so nothing to
 *    attach today. When events/callbacks arrive (Phase 5, librqbit), every
 *    Rust thread that calls into the JVM MUST attach first: keep a
 *    `JavaVM` reference in a `once_cell::sync::OnceCell<JavaVM>` captured at
 *    library init, and `attach_current_thread_permanently()` in each runtime
 *    thread's `on_thread_start` (pattern: uniffi book, "Advise on Rust ->
 *    Java interop"). Skipping this = JVM crash, not an exception.
 *
 * 2. **u64 -> `kotlin.ULong` -> JS number precision.** The bindings expose
 *    u64 fields (`downloadRateBps`, `totalSizeBytes`, `progressBytes`, ...)
 *    as `kotlin.ULong`. The RN JS bridge converts numbers to IEEE-754
 *    doubles: values above 2^53 lose precision silently. When the JS surface
 *    appears, decide the mapping in the TurboModule spec (string, or number
 *    with a documented cap) — do NOT pass `ULong` raw across the bridge.
 *
 * 3. **Thread safety.** `RustEngine` methods may be called from several JVM
 *    threads (TurboModule calls land on various RN worker threads). The
 *    backend guards its state with a `Mutex` (StubEngine today; librqbit's
 *    own synchronization in Phase 5). This wrapper adds no locking of its
 *    own; `engine` is published thread-safely via `lazy`.
 *
 * 4. **Error mapping** (bindings throw `FfiException` subclasses; this
 *    wrapper passes them through):
 *    - `FfiError::NotFound`      -> `FfiException.NotFound(v1)`
 *    - `FfiError::InvalidInput`  -> `FfiException.InvalidInput(v1)`
 *    - `FfiError::IoError`       -> `FfiException.IoException(v1)`
 *    - `FfiError::NetworkError`  -> `FfiException.NetworkException(v1)`
 *    - `FfiError::EngineStopped` -> `FfiException.EngineStopped(v1)`
 *    - `FfiError::Unknown`       -> `FfiException.Unknown(v1)`
 *    The message is in `.v1`. The JS-side mapping (error codes for the
 *    contract's `EngineError.code`) is a TurboModule-spec decision.
 *
 * 5. **Stale-library protection.** The generated bindings verify the
 *    contract API version and per-method checksums against the loaded
 *    library at initialization; a mismatch between `libomp_ffi.so` and the
 *    committed bindings throws instead of misbehaving silently. Rebuild the
 *    `.so` and regenerate the bindings together (see
 *    `core/rust/bindings/README.md`).
 */