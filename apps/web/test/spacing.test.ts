// Every padding, margin, gap and radius is a named level, or says why not (githost/githost#391).
//
// The levels are meanings (styles/tokens.css, "Spacing levels"), so choosing one says what two things
// are to each other. tests/ui/spacing.ts reads the source and finds what's off them;
// `node tests/ui/spacing.ts` prints the same list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ok, scan } from "../../../tests/ui/spacing.ts";

const SRC = new URL("../src/", import.meta.url).pathname;

void test("every padding, margin, gap and radius is a level, or has its reason", () => {
  assert.deepEqual(
    scan(SRC).map((f) => `${f.file}:${f.line} ${f.prop}: ${f.value}`),
    [],
    "give it the level it means (docs/contributing/ui.md, Spacing), or a /* spacing: … */ reason",
  );
});

void test("the probe tells a level from a raw value", () => {
  for (const v of ["var(--pad-row)", "0 auto", "calc(var(--space-pair) * -1)"])
    assert.equal(ok(v), true, v);
  for (const v of [
    "12px",
    "var(--space-3)",
    "0 0.5rem",
    "var(--space-inline) 3px",
  ])
    assert.equal(ok(v), false, v);
  assert.equal(ok("var(--radius-control)", "border-radius"), true);
  assert.equal(ok("4px", "border-radius"), false);
});
