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
   + TS spec file + `reactContext` constructor. **Also include the generated
   bindings in the compilation unit**: add `core/rust/bindings/kotlin/` to
   the Android source set (or depend on a module that compiles those
   sources) — otherwise the wrapper's `uniffi.omp_ffi` imports do not
   resolve (CodeRabbit PR #25, thread 6).
2. Gradle dependencies (floors per ADR-026 decision 4):
   - `net.java.dev.jna:jna:<version>@aar` (>= 5.12.0) — the **AAR**, not the
     plain JAR: the JAR lacks the ARM64 `libjnidispatch.so` that JNA needs
     before `Native.register` can run; the AAR packages it for
     `arm64-v8a` alongside other ABIs (CodeRabbit PR #25, thread 7). If an
     equivalent manual packaging of `libjnidispatch.so` is ever preferred,
     it must match the JNA version exactly;
   - `org.jetbrains.kotlinx:kotlinx-coroutines-core:>= 1.6.4` only when the
     async/event surface arrives (R-2; not needed by the sync-first contract).
3. Package `libomp_ffi.so` (built by `core/rust/build-android-ffi.ps1`,
   Windows host) under `jniLibs/arm64-v8a/` (and per-abi as the matrix
   grows).
4. Decide the JS mapping for u64 fields (`ULong` -> string or capped number;
   precision trap > 2^53 — see the wrapper comments and the R1 doc).
5. **No minSdk floor from the bindings**: the default uniffi clone path uses
   `Reference.reachabilityFence` (API 28+), but these bindings are generated
   with `java_8_compatible = true` (`../../crates/omp-ffi/uniffi.toml`),
   which uses a @Volatile workaround instead — no API 28 floor (Android TV
   on API 26–27 works). Keep `uniffi.toml` when regenerating
   (`../README.md` «Platform constraint resolved»; CodeRabbit PR #25,
   thread 2; resolved by owner decision 2026-12-11).
6. Run the Phase 4 device smoke (gated on this skeleton; ADR-026 decision 6).

## Related

- Generated bindings: `core/rust/bindings/kotlin/` (+ `../README.md`).
- FFI contract source: `core/rust/crates/omp-ffi/src/api.rs`.
- Plan: `docs/superpowers/plans/2026-12-11-rust-ffi-phase4.md` (Task 6).