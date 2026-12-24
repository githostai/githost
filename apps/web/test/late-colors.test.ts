// lib/late-colors.ts: a diff that came without its colors, asked for again until it has them.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { colorLate } from "../src/lib/late-colors.ts";

// The slice of jsdom this test uses (the package ships no types here).
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => {
    window: { document: Document; DOMParser: typeof DOMParser };
  };
};

/** A diff of these files, each one line: colored, or plain. `again` is where the rest are. */
const diff = (files: Record<string, boolean>, again?: string): string =>
  `<div${again === undefined ? "" : ` data-colors="${again}"`}>${Object.entries(
    files,
  )
    .map(
      ([path, colored]) =>
        `<section class="file" data-path="${path}"><table class="code"><tbody><tr><td>1</td><td>${colored ? `<span class="t-k">const</span> a` : "const a"}</td></tr></tbody></table></section>`,
    )
    .join("")}</div>`;

/** The page's diff, once it has asked and been given `answers` in turn: which files have colors, and what it asked for. */
async function after(
  answers: readonly (string | null)[],
): Promise<{ colored: string[]; asked: string[] }> {
  const { window } = new JSDOM(diff({ a: false, b: false, c: false }, "/1"));
  const { document } = window;
  const asked: string[] = [];
  Object.assign(globalThis, {
    document,
    DOMParser: window.DOMParser,
    getSelection: () => null,
    fetch: (url: string): Promise<Response> => {
      const answer = answers[Math.min(asked.length, answers.length - 1)];
      asked.push(url);
      return Promise.resolve(
        typeof answer === "string"
          ? new Response(answer)
          : new Response(null, { status: 503 }),
      );
    },
  });
  const files = (): NodeListOf<HTMLElement> =>
    document.querySelectorAll<HTMLElement>(".file");
  await colorLate(files, "/1");
  return {
    colored: [...files()]
      .filter((f) => f.querySelector("span") !== null)
      .map((f) => f.dataset["path"] ?? ""),
    asked,
  };
}

void test("what isn't ready yet is asked for again, until it's all there", async () => {
  assert.deepEqual(
    await after([
      diff({ a: true, b: false, c: false }, "/2"),
      diff({ a: true, b: true, c: false }, "/3"),
      diff({ a: true, b: true, c: true }),
    ]),
    { colored: ["a", "b", "c"], asked: ["/1", "/2", "/3"] },
  );
});

void test("an answer that fails ends it, and what has its colors keeps them", async () => {
  assert.deepEqual(
    await after([diff({ a: true, b: false, c: false }, "/2"), null]),
    { colored: ["a"], asked: ["/1", "/2"] },
  );
});

void test("colors that never come are asked for only so often", async () => {
  const { colored, asked } = await after([
    diff({ a: true, b: false, c: true }, "/1"),
  ]);
  assert.deepEqual(colored, ["a", "c"]);
  assert.equal(asked.length, 6);
});
