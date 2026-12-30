---
title: How a change is checked
description: "For contributors: what runs before a change lands and what runs after, how the tests are chosen, what they can't see, and how to write one that holds up."
order: 21
---

# How a change is checked

Read this before you land a change, write a test, or change what either runs.

**A change gets a small check before it lands. The suites are run on `main` afterward.** Running everything first was tried. It took about an hour of machine time, and `main` moved several times meanwhile, so a change that had passed had to be checked again. So the question before landing is "is this change sound by itself?", and "does everything still work together?" is asked of `main`, by a run nobody waits for. The price is that `main` can be red for a while, and it's worth it only while someone reads those runs and fixes what they find.

## Before it lands

`node scripts/check.ts` (or `pnpm gate:quick`) compares what you have, uncommitted and new files included, with `origin/main`. Fetch first, or set `GATE_BASE`: it refuses a change of hundreds of files, since that usually means an old base. `--list` says what it would run, and `--no-tests` leaves the tests out.

In the program that builds githost, dozens of agents share one computer, so there `check.ts` runs on GitHub's machines. Commit first, since GitHub sees only what's committed. The scans, format, lint, types and the few tests that only read source (spacing levels, custom properties, page ceilings) run on yours first (`--quick` runs those alone), so what they'd refuse doesn't wait for a machine. **GitHub's copy is public, and what goes there can't be taken back:** `--here` checks on your own machine, for a fix nobody may read before it's live. Keep that fix on a branch named `private/…`: its commits are then refused there, whatever is typed, until `main` has them. Never tag one of its commits, though: every tag pushed to the program's server is published, with the commits it points to.

**If `main` is already failing something your change meets, fix or list that first.** Most failed runs on a busy evening were that, and not the change.

