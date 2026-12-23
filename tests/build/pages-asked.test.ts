// A new page is held to a ceiling and requested by the web suite, or its author hears so before it lands: the suite says it
// only at the end of a whole run, and main went red on agents/[...name]/goals.astro past every check (2026-12-23).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pageProblems, pageRoutes } from "../web/budget.ts";

const root = join(import.meta.dirname, "../..");
const { files } = pageRoutes(join(root, "apps/web/src/pages"));
const asks = readFileSync(join(root, "tests/web/run.ts"), "utf8");

void test("every page has a ceiling, and the web suite asks for it", () => {
  assert.deepEqual(pageProblems(files, asks), []);
});

void test("a page nobody asks for is named, and so is one with no ceiling", () => {
  const page = "agents/[...name]/never-asked.astro";
  const said = pageProblems([...files, page], asks);
  assert.deepEqual(
    said.filter((s) => s.includes(page)),
    [
      `unaudited page: ${page} (add it to CEILINGS in tests/web/budget.ts)`,
      `never requested: ${page} (nothing in tests/web/run.ts asks for /never-asked: request it at its worst case)`,
    ],
  );
});
