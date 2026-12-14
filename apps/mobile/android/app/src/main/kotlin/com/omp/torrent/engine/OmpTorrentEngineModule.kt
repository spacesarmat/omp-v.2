package com.omp.torrent.engine

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.omp.mobile.generated.NativeOmpTorrentEngineSpec
import uniffi.omp_ffi.AddTorrentOptions
import uniffi.omp_ffi.AddTorrentRequest
import uniffi.omp_ffi.EngineConfig
import uniffi.omp_ffi.EngineStatus
import uniffi.omp_ffi.FfiException
import uniffi.omp_ffi.RustEngine
import uniffi.omp_ffi.TorrentFile
import uniffi.omp_ffi.TorrentStatus

/**
 * TurboModule implementation for the OMP local torrent engine (rust-local).
 *
 * ## Status (read this first)
 *
 * - Migrated from `core/rust/bindings/turbomodule/` (plan Task 14, R14-4):
 *   this is a compiled source of `apps/mobile` (android/app), extending the
 *   Codegen-generated `NativeOmpTorrentEngineSpec` (TS spec:
 *   `apps/mobile/src/platform/torrent-engine/NativeOmpTorrentEngine.ts`;
 *   the `Native` file prefix and the registry name `OmpTorrentEngine` are
 *   independent — see the spec file header).
 * - Registered manually via [OmpTorrentEnginePackage] (RN 0.89 codegen does
 *   not generate a ReactPackage for app-embedded specs); added to
 *   `MainApplication`'s PackageList.
 * - The TS-side consumer is `RustLocalEngineAdapter`
 *   (`apps/mobile/src/platform/torrent-engine/`), which implements the
 *   contract's `TorrentEngineAdapter` on top of this module.
 * - ENC-3B (TODO below) gates the feature-on device path: HTTPS tracker
 *   calls fail TLS verification until Task 15 stage 2 (lifecycle methods
 *   themselves work regardless).
 *
 * TODO(ENC-3B, Task 15 — do NOT implement here): initialize
 *   `rustls-platform-verifier` from the Kotlin bootstrap BEFORE the first
 *   HTTPS tracker call (design §ENC-3B: reqwest 0.13 rustls on Android has
 *   no system trust store otherwise). Device-gated: the feature-off
 *   (StubEngine) smoke does not need it; the feature-on smoke (Task 15)
 *   does.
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
 *
 * ## Threading limitation (documented, not fixed here)
 *
 * The FFI calls are synchronous and block the calling RN thread (TurboModule
 * invocations land on various RN worker threads). Moving them to a background
 * dispatcher is a device-smoke/performance decision (Task 15); the sync-first
 * contract does not justify it yet.
 *
 * ## Error handling
 *
 * FfiException variants are mapped exhaustively in [rejectFfi] (contract
 * EngineErrorCode). Every method additionally carries a final
 * `RuntimeException` catch-all — a deliberate defensive safety net rejecting
 * `unknown` (documented in JNI note 4 below); `Error` is not caught.
 */
