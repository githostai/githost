import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reads, type Writer } from "../src/d1.ts";
import { indexFacts, type RepoFacts } from "../src/facts.ts";
import { FACTS_MIGRATIONS } from "../src/schema.ts";
import {
  CLOSE,
  OPEN,
  WIKI_PAGES_DROPPED,
  WIKI_PAGES_SENT,
  WIKI_PAGE_TEXT,
  dropWikiPages,
  scoreOf,
  searchWikiPages,
  sumWikiStats,
  syncWikiPages,
  weigh,
  type StoredWikiPage,
  type WikiQuery,
} from "../src/wiki-pages.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "facts");

const repo = (id: number, tenant = 2, stateV = 1): RepoFacts => ({
  id,
  tenant,
  owner: "Octo",
  name: "r" + String(id),
  createdAt: 1,
  stateV,
  visSeq: stateV,
  epoch: 0,
  public: true,
});

const page = (path: string, title: string, text: string): StoredWikiPage => ({
  path,
  title,
  text,
  updatedAt: null,
  updatedBy: null,
});

const ask = (word: string, more: Partial<WikiQuery> = {}): WikiQuery => ({
  match: '"' + word + '"',
  terms: [word],
  limit: 100,
  ...more,
});

async function fresh(
  ...repos: readonly RepoFacts[]
): Promise<{ d1: SqliteD1; w: Writer }> {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  const w = { reads: reads(d1), expected: FACTS_MIGRATIONS };
  await indexFacts(w, repos);
  return { d1, w };
}

const found = async (w: Writer, q: WikiQuery): Promise<string[]> =>
  (await searchWikiPages(w.reads, q)).matches.map((m) => m.path);

/** What the index holds, counted from its own rows. */
const counted = (d1: SqliteD1): object[] =>
  d1.db
    .prepare(
      "SELECT s.docs = (SELECT count(*) FROM wiki_facts) AS docs, s.tokens = (SELECT coalesce(sum(tokens), 0) FROM wiki_facts) AS tokens, " +
        "(SELECT count(*) FROM wiki_facts_fts) = s.docs AS indexed FROM wiki_facts_stats s",
    )
    .all()
    .map((r) => ({ ...r }));
const AGREES = [{ docs: 1, tokens: 1, indexed: 1 }];

