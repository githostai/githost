# The engine's Container image (production). Built by `cf build --mode production` from the
# repository root (apps/engine/resources.ts).
FROM rust:1.98-slim-bookworm AS build
WORKDIR /src
# Only what the binary is built from, so its image's tag (scripts/selfhost/images.ts hashes what's
# copied here) moves when, and only when, one of those changes: its crate and the workspace crates it
# depends on, whole. The workspace's other members are their manifests alone, each given an empty
# lib.rs and main.rs, so cargo loads the workspace and the lockfile is unchanged (--locked); nothing
# builds them. vendor/russh, which the workspace patches in, is its manifest alone too; vendor/tiny_http is whole. A member added
# to the workspace, or a patch, fails this build until it is named here.
COPY Cargo.toml Cargo.lock ./
COPY crates/runner/Cargo.toml crates/runner/Cargo.toml
COPY crates/workflow/Cargo.toml crates/workflow/Cargo.toml
COPY crates/githostd/Cargo.toml crates/githostd/Cargo.toml
COPY crates/engine crates/engine
COPY crates/wire crates/wire
COPY crates/commit crates/commit
COPY crates/source-hash.rs crates/source-hash.rs
COPY vendor/russh/Cargo.toml vendor/russh/Cargo.toml
COPY vendor/tiny_http vendor/tiny_http
RUN for c in crates/*/ vendor/*/; do [ -d "$c/src" ] || { mkdir "$c/src" && : > "$c/src/lib.rs" && echo 'fn main() {}' > "$c/src/main.rs"; }; done
RUN cargo build --release --locked -p githost-engine

FROM debian:bookworm-slim
RUN useradd --system --home /data engine && mkdir -p /data && chown engine /data
COPY --from=build /src/target/release/githost-engine /usr/local/bin/githost-engine
USER engine
EXPOSE 8080
# GITHOST_ENGINE_SECRET comes from EngineDomain (container start env), derived from the engine
# Worker's SERVICE_KEYS; the engine never holds the ring itself.
# The pack cache on /data is disposable: it refills from R2 through the gateway.
ENTRYPOINT ["/usr/local/bin/githost-engine", "--listen", "0.0.0.0:8080", "--data", "/data", "--gateway", "http://gateway.internal"]
