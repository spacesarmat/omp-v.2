# TinyASR vendored source provenance

- Upstream: https://github.com/dkaraush/tinyasr
- Commit: `82df8aaa266baacd80f54f80459028dd24e55b31` (branch `main`, commit date 2027-01-01)
- Previous pin: `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`
- Author: dkaraush (GitHub)
- License: Apache License 2.0 (code and models); models trained primarily on
  YODAS v3 (ESPnet, CC BY 3.0); Silero VAD (MIT).
- Vendored files: `Cargo.toml`, `src/**`, `include/**`, `LICENSE`, `README.md`.
  Models, checkpoints, benchmark and web files are not copied. Upstream also
  added `INTEGRATION.md`, `models.json` and `benchmark.html` after the previous
  pin; they are not vendored.
- Changes between pins (c2e03f26..82df8aa): `src/model.rs`, `src/session.rs`,
  `src/file.rs`, `src/text.rs`, `README.md`; local patches below are retained.
- Purpose: Phase 0 research spike of ADR-040 (native ASR contour). The vendored
  sources are not part of the product build and are not linked into `apps/mobile`.
- Verification: `Cargo.toml` SHA-256 over the committed LF bytes (as stored in git):
  `e9804e9de66fa021b70ac7bcd470a0e0b19e95f04c7abd02a61b21b39460f214`.
  This file is unchanged upstream and still carries the local dash edit below.
  Check with `git show HEAD:core/rust/vendor/tinyasr/Cargo.toml | sha256sum`; a Windows
  checkout with CRLF endings hashes the working-tree copy differently.
- Local text edits (2027-01-01): replaced U+2014 / U+2013 with plain hyphens in prose and
  comments (README, `Cargo.toml` description, doc comments). Punctuation characters used
  by the recognition code are unchanged.
- Local README edit: `### Building (Native)` describes building from an isolated
  temporary copy, because the crate is not a member of the `core/rust` workspace.
- How the tree was obtained: sparse checkout of the commit (`git clone --filter=blob:none`,
  `git sparse-checkout set src include`).
- Local patches (2027-01-01): retained on top of the new pin; none of these changes are in
  `dkaraush/tinyasr` at `82df8aa`:
  - `src/lid/ffi.rs`: `tinylid_log_mel` returns -1 unless the log-mel length is the
    documented 80 * 3000 floats, preventing an out-of-bounds write into the caller buffer
    (upstream issue #176, item 1); tests cover 79/80/81 mel channels.
  - `src/lid/mod.rs`: loader rejects `d < 4` and zero FFN widths; `resample` validates both
    rates before the equal-rate shortcut; unit tests added.
  - `src/kernels.rs`: lazy zero-bias fallback at both sites; MMLA/tile output offsets use
    row offset + `(j0 - c0)` to avoid unsigned underflow.
  - `src/par.rs`: host parallel-for dispatch claims each task index once and ignores
    out-of-range calls; regression test added.
  - `src/session.rs`: partial events compare full word payloads including times and join;
    idle unvoiced audio is trimmed when no utterance is open.
  - `src/text.rs`: `balance_quotes` remaps token byte offsets after quote removal; unit
    test added.
  - `src/tinypar.rs`: `reads_lookahead` skips the stored first sentence; fixture-dependent
    tests are ignored and read `TINYPAR_MODEL`; model-independent unit tests added.
  - `include/tinyasr.h`: documented that sessions and file transcriptions must be freed
    before `tinyasr_free`.
