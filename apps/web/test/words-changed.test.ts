// What's read to say which of a pull request's words are gone (githost#1095), and what's said when that can't be told.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Reads, wordsChanged } from "../src/lib/repo/words-changed.ts";

type File = Awaited<ReturnType<Reads["changedFiles"]>>["files"][number];
const file = (
  path: string,
  more: Partial<Pick<File, "status" | "oldPath" | "deletions">> = {},
): File => ({
  path,
  oldPath: null,
  status: "modified",
  additions: 1,
  deletions: 1,
  ...more,
});
/** A repository whose files are `texts` by "commit path", and how many reads it was asked for. */
function host(files: File[], texts: Record<string, string | undefined>) {
  let reads = 0;
  const code: Reads = {
    changedFiles: () => {
      reads++;
      return Promise.resolve({ files, mergeBase: "old" });
    },
    text: (_r, q) => {
      reads++;
      return Promise.resolve(texts[`${q.ref} ${q.path}`]);
    },
  };
  const read = () =>
    wordsChanged(code, "harbor/host", {
      number: 3,
      base: "main",
      head: "new",
      paths: files.map((f) => f.path),
    });
  return { read, code, reads: () => reads };
}

void test("a change with no page of words in it is asked nothing", async () => {
  const h = host([file("src/till.ts"), file("logo.png")], {});
  assert.equal(await h.read(), undefined);
  assert.equal(h.reads(), 0);
});

void test("files that aren't known yet, or are too many to all be known, are asked for", async () => {
  for (const paths of [
    undefined,
    Array.from({ length: 500 }, (_, i) => `src/a${String(i)}.ts`),
  ]) {
    const h = host([file("rates.html")], {
      "old rates.html": "<p>Open.</p><p>Wear a jacket.</p>",
      "new rates.html": "<p>Open.</p>",
    });
    const got = await wordsChanged(h.code, "harbor/host", {
      number: 3,
      base: "main",
      head: "new",
      paths,
    });
    assert.ok(got !== undefined && got !== "unread");
    assert.equal(got.pages[0]?.path, "rates.html");
  }
});

void test("a page that's only new has nothing to have lost", async () => {
  const h = host([file("a.html", { status: "added" })], {});
  assert.equal(await h.read(), undefined);
});

void test("the page that lost a sentence comes first, and a renamed one is read by its old name", async () => {
  const h = host(
    [
      file("front.html", { deletions: 9 }),
      file("rates.html", { status: "renamed", oldPath: "prices.html" }),
    ],
    {
      "old front.html": "<p>Open.</p>",
      "new front.html": "<p>Open.</p><p>Winter hours.</p>",
      "old prices.html": "<p>Open.</p><p>Wear a jacket.</p>",
      "new rates.html": "<p>Open.</p>",
    },
  );
  const got = await h.read();
  assert.ok(got !== undefined && got !== "unread");
  assert.deepEqual(
    got.pages.map((p) => [
      p.path,
      p.is === "compared" ? [p.words.gone, p.words.fresh] : p.is,
    ]),
    [
      ["rates.html", [["Wear a jacket."], []]],
      ["front.html", [[], ["Winter hours."]]],
    ],
  );
});

void test("a rule that's lost comes before a list whose every line was changed", async () => {
  const prices = (at: number): string =>
    Array.from(
      { length: 20 },
      (_, i) => `boat ${String(i)},${String(at + i)}.00`,
    ).join("\n");
  const h = host([file("prices.csv", { deletions: 20 }), file("rates.html")], {
    "old prices.csv": prices(80),
    "new prices.csv": prices(20),
    "old rates.html": "<p>Open.</p><p>Wear a jacket.</p>",
    "new rates.html": "<p>Open.</p>",
  });
  const got = await h.read();
  assert.ok(got !== undefined && got !== "unread");
  assert.deepEqual(
    got.pages.map((p) => p.path),
    ["rates.html", "prices.csv"],
  );
});

void test('a page whose sentence lost its "not" stands open before one with other words changed', async () => {
  const h = host([file("front.html", { deletions: 9 }), file("rates.html")], {
    "old front.html": "<p>Bring the boat back to the pier by dusk.</p>",
    "new front.html": "<p>Bring the boat back to the hut by dusk.</p>",
    "old rates.html": "<p>Children may not take a boat out alone.</p>",
    "new rates.html": "<p>Children may take a boat out alone.</p>",
  });
  const got = await h.read();
  assert.ok(got !== undefined && got !== "unread");
  assert.deepEqual(
    got.pages.map((p) => p.path),
    ["rates.html", "front.html"],
  );
});

void test("however many pages it changes, the reads stay the same, and the rest are counted", async () => {
  const many = Array.from({ length: 40 }, (_, i) => file(`p${String(i)}.md`));
  const h = host(many, {});
  const got = await h.read();
  assert.ok(got !== undefined && got !== "unread");
  assert.equal(got.more, 37);
  assert.equal(got.others.length, 5);
  assert.ok(got.others.every((o) => got.pages.every((p) => p.path !== o)));
  assert.ok(got.pages.every((p) => p.is === "unread"));
  assert.equal(h.reads(), 7);
});

void test("a read that fails says that it can't be told, and never that nothing is gone", async () => {
  const h = host([file("a.html")], {});
  const said = console.error;
  console.error = () => undefined;
  try {
    const got = await wordsChanged(
      { ...h.code, text: () => Promise.reject(new Error("engine: gone")) },
      "harbor/host",
      { number: 3, base: "main", head: "new", paths: ["a.html"] },
    );
    assert.equal(got, "unread");
  } finally {
    console.error = said;
  }
});
