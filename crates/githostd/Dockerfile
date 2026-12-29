# An agent's container: githostd, Claude Code as Anthropic publishes it, githost's plugin, and what
# people expect on a machine they develop on: gh, Node with pnpm, Python, and Rust with the wasm
# target. githost starts one per agent (apps/engine). Built from the repository root.
#
# Toolchains are in the image, not the home: the home is saved at every sleep and put back at every
# wake, so a toolchain there would cost each of those; here it costs nothing after the image is pulled.
# An agent can still add its own (rustup, cargo install, npm -g): it owns /usr/local/rustup and
# /usr/local/cargo, and what it adds there lasts until the container sleeps.
#
# The container is the agent's and nobody else's, so it's the boundary: inside, the agent may do as it
# likes, `sudo apt-get install` included. Nothing of lasting value is in here. The runner's
# credential and its owner's Claude credential are added outside, by whatever answers GITHOST_GATEWAY.
# What's under the agent's home is kept when the container sleeps; the rest is this image again.
# The devcontainer base the `devcontainer` stage adds githost's layer to (below); images.yml builds one
# of these per common base, with BASE pinned by digest.
ARG BASE=mcr.microsoft.com/devcontainers/base:latest
# Claude Code's version, pinned, so an image is one version of it. It never updates itself in an agent's own
# container. A person's codespace starts from it, and then it's theirs to update (own-claude.sh).
ARG CLAUDE_CODE=2.1.354

FROM rust:1.98-slim-trixie AS rust

