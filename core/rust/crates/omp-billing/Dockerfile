# syntax=docker/dockerfile:1
# omp-billing image — design 2026-12-26 §5.2/§5.6 (multi-stage: rust builder →
# slim nonroot runtime; static binary + embedded migrations).
#
# PLACEMENT (builder's call, documented): this Dockerfile lives in the crate
# directory, but the BUILD CONTEXT must be the workspace root `core/rust/`
# (cargo resolves every workspace member from its manifest). Compose wiring:
#   omp-billing:
#     build:
#       context: ../rust                      # (path relative to docker-compose.yml)
#       dockerfile: crates/omp-billing/Dockerfile
# Migrations are embedded in the binary via include_str! (backend/migrations/
# embed.go precedent) — no runtime files needed.
#
# Toolchain: rust:1.100.1 = the workspace pin (ADR-025 decision 2).
# Static musl binary → no glibc dependency in the runtime image.
FROM rust:1.100.1 AS build
WORKDIR /src
# musl-tools provides musl-gcc for the static target.
RUN apt-get update \
    && apt-get install -y --no-install-recommends musl-tools \
    && rm -rf /var/lib/apt/lists/*
RUN rustup target add x86_64-unknown-linux-musl

# Workspace manifests + every member's sources (cargo parses all member
# manifests AND requires their target files to exist, even though only
# -p omp-billing is compiled — the librqbit/UniFFI trees stay out of the
# compiled graph, keeping the image lean).
COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
COPY crates/omp-engine/Cargo.toml crates/omp-engine/
COPY crates/omp-engine/src crates/omp-engine/src
COPY crates/omp-ffi/Cargo.toml crates/omp-ffi/
COPY crates/omp-ffi/src crates/omp-ffi/src
COPY crates/omp-billing/Cargo.toml crates/omp-billing/
COPY crates/omp-billing/src crates/omp-billing/src
COPY crates/omp-billing/migrations crates/omp-billing/migrations
RUN cargo build --release --locked --target x86_64-unknown-linux-musl -p omp-billing

FROM debian:bookworm-slim
# Nonroot runtime user (design §5.6: slim nonroot runtime).
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin billing
COPY --from=build /src/target/x86_64-unknown-linux-musl/release/omp-billing /usr/local/bin/omp-billing
# Plaintext HTTP MVP: TLS terminates at the reverse proxy (ADR-032).
EXPOSE 8091
USER billing
ENTRYPOINT ["/usr/local/bin/omp-billing"]