class OmpTorrentEngineModule(reactContext: ReactApplicationContext) :
    NativeOmpTorrentEngineSpec(reactContext) {

    /**
     * The generated UniFFI object, created on first use under `lazy`
     * (thread-safe publication). Constructing `RustEngine` initializes the
     * JNA direct-mapping facade, which is why the native library must be
     * loaded first ([ensureNativeLibraryLoaded]).
     */
    private val engine: RustEngine by lazy {
        ensureNativeLibraryLoaded()
        RustEngine().also { engineCreated = true }
    }

    /**
     * Whether [engine] has been constructed. Guards [invalidate] so module
     * invalidation never forces the lazy engine into existence (CodeRabbit
     * PR #28): teardown releases an already-created engine, it does not create
     * one.
     */
    @Volatile private var engineCreated = false

    /**
     * Releases the native engine when React Native invalidates this module
     * (e.g. a JS reload), so a replacement module cannot allocate a second
     * runtime before the first is cleaned up. The generated UniFFI bindings
     * otherwise fall back to JNA's GC-driven cleaner, which does not run at
     * invalidation (CodeRabbit PR #28). The lazy [engine] is only touched when
     * it was already constructed; stop is best-effort (the engine may be
     * stopped or never initialized) and close always runs to release the
     * native resources.
     */
    override fun invalidate() {
        if (engineCreated) {
            try {
                engine.stop()
            } catch (_: FfiException) {
                // Best-effort: engine already stopped or never initialized.
            } catch (_: RuntimeException) {
                // Best-effort teardown.
            }
            try {
                engine.close()
            } catch (_: FfiException) {
                // Best-effort release.
            } catch (_: RuntimeException) {
                // Best-effort release.
            }
        }
        super.invalidate()
    }

    // --- TurboModule surface (1:1 with the TS Codegen spec) -----------------
    //
    // Wire format (R14-8, spec file header): u64 fields cross as strings,
    // enums as lowercase wire strings. FfiException rejections carry the
    // contract's EngineErrorCode as the rejection code (see rejectFfi).

    /** Validates and stores the configuration; moves the engine to `Initializing`. */
    override fun initialize(config: ReadableMap, promise: Promise) {
        try {
            engine.initialize(
                EngineConfig(
                    dataDir = config.requireString("dataDir"),
                    downloadsDir = config.requireString("downloadsDir"),
                )
            )
            promise.resolve(null)
        } catch (e: FfiException) {
            rejectFfi(promise, e)
        } catch (e: RuntimeException) {
            promise.reject(ERROR_CODE_UNKNOWN, e.message ?: "initialize failed")
        }
    }

    /**
     * Starts the engine (`Initializing`/`Stopped` -> `Ready`). Requires a
     * prior `initialize`: a freshly created engine reports `Stopped`, but
     * `start` fails with `invalid_input` until the first `initialize` (the
     * backend keeps the config across `stop`, so later restarts work without
     * re-initializing).
     */
    override fun start(promise: Promise) {
        try {
            engine.start()
            promise.resolve(null)
        } catch (e: FfiException) {
            rejectFfi(promise, e)
        } catch (e: RuntimeException) {
            promise.reject(ERROR_CODE_UNKNOWN, e.message ?: "start failed")
        }
    }

    /** Stops the engine (`Ready` -> `Stopped`). */
    override fun stop(promise: Promise) {
        try {
            engine.stop()
            promise.resolve(null)
        } catch (e: FfiException) {
            rejectFfi(promise, e)
        } catch (e: RuntimeException) {
            promise.reject(ERROR_CODE_UNKNOWN, e.message ?: "stop failed")
        }
    }

    /**
     * Adds a torrent; resolves with its info-hash (40 hex chars).
     *
     * Rejects with `invalid_input` when the request fails contract validation
     * or the torrent already exists.
     */
    override fun addTorrent(request: ReadableMap, promise: Promise) {
        try {
            val options = request.requireMap("options")
            val ffiRequest = AddTorrentRequest(
                infoHash = request.getString("infoHash"), // optional (contract)
                uri = request.requireString("uri"),
                name = request.requireString("name"),
                savePath = request.requireString("savePath"),
                options = AddTorrentOptions(
                    seedRatio = options.requireDouble("seedRatio"),
                    sequential = options.requireBoolean("sequential"),
                    initialSeeding = options.requireBoolean("initialSeeding"),
                ),
            )
            promise.resolve(engine.addTorrent(ffiRequest))
        } catch (e: FfiException) {
            rejectFfi(promise, e)
        } catch (e: RuntimeException) {
            promise.reject(ERROR_CODE_UNKNOWN, e.message ?: "addTorrent failed")
        }
    }

    /** Lists all torrents (empty when none added). */
    override fun listTorrents(promise: Promise) {
        try {
            val array = Arguments.createArray()
            for (status in engine.listTorrents()) {
                array.pushMap(status.toWritableMap())
            }
            promise.resolve(array)
        } catch (e: FfiException) {
            rejectFfi(promise, e)
        } catch (e: RuntimeException) {
            promise.reject(ERROR_CODE_UNKNOWN, e.message ?: "listTorrents failed")
        }
    }

    /**
     * Returns the status snapshot of one torrent.
     *
     * Rejects with `not_found` when the info-hash is unknown.
     */
    override fun getTorrentStatus(infoHash: String, promise: Promise) {
        try {
            promise.resolve(engine.getTorrentStatus(infoHash).toWritableMap())
        } catch (e: FfiException) {
            rejectFfi(promise, e)
        } catch (e: RuntimeException) {
            promise.reject(ERROR_CODE_UNKNOWN, e.message ?: "getTorrentStatus failed")
        }
    }

    /** Returns the engine status snapshot (never fails per the contract). */
    override fun getEngineStatus(promise: Promise) {
        try {
            promise.resolve(engine.getEngineStatus().toWritableMap())
        } catch (e: FfiException) {
            rejectFfi(promise, e)
        } catch (e: RuntimeException) {
            promise.reject(ERROR_CODE_UNKNOWN, e.message ?: "getEngineStatus failed")
        }
    }

    // --- Error mapping -------------------------------------------------------

    /**
     * Maps an [FfiException] to the contract's EngineErrorCode vocabulary and
     * rejects the promise. The JS side (RustLocalEngineAdapter) recognises
     * the rejection by `err.code`: `PromiseImpl.reject` builds
     * `{code, message, userInfo, nativeStackAndroid}` and the C++ JSI glue
     * copies all map properties onto the JS Error object (verified against
     * the RN 0.89 sources; see the Task 14 report).
     */
    private fun rejectFfi(promise: Promise, e: FfiException) {
        val (code, message) = when (e) {
            is FfiException.NotFound -> ERROR_CODE_NOT_FOUND to e.v1
            is FfiException.InvalidInput -> ERROR_CODE_INVALID_INPUT to e.v1
            is FfiException.IoException -> ERROR_CODE_IO_ERROR to e.v1
            is FfiException.NetworkException -> ERROR_CODE_NETWORK_ERROR to e.v1
            is FfiException.EngineStopped -> ERROR_CODE_ENGINE_STOPPED to e.v1
            is FfiException.Unknown -> ERROR_CODE_UNKNOWN to e.v1
        }
        promise.reject(code, message)
    }

    companion object {
        /** Contract EngineErrorCode strings (torrent-engine contract; R26). */
        private const val ERROR_CODE_NOT_FOUND = "not_found"
        private const val ERROR_CODE_INVALID_INPUT = "invalid_input"
        private const val ERROR_CODE_IO_ERROR = "io_error"
        private const val ERROR_CODE_NETWORK_ERROR = "network_error"
        private const val ERROR_CODE_ENGINE_STOPPED = "engine_stopped"
        private const val ERROR_CODE_UNKNOWN = "unknown"

        /** Native library base name (`libomp_ffi.so` on Android). */
        private const val NATIVE_LIBRARY_NAME = "omp_ffi"

        /** JNA library-name override property read by the generated bindings. */
        private const val LIBRARY_OVERRIDE_PROPERTY = "uniffi.component.omp_ffi.libraryOverride"

        @Volatile private var nativeLibraryLoaded = false

        /**
         * Loads `libomp_ffi.so` before the first use of the generated
         * bindings (idempotent, thread-safe).
         *
         * The bindings use JNA direct mapping (`Native.register`) and resolve
         * the library by name. On Android the `.so` must be registered with
         * the classloader first — `System.loadLibrary` does that (the library
         * is packaged under `jniLibs/<abi>/` in `apps/mobile`).
         *
         * When the override property `uniffi.component.omp_ffi.libraryOverride`
         * is set (tests/desktop), JNA resolves the override itself;
         * preloading the default library there would throw on hosts where
         * `libomp_ffi` is not on the loader path, so the preload is skipped
         * and the bindings resolve the override (CodeRabbit PR #25, thread 5).
         */
        @JvmStatic
        fun ensureNativeLibraryLoaded() {
            if (nativeLibraryLoaded) return
            if (System.getProperty(LIBRARY_OVERRIDE_PROPERTY) != null) {
                // JNA resolves the override library; nothing to preload.
                nativeLibraryLoaded = true
                return
            }
            synchronized(this) {
                if (!nativeLibraryLoaded) {
                    System.loadLibrary(NATIVE_LIBRARY_NAME)
                    nativeLibraryLoaded = true
                }
            }
        }
    }
}

