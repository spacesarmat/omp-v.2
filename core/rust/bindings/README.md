# UniFFI Kotlin bindings (generated artifact)

Generated UniFFI bindings for `core/rust/crates/omp-ffi` (package
`uniffi.omp_ffi`, JNA direct mapping). Committed per repository convention
for generated artifacts (same as `contracts/torrent-engine/dist`).

**Do not edit by hand** — regenerate (commands below).

## Status

- Generated and committed as the canonical artifact of plan Phase 4 part 1
  (`docs/superpowers/plans/2026-12-11-rust-ffi-phase4.md`, Task 5); refreshed
  2026-12-13 (plan Task 14, R18-CARRY — see «Optional formatting» below).
- **Compilation wired** (plan Task 14): the bindings are compiled as part of
  the `apps/mobile` gradle build — `core/rust/bindings/kotlin/` is added to
  the app's java source set (`apps/mobile/android/app/build.gradle`) and the
  TurboModule wrapper
  (`apps/mobile/android/app/src/main/kotlin/com/omp/torrent/engine/`)
  compiles against them (`assembleDebug` green). Build result: Task 14
  report. **Not yet device-smoke verified** — device verification lands
  with Task 15 (two-stage S21 smoke).
- Device smoke: still deferred (plan Task 15; ENC-3B platform-verifier init
  is a Task 15 requirement).

## Tool versions (pinned)

| Tool | Version | Pin source |
|---|---|---|
| `uniffi-bindgen` | 0.33.0 | ADR-025 decision 3 (UniFFI 0.33.0) |
| `ktlint` (optional formatting) | 2.0.0 | convenience only; not part of the contract |

Install the generator:

```pwsh
cargo install --locked uniffi --version 0.33.0 --features cli --bin uniffi-bindgen
```

## Regeneration

Run from `core/rust/` (Windows host — the same requirement as the Android
build script below):

```pwsh
# 1. host cdylib (the generator reads metadata from the compiled library).
#    The host triple is resolved explicitly and the target root is pinned, so
#    neither CARGO_BUILD_TARGET/Cargo config nor CARGO_TARGET_DIR can move the
#    output away from the exact path step 2 reads. The exit code is checked so
#    a failed build can never leave an older DLL for step 2 to pick up.
$hostTriple = (rustc -vV | Select-String '^host: ').Line.Split(' ')[1]
cargo build -p omp-ffi --release --target $hostTriple --target-dir target
if ($LASTEXITCODE -ne 0) { throw "cargo build failed - not generating bindings" }
# 2. generate from the library (NOT from `src:omp-ffi` — see note below)
uniffi-bindgen generate "target/$hostTriple/release/omp_ffi.dll" --language kotlin --out-dir bindings/kotlin
```

Generation config lives in `core/rust/crates/omp-ffi/uniffi.toml`
(`java_8_compatible = true`, discovered automatically by the generator) —
keep it in the tree; see «Platform constraint resolved» below.

