# TurboModule wrapper (staging)

Hand-written Kotlin wrapper around the generated UniFFI bindings — the seam
where React Native concerns will live when `apps/mobile` exists.

## Why this exists (R-1)

Generated UniFFI bindings are **not** TurboModules: no ReactContext, no
Codegen spec, no JS-bridge types (`kotlin.ULong` -> JS number precision,
etc.). The wrapper is deliberately thin — native library loading + 1:1
delegation — so the RN-specific logic added later stays isolated. Full
rationale and the pitfall list:
`docs/knowledge/12-Development/UniFFI TurboModule Contour.md`.

## Status

- **STAGING**: lives under `core/rust/bindings/turbomodule/` because the
  `apps/mobile` skeleton (gradle + RN + Codegen) does not exist yet
  (ADR-026 decision 6; owner decision 2026-12-11).
- **Not compiled**: there is no gradle/RN project to compile against in this
  PR. Compilation + device smoke land with `apps/mobile` (Phase 4 smoke /
  Phase 5). The file is reviewed-by-reading only for now; the JNI pitfall
  comments in `OmpTorrentEngineModule.kt` are the durable part.
- Package `com.omp.torrent.engine` is provisional.

## Migration path (when `apps/mobile` appears)

1. Move the wrapper into the RN Android project (or an AAR/module) and adapt
   the base class: TurboModule Codegen spec (`NativeOmpTorrentEngineModule`)
   + TS spec file + `reactContext` constructor.
2. Gradle dependencies (floors per ADR-026 decision 4):
   - `net.java.dev.jna:jna:>= 5.12.0` (required by the generated bindings);
   - `org.jetbrains.kotlinx:kotlinx-coroutines-core:>= 1.6.4` only when the
     async/event surface arrives (R-2; not needed by the sync-first contract).
3. Package `libomp_ffi.so` (built by `core/rust/build-android-ffi.ps1`)
   under `jniLibs/arm64-v8a/` (and per-abi as the matrix grows).
4. Decide the JS mapping for u64 fields (`ULong` -> string or capped number;
   precision trap > 2^53 — see the wrapper comments and the R1 doc).
5. Run the Phase 4 device smoke (gated on this skeleton; ADR-026 decision 6).

## Related

- Generated bindings: `core/rust/bindings/kotlin/` (+ `../README.md`).
- FFI contract source: `core/rust/crates/omp-ffi/src/api.rs`.
- Plan: `docs/superpowers/plans/2026-12-11-rust-ffi-phase4.md` (Task 6).