// --- Top-level wire helpers (private to this file) ---------------------------

/** Reads a required string field; rejects as `invalid_input` when absent. */
private fun ReadableMap.requireString(key: String): String =
    getString(key) ?: throw FfiException.InvalidInput("missing required field '$key'")

/** Reads a required nested map field; rejects as `invalid_input` when absent. */
private fun ReadableMap.requireMap(key: String): ReadableMap =
    getMap(key) ?: throw FfiException.InvalidInput("missing required field '$key'")

/** Reads a required numeric field; rejects as `invalid_input` when absent. */
private fun ReadableMap.requireDouble(key: String): Double =
    if (hasKey(key)) getDouble(key)
    else throw FfiException.InvalidInput("missing required field '$key'")

/** Reads a required boolean field; rejects as `invalid_input` when absent. */
private fun ReadableMap.requireBoolean(key: String): Boolean =
    if (hasKey(key)) getBoolean(key)
    else throw FfiException.InvalidInput("missing required field '$key'")

/**
 * Bridges a Kotlin UPPER_SNAKE binding enum to the contract's lowercase wire
 * string (R14-8): `READY` <-> `"ready"`, `DOWNLOADING` <-> `"downloading"`.
 */
private fun <E : Enum<E>> E.toWireString(): String = name.lowercase()

/** Maps a binding [EngineStatus] to the TS spec wire shape. */
private fun EngineStatus.toWritableMap(): WritableMap =
    Arguments.createMap().apply {
        putString("state", state.toWireString())
        putString("message", message) // contract: required field, nullable
    }

