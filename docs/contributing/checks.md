---
title: How a change is checked
description: "For contributors: what runs before a change lands and what runs after, how the tests are chosen, what they can't see, and how to write one that holds up."
order: 21
---

# How a change is checked

Read this before you land a change, write a test, or change what either runs.

**A change gets a small check before it lands. Every suite runs on `main` afterward.** Running everything first was tried. It took about an hour of machine time, and `main` moved several times meanwhile, so a change that had passed had to be checked again. So the question before landing is "is this change sound by itself?", and "does everything still work together?" is asked of `main`, by a run nobody waits for. The price is that `main` can be red for a while, and it's worth it only while someone reads those runs and fixes what they find.

## Before it lands

`node scripts/check.ts` (`pnpm gate:quick` runs the same, after the source scans) compares your branch with `origin/main`. `--list` says what it would run.

- **Format and lint** of the files you touched, and **types** of their packages and of those that import them.
- **The tests nearest your change** (`scripts/bearing.ts`): the test files that import what you changed, or if none do, those that import what imports it. Also those named for its part of the code, since they often reach it over HTTP and import none of it: `apps/repo/src/merge/` has `merge.test.ts`.
- **Only the named ones, for a file that's near everything.** Past `SHARED` test files, being near says little, and the output says it did this. Every Worker's tests reach every file in it through its entry, so following imports to the end would run most of them for any change.
- **More where a miss would cost the most.** A change to `apps/repo` brings the alarm budgets and the list of tables an export accounts for, a migration brings the queries run on the real schema, and `crates/` brings clippy and the crate's own tests. A change to docs brings the tests that hold docs to the routes and tools they name.

`node scripts/gate.ts --preflight` runs the source scans alone, in seconds. Run it before any plain push: one cast in a test, pushed without it, once stopped everyone's landings for 40 minutes.

## What it can't see

- **A test that reaches your change over HTTP** without importing it or being named for it.
- **Anything only a running githost shows.** The API, web, sign-in and billing suites each serve one.
- **Two changes that each pass and break each other** through a third file.

When your change is mainly about one of these, run that suite: `node scripts/gate.ts --only billing`. And use what you built. No check here says whether a page is any good.

## Where the rest runs

| When                       | What                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------- |
| A pull request             | The check above (`.github/workflows/gate.yml`)                                                |
| A group in the merge queue | Types, lint and format of the merged result, which two good changes most often break together |
| A push to `main`           | Types, lint and format of everything, and a few unit tests (`push.yml`)                       |
| Each night                 | Every suite                                                                                   |
| Before a deploy            | Every suite, on the exact commit being deployed and not on `main`'s tip                       |

- **A test runs only if a suite in `scripts/gate.ts` takes it.** Two deploys went out on the word of a run that had left out 32 of the 34 files in `tests/system`. Give a suite a whole folder, not a list of files.
- **A web page's checks are found by page.** `tests/web/pages.json` says which checks request each page, and `gate.ts --plan` runs those your change reaches by imports. A change to `apps/auth/src` runs all of them, because any rule there can refuse any signed-in page, and no import shows it. Two rules hold only in a whole run: that every page is requested, and that no page's calls grow with what's stored.
- **Read a failure before you blame the change.** It may be a test of the old behavior, which goes to whoever changed it, or a fault in what deploys, which holds the deploy. A run refused before any test starts says nothing about the commit.

## Writing a test that holds up

- **Make what it needs.** A check that reads what an earlier one made passes in the suite and fails alone. Shared setup is a `once(async () => …)`, made by whichever check needs it first.
- **Don't wait until it passes.** A sleep or a retry hides a question about the code. What githost wrote in one call is visible to the next, so if it isn't, fix that. A wait after `git push` is fair, since what follows is asynchronous: wait for a signal that it's done, and fail if none comes.
- **Prove an absence where the state changes.** Sleeping and seeing nothing happen proves little. The merge queue settles a group in the transaction that records a check, so the read that first shows the check already shows what the queue decided.
- **`Date.now()` stands still during a request's own work.** Two things an agent does quickly can share a millisecond, so anything ordered by time needs something to break a tie.
- **What you set on a Durable Object is gone when it idles.** The runtime unloads it, and it comes back with the Worker's real ports and clock, so the test sees work undone and no error. Pass the test's ports on every request, as `apps/repo/test/inbox-domain.test.ts` does.
- **SQL in a string typechecks whatever it says.** After a merge that touches a `*-sql.ts` file, run that aspect's tests.
- **A fake server on tiny_http should answer `connection: close`.** It ties a thread to each open connection, so a client that keeps them open can leave a new one waiting for seconds.
- **`cargo test --workspace` stops at the first crate that fails.** `--no-fail-fast` shows them all.

## How the TypeScript is held strict

[AGENTS.md](../../AGENTS.md) has the standards and their reasons. `tsconfig.base.json` and `.oxlintrc.json` hold most of them, and `scripts/sources.ts` refuses JavaScript, a double cast and any comment that turns a check off. A few things the checker doesn't tell you:

- **A type guard can hide a change from it.** After a value went from `null` to `undefined`, a filter written `(t): t is number => t !== null` kept every `undefined`, and nothing complained. After a change like that, search for `is number =>` and guards like it.
- **An export that's `undefined` when a module loads** is usually an import cycle. Put what both files need in a third.
- **When a value is certain by construction,** use a function that throws and says what went wrong, not `!`.
- **`packages/lib` imports nothing from a Worker.** A Worker passes in what lib needs.
- **Types for Workers are imported, not ambient,** but Vitest's plugin expects globals. Each Worker's tests carry `vitest-globals.d.ts` and `env.d.ts` to supply just those.
