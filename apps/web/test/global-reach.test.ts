// Pages don't reach into components to restyle them (githost/githost#392).
//
// A page's scoped <style> that writes `:global(.something)` styles markup the page doesn't own: a
// component's insides, or another component's classes. It silently depends on that markup, so when
// the component changes the page breaks, and nobody sees it until someone looks at that page. If a
// page needs a component to look different, the component is missing a variant: add a prop, and its
// specimen on /-/ui. So in pages/ and layouts/:
// - the number of `:global(` only goes down: CEILING is today's count, and lowering it is part of
//   the change that removes one;
// - each one that stays says why, in a comment containing `global:` on its line or directly before
//   its rule (for example, placing a component in the page's own grid, or an icon the page draws).
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const SRC = new URL("../src/", import.meta.url).pathname;
const CEILING = 118;

function* astro(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* astro(path);
    else if (name.endsWith(".astro")) yield path;
  }
}

interface Reach {
  file: string;
  line: number;
  reason: boolean;
}

/** Each `:global(` in a file's <style> blocks, and whether a `global:` comment gives its reason. */
function reaches(text: string, file: string): Reach[] {
  const out: Reach[] = [];
  const lines = text.split("\n");
  for (const m of text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
    const start = m.index + m[0].indexOf(">") + 1;
    const css = m[1] ?? "";
    for (const g of css.matchAll(/:global\(/g)) {
      const at = start + g.index;
      const line = text.slice(0, at).split("\n").length;
      // The rule's prelude: back to the previous `}`, `{` or `;` (a comment there belongs to it).
      const before = css.slice(0, g.index);
      const from = Math.max(
        before.lastIndexOf("}"),
        before.lastIndexOf("{"),
        before.lastIndexOf(";"),
      );
      const prelude = before.slice(from + 1);
      const reason =
        /global:/.test(lines[line - 1] ?? "") || /global:/.test(prelude);
      out.push({ file, line, reason });
    }
  }
  return out;
}

const all = [
  ...astro(join(SRC, "pages")),
  ...astro(join(SRC, "layouts")),
].flatMap((p) => reaches(readFileSync(p, "utf8"), relative(SRC, p)));

void test("pages and layouts reach into components no more than they did", () => {
  assert.ok(
    all.length <= CEILING,
    `${all.length} :global( in pages and layouts, over the ceiling of ${CEILING}: give the component a variant instead`,
  );
  assert.equal(
    all.length,
    CEILING,
    `${all.length} :global( now, below the ceiling: lower CEILING in this test to ${all.length}, so it stays down`,
  );
});

void test("each reach that stays says why", () => {
  assert.deepEqual(
    all.filter((r) => !r.reason).map((r) => `${r.file}:${r.line}`),
    [],
    "a :global( with no `global:` comment: give the component a variant, or say why the page owns this",
  );
});

void test("the check sees what it's for", () => {
  const page = `<div/>
<style>
  .a :global(.btn) { color: red; }
  /* global: the page's own grid places the picker. */
  .b > :global(.picker) { grid-area: p; }
  .c :global(svg) { flex: none; } /* global: an icon the page draws */
</style>`;
  assert.deepEqual(
    reaches(page, "p.astro").map((r) => [r.line, r.reason]),
    [
      [3, false],
      [5, true],
      [6, true],
    ],
  );
});