/** Maps a binding [TorrentStatus] to the TS spec wire shape (u64 -> string). */
private fun TorrentStatus.toWritableMap(): WritableMap =
    Arguments.createMap().apply {
        putString("infoHash", infoHash)
        putString("name", name)
        putDouble("progress", progress)
        putString("state", state.toWireString())
        // u64 fields cross as strings (R14-8; spec file header): the JS side
        // converts back to number; >2^53 precision loss is a contract-level
        // limit (the contract itself is JS-native), documented there.
        putString("downloadRateBps", downloadRateBps.toString())
        putString("uploadRateBps", uploadRateBps.toString())
        putString("totalSizeBytes", totalSizeBytes.toString())
        putString("progressBytes", progressBytes.toString())
        putArray(
            "files",
            Arguments.createArray().apply {
                for (file in files) {
                    pushMap(file.toWritableMap())
                }
            },
        )
    }

/** Maps a binding [TorrentFile] to the TS spec wire shape (u64 -> string). */
private fun TorrentFile.toWritableMap(): WritableMap =
    Arguments.createMap().apply {
        putInt("index", index.toInt())
        putString("path", path)
        putString("sizeBytes", sizeBytes.toString())
        putDouble("progress", progress)
    }

/*
 * JNI / threading notes — the pitfall list (R-1), kept through the
 * `apps/mobile` move (notes 2 and 4 updated with the decided mappings):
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
 * 2. **u64 -> `kotlin.ULong` -> JS number precision — DECIDED: string.** The
 *    bindings expose u64 fields (`downloadRateBps`, `totalSizeBytes`,
 *    `progressBytes`, ...) as `kotlin.ULong`. The RN JS bridge converts
 *    numbers to IEEE-754 doubles: values above 2^53 lose precision silently.
 *    Decision (R14-8): the TS Codegen spec carries every u64 field as a
 *    **string** and this wrapper serialises `ULong.toString()`; do NOT pass
 *    `ULong` raw across the bridge. The TS adapter converts string -> number
 *    to satisfy the contract's `number` fields — >2^53 remains a
 *    contract-level limit (the contract is JS-native), documented there.
 *
 * 3. **Thread safety.** `RustEngine` methods may be called from several JVM
 *    threads (TurboModule calls land on various RN worker threads). The
 *    backend guards its state with a `Mutex` (StubEngine today; librqbit's
 *    own synchronization in Phase 5). This wrapper adds no locking of its
 *    own; `engine` is published thread-safely via `lazy`.
 *
 * 4. **Error mapping** (implemented in `rejectFfi` above): bindings throw
 *    `FfiException` subclasses; this wrapper rejects the promise with the
 *    contract's EngineErrorCode as the code and the message in `.v1`:
 *    - `FfiError::NotFound`      -> `FfiException.NotFound(v1)` -> `not_found`
 *    - `FfiError::InvalidInput`  -> `FfiException.InvalidInput(v1)` -> `invalid_input`
 *    - `FfiError::IoError`       -> `FfiException.IoException(v1)` -> `io_error`
 *    - `FfiError::NetworkError`  -> `FfiException.NetworkException(v1)` -> `network_error`
 *    - `FfiError::EngineStopped` -> `FfiException.EngineStopped(v1)` -> `engine_stopped`
 *    - `FfiError::Unknown`       -> `FfiException.Unknown(v1)` -> `unknown`
 *    A non-FFI `RuntimeException` (bridge type errors, unexpected state)
 *    rejects with `unknown`. The JS adapter maps the code back to the
 *    contract's `EngineError.code` vocabulary (R26).
 *
 * 5. **Stale-library protection.** The generated bindings verify the
 *    contract API version and per-method checksums against the loaded
 *    library at initialization; a mismatch between `libomp_ffi.so` and the
 *    committed bindings throws instead of misbehaving silently. Rebuild the
 *    `.so` and regenerate the bindings together (see
 *    `core/rust/bindings/README.md`; regeneration runs from the compiled
 *    host library because uniffi 0.33.0 src-mode output skips the
 *    checksum comparison).
 *
 * 6. **No minSdk floor from the bindings.** The default uniffi clone path
 *    calls `Reference.reachabilityFence` (API 28+), but these bindings are
 *    generated with `java_8_compatible = true`
 *    (`core/rust/crates/omp-ffi/uniffi.toml`), which toggles a `@Volatile`
 *    workaround instead — no API 28 floor (Android TV on API 26–27 works).
 *    Keep `uniffi.toml` when regenerating (CodeRabbit PR #25, thread 2;
 *    resolved by owner decision 2026-12-11).
 */