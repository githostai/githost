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
    texts: (_r, q) => {
      reads++;
      return Promise.resolve(
        new Map(
          q.paths.flatMap((path) => {
            const text = texts[`${q.ref} ${path}`];
            return text === undefined ? [] : [[path, text] as const];
          }),
        ),
      );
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
  assert.equal(got.pages.length, 20);
  assert.equal(got.more, 20);
  assert.equal(got.others.length, 5);
  assert.ok(got.others.every((o) => got.pages.every((p) => p.path !== o)));
  assert.ok(got.pages.every((p) => p.is === "unread"));
  assert.equal(h.reads(), 3);
});

void test("a rule lost on the page that changed least stands open, whatever else changed", async () => {
  const lists = ["a", "b", "c", "d", "e"];
  const h = host(
    [
      ...lists.map((n) => file(`${n}.html`, { deletions: 30 })),
      file("rates.html"),
      file("gone.html", { status: "deleted", deletions: 4 }),
    ],
    {
      ...Object.fromEntries(
        lists.flatMap((n) => [
          [`old ${n}.html`, "<p>Open. Closed on Monday.</p>"],
          [`new ${n}.html`, "<ul><li>Open<li>Closed on Monday</ul>"],
        ]),
      ),
      "old rates.html": "<p>Open.</p><p>Wear a jacket.</p>",
      "new rates.html": "<p>Open.</p>",
    },
  );
  const got = await h.read();
  assert.ok(got !== undefined && got !== "unread");
  assert.deepEqual(
    got.pages.slice(0, 2).map((p) => p.path),
    ["gone.html", "rates.html"],
  );
  // The lists changed alike, though their words weren't the same: nothing is gone from any.
  const alike = got.pages[2];
  assert.ok(alike?.is === "compared");
  assert.deepEqual(alike.also, ["b.html", "c.html", "d.html", "e.html"]);
  assert.deepEqual([got.pages.length, got.more], [3, 0]);
});

void test("a footer changed on many pages is one entry, and a page where something else changed too stands before it", async () => {
  const names = Array.from({ length: 12 }, (_, i) => `p${String(i)}.html`);
  const own = (n: string, price: string, foot: string): string =>
    `<p>${n} costs ${price} for a day on the water.</p><p>Call us before ${foot} at the hut.</p>`;
  const h = host(
    names.map((n) => file(n)),
    Object.fromEntries(
      names.flatMap((n) => [
        [`old ${n}`, own(n, "$80", "six")],
        [
          `new ${n}`,
          own(
            n,
            n === "p7.html" ? "$undefined" : n === "p9.html" ? "$8" : "$80",
            "five",
          ),
        ],
      ]),
    ),
  );
  const got = await h.read();
  assert.ok(got !== undefined && got !== "unread");
  assert.deepEqual(
    got.pages.map((p) => [p.path, p.is === "compared" ? p.also.length : -1]),
    [
      ["p7.html", 0],
      ["p9.html", 0],
      ["p0.html", 9],
    ],
  );
});

void test("past the most text that's compared, a page is named as not compared", async () => {
  const long = `<p>${"Wear a jacket on the water. ".repeat(9_000)}</p>`;
  const names = Array.from({ length: 6 }, (_, i) => `p${String(i)}.html`);
  const h = host(
    names.map((n) => file(n)),
    Object.fromEntries(
      names.flatMap((n) => [
        [`old ${n}`, long],
        [`new ${n}`, long],
      ]),
    ),
  );
  const got = await h.read();
  assert.ok(got !== undefined && got !== "unread");
  const [same] = got.pages;
  assert.ok(got.pages.length === 1 && same?.is === "compared");
  assert.deepEqual(same.also, ["p1.html", "p2.html", "p3.html"]);
  assert.deepEqual([got.more, got.others], [2, ["p4.html", "p5.html"]]);
});

void test("a read that fails says that it can't be told, and never that nothing is gone", async () => {
  const h = host([file("a.html")], {});
  const said = console.error;
  console.error = () => undefined;
  try {
    const got = await wordsChanged(
      { ...h.code, texts: () => Promise.reject(new Error("engine: gone")) },
      "harbor/host",
      { number: 3, base: "main", head: "new", paths: ["a.html"] },
    );
    assert.equal(got, "unread");
  } finally {
    console.error = said;
  }
});

void test("what it was compared from, whether every file was listed, and what changed besides words are said", async () => {
  const texts = {
    "old rates.html": `<p>Open.</p><a href="/pay">Pay</a>`,
    "new rates.html": `<p>Open.</p><a href="/other">Pay</a>`,
  };
  const few = await host([file("rates.html")], texts).read();
  assert.ok(few !== undefined && few !== "unread");
  assert.deepEqual(
    [few.from, few.listed, few.besides],
    ["old", true, ["rates.html"]],
  );
  const many = [
    file("rates.html"),
    ...Array.from({ length: 99 }, (_, i) => file(`src/a${String(i)}.ts`)),
  ];
  const got = await host(many, texts).read();
  assert.ok(got !== undefined && got !== "unread");
  assert.equal(got.listed, false);
});
