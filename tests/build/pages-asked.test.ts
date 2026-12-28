// A new page is held to a ceiling and requested by the web suite, or its author hears so before it lands: the suite says it
// only at the end of a whole run, and main went red on agents/[...name]/goals.astro past every check (2026-12-23). The same
// for a server island, which the browser asks for apart from its page: main went red on WorkWords.astro (2026-12-26).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { islandsUsed, pageProblems, pageRoutes } from "../web/budget.ts";

const root = join(import.meta.dirname, "../..");
const { files, match } = pageRoutes(join(root, "apps/web/src/pages"));
const islands = islandsUsed(join(root, "apps/web/src"));
const asks = readFileSync(join(root, "tests/web/run.ts"), "utf8");

void test("every page has a ceiling, and the web suite asks for it", () => {
  assert.deepEqual(pageProblems(files, asks, islands), []);
});

void test("a page nobody asks for is named, and so is one with no ceiling", () => {
  const page = "agents/[...name]/never-asked.astro";
  const said = pageProblems([...files, page], asks, islands);
  assert.deepEqual(
    said.filter((s) => s.includes(page)),
    [
      `unaudited page: ${page} (add it to CEILINGS in tests/web/budget.ts)`,
      `never requested: ${page} (nothing in tests/web/run.ts asks for /never-asked: request it at its worst case)`,
    ],
  );
});

void test("an island nobody asks for is named, and so is one that isn't listed", () => {
  assert.ok(islands.includes("WorkWords"), islands.join(", "));
  assert.deepEqual(
    pageProblems(files, asks.replaceAll("WorkWords", ""), [
      ...islands,
      "NeverListed",
    ]),
    [
      "never requested: ../components/agents/WorkWords.astro (nothing in tests/web/run.ts asks for /_server-islands/WorkWords: request it at its worst case)",
      "unaudited island: NeverListed (add it to ISLANDS and CEILINGS in tests/web/budget.ts)",
    ],
  );
});

// The suite asked for a docs page as text and counted the request as the docs page's own, so every whole run said nobody
// had asked (2026-12-28).
void test("an address with an ending is the page that has it", () => {
  assert.equal(match("/docs/using/ci.txt"), "docs/[...slug].txt.ts");
  assert.equal(match("/docs/using/ci"), "docs/[...slug].astro");
  assert.equal(match("/docs"), "docs/[...slug].astro");
});