# githostd is built on bookworm's glibc (2.36), older than any devcontainer base's, so the one binary
# runs on this image and on each of theirs.
FROM rust:1.98-slim-bookworm AS build
WORKDIR /src
# Only what the binary is built from, so its image's tag (scripts/selfhost/images.ts hashes what's
# copied here) moves when, and only when, one of those changes: its crate and the workspace crates it
# depends on, whole. The workspace's other members are their manifests alone, each given an empty
# lib.rs and main.rs, so cargo loads the workspace and the lockfile is unchanged (--locked); nothing
# builds them. A member added to the workspace fails this build until it's named here.
COPY Cargo.toml Cargo.lock ./
COPY crates/engine/Cargo.toml crates/engine/Cargo.toml
COPY crates/githostd crates/githostd
# githostd runs a person's own workflow jobs with the job runner's code (workflows.rs), and that with the workflow crate.
COPY crates/runner crates/runner
COPY crates/workflow crates/workflow
COPY crates/wire crates/wire
COPY crates/commit crates/commit
COPY crates/source-hash.rs crates/source-hash.rs
COPY vendor/russh vendor/russh
COPY vendor/tiny_http vendor/tiny_http
COPY plugins/githost plugins/githost
RUN for c in crates/*/; do [ -d "$c/src" ] || { mkdir "$c/src" && : > "$c/src/lib.rs" && echo 'fn main() {}' > "$c/src/main.rs"; }; done
RUN cargo build --release --locked -p githostd

FROM node:24-trixie-slim AS agent
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash bubblewrap build-essential ca-certificates curl git jq less openssh-client openssh-server pkg-config \
      procps python3 python3-pip python3-pytest python3-venv ripgrep socat sudo tini tzdata tzdata-legacy unzip xz-utils \
 && rm -rf /var/lib/apt/lists/*
# tzdata: every zone a browser may say its person is in, the older names Chrome still says for some included (clock.rs).
# GitHub's CLI, from GitHub's own repository (Debian's lags): the first thing people and agents reach
# for, and GH_TOKEN saved as a key reaches it through githost's door.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/* && gh --version
# git-lfs, for a repository that keeps large files with it: with a git that doesn't know it, they'd be committed whole
# (githost/githost#956). At its own release and not Debian's, since the devcontainer bases differ, and some have one too
# old to list files as lfs.rs asks. `git lfs install` tells every git on the machine of it.
ARG GIT_LFS=3.8.1
COPY crates/githostd/git-lfs.sh /tmp/git-lfs.sh
RUN sh /tmp/git-lfs.sh ${GIT_LFS} && rm /tmp/git-lfs.sh
# ...gh signed in to githost as the session's agent, with git's own credential for it, asked at each call
# (gh.sh): ahead of /usr/bin/gh on PATH.
COPY --chmod=0755 crates/githostd/gh.sh /usr/local/bin/gh
# ...docker, installed and started when it's first used (docker.sh), and the dev container CLI, which makes the
# machine a repository's devcontainer.json builds from a Dockerfile, a Compose file or an image of its own
# (docs/using/devcontainer.md): 2 MB.
COPY --chmod=0755 crates/githostd/docker.sh /usr/local/bin/docker
# `devcontainer` is githost-runner's, which signs git in to githost there and runs the CLI (devcontainer_up.rs).
RUN npm install --prefix /opt/githost/devcontainers --no-audit --no-fund @devcontainers/cli@0.93.0 && npm cache clean --force \
 && /opt/githost/devcontainers/node_modules/.bin/devcontainer --version \
 && printf '#!/bin/sh\nexec /usr/local/bin/githost-runner devcontainer "$@"\n' > /usr/local/bin/devcontainer \
 && chmod 0755 /usr/local/bin/devcontainer
# Headless Chrome for web work, from Playwright at the workspace catalog's version, with the
# libraries it needs; browsers.ts serves it on loopback, a browser per connection (githostd starts
# it). Playwright's protocol changes between minor versions, so a session is told this one. WebKit is
# the `web` image's (below).
ARG PLAYWRIGHT=1.66.0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/githost/browsers/ms-playwright \
    GITHOSTD_BROWSERS=/opt/githost/browsers/browsers.ts \
    GITHOST_BROWSER=ws://127.0.0.1:7700/chromium \
    GITHOST_PLAYWRIGHT=ws://127.0.0.1:7701/ \
    GITHOST_PLAYWRIGHT_VERSION=${PLAYWRIGHT}
RUN mkdir -p /opt/githost/browsers && cd /opt/githost/browsers \
 && npm install --no-save --no-audit --no-fund playwright-core@${PLAYWRIGHT} \
 && node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* && npm cache clean --force
COPY crates/githostd/browsers/browsers.ts /opt/githost/browsers/browsers.ts
COPY crates/githostd/browsers/fonts.conf /etc/fonts/local.conf
ARG CLAUDE_CODE
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE} && npm cache clean --force && claude --version
# The agent is an ordinary user, as on a person's machine, who may become root.
RUN userdel -r node && useradd -m -u 1000 -s /bin/bash agent \
 && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent && chmod 0440 /etc/sudoers.d/agent
COPY crates/githostd/prompt.sh crates/githostd/arrive.sh /tmp/
RUN cat /tmp/prompt.sh /tmp/arrive.sh >> /home/agent/.bashrc && rm /tmp/prompt.sh /tmp/arrive.sh # paths-ok: the image's own user
# `gh codespace ssh` and `cp` land in an sshd githostd starts as the agent (tunnel_sshd.rs). sshd
# refuses a locked account (useradd's `!`), so the agent's is `*`: unlocked, and still no password
# anyone could log in with; githostd's sshd takes keys only. The image's own host keys go: nothing
# uses them, and every container would share them.
RUN usermod -p '*' agent && rm -f /etc/ssh/ssh_host_*
# A gh ssh session's environment (the door shell's, codespace secrets included) is a file githostd
# keeps in memory and names in GITHOST_SSH_ENV. A login shell reads it from profile.d; `ssh host cmd`
# runs bash with a socket for stdin, which reads /etc/bash.bashrc and nothing else (not BASH_ENV), so
# the same line goes at that file's top, before its "not interactive" return.
COPY crates/githostd/ssh-env.sh /etc/profile.d/githost-ssh-env.sh
RUN sed -i '1i . /etc/profile.d/githost-ssh-env.sh' /etc/bash.bashrc
# Rust as the official image lays it out (rustup's minimal profile at RUSTUP_HOME and CARGO_HOME), with what a Rust workspace's checks use: clippy, rustfmt, and the
# wasm32 target Workers' Rust compiles to. The agent owns both, so rustup and cargo install need no sudo.
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
# What the toolchains here need said, for shells and sessions githostd starts (runner.rs `image_env`).
RUN printf 'RUSTUP_HOME=%s\0CARGO_HOME=%s\0' "$RUSTUP_HOME" "$CARGO_HOME" > /opt/githost/image-env
COPY --from=rust --chown=agent:agent /usr/local/rustup /usr/local/rustup
COPY --from=rust --chown=agent:agent /usr/local/cargo /usr/local/cargo
USER agent
RUN rustup component add clippy rustfmt && rustup target add wasm32-unknown-unknown \
 && rm -rf /usr/local/rustup/downloads/* /usr/local/rustup/tmp/* && cargo --version
USER root
# A login shell (Claude Code snapshots one) has /etc/profile's PATH, which Debian sets afresh.
RUN printf '%s\n' 'export RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo' \
      'case ":$PATH:" in *:/usr/local/cargo/bin:*) ;; *) PATH=/usr/local/cargo/bin:$PATH ;; esac' \
      > /etc/profile.d/rust.sh
# pnpm, pinned as githost's package.json pins it, so a checkout installs without fetching a package
# manager first.
RUN npm install -g pnpm@12.29.0 && npm cache clean --force && pnpm --version
COPY --from=build /src/target/release/githost-runner /usr/local/bin/githost-runner
COPY plugins/githost /opt/githost/plugin
# Trusts the certificate of githost's key door when the container has one (trust-intercept.sh).
COPY --chmod=0755 crates/githostd/trust-intercept.sh /usr/local/bin/githost-trust-intercept
USER agent
ENV HOME=/home/agent USER=agent LOGNAME=agent SHELL=/bin/bash LANG=C.UTF-8 GITHOSTD_PLUGIN_DIR=/opt/githost/plugin
WORKDIR /home/agent
# pnpm's store under ~/.cache, which githostd doesn't save: node_modules isn't saved either, so a wake
# installs again whatever it does, and a store kept (most of a gigabyte for githost) would be put back
# from R2 at every wake to save a download about as long (the wiki's
# What-we-learned-about-Cloudflare-Containers).
RUN pnpm config set --global store-dir /home/agent/.cache/pnpm/store # paths-ok: the image's own user
# tini: githostd isn't written to be process 1, which must reap every orphan the agent leaves.
# setpriv: Cloudflare starts a container's process with Docker's default capabilities in every set,
# ambient included, whatever its user (the wiki's What-we-learned-about-Cloudflare-Containers). Cleared
# here, nothing the container runs holds one: bwrap, which refuses to start with capabilities it didn't
# get from setuid, can wall a session, and root comes only through sudo, which is setuid.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/bin/setpriv", "--ambient-caps=-all", "--inh-caps=-all", "/usr/local/bin/githost-trust-intercept", "/usr/local/bin/githost-runner", "container"]

# The `web` image: this one and WebKit, Safari's engine, which Playwright's server gives as it gives
# Chrome. Its libraries are ~770 MB and cost every cold start tens of seconds, so only an agent started
# with image "web" has them (lib's agent-image.ts; the wiki's
# What-we-learned-about-Cloudflare-Containers).
FROM agent AS web
USER root
RUN cd /opt/githost/browsers && node node_modules/playwright-core/cli.js install --with-deps webkit \
 && rm -rf /var/lib/apt/lists/*
USER agent

# Claude Code alone, for the devcontainer images: npm installs its native binary, which needs no Node
# to run, so a base without Node gets it too.
FROM node:24-trixie-slim AS claude
ARG CLAUDE_CODE
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE} && npm cache clean --force

# A devcontainer base (Microsoft's `mcr.microsoft.com/devcontainers/{base,typescript-node,python,rust,
# go}`) with githost's layer: githost-runner, Claude Code, githost's plugin, gh and its wrapper, the
# sshd `gh codespace ssh` lands in, tini and the trust script. A codespace whose devcontainer.json names
# one of these bases starts on it (lib's devcontainer.ts BASE_IMAGES). The base's own `vscode` user (uid 1000, sudo)
# is the agent, as its `remoteUser`; where a base names its uid 1000 otherwise (typescript-node's
# `node`), it's renamed. Its home is /home/agent, as on githost's own image, so an agent whose image
# changes between wakes finds every path it saved where it left it: githostd's record of its sessions'
# folders, and Claude Code's conversations, which are kept by their folder's path. /home/vscode is a
# link to it, for scripts that name the base's own. No browsers: they're our own image's, too large
# for every base.
FROM ${BASE} AS devcontainer
USER root
# The base's own ENV, such as where its Rust is, before any of ours: for the shells and sessions githostd starts, which
# begin from nothing (runner.rs `image_env`).
RUN mkdir -p /opt/githost && env -0 > /opt/githost/image-env
# Every zone a browser may say its person is in (clock.rs). Newer releases keep the older names, which Chrome still
# says for some, such as Asia/Calcutta, in a package of their own.
RUN apt-get update \
 && apt-get install -y --no-install-recommends bubblewrap ca-certificates curl git openssh-server socat sudo tini \
      tzdata $(apt-cache show tzdata-legacy > /dev/null 2>&1 && echo tzdata-legacy) \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/* && gh --version \
 && if ! id vscode > /dev/null 2>&1; then \
      old="$(id -nu 1000)" && usermod -l vscode "$old" && groupmod -n vscode "$old"; \
    fi \
 && usermod -d /home/agent -m vscode \
 && echo 'vscode ALL=(root) NOPASSWD:ALL' > /etc/sudoers.d/githost-vscode && chmod 0440 /etc/sudoers.d/githost-vscode \
 && test "$(id -u vscode)" = 1000 \
 && usermod -p '*' vscode && rm -f /etc/ssh/ssh_host_*
# In a layer of its own. Where the base has /home/vscode as a folder, one layer that swaps it for a link is an
# image Cloudflare can't prepare ("runtime image build failed", githost/githost#724): the folder has to be gone
# in the layer before.
RUN ln -s /home/agent /home/vscode
# As the agent stage's.
ARG GIT_LFS=3.8.1
COPY crates/githostd/git-lfs.sh /tmp/git-lfs.sh
RUN sh /tmp/git-lfs.sh ${GIT_LFS} && rm /tmp/git-lfs.sh
# As the agent stage: sshd takes keys only, and a gh ssh session's environment comes from githostd.
COPY crates/githostd/ssh-env.sh /etc/profile.d/githost-ssh-env.sh
RUN sed -i '1i . /etc/profile.d/githost-ssh-env.sh' /etc/bash.bashrc
# The base's own prompt names its person already (GITHUB_USER).
COPY crates/githostd/arrive.sh /tmp/arrive.sh
RUN cat /tmp/arrive.sh >> /home/agent/.bashrc && rm /tmp/arrive.sh # paths-ok: the image's own user
COPY --chmod=0755 crates/githostd/gh.sh /usr/local/bin/gh
COPY --chmod=0755 crates/githostd/docker.sh /usr/local/bin/docker
COPY --from=claude /usr/local/lib/node_modules/@anthropic-ai/claude-code /opt/githost/claude-code
RUN ln -sf /opt/githost/claude-code/bin/claude.exe /usr/local/bin/claude && claude --version
COPY --from=build /src/target/release/githost-runner /usr/local/bin/githost-runner
COPY plugins/githost /opt/githost/plugin
COPY --chmod=0755 crates/githostd/trust-intercept.sh /usr/local/bin/githost-trust-intercept
# githost-runner's glibc is the base's: a symbol it lacks fails the build here, not the codespace's start.
RUN ! ldd /usr/local/bin/githost-runner 2>&1 | grep 'not found'
# The entrypoint clears capabilities with it: a base without util-linux fails here, not at every start.
RUN /usr/bin/setpriv --version >/dev/null
USER vscode
ENV HOME=/home/agent USER=vscode LOGNAME=vscode SHELL=/bin/bash LANG=C.UTF-8 GITHOSTD_PLUGIN_DIR=/opt/githost/plugin
WORKDIR /home/agent
# Its capabilities cleared as the standard image's are, above.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/bin/setpriv", "--ambient-caps=-all", "--inh-caps=-all", "/usr/local/bin/githost-trust-intercept", "/usr/local/bin/githost-runner", "container"]
CMD []

# What's built without a target is everyone's.
FROM agent