void describe("public wiki pages in a fact store", () => {
  void it("finds pages by their words, a title's counting more, each with its own marks", async () => {
    const { w } = await fresh(repo(10), repo(11));
    await syncWikiPages(w, 2, 10, {
      pages: [
        page("Log.md", "Log", "long words here and then quokka once"),
        page("Quokka.md", "Quokka", "what a quokka eats"),
      ],
      gone: [],
    });
    await syncWikiPages(w, 2, 11, {
      pages: [page("Home.md", "Home", "no such animal")],
      gone: [],
    });
    const { matches, stats } = await searchWikiPages(w.reads, ask("quokka"));
    assert.deepEqual(
      matches.map((m) => [m.repoId, m.path, m.title, m.passage]),
      [
        [
          10,
          "Quokka.md",
          OPEN + "Quokka" + CLOSE,
          "what a " + OPEN + "quokka" + CLOSE + " eats",
        ],
        [
          10,
          "Log.md",
          "Log",
          "long words here and then " + OPEN + "quokka" + CLOSE + " once",
        ],
      ],
    );
    assert.equal(stats.docs, 3);
    assert.deepEqual(stats.df, [["quokka", 2]]);
  });

  void it("scores a page it doesn't have as it would if it did", async () => {
    const { w } = await fresh(repo(10));
    const pages = [
      page("A.md", "Quokka keepers", "a quokka is kept by its keepers"),
      page("B.md", "Keepers", "they keep a wombat, and one quokka"),
      page("C.md", "Wombat", "digs, and sleeps, and digs again"),
      page("D.md", "Home", "start here"),
      page("E.md", "More", "and go on from here"),
    ];
    await syncWikiPages(w, 2, 10, { pages, gone: [] });
    const terms = ["quokka", "keepers"];
    const { matches, stats } = await searchWikiPages(w.reads, {
      match: '"quokka" AND "keepers"',
      terms,
      limit: 100,
    });
    assert.equal(matches.length, 2);
    for (const m of matches) {
      const p = pages.find((x) => x.path === m.path);
      assert.ok(p !== undefined);
      const score = scoreOf(stats, terms, weigh(terms, p.title, p.text));
      assert.ok(Math.abs(score - m.score) < 1e-9, m.path);
    }
  });

  void it("replaces a page's words, and takes away the pages gone, inside a range or named", async () => {
    const { d1, w } = await fresh(repo(10));
    await syncWikiPages(w, 2, 10, {
      pages: [
        page("A.md", "A", "quokka"),
        page("B.md", "B", "quokka"),
        page("C.md", "C", "quokka"),
        page("D.md", "D", "quokka"),
      ],
      gone: [],
    });
    await syncWikiPages(w, 2, 10, {
      pages: [page("A.md", "A", "wombat, at some length")],
      gone: ["B.md"],
    });
    assert.deepEqual((await found(w, ask("quokka"))).sort(), ["C.md", "D.md"]);
    assert.deepEqual(await found(w, ask("wombat")), ["A.md"]);
    assert.deepEqual(counted(d1), AGREES);
    // Past A to C, only C is there now; D is past the range.
    await syncWikiPages(w, 2, 10, {
      pages: [],
      gone: [],
      range: { after: "A.md", to: "C.md" },
    });
    assert.deepEqual(await found(w, ask("quokka")), ["D.md"]);
    await syncWikiPages(w, 2, 10, {
      pages: [],
      gone: [],
      range: { after: "", to: null },
    });
    assert.deepEqual(await found(w, ask("wombat")), []);
    assert.deepEqual(counted(d1), AGREES);
  });

  void it("leaves out a repository the store knows isn't public, and narrows to an owner", async () => {
    const { w } = await fresh(repo(10), { ...repo(11), owner: "Hubot" });
    for (const id of [10, 11])
      await syncWikiPages(w, 2, id, {
        pages: [page(String(id) + ".md", "T", "quokka")],
        gone: [],
      });
    assert.deepEqual(await found(w, ask("quokka", { owner: "HUBOT" })), [
      "11.md",
    ]);
    await indexFacts(w, [{ ...repo(10, 2, 2), public: false }]);
    assert.deepEqual(await found(w, ask("quokka")), ["11.md"]);
  });

  void it("sends a step of the longest pages in any script under D1's 2 MB a value", () => {
    const longest = JSON.stringify(
      Array.from({ length: WIKI_PAGES_SENT }, () =>
        "語".repeat(WIKI_PAGE_TEXT),
      ),
    );
    assert.ok(Buffer.byteLength(longest) < 1_500_000);
  });

  void it("drops a repository's pages a step at a time", async () => {
    const { d1, w } = await fresh(repo(10));
    for (let i = 0; i <= WIKI_PAGES_DROPPED; i += WIKI_PAGES_SENT)
      await syncWikiPages(w, 2, 10, {
        pages: Array.from({ length: WIKI_PAGES_SENT }, (_, n) =>
          page(String(i + n) + ".md", "T", "quokka"),
        ),
        gone: [],
      });
    assert.equal(await dropWikiPages(w, 2, 10), true);
    assert.equal(await dropWikiPages(w, 2, 10), false);
    assert.deepEqual(await found(w, ask("quokka")), []);
    assert.deepEqual(counted(d1), AGREES);
  });

  void it("lets a Tenant the repository left change nothing of it", async () => {
    const { w } = await fresh(repo(10));
    await indexFacts(w, [repo(10, 3, 2)]);
    const kept = { pages: [page("A.md", "A", "quokka")], gone: [] };
    await syncWikiPages(w, 3, 10, kept);
    await syncWikiPages(w, 2, 10, {
      pages: [page("A.md", "A", "wombat"), page("B.md", "B", "wombat")],
      gone: [],
      range: { after: "", to: null },
    });
    await syncWikiPages(w, 2, 10, { pages: [], gone: ["A.md"] });
    assert.equal(await dropWikiPages(w, 2, 10), false);
    assert.deepEqual(await found(w, ask("quokka")), ["A.md"]);
    assert.deepEqual(await found(w, ask("wombat")), []);
  });

  void it("lets the Tenant it left drop its pages where the new one has it private", async () => {
    const { d1, w } = await fresh(repo(10));
    await syncWikiPages(w, 2, 10, {
      pages: [page("A.md", "A", "quokka")],
      gone: [],
    });
    await indexFacts(w, [{ ...repo(10, 3, 2), public: false }]);
    assert.equal(d1.db.prepare("SELECT 1 FROM wiki_facts").all().length, 1);
    assert.equal(await dropWikiPages(w, 2, 10), false);
    assert.deepEqual(d1.db.prepare("SELECT 1 FROM wiki_facts").all(), []);
    assert.deepEqual(counted(d1), AGREES);
  });

  void it("sums stores' statistics", () => {
    assert.deepEqual(
      sumWikiStats([
        { docs: 1, tokens: 5, df: [["a", 1]] },
        {
          docs: 2,
          tokens: 7,
          df: [
            ["a", 2],
            ["b", 1],
          ],
        },
      ]),
      {
        docs: 3,
        tokens: 12,
        df: [
          ["a", 3],
          ["b", 1],
        ],
      },
    );
  });
});
