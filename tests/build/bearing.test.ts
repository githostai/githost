// scripts/bearing.ts: the tests that bear on a change, on a small tree made here and on this one.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  bearing,
  callersOf,
  importersOf,
  SHARED,
  imageSuites,
  poolsOn,
  rowsReached,
  unrun,
} from "../../scripts/bearing.ts";

/** A checkout holding `files`, by path. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "bearing-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const root = tree({
  "packages/lib/package.json": `{"name":"@x/lib","exports":{"./*":"./src/*.ts"}}`,
  "packages/lib/src/time.ts": "export const now = 1;",
  "apps/a/package.json": `{"name":"@x/a"}`,
  "apps/a/src/index.ts": `import "./merge/merge-ops.ts"; import "./merge/merge-sql.ts"; import "./word.ts";`,
  "apps/a/src/merge/merge-ops.ts": `import { now } from "@x/lib/time"; import "./merge-sql.ts"; export { now };`,
  "apps/a/src/merge/merge-sql.ts": `import "./0001.sql";`,
  "apps/a/src/merge/0001.sql": "",
  "apps/a/src/word.ts": "",
  "apps/a/test/ops.test.ts": `import "../src/merge/merge-ops.ts";`,
  "apps/a/test/merge-http.test.ts": `import "./world.ts";`,
  "apps/a/test/world.ts": `import "../src/index.ts";`,
  ...Object.fromEntries(
    Array.from({ length: SHARED }, (_, i) => [
      `apps/a/test/w${String(i)}.test.ts`,
      `import "./world.ts";`,
    ]),
  ),
});
const ran = (...files: string[]): string[] => bearing(root, files).run;

void test("a file runs the tests nearest by imports, and those named for its part", () => {
  assert.deepEqual(ran("apps/a/src/merge/merge-sql.ts"), [
    "apps/a/test/merge-http.test.ts",
    "apps/a/test/ops.test.ts",
  ]);
  // Across packages, and through a migration's import.
  assert.deepEqual(ran("packages/lib/src/time.ts"), [
    "apps/a/test/ops.test.ts",
  ]);
  assert.ok(
    ran("apps/a/src/merge/0001.sql").includes("apps/a/test/ops.test.ts"),
  );
});

void test("a test that names a file runs for it and for all it imports, however near other tests are", () => {
  const named = tree({
    "apps/a/package.json": `{"name":"@x/a"}`,
    "packages/lib/package.json": `{"name":"@x/lib"}`,
    "scripts/entry.ts": `import "./lib.ts";`,
    "scripts/lib.ts": `import "./leaf.ts";`,
    "scripts/leaf.ts": "",
    "scripts/image.Dockerfile": "COPY scripts/entry.ts /",
    "tests/data/lib.test.ts": `import "../../scripts/lib.ts";`,
    "tests/data/image.test.ts": `const ENTRY = "scripts/entry.ts"; const FILE = "scripts/image.Dockerfile";`,
  });
  const runs = (...files: string[]): string[] => bearing(named, files).run;
  // lib.ts has a nearer test, which still runs; the one that reads what entry.ts imports runs too.
  assert.deepEqual(runs("scripts/leaf.ts"), [
    "tests/data/image.test.ts",
    "tests/data/lib.test.ts",
  ]);
  assert.deepEqual(runs("scripts/image.Dockerfile"), [
    "tests/data/image.test.ts",
  ]);
});

void test("a test that names a script runs for what the script names in turn, and the types in it", () => {
  const made = tree({
    "apps/a/package.json": `{"name":"@x/a"}`,
    "packages/lib/package.json": `{"name":"@x/lib"}`,
    "scripts/make.ts": `const ENTRY = "apps/a/src/entry.ts";`,
    "apps/a/src/entry.ts": `import type { Shape } from "./shape.ts";`,
    "apps/a/src/shape.ts": "",
    "apps/a/src/other.ts": "",
    "apps/a/test/made.test.ts": `execFileSync("node", ["scripts/make.ts", "--check"]);`,
  });
  const runs = (file: string): string[] => bearing(made, [file]).run;
  assert.deepEqual(runs("apps/a/src/shape.ts"), ["apps/a/test/made.test.ts"]);
  assert.deepEqual(runs("apps/a/src/other.ts"), []);
});

void test("a test that names a folder runs for every file in it, and for none beside it", () => {
  const read = tree({
    "packages/lib/package.json": `{"name":"@x/lib"}`,
    "apps/a/package.json": `{"name":"@x/a"}`,
    "apps/a/src/pages/one.astro": "",
    "apps/a/src/styles/base.css": "",
    "apps/a/public/robots.txt": "",
    "apps/a/test/tokens.test.ts": `const SRC = new URL("../src/", import.meta.url);`,
    "apps/a/test/styles.test.ts": `readdirSync(new URL("../src/styles/", import.meta.url));`,
  });
  assert.deepEqual(bearing(read, ["apps/a/src/pages/one.astro"]).run, [
    "apps/a/test/tokens.test.ts",
  ]);
  assert.deepEqual(bearing(read, ["apps/a/src/styles/base.css"]).run, [
    "apps/a/test/styles.test.ts",
    "apps/a/test/tokens.test.ts",
  ]);
  assert.deepEqual(bearing(read, ["apps/a/public/robots.txt"]).run, []);
});

void test("a test file runs itself; styles, words and a deleted file run none", () => {
  assert.deepEqual(ran("apps/a/test/w1.test.ts"), ["apps/a/test/w1.test.ts"]);
  assert.deepEqual(
    ran("apps/a/src/a.css", "README.md", "apps/a/src/gone.ts"),
    [],
  );
});

void test("a type-only import runs no test, and its types are still checked", () => {
  const typed = tree({
    "apps/a/package.json": `{"name":"@x/a"}`,
    "packages/lib/package.json": `{"name":"@x/lib"}`,
    "apps/a/src/shape.ts": "export interface Shape { n: number }",
    "apps/a/test/user.test.ts": `import type { Shape } from "../src/shape.ts";`,
  });
  assert.deepEqual(bearing(typed, ["apps/a/src/shape.ts"]).run, []);
  assert.deepEqual(importersOf(typed, ["apps/a/src/shape.ts"]), [
    "apps/a/test/user.test.ts",
  ]);
});

void test("a file too many tests are near to runs none of them, and is named", () => {
  const { run, shared } = bearing(root, ["apps/a/src/word.ts"]);
  assert.deepEqual(run, []);
  assert.deepEqual(shared, [
    { file: "apps/a/src/word.ts", reached: SHARED + 1 },
  ]);
});

void test("the files that import a changed one, directly or through others, are those whose types it can break, a deleted one's too", () => {
  const chain = tree({
    "apps/a/package.json": `{"name":"@x/a"}`,
    "apps/b/package.json": `{"name":"@x/b"}`,
    "packages/lib/package.json": `{"name":"@x/lib"}`,
    "apps/a/src/claim.ts": "export interface Claim { for: string }",
    "apps/a/src/client.ts": `import type { Claim } from "./claim.ts"; export const claim = (c: Claim) => c;`,
    "apps/b/src/caller.ts": `import { claim } from "../../a/src/client.ts"; claim({ for: "x" });`,
    "apps/b/src/apart.ts": "export const n = 1;",
  });
  assert.deepEqual(importersOf(chain, ["apps/a/src/claim.ts"]).sort(), [
    "apps/a/src/client.ts",
    "apps/b/src/caller.ts",
  ]);
  const lost = tree({
    "apps/a/package.json": `{"name":"@x/a"}`,
    "packages/lib/package.json": `{"name":"@x/lib"}`,
    "apps/a/src/b.ts": `import "./gone.ts";`,
  });
  assert.deepEqual(importersOf(lost, ["apps/a/src/gone.ts"]), [
    "apps/a/src/b.ts",
  ]);
});

void test("another app whose code runs a changed client is its caller, through a package too; one that reads its types isn't", () => {
  const calls = tree({
    "packages/rest/package.json": `{"name":"@x/rest","exports":{"./*":"./src/*.ts"}}`,
    "packages/rest/src/own.ts": `import * as Client from "@x/auth/box-client";`,
    "apps/auth/package.json": `{"name":"@x/auth","exports":{"./*":"./src/box/*.ts"}}`,
    "apps/auth/src/box/box-client.ts": "",
    "apps/auth/src/box/box-ops.ts": "",
    "apps/auth/src/other.ts": `import "./box/box-client.ts";`,
    "apps/api/package.json": `{"name":"@x/api"}`,
    "apps/api/src/routes.ts": `import "@x/rest/own"; import "@x/auth/box-ops";`,
    "apps/web/package.json": `{"name":"@x/web"}`,
    "apps/web/src/page.ts": `import type { Box } from "@x/auth/box-client";`,
  });
  const client = "apps/auth/src/box/box-client.ts";
  assert.deepEqual([...callersOf(calls, [client])], [["apps/api", [client]]]);
  // What isn't a client is found by its imports, or named as shared.
  assert.deepEqual([...callersOf(calls, ["apps/auth/src/box/box-ops.ts"])], []);
});

void test("here: api calls auth's codespace client, though no test of api's imports it", () => {
  const here = join(import.meta.dirname, "../..");
  const client = "apps/auth/src/codespace/codespace-client.ts";
  assert.deepEqual(callersOf(here, [client]).get("apps/api"), [client]);
});

void test("here: a webhook event runs the check of the types githost serves for mods", () => {
  assert.ok(
    bearing(join(import.meta.dirname, "../.."), [
      "packages/github-shapes/src/webhooks.ts",
    ]).run.includes("apps/hooks/test/mods.test.ts"),
  );
});

void test("here: an aspect's query file runs that aspect's tests, not its Worker's whole suite", () => {
  const { run } = bearing(join(import.meta.dirname, "../.."), [
    "apps/repo/src/protection/protection-sql.ts",
  ]);
  assert.ok(run.includes("apps/repo/test/protection.test.ts"));
  assert.ok(run.length <= 2 * SHARED, run.join(" "));
});

void test("a suite's file that a change edits is named as not run; a test that runs alone, and anything else, isn't", () => {
  assert.deepEqual(
    unrun([
      "tests/web/run.ts",
      "tests/api/goal.ts",
      "tests/system/merge.test.ts",
      "tests/build/bearing.test.ts",
      "tests/paths/paths.test.ts",
      "tests/ui/pngjs.d.ts",
      "tests/web/pages.json",
      "apps/web/test/ui.test.ts",
      "scripts/check.ts",
    ]),
    ["tests/web/run.ts", "tests/api/goal.ts", "tests/system/merge.test.ts"],
  );
});

void test("a change to an image is told of the tests that run inside it", () => {
  assert.deepEqual(imageSuites(["crates/runner/Dockerfile"]), ["job-image"]);
  assert.deepEqual(imageSuites(["crates/runner/src/job/actions.rs"]), [
    "job-image",
  ]);
  assert.deepEqual(imageSuites(["crates/runner/tests/image/node.yml"]), [
    "job-image",
  ]);
  assert.deepEqual(
    imageSuites(["crates/githostd/Dockerfile", "crates/githostd/gh.sh"]),
    ["codespace"],
  );
  assert.deepEqual(
    imageSuites([
      "crates/githostd/src/kit.rs",
      "crates/githostd/browsers/browsers.test.ts",
      "docs/using/ci.md",
    ]),
    [],
  );
});

// Both read folders and named them in a way bearing doesn't see: a screenshot in scripts/ reached main (2026-12-29), and
// a new page didn't bring the test that keeps its name from being a login.
void test("the web's tests that read whole folders run for a file in one", () => {
  const repo = join(import.meta.dirname, "../..");
  const run = (f: string) => bearing(repo, [f]).run;
  assert.ok(
    run("scripts/look.ts").includes("apps/web/test/no-capture.test.ts"),
  );
  assert.ok(
    run("apps/web/src/pages/a-new-page.astro").includes(
      "apps/web/test/routes.test.ts",
    ),
  );
});

void test("a change to a Worker that keeps rows brings the row ceilings, and its tests alone don't", () => {
  assert.equal(rowsReached(["apps/auth/src/goal/asker-sql.ts"]), true);
  assert.equal(
    rowsReached(["apps/repo/migrations/images/0004-payers.sql"]),
    true,
  );
  assert.equal(
    rowsReached([
      "apps/auth/test/workerd/asker.test.ts",
      "apps/web/src/lib/nav.ts",
      "docs/using/ci.md",
    ]),
    false,
  );
});

void test("what every test of a Workers pool runs on is found through the pool's config, and a Worker's source isn't", () => {
  const pool = tree({
    "packages/lib/package.json": `{"name":"@x/lib"}`,
    "packages/lib/test/forget.ts": "",
    "apps/a/package.json": `{"name":"@x/a"}`,
    "apps/a/vitest.config.ts": `setupFiles: ["../../packages/lib/test/forget.ts"], main: "./test/workerd/worker.ts"`,
    "apps/a/test/workerd/worker.ts": `import "./stand-in.ts"; import "../../src/index.ts";`,
    "apps/a/test/workerd/stand-in.ts": "",
    "apps/a/test/workerd/beside.ts": "",
    "apps/a/test/workerd/one.test.ts": "",
    "apps/a/src/index.ts": "",
    "apps/b/package.json": `{"name":"@x/b"}`,
    "apps/b/vitest.config.ts": `main: "./src/index.ts"`,
    "apps/b/src/index.ts": "",
  });
  for (const f of [
    "packages/lib/test/forget.ts",
    "apps/a/vitest.config.ts",
    "apps/a/test/workerd/worker.ts",
    "apps/a/test/workerd/stand-in.ts",
  ])
    assert.deepEqual(poolsOn(pool, [f]), ["apps/a"], f);
  for (const f of [
    "apps/a/test/workerd/beside.ts",
    "apps/a/test/workerd/one.test.ts",
    "apps/a/src/index.ts",
    "apps/b/src/index.ts",
  ])
    assert.deepEqual(poolsOn(pool, [f]), [], f);
});
