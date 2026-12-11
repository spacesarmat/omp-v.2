# UniFFI Kotlin bindings (generated artifact)

Generated UniFFI bindings for `core/rust/crates/omp-ffi` (package
`uniffi.omp_ffi`, JNA direct mapping). Committed per repository convention
for generated artifacts (same as `contracts/torrent-engine/dist`).

**Do not edit by hand** — regenerate (commands below).

## Status

- Generated and committed as the canonical artifact of plan Phase 4 part 1
  (`docs/superpowers/plans/2026-12-11-rust-ffi-phase4.md`, Task 5).
- **Compilation is NOT verified yet**: the `apps/mobile` skeleton does not
  exist (hard prerequisite, ADR-026 decision 6; device smoke deferred by
  owner decision 2026-12-11). Kotlin compilation + device smoke land with
  the RN skeleton (Phase 4 smoke / Phase 5).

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

Run from `core/rust/`:

```pwsh
uniffi-bindgen generate src:omp-ffi --language kotlin --out-dir bindings/kotlin
```

`src:omp-ffi` parses the Rust proc-macro sources through cargo metadata —
no compiled library is required.

Optional formatting (what was applied to the committed file):

```pwsh
java -jar ktlint.jar -F bindings/kotlin/uniffi/omp_ffi/omp_ffi.kt
```

Note: ktlint 2.0.0 reports some non-auto-fixable style findings on the
generated templates (spacing/ordering rules); they are inherent to
uniffi's Kotlin output and were left as-is. Formatting is cosmetic — the
generated file is functionally identical with or without it.

## Native library

- The bindings load a library named `omp_ffi` via JNA direct mapping
  (`Native.register`); on Android that is `libomp_ffi.so`.
- Build it with `core/rust/build-android-ffi.ps1` (aarch64-linux-android,
  NDK 28.2.13676358; artifact:
  `core/rust/target/aarch64-linux-android/release/libomp_ffi.so`).
- Override the library name at runtime with the system property
  `uniffi.component.omp_ffi.libraryOverride=<name>` (useful for tests).
- At initialization the bindings verify the contract API version and
  per-method checksums against the loaded library; a mismatch throws
  (stale `.so` vs stale bindings cannot pass silently).

## Runtime dependencies (RN side, added in `apps/mobile`)

- **JNA >= 5.12.0** — required by the generated bindings (ADR-026
  decision 4). The bindings import only `com.sun.jna.*` + JDK.
- **kotlinx-coroutines >= 1.6.4** — NOT needed by the current sync-first
  surface; becomes relevant only when async/event APIs appear (R-2,
  plan Phase 5+). Listed here so the version floor is not lost.

## Known mapping notes

- Rust `u64` fields (`downloadRateBps`, `totalSizeBytes`, ...) map to
  `kotlin.ULong`. The React Native JS bridge loses precision above 2^53 —
  see the R1 doc (plan Task 7) for the agreed handling.
- Enum variants keep PascalCase on the Kotlin side; mapping to the
  contract's lowercase wire strings is the RN-side concern.