**Why library mode, not `src:omp-ffi`:** uniffi-bindgen 0.33.0 intentionally
skips the per-method checksum comparison in `src:` mode
(`uniffi_bindgen/src/loader.rs`: `skip_checksum_checks = true` for source
parsing), so src-mode output declares the checksum externals but never calls
them. Library-mode output includes `uniffiCheckApiChecksums(this)` in
`IntegrityCheckingUniffiLib.init`, making the stale-library guarantee below
real (CodeRabbit PR #25, thread 1). Checksums are derived from the full
signature metadata *including the docstring* (`uniffi_macros` 0.33.0
`src/fnsig.rs:367-382`: the constructor buffer ends with
`.concat_long_str(#docstring)`; the checksum is an FNV hash of that buffer,
`uniffi_meta` 0.33.0 `src/metadata.rs:83-101`) — a doc-comment edit alone
moves the checksum. They are identical for the host `.dll` and the Android
`.so` built from the same code. Side effect: the crate-level doc header
(`lib.rs` `//!` docs) appears only in src-mode output; the committed file
is library-mode output.

Optional formatting:

```pwsh
java -jar ktlint.jar -F bindings/kotlin/uniffi/omp_ffi/omp_ffi.kt
```

Note: the committed file is the **raw** `uniffi-bindgen` output. The
2026-12-13 refresh (plan Task 14, R18-CARRY) ran on a host without ktlint
2.0.0, so no formatting pass was applied; the previously committed version
had been `ktlint -F`-formatted. The two differ cosmetically only (rewrap,
spacing, trailing commas, import order) and are functionally identical.
Keeping the artifact byte-identical to the plain regeneration commands
above is deliberate: the bindings guard (regenerate into a temp dir, then
diff) then passes without a formatting step. ktlint 2.0.0 also reports
some non-auto-fixable style findings on the generated templates
(spacing/ordering rules); they are inherent to uniffi's Kotlin output.

## Native library

- The bindings load a library named `omp_ffi` via JNA direct mapping
  (`Native.register`); on Android that is `libomp_ffi.so`.
- Build it with `core/rust/build-android-ffi.ps1` — **Windows host required**
  (the script resolves the NDK's `windows-x86_64` prebuilt layout and
  `clang.cmd`; CodeRabbit PR #25, thread 8). aarch64-linux-android,
  NDK 28.2.13676358; artifact:
  `core/rust/target/aarch64-linux-android/release/libomp_ffi.so`.
- Override the library name at runtime with the system property
  `uniffi.component.omp_ffi.libraryOverride=<name>` (useful for tests).
- At initialization the bindings verify the contract API version and
  per-method checksums against the loaded library; a mismatch throws
  (stale `.so` vs stale bindings cannot pass silently). This holds for the
  committed library-mode artifact (see Regeneration).

## Platform constraint resolved: `java_8_compatible` (no API 28 floor)

Default uniffi Kotlin output calls `Reference.reachabilityFence` in the
clone path (Android API 28+). These bindings are instead generated with
`java_8_compatible = true` from `core/rust/crates/omp-ffi/uniffi.toml`
(the `[bindings.kotlin]` section — a flat top-level key is ignored by the
Kotlin generator): the clone path toggles a `@Volatile` field instead
(upstream template: «achieves the same thing at the cost of some
performance»), so the bindings impose **no API 28 floor** (an Android TV
target on API 26–27 works). Side effect: object finalization uses the JNA
cleaner directly instead of the runtime-checked `java.lang.ref.Cleaner`
path (JNA is already a required dependency). Do not delete `uniffi.toml`
when regenerating — the API 28 floor returns without it. History: CodeRabbit
PR #25, thread 2 — originally documented as an open minSdk item; resolved
by owner decision 2026-12-11 (apply the flag). Generated files are still
never hand-edited; the constraint is a generation config.

## Runtime dependencies (RN side, added in `apps/mobile`)

- **JNA >= 5.12.0** — required by the generated bindings (ADR-026
  decision 4). The bindings import only `com.sun.jna.*` + JDK. On Android
  use the **AAR** coordinate (`net.java.dev.jna:jna:<version>@aar`): the
  plain JAR lacks the ARM64 `libjnidispatch.so` that `Native.register`
  needs (CodeRabbit PR #25, thread 7; see `turbomodule/README.md`).
- **kotlinx-coroutines >= 1.6.4** — NOT needed by the current sync-first
  surface; becomes relevant only when async/event APIs appear (R-2,
  plan Phase 5+). Listed here so the version floor is not lost.

## Known mapping notes

- Rust `u64` fields (`downloadRateBps`, `totalSizeBytes`, ...) map to
  `kotlin.ULong`. The React Native JS bridge loses precision above 2^53 —
  see the R1 doc (plan Task 7) for the agreed handling.
- Enum variants are **UPPER_SNAKE_CASE** on the Kotlin side (e.g.
  `EngineState.READY`, `TorrentState.QUEUED` — generated names, verified in
  the committed file); the contract's wire values are lowercase strings, so
  the RN-side mapping must bridge `READY` <-> `"ready"` (CodeRabbit PR #25,
  thread 3).