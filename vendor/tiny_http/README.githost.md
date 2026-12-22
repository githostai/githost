# tiny_http 0.12.0, with one change of githost's

This is [tiny_http](https://github.com/tiny-http/tiny-http) 0.12.0 as published on crates.io (MIT or
Apache-2.0, by its contributors), with one change. The workspace's `Cargo.toml` patches it in for
crates.io's (`[patch.crates-io]`). The crate's examples, tests, benches and dev-dependencies are left
out, and its manifest allows the two warnings the released code gives; its `src` is otherwise as released. (`README.md` beside this one is tiny_http's own.)

## The change

`githost.patch` has it whole: one condition in `src/util/task_pool.rs`. `TaskPool::spawn` starts a
thread when no idle one is left for the task, counting the tasks already queued against the idle
threads.

## Why

tiny_http gives each connection a thread for as long as it's open. A thread woken for one still
counts as idle until it takes the lock, so as released, connections arriving together were all queued
for the same few idle threads, and those past them waited until another connection closed. In the
engine that's as long as a pack takes: beside four unshallows of a large repository, shallow clones
that take 0.4 s waited 128 s before the engine read their requests (githost/githost#807).

`a_burst_of_connections_is_read_at_once` (crates/engine/src/main.rs) holds it.

## What would let it go

An upstream release with this fixed, or the engine moving to a better-kept server; its `master` is the same as 0.12.0 here, as of 2026-12-22. Then
the workspace drops the patch and this folder. Sending the change upstream as a pull request on
GitHub is publishing outside the owner's accounts, which is a reserved call. It's left for the owner
to decide.