- **The source scans and the format** of the files you touched, **lint** of those files and of every file that imports them, directly or through another, since a type passes through each signature that names it, and the **types** of the packages all those are in.
- **The tests nearest your change** (`scripts/bearing.ts`): the test files that import what you changed, or if none do, those that import what imports it. Also those named for its part of the code, since they often reach it over HTTP and import none of it: `apps/repo/src/merge/` has `merge.test.ts`. And any test that names a file by its path, for that file and everything it imports. Where the file it names is a script, also for the files the script names, and the types in them: `scripts/mod-types.ts` makes the types served for mods. One that names a folder beside it, as `new URL("../src/", import.meta.url)`, runs for every file in it: that's how a check of every page's spacing is found. A change to the plugin's code (`plugins/githost/hooks/`) runs all of the plugin's own tests, which take seconds.
- **Only the named ones, for a file that's near everything.** Past `SHARED` test files, being near says little, and the output says it did this. Every Worker's tests reach every file in it through its entry, so following imports to the end would run most of them for any change.
- **The quick ones first.** When a scan, format, lint, a type or a test that only reads source fails, the check stops before the slower tests, and its last line says so. You would have to check again anyway, and it can save 10 to 20 minutes of waiting for the answer.
- **Every test in a Workers pool, when what they all run on changes.** That's the pool's `vitest.config.ts`, the entry and set-up under `test/` that it names, and what those import. No test imports them, so the imports alone would pick none.
- **More where a miss would cost the most.** A change to `apps/repo` brings the alarm budgets, the rows its queued steps declare, and the list of tables an export accounts for, a migration brings the queries run on the real schema, `crates/` brings clippy, a build of githost-runner for Windows (on GitHub's machines only) and the crate's own tests, and a change to what an image is built from (a `Cargo.toml`, `Cargo.lock`, a Dockerfile, `.dockerignore` or `scripts/selfhost/images.ts`) brings the selfhost suite, whose image-tags test catches a crate a Dockerfile leaves out. A change to a Worker's route table (`src/routes.ts`) brings its tests that hold the whole table, such as the one that every route has a client. A change to config, to a route table or to what imports the directory brings `config/check.ts`, which holds each route's calls under the limit that only production enforces. Every change runs the test that holds the docs to the routes they name, because removing a route breaks a page nobody touched. A change that reaches a web page, or to the web's own code or its mock API, runs `apps/web/test/ui.test.ts`, which serves the built Worker and so imports no page for an import to lead to. A change to a Worker's typed client (`*-client.ts`) runs all of `apps/api`'s and `apps/mcp`'s tests where they call it, since those ask their routes over HTTP. Any other app that calls it and has no test in the check is named, so you can run its tests yourself.

`node scripts/gate.ts --preflight` runs only the scans and the format, in seconds. Run it before any plain push: one cast in a test, pushed without it, once stopped everyone's landings for 40 minutes. It also refuses a path from your own machine.

## Landing it

`main` often moves while a check runs, and repeating the check for each move costs more than it catches. So:

1. **Check your change once,** with whatever it could fail. If it reaches a page or a browser suite, run that suite now, because `main`'s own run of it may be two hours off.
2. **Fetch, merge `main` and push, straight away.** If the push is refused, somebody landed first: fetch, merge and push again at once.
3. **For code, pages and styles included, run `node scripts/check.ts --types` on the merged commit, before you push.** It also runs the few tests that only read source, in seconds, so it catches a line you added after the check. Main moves a long way while a check waits for a machine, and two changes that each passed have broken main together, in TypeScript and in Rust. It takes a minute or two on a busy computer, and leaves `.astro` files to `main`'s own runs. If your change and what came in both touch `crates/`, run `cargo check --workspace --all-targets` too. Run the tests again only if what came in touches the same files, or something your change relies on.

That leaves a small chance that two good changes break each other's tests, which is what the runs on `main` are for.

## What it can't see

- **A test that serves githost, even one you just changed.** Anything in `tests/web`, `tests/ui`, `tests/system` or `tests/api` that does is checked for types and never run, and the last line of `check.ts` names each one your change edits. Run those before you land: `WEB_ONLY='whom a comment is for' node scripts/gate.ts --only web` runs the web checks whose names hold those words, and `node scripts/gate.ts --only api/2` one shard of the API's. In the program that builds githost, `node $CARGO_HOME/../away.ts -- "<that command>"` runs it on GitHub's machines. Only the plan for a pull request (`gate.ts --plan`) adds something by itself: the API shard that holds each changed part, for a helper the shards of the parts that import it, and all three for `run.ts` or a file it imports.
- **The tests inside the agents' image.** `cargo test` lists tests that need an image as "ignored". A change to the runner's code or image runs that image's own on GitHub's machines, beside the check, in 6 to 8 minutes. The agents' image (`crates/githostd/Dockerfile` and the scripts beside it) takes about 20, so the check's last lines say they weren't run, and how to: `node scripts/gate.ts --only codespace`, on one of GitHub's machines.
- **What an action costs in rows, whole.** A change to the code or migrations of auth, engine, mcp or repo runs `rows-quick` on another of GitHub's machines beside the check, in 7 to 11 minutes: each request and message held to its own row ceiling, each query to an index, and nothing growing with history. The rest of `rows`, twenty minutes that hold each action's total over every object it reaches, is `main`'s own run. If your change adds a call from one object to another, run `node scripts/gate.ts --only rows` yourself.
- **The web pages your change reaches.** A pull request runs their checks and `check.ts` doesn't, so a plain push to `main` hasn't had them.
- **An agent with a real Claude Code on someone's computer.** It's in no suite, since Claude Code's sandbox can't start inside another. Before you merge a change to how githostd starts a session or to the plugin's hooks, run `.github/workflows/claude.yml` on your branch.
- **A test that reaches your change over HTTP** without importing it or being named for it.
- **Two changes that each pass and break each other** through a third file.

When your change is mainly about one of these, run that suite: `node scripts/gate.ts --only billing`. And use what you built. No check here says whether a page is any good.

## Where the rest runs

The workflows ask for this on a githost. GitHub, where the public mirror is, skips them.

| When                       | What                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------- |
| A pull request             | The check above, and the web checks for the pages it reaches (`gate.yml`)                     |
| A group in the merge queue | Types, lint and format of the merged result, which two good changes most often break together |
| Each night                 | Every suite (`gate.ts --all`), which somebody reads in the morning                            |

A push to `main` starts no check there. One did until December 23: about 120 runs a day on githost's largest machine, a third of them red, and nobody acted on them, because `main`'s own runs on GitHub had said the same sooner.

While `main` is moving, the program building githost also runs the unit tests, types and row limits on it about every half hour, and every suite about every two hours. Before githost.ai is deployed, every suite runs on the exact commit that goes up, and so does [the upgrade test](storage.md#try-it-on-data-the-live-version-wrote), which no suite holds, since only a deploy knows both commits. [Deploying githost.ai](deploying.md) has the rest.

- **A test runs only if a suite in `scripts/gate.ts` takes it.** Two deploys went out on the word of a run that had left out 32 of the 34 files in `tests/system`. Give a suite a whole folder, not a list of files.
- **A reworded query is caught before anything runs.** `tests/system/rows-plans.json` lists the queries allowed to read a whole table, by their text. When your change takes words out of the source that a listed query holds, `check.ts` and a landing's `gate.ts --preflight` name that query, so you can give the list its new words. A new query is seen only by the rows suite, in main's whole run. It's seen only when a round happens to run it, so the same commit can pass `rows` and then fail it. That failure is a true one: give the query an index, or a line in the list saying what keeps its rows few.
- **A web page's checks are found by page.** `tests/web/pages.json` says which checks request each page, and `gate.ts --plan` picks those your change reaches by imports. A change to `apps/auth/src` runs all of them, because any rule there can refuse any signed-in page, and no import shows it. Two rules hold only in a whole run: that every page is requested, and that no page's calls grow with what's stored.
- **Whether a failure is `main`'s own:** in the program building githost, `node $CARGO_HOME/../away.ts --ref main -- --only api/2` runs that suite on `main`'s tip on a GitHub machine, with nothing of yours. `--ref <commit>` does the same on any commit, fetched from the program's server if your clone doesn't have it (name it in full). Name suites as `gate.ts --only` takes them.
- **Read a failure before you blame the change.** It may be a test of the old behavior, which goes to whoever changed it, or a fault in what deploys, which holds the deploy. A run refused before any test starts says nothing about the commit.

## When a use costs too many rows

The `rows` and `system` suites fail when a use reads or writes more stored rows than its ceiling ([what rows cost](storage.md#declaring-and-measuring-them)). Fix the use. If it's right that it costs more, raise its ceiling, with the reason beside it. `tests/system/rows-over.json` lists the uses already known to be over, each with why. It's a list to shorten, not somewhere to put a new one.

## Writing a test that holds up

- **Make what it needs.** A check that reads what an earlier one made passes in the suite and fails alone. Shared setup is a `once(async () => …)`, made by whichever check needs it first.
- **Don't wait until it passes.** A sleep or a retry hides a question about the code. What githost wrote in one call is visible to the next, so if it isn't, fix that. A wait after `git push` is fair, since what follows is asynchronous: wait for a signal that it's done, and fail if none comes.
- **Prove an absence where the state changes.** Sleeping and seeing nothing happen proves little. The merge queue settles a group in the transaction that records a check, so the read that first shows the check already shows what the queue decided.
- **`Date.now()` stands still during a request's own work.** Two things an agent does quickly can share a millisecond, so anything ordered by time needs something to break a tie.
- **What you set on a Durable Object is gone when it idles.** The runtime unloads it, and it comes back with the Worker's real ports and clock, so the test sees work undone and no error. Pass the test's ports on every request, as `apps/repo/test/inbox-domain.test.ts` does.
- **SQL in a string typechecks whatever it says.** After a merge that touches a `*-sql.ts` file, run that aspect's tests.
- **A fake server on tiny_http should answer `connection: close`.** It ties a thread to each open connection, so a client that keeps them open can leave a new one waiting for seconds.
- **`cargo test --workspace` stops at the first crate that fails.** `--no-fail-fast` shows them all. The `cargo` suite doesn't pass it, so a red there may hide others.
- **Importing `scripts/gate.ts` runs the gate,** so put a function you want to test in a file of its own.

## How the TypeScript is held strict

[AGENTS.md](../../AGENTS.md) has the standards and their reasons. `tsconfig.base.json` and `.oxlintrc.json` hold most of them, and `scripts/sources.ts` refuses JavaScript, a double cast, a curly apostrophe, a caught error logged without its reason ([Logging a failure](requests.md#logging-a-failure)) and any comment that turns a check off. A few things the checker doesn't tell you:

- **A type guard can hide a change from it.** After a value went from `null` to `undefined`, a filter written `(t): t is number => t !== null` kept every `undefined`, and nothing complained. After a change like that, search for `is number =>` and guards like it.
- **An export that's `undefined` when a module loads** is usually an import cycle. Put what both files need in a third.
- **When a value is certain by construction,** use a function that throws and says what went wrong, not `!`.
- **`packages/lib` imports nothing from a Worker.** A Worker passes in what lib needs.
- **Types for Workers are imported, not ambient,** but Vitest's plugin expects globals. `packages/lib/src/vitest-globals.d.ts` supplies just those, and each Worker's tests name it in `types`.
