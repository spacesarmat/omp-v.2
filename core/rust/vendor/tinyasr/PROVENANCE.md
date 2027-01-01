# TinyASR vendored source provenance

- Upstream: https://github.com/dkaraush/tinyasr
- Commit: `c2e03f26442ab2e4b9e14c3919a85eede2f86d84` (branch `main`, commit date 2026-12-29)
- Author: dkaraush (GitHub)
- License: Apache License 2.0 (code and models); models trained primarily on
  YODAS v3 (ESPnet, CC BY 3.0); Silero VAD (MIT).
- Vendored files: `Cargo.toml`, `src/**`, `include/**`, `LICENSE`, `README.md`.
  Models, checkpoints, benchmark and web files are not copied.
- Purpose: Phase 0 research spike of ADR-040 (native ASR contour). The vendored
  sources are not part of the product build and are not linked into `apps/mobile`.
- Verification: `Cargo.toml` SHA-256 over the committed LF bytes (as stored in git):
  `e9804e9de66fa021b70ac7bcd470a0e0b19e95f04c7abd02a61b21b39460f214`.
  Check with `git show HEAD:core/rust/vendor/tinyasr/Cargo.toml | sha256sum`; a Windows
  checkout with CRLF endings hashes the working-tree copy differently.
- Local text edits (2027-01-01): replaced U+2014 / U+2013 with plain hyphens in prose and
  comments (README, `Cargo.toml` description, doc comments). Punctuation characters used
  by the recognition code are unchanged.
- How the tree was obtained: sparse checkout of the commit (`git clone --filter=blob:none`,
  `git sparse-checkout set src include`).
- Local patch (2027-01-01): `src/lid/ffi.rs` `tinylid_log_mel` now returns -1 unless the
  log-mel length is the documented 80 * 3000 floats, preventing an out-of-bounds write
  into the caller buffer (upstream issue #176, item 1). Upstream pin is unchanged;
  the patch is not in `dkaraush/tinyasr` at `c2e03f26`.
