import assert from "node:assert/strict";
import { test } from "node:test";
import {
  leftOutWhy,
  pagesFound,
  pagesQuery,
  passage,
  wikiNamed,
  wikisFound,
} from "../src/lib/wiki-search.ts";

const TERM = /(?:[^\s"]|"[^"]*"?)+/g;
const at = (line: string, word: string) => ({
  indices: [line.indexOf(word), line.indexOf(word) + word.length] as [
    number,
    number,
  ],
});

void test("a wiki's search is of its words: qualifiers and regexes are a code search's", () => {
  const r = pagesQuery(
    'deploy* OR "roll back" repo:a/b path:docs/ /ro+ll/',
    TERM,
  );
  assert.equal(r.q, 'deploy* OR "roll back"');
  assert.deepEqual(r.ignored, ["repo:a/b", "path:docs/", "/ro+ll/"]);
  assert.equal(pagesQuery("repo:a/b", TERM).q, null);
});

void test("a passage reads as words, its match marked", () => {
  const line = "  - [ ] Fix the status read";
  assert.deepEqual(passage(line, [at(line, "status")]), [
    ["Fix the ", false],
    ["status", true],
    [" read", false],
  ]);
  assert.deepEqual(passage("## Releases", [{ indices: [3, 11] }]), [
    ["Releases", true],
  ]);
});

void test("a match in what opens the line is still shown", () => {
  assert.deepEqual(passage("## Releases", [{ indices: [0, 2] }]), [
    ["##", true],
    [" Releases", false],
  ]);
});

void test("a link is shown by its words", () => {
  const line = "- [[Architecture]]: the gazetteer, then [[On Call|who to ask]]";
  assert.deepEqual(passage(line, [at(line, "gazetteer")]), [
    ["Architecture: the ", false],
    ["gazetteer", true],
    [", then who to ask", false],
  ]);
  const named = "See [[Release Process]].";
  assert.deepEqual(passage(named, [at(named, "Release")]), [
    ["See ", false],
    ["Release", true],
    [" Process.", false],
  ]);
});

void test("a line reads without its Markdown, and its match stays marked", () => {
  const read = (line: string, word: string) =>
    passage(line, [at(line, word)])
      .map(([t, hit]) => (hit ? `<${t}>` : t))
      .join("");
  assert.equal(
    read("- [How agents sleep](How-agents-sleep)", "agents"),
    "How <agents> sleep",
  );
  assert.equal(
    read('**Say "asleep" [only](x.md "why") once.** Not *before*.', "once"),
    'Say "asleep" only <once>. Not before.',
  );
  assert.equal(
    read("put to sleep. See ![a chart](https://a.test/x_(1).png) now", "now"),
    "put to sleep. See a chart <now>",
  );
  // Code is shown as it's written, and a sum isn't emphasis.
  assert.equal(
    read("run `a ** b ** [[c]]` and 2*3*4 or x * y * z", "or"),
    "run a ** b ** [[c]] and 2*3*4 <or> x * y * z",
  );
  // Found only in a link's address: shown where it is.
  assert.equal(
    read("the [prices](https://a.test/pricing)", "pricing"),
    "the [prices](https://a.test/<pricing>)",
  );
});

void test("a table's row reads as its cells, and its match stays marked", () => {
  const row = "| Lobby kiosk | **TM-30** |";
  assert.deepEqual(passage(row, [at(row, "kiosk")]), [
    ["Lobby ", false],
    ["kiosk", true],
    [" · TM-30", false],
  ]);
  const last = "|Printer|Lobby kiosk|";
  assert.deepEqual(passage(last, [at(last, "kiosk")]), [
    ["Printer·Lobby ", false],
    ["kiosk", true],
  ]);
  // A bar in a sentence is the writer's own.
  const said = "Run a | b on the kiosk";
  assert.deepEqual(passage(said, [at(said, "kiosk")]), [
    ["Run a | b on the ", false],
    ["kiosk", true],
  ]);
});

void test("a long paragraph is shown around its first match", () => {
  const line = `${"before ".repeat(100)}needle ${"after ".repeat(100)}`;
  const p = passage(line, [at(line, "needle")]);
  const text = p.map(([t]) => t).join("");
  assert.ok(text.startsWith("… before") && text.endsWith("after …"), text);
  assert.ok(text.length < 250, String(text.length));
  assert.deepEqual(
    p.filter(([, hit]) => hit),
    [["needle", true]],
  );
});

void test("a line with no spaces is cut too, and keeps its match", () => {
  const line = `${"x".repeat(500)}needle${"y".repeat(500)}`;
  const p = passage(line, [at(line, "needle")]);
  assert.ok(p.some(([t, hit]) => hit && t === "needle"));
  assert.ok(p.map(([t]) => t).join("").length < 250);
});

void test("what's found is a page by its name, with the folder it's in, its lines as words", () => {
  const page = {
    name: "Release-Process",
    path: "ops/Release-Process.md",
    blob: "e".repeat(40),
    title: "Release Process",
    titleRanges: [],
    score: 1,
    lines: [
      {
        line: 4,
        text: "We **deployed** on Friday",
        ranges: [[5, 13]] as [number, number][],
        before: true,
        after: false,
      },
    ],
  };
  const r = pagesFound(
    { state: "current", truncated: false, total: 1, pages: [page] },
    "a/b.wiki",
  );
  assert.deepEqual(r.items, [
    {
      name: "Release-Process",
      title: "Release Process",
      folder: "ops",
      passages: [
        [
          ["… ", false],
          ["We ", false],
          ["deployed", true],
          [" on Friday", false],
        ],
      ],
    },
  ]);
  assert.equal(r.incomplete_results, false);
  assert.equal(r.unindexed, undefined);
  // Read for the first time: the wiki says it isn't ready, not that nothing matched.
  const first = pagesFound(
    { state: "new", truncated: false, total: 0, pages: [] },
    "a/b.wiki",
  );
  assert.deepEqual(first.unindexed, ["a/b.wiki"]);
  assert.equal(
    pagesFound(
      { state: "behind", truncated: false, total: 0, pages: [] },
      "a/b.wiki",
    ).incomplete_results,
    true,
  );
});

void test("across wikis, each page names its repository and links to itself there", () => {
  const line = "Deploy the **kiosk** at dawn";
  const row = {
    repoId: 1,
    ownerId: 2,
    titleRanges: [],
    updatedAt: null,
    updatedBy: null,
  };
  const pages = [
    {
      ...row,
      ownerLogin: "geo",
      repoName: "atlas",
      visibility: "private",
      name: "Release-Process",
      path: "ops/Release-Process.md",
      title: "Release Process",
      lines: [
        {
          text: line,
          ranges: [[line.indexOf("kiosk"), line.indexOf("kiosk") + 5]],
          before: false,
          after: true,
        },
      ],
    },
    {
      ...row,
      ownerLogin: "mona",
      repoName: "kiosk",
      visibility: "public",
      name: "Home",
      path: "Home.md",
      title: "Home",
      lines: [],
    },
  ] as const;
  const found = wikisFound({ pages, more: true });
  const [first, second] = found.items;
  assert.equal(first?.repo, "geo/atlas");
  assert.equal(first.folder, "ops");
  assert.equal(first.href, "/geo/atlas/wiki/Release-Process");
  // Read as words, its match marked, and "…" where the line goes on.
  assert.deepEqual(first.passages[0], [
    ["Deploy the ", false],
    ["kiosk", true],
    [" at dawn", false],
    [" …", false],
  ]);
  // A match in the title alone has no lines, and a wiki's home is the wiki.
  assert.deepEqual(second?.passages, []);
  assert.equal(second.href, "/mona/kiosk/wiki");
  // Nothing was missed, and nothing is said of more than a page that follows.
  assert.equal(found.missed, false);
});

void test("across wikis, it says when some weren't searched", () => {
  const none = { pages: [], more: false };
  assert.equal(wikisFound({ ...none, omitted: 2 }).missed, true);
  assert.equal(wikisFound({ ...none, incomplete: true }).missed, true);
  assert.equal(wikisFound({ ...none, withheld: ["contents"] }).missed, true);
  assert.equal(wikisFound(none).missed, false);
});

void test("a repo: in a search across wikis is that wiki's own search, with the other words", () => {
  assert.deepEqual(wikiNamed("deploy repo:geo/atlas kiosk"), {
    repo: "geo/atlas",
    q: "deploy kiosk",
  });
  assert.deepEqual(wikiNamed("repo:geo/atlas.wiki"), {
    repo: "geo/atlas",
    q: "",
  });
  assert.equal(wikiNamed("deploy user:geo"), null);
  assert.equal(wikiNamed("norepo:geo/atlas"), null);
});

void test("what a search across wikis leaves out is said with why, one reason once", () => {
  assert.deepEqual(
    leftOutWhy(["label:bug", "is:open", "-label:docs", "author:mara"]),
    [
      {
        tokens: ["label:bug", "-label:docs"],
        why: "wiki pages have no labels",
      },
      {
        tokens: ["is:open", "author:mara"],
        why: "wiki pages aren't issues or pull requests",
      },
    ],
  );
  assert.equal(
    leftOutWhy(["zebra:x"])[0]?.why,
    "wiki search has no such qualifier",
  );
});

void test("a table row cut short reads as cells, and a mark it cut from its partner is left out", () => {
  // As FTS5's snippet() gives a row of "What we learned about Cloudflare Containers" on githost.ai.
  const line =
    "| The same, but didn't set the timeout again after a deploy | **Dead 5 minutes 40 seconds after the";
  assert.deepEqual(passage(line, [at(line, "deploy")]), [
    ["The same, but didn't set the timeout again after a ", false],
    ["deploy", true],
    [" · Dead 5 minutes 40 seconds after the", false],
  ]);
  const code = "run `wrangler deploy";
  assert.deepEqual(passage(code, [at(code, "deploy")]), [
    ["run wrangler ", false],
    ["deploy", true],
  ]);
});
