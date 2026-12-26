---
title: Building locally
description: "For contributors: what the install and the first build do, how long they take, and the per-user cache that lets a new checkout reuse built engine and runner binaries."
order: 2
---

# Building locally

What runs to check a change is in [How a change is checked](checks.md).

`pnpm install --frozen-lockfile` installs the JavaScript dependencies and fetches the Rust crates. It never compiles. When another of your checkouts has already built the engine and runner from the same Rust sources, the install copies them from the bin cache (below). Otherwise it leaves them for the first build.

`pnpm build`, or the first `pnpm serve:system`, builds whatever is missing:

- the native engine and CI runner (Rust, release profile with thin LTO);
- the WebAssembly (`wire.wasm`, `commit.wasm`);
- the Workers, the web UI (Astro) among them.

They build in parallel. The engine and runner are almost all of the time: about 2½–4 minutes from a cold start on a laptop-class machine. Everything else finishes underneath them. `GITHOST_SKIP_PREBUILD=1` makes the install skip even the copy.

`pnpm test` runs every package's own tests, with no cargo. The Rust tests are `pnpm test:rust` (`cargo test --workspace`). Run them when you change `crates/`, `Cargo.toml` or `Cargo.lock`. They compile the whole workspace's test profile, which the bin cache doesn't hold.

Vitest keeps the modules it has transformed in `node_modules/.vitest-cache`, in a folder per day. The first run after a day is over removes that day's folder (`scripts/test-cache.ts`), so the cache doesn't grow, and deleting it by hand only makes the next run slower.

## Reusing built binaries across checkouts

Most commits don't touch the Rust sources, so a fresh clone would otherwise compile identical binaries again. The build keeps the engine and runner it compiles in a per-user cache, and a later checkout of the same Rust sources copies them instead of running cargo. When several checkouts miss the same sources at once, one compiles and the others wait for it, however long it takes. While building, it rewrites its lock every 30 seconds. A lock that stays silent for five minutes, because its builder was killed or hung, is taken over:

- **Where:** `$XDG_CACHE_HOME/githost/bin` if `XDG_CACHE_HOME` is set, else `~/Library/Caches/githost/bin` on macOS, `%LOCALAPPDATA%\githost\bin` on Windows, and `~/.cache/githost/bin` elsewhere. Each entry is about 33 MB for the pair. The four most recently used entries of each binary are kept, and entries unused for a week are removed.
- **When it's used:** an entry is keyed by the source hash of the binary's inputs (`Cargo.toml`, `Cargo.lock`, `.cargo/` and the crate's sources), the host triple and the compiler. Serve checks the hash the binary reports before starting it. A build with flags the hash doesn't cover (`RUSTFLAGS`, `CARGO_PROFILE_*` and the like) neither reads nor fills the cache.
- **What fills it:** only your own builds. Nothing is ever downloaded into it. The build creates the directory readable only by you. It won't use the directory, or any binary in it, if it's owned by another user or writable by group or others, and then it compiles as usual.
- **Turning it off:** `GITHOST_BIN_CACHE=off pnpm install --frozen-lockfile` (also for `pnpm serve:system` and `node scripts/build.ts`). `GITHOST_BIN_CACHE=<dir>` puts it in another directory you own, which keeps the 40 newest entries. Several checkouts on one machine, such as a team of agents working as one user, can share one directory that way.

To force a full native build, turn the cache off, or delete the cache directory.

Two other ways to make builds faster were tried:

- **Link-time optimization off in a release** made the engine's last step much shorter, and pushes of a large repository 20 to 40% slower, so releases keep it. Local builds turn it off (`CARGO_PROFILE_RELEASE_LTO=off`), so your engine isn't the one a deploy runs. To time the engine, time the image's.
- **sccache** can't cache a `bin` crate, and the engine and the runner are what cost the most.

## Test serves share the machine

When several checkouts share a machine and set a shared binary cache (`GITHOST_BIN_CACHE`), their heavy runs take turns: a gate's suites and build, and each serve. At most four run at once, the rest wait in the order they asked, and each gets its share of the cores. The queue is a `turns` folder beside the cache's directory, and a number in a `turns-at-once` file beside that changes the four. Tests run by Vitest have a queue of their own, so they don't wait behind a serve. A serve someone keeps open (`pnpm serve:system`, `pnpm acceptance:serve`) holds its turn only until it's ready, and whatever runs inside a turn takes none of its own. With no shared cache set, as on your own machine or a CI runner, nothing waits. `GITHOST_TURNS_DIR=off` turns turns off anywhere, as for a deploy, and `GITHOST_TURNS_DIR=<dir>` keeps the queue in another folder (`scripts/turns.ts`).

## What a serve logs

A request that succeeds logs nothing, in the Workers or the engine, except an MCP client's handshake and tool list, which log what the client advertised. Failures, refusals and maintenance jobs (a repack, a reclaim) log a line. For measuring, `GITHOST_ENGINE_TIMINGS=1` makes the engine time each step of a push (receive, check, store), each upload part and each search index run. `GITHOST_COUNT_SUBREQUESTS=1` makes `pnpm serve:system` count each request's subrequests, which `tests/system/subrequests.ts` compares with what its route declares.

## List a release

[`releases.json`](../../releases.json) is how a githost already running hears of a newer one: each reads the copy on
GitHub about once a day ([why GitHub](../selfhost/upgrading.md#hear-of-a-newer-version)). Add the release at the top, in
the same commit as its part of the [changelog](../../CHANGELOG.md), and publish that commit. A deploy of exactly that
commit calls itself by the release's name.

```json
{
  "version": "1.3.0",
  "date": "2027-01-31",
  "changes": "Anybody signed in could read a private repository's branch names.",
  "before": "Make a new R2 token first.",
  "security": { "since": "1.1.0" }
}
```

- **`changes`** is a sentence for whoever runs a githost: what it changes for them or, for a security fault, what
  somebody could have done with it. It's shown as text.
- **`before`**, only when there is something: what they have to do before updating.
- **`security`**, only when it fixes a security fault: the first release that has the fault. Whoever runs one from there on is
  notified, and Home says so until they update. Nobody else is.

**A security entry says what somebody could have reached, and who could, and to update to close it. Never how.** It goes
in the release that carries the fix, and that release is published once githost.ai runs the fix. The fix's commit is
public from the moment it lands, so the sentence adds little for an attacker, and it's what tells whoever runs a githost
to update. A fix kept private because it was urgent follows the same rule once it ships. Ask architect first only when
updating doesn't close the fault by itself, such as data to put right or a step to take by hand. Then the entry's
`before` says what to do, and that wording gets a second read.

Every githost already running reads this file, however old it is, so never rename or remove a field.
