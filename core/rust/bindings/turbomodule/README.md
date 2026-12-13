# TurboModule wrapper (migrated)

Hand-written Kotlin wrapper around the generated UniFFI bindings — the seam
where React Native concerns live. **Migrated to `apps/mobile`** (plan Task
14, 2026-12-13); this directory is kept as a historical record + pointer.

## Why this exists (R-1)

Generated UniFFI bindings are **not** TurboModules: no ReactContext, no
Codegen spec, no JS-bridge types (`kotlin.ULong` -> JS number precision,
etc.). The wrapper is deliberately thin — native library loading + 1:1
delegation — so the RN-specific logic added later stays isolated. Full
rationale and the pitfall list:
`docs/knowledge/12-Development/UniFFI TurboModule Contour.md`.

## Status

- **MIGRATED** (plan Task 14, R14-4): the wrapper now lives at
  `apps/mobile/android/app/src/main/kotlin/com/omp/torrent/engine/OmpTorrentEngineModule.kt`,
  extends the Codegen-generated `NativeOmpTorrentEngineSpec` (TS spec:
  `apps/mobile/src/platform/torrent-engine/NativeOmpTorrentEngine.ts`) and is
  compiled as part of the `apps/mobile` gradle build together with the
  generated bindings (`core/rust/bindings/kotlin/` added to the app source
  set).
- Manual registration: `OmpTorrentEnginePackage` (`BaseReactPackage`) next to
  the wrapper, added to `MainApplication`'s PackageList — RN 0.89 codegen
  does not generate a ReactPackage for app-embedded specs.
- Device smoke: plan Task 15 (two-stage: feature-off then feature-on;
  ENC-3B platform-verifier init is a Task 15 requirement — TODO comment in
  the wrapper).

## Migration path (CARRIED OUT — plan Task 14)

Record of what the migration actually did; the original staging checklist is
kept in git history. Deviations from the checklist are noted inline:

1. Base class: the staging checklist expected `NativeOmpTorrentEngineModule`;
   the ACTUAL RN 0.89 codegen class name is derived from the TS spec FILE
   name — `NativeOmpTorrentEngine.ts` -> `NativeOmpTorrentEngineSpec`
   (codegen's file filter only accepts `Native*` / `*NativeComponent`
   basenames). The registry module name (`OmpTorrentEngine`, the
   `getEnforcing` string) is independent of the file name. The generated
   bindings are in the compilation unit via the app source set
   (`../../../../core/rust/bindings/kotlin` — four levels up from
   `apps/mobile/android/app`; the dispatch text said `../../../`, a
   three-levels typo; CodeRabbit PR #25, thread 6).
2. Gradle dependencies (floors per ADR-026 decision 4):
   `net.java.dev.jna:jna:5.19.1@aar` (floor >= 5.12.0; the AAR packages the
   ARM64 `libjnidispatch.so` that `Native.register` needs — CodeRabbit PR
   #25, thread 7). kotlinx-coroutines NOT added (sync-first contract; R-2).
3. `libomp_ffi.so` packaged under
   `apps/mobile/android/app/src/main/jniLibs/arm64-v8a/` (gitignored —
   binary artifacts are not committed, R14-3; built by
   `core/rust/build-android-ffi.ps1`, `-Librqbit` for the production
   configuration, R14-2).
4. u64 mapping DECIDED (R14-8): **string** in the TS spec
   (`ULong.toString()` on the Kotlin side, `Number()` in the TS adapter);
   >2^53 precision loss is a contract-level limit (the contract is
   JS-native), documented in the spec header and the adapter.
5. **No minSdk floor from the bindings** (unchanged): `java_8_compatible =
   true` (`../../crates/omp-ffi/uniffi.toml`) — keep it when regenerating
   (CodeRabbit PR #25, thread 2; owner decision 2026-12-11).
6. Device smoke: plan Task 15 (gated on this skeleton; ADR-026 decision 6).

## Related

- Generated bindings: `core/rust/bindings/kotlin/` (+ `../README.md`).
- FFI contract source: `core/rust/crates/omp-ffi/src/api.rs`.
- Migrated home: `apps/mobile/android/app/src/main/kotlin/com/omp/torrent/engine/`.
- Plan: `docs/superpowers/plans/2026-12-11-rust-ffi-phase4.md` (Task 6).