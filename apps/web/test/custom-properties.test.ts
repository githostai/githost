// Every custom property the web app reads is one something defines (githost/githost#381).
//
// A `var(--name)` whose property nobody sets makes the browser drop the whole declaration, silently:
// the page just loses a border, a fill or a size. A fallback doesn't make it right either: a
// `var(--name, X)` whose name is defined nowhere always draws X, and reads as if it drew a token that
// isn't there. So every name read in src/ must be defined somewhere in src/: in a stylesheet or an
// .astro <style> (`--name: …`), in a `style` attribute or object (`"--name": …`), or by a script
// (`setProperty("--name", …)`). It's static, so it sees rules no page renders yet.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const SRC = new URL("../src/", import.meta.url).pathname;

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.(css|astro|tsx?|html)$/.test(name)) yield path;
  }
}

/** What a file defines and reads: comments in CSS are prose, not code, so they're dropped. */
function properties(text: string): {
  defined: Set<string>;
  read: Set<string>;
} {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const defined = new Set<string>();
  const read = new Set<string>();
  // `--name: …` in CSS, `"--name": …` in a style object, `["--name" as string]: …` in TSX.
  for (const m of code.matchAll(
    /(--[a-zA-Z][\w-]*)["'`]?(?:\s+as\s+string\])?\s*:/g,
  ))
    defined.add(m[1] ?? "");
  for (const m of code.matchAll(/setProperty\(\s*["'`](--[\w-]+)/g))
    defined.add(m[1] ?? "");
  // A read, with or without a fallback: `var(--name)` or `var(--name, …)`.
  for (const m of code.matchAll(/var\(\s*(--[\w-]+)\s*[,)]/g))
    read.add(m[1] ?? "");
  return { defined, read };
}

/** Each name read in src/ that nothing in src/ defines, with the files that read it. */
function undefinedReads(root: string): Map<string, string[]> {
  const defined = new Set<string>();
  const readBy = new Map<string, string[]>();
  for (const path of files(root)) {
    const p = properties(readFileSync(path, "utf8"));
    for (const n of p.defined) defined.add(n);
    for (const n of p.read)
      readBy.set(n, [...(readBy.get(n) ?? []), relative(root, path)]);
  }
  return new Map([...readBy].filter(([n]) => !defined.has(n)));
}

void test("every custom property the app reads is defined somewhere", () => {
  const missing = undefinedReads(SRC);
  assert.deepEqual(
    [...missing].map(([n, fs]) => `${n} (read in ${fs.join(", ")})`),
    [],
    "a var() names a custom property nothing defines: use a token from styles/tokens.css, or define it",
  );
});

void test("the check sees what it's for", () => {
  // Read with no fallback, and with one: both undefined.
  const p = properties(
    ".a { border: 1px solid var(--border-attention); color: var(--fg-x, red); }",
  );
  assert.deepEqual([...p.read], ["--border-attention", "--fg-x"]);
  assert.deepEqual([...p.defined], []);
  // Each way of defining one.
  assert.deepEqual(
    [
      ...properties(
        ':root { --a: 1px; } <div style="--b: 2"/> {{ "--c": 3 }} {{ ["--d" as string]: "4" }} el.style.setProperty("--e", v)',
      ).defined,
    ],
    ["--a", "--b", "--c", "--d", "--e"],
  );
  // A comment that mentions a name neither defines nor reads it.
  const c = properties("/* --gone: was var(--gone) */ .a { gap: 0; }");
  assert.equal(c.defined.size + c.read.size, 0);
});
