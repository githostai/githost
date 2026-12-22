// Public repositories' wiki pages in a fact store (migrations/facts/0008): what a search across wikis
// finds of the wikis anyone may read (githost/githost#385). Only the owner's Tenant writes them, a page of
// one repository's at a time, from its own queue.
//
// The store says which pages match, never who may read them: it can be behind a repository just made
// private. Whoever shows a result asks the owner's Tenant first (repo's reads-wikis.ts).

import { batch, write, type Query, type Reads, type Writer } from "./d1.ts";
import { tokenCount, tokenize } from "./tokens.ts";

/**
 * A page's first characters kept for a search across wikis: its title and these are all it finds words
 * in, where one wiki's own search reads the whole page. Four times an issue's (SEARCH_TEXT), since a
 * page is a document: of the 25 in githost's own wiki, three were longer than 16,000.
 */
export const WIKI_PAGE_TEXT = 64_000;
/** Pages syncWikiPages takes at once: with WIKI_PAGE_TEXT characters each, three bytes a character, under
 * D1's 2 MB a value. */
export const WIKI_PAGES_SENT = 5;
/** Rows dropWikiPages deletes at once. */
export const WIKI_PAGES_DROPPED = 100;
/** Matching pages a search looks at, the newest first; past them, older ones aren't found. */
export const WIKI_WALK = 5_000;
/** A word in a page's title counts this many times one in its text, as in one wiki's own search. */
export const TITLE_WEIGHT = 4;
/** FTS5's bm25 constants. */
const K1 = 1.2;
const B = 0.75;

/** What's put around a match, and where a passage was cut. None of them is kept in a page's text. */
export const OPEN = "\u0001";
export const CLOSE = "\u0002";
export const CUT = "\u0003";
/** Words in a passage: FTS5's snippet() takes at most 64. */
export const PASSAGE_WORDS = 64;

export interface StoredWikiPage {
  readonly path: string;
  readonly title: string;
  readonly text: string;
  readonly updatedAt: number | null;
  readonly updatedBy: number | null;
}

/** What to make true of one repository's pages in the store. */
export interface WikiSync {
  /** Pages as they stand, at most WIKI_PAGES_SENT. */
  readonly pages: readonly StoredWikiPage[];
  /** Files with no page now. */
  readonly gone: readonly string[];
  /** `pages` is every page whose file is after `after`, up to `to` (null: the last): any other there goes. */
  readonly range?:
    | { readonly after: string; readonly to: string | null }
    | undefined;
}

/**
 * That no other Tenant keeps this repository: one that left it (a transfer) mustn't change what its
 * new owner wrote. Its parameters: the repository and the Tenant writing.
 */
const OURS =
  "NOT EXISTS (SELECT 1 FROM repo_facts WHERE id = ? AND tenant <> ?)";

/** Make `sync` true of `repoId`'s pages, in one batch (one subrequest). */
export async function syncWikiPages(
  w: Writer,
  tenant: number,
  repoId: number,
  sync: WikiSync,
): Promise<void> {
  const { pages, gone, range } = sync;
  if (pages.length > WIKI_PAGES_SENT)
    throw new RangeError("at most " + String(WIKI_PAGES_SENT) + " pages");
  // Read as c.value->>0 .. ->>5.
  const json = JSON.stringify(
    pages.map((p) => [
      p.path,
      p.title,
      p.text,
      tokenCount(p.title) + tokenCount(p.text),
      p.updatedAt,
      p.updatedBy,
    ]),
  );
  const paths = JSON.stringify(pages.map((p) => p.path));
  const ours = [repoId, tenant];
  const statements: Query<unknown[]>[] = [];
  if (gone.length > 0)
    statements.push({
      sql:
        "DELETE FROM wiki_facts WHERE repo_id = ? AND path IN (SELECT value FROM json_each(?)) AND " +
        OURS,
      params: [repoId, JSON.stringify(gone), ...ours],
    });
  if (range !== undefined)
    statements.push({
      sql:
        "DELETE FROM wiki_facts WHERE repo_id = ? AND path > ? " +
        (range.to === null ? "" : "AND path <= ? ") +
        "AND path NOT IN (SELECT value FROM json_each(?)) AND " +
        OURS,
      params: [
        repoId,
        range.after,
        ...(range.to === null ? [] : [range.to]),
        paths,
        ...ours,
      ],
    });
  if (pages.length > 0)
    statements.push(
      {
        sql:
          "INSERT INTO wiki_facts (repo_id, path, tokens, updated_at, updated_by) " +
          "SELECT ?, c.value->>0, c.value->>3, c.value->>4, c.value->>5 FROM json_each(?) c WHERE " +
          OURS +
          " ON CONFLICT (repo_id, path) DO UPDATE SET tokens = excluded.tokens, " +
          "updated_at = excluded.updated_at, updated_by = excluded.updated_by",
        params: [repoId, json, ...ours],
      },
      {
        sql:
          "DELETE FROM wiki_facts_fts WHERE rowid IN (SELECT id FROM wiki_facts " +
          "WHERE repo_id = ? AND path IN (SELECT value FROM json_each(?))) AND " +
          OURS,
        params: [repoId, paths, ...ours],
      },
      {
        sql:
          "INSERT INTO wiki_facts_fts (rowid, title, text) " +
          "SELECT w.id, c.value->>1, c.value->>2 FROM json_each(?) c " +
          "JOIN wiki_facts w ON w.repo_id = ? AND w.path = c.value->>0 WHERE " +
          OURS,
        params: [json, repoId, ...ours],
      },
    );
  if (statements.length > 0) await write(w, statements);
}

/**
 * Delete up to WIKI_PAGES_DROPPED of `repoId`'s pages (one subrequest): it isn't public, its wiki is off,
 * or it's gone from this Tenant. Whether there may be more. Only another Tenant that has it public keeps
 * them: one that has it private never wrote any and won't delete these, so they'd stay for good.
 */
export async function dropWikiPages(
  w: Writer,
  tenant: number,
  repoId: number,
): Promise<boolean> {
  const drop: Query<{ id: number }[]> = {
    sql:
      "DELETE FROM wiki_facts WHERE id IN (SELECT id FROM wiki_facts WHERE repo_id = ? LIMIT ?) AND " +
      "NOT EXISTS (SELECT 1 FROM repo_facts WHERE id = ? AND tenant <> ? AND public = 1) RETURNING id",
    params: [repoId, WIKI_PAGES_DROPPED, repoId, tenant],
  };
  const [gone] = await write(w, [drop]);
  return gone.length === WIKI_PAGES_DROPPED;
}

/** A search's words as the index takes them. */
export interface WikiQuery {
  /** An FTS5 expression, its words quoted (repo's wiki-query.ts). */
  readonly match: string;
  /** The words looked for, as the index makes them, each once: what `df` counts. */
  readonly terms: readonly string[];
  /** Only this owner's wikis: a login, any case. */
  readonly owner?: string | undefined;
  /** Pages sent up, at most. */
  readonly limit: number;
}

/** The public pages together: how many, how many words, and how many of them hold each term. */
export interface WikiStats {
  readonly docs: number;
  readonly tokens: number;
  readonly df: readonly (readonly [string, number])[];
}

/** A matching page, its words marked with OPEN and CLOSE. */
export interface WikiMatch {
  readonly repoId: number;
  readonly path: string;
  readonly title: string;
  /** Its best passage, with CUT where it stops short of the text. */
  readonly passage: string;
  readonly updatedAt: number | null;
  readonly updatedBy: number | null;
  /** Higher first. */
  readonly score: number;
}

export interface WikiAnswer {
  readonly stats: WikiStats;
  readonly matches: readonly WikiMatch[];
}

/** One store's statements for `q` (exported for tests). */
export function wikiQueries(
  q: WikiQuery,
): [
  Query<{ docs: number; tokens: number }[]>,
  Query<{ term: string; doc: number }[]>,
  Query<WikiMatch[]>,
] {
  return [
    { sql: "SELECT docs, tokens FROM wiki_facts_stats", params: [] },
    {
      // One lookup a term. Not a UNION ALL of them: D1 takes five at most.
      sql: "SELECT v.term, v.doc FROM json_each(?) t CROSS JOIN wiki_facts_fts_v v ON v.term = t.value",
      params: [JSON.stringify(q.terms)],
    },
    {
      // FTS5 orders by rank itself, so a page is marked only when it's answered, and the rows joined
      // to it follow its order. The newest WIKI_WALK matches are a range of rowids.
      sql:
        "SELECT w.repo_id AS repoId, w.path, " +
        "highlight(wiki_facts_fts, 0, ?, ?) AS title, " +
        "snippet(wiki_facts_fts, 1, ?, ?, ?, ?) AS passage, " +
        "w.updated_at AS updatedAt, w.updated_by AS updatedBy, -wiki_facts_fts.rank AS score " +
        "FROM wiki_facts_fts CROSS JOIN wiki_facts w ON w.id = wiki_facts_fts.rowid " +
        "CROSS JOIN repo_facts f ON f.id = w.repo_id " +
        "WHERE wiki_facts_fts MATCH ? AND wiki_facts_fts.rank MATCH 'bm25(" +
        String(TITLE_WEIGHT) +
        ".0, 1.0)' AND wiki_facts_fts.rowid >= (SELECT min(id) FROM (SELECT rowid AS id FROM wiki_facts_fts " +
        "WHERE wiki_facts_fts MATCH ? ORDER BY rowid DESC LIMIT ?)) AND f.public = 1" +
        (q.owner === undefined ? "" : " AND f.owner_lc = ?") +
        " ORDER BY wiki_facts_fts.rank LIMIT ?",
      params: [
        OPEN,
        CLOSE,
        OPEN,
        CLOSE,
        CUT,
        PASSAGE_WORDS,
        q.match,
        q.match,
        WIKI_WALK,
        ...(q.owner === undefined ? [] : [q.owner.toLowerCase()]),
        q.limit,
      ],
    },
  ];
}

/** One store's best matches for `q`, scored by its own pages' statistics (one subrequest). */
export async function searchWikiPages(
  r: Reads,
  q: WikiQuery,
): Promise<WikiAnswer> {
  const [stats, df, matches] = await batch(r, wikiQueries(q));
  return {
    stats: {
      docs: stats[0]?.docs ?? 0,
      tokens: stats[0]?.tokens ?? 0,
      df: df.map((d): readonly [string, number] => [d.term, d.doc]),
    },
    matches,
  };
}

/** Several stores' statistics as one's. */
export function sumWikiStats(all: readonly WikiStats[]): WikiStats {
  const df = new Map<string, number>();
  for (const s of all)
    for (const [term, n] of s.df) df.set(term, (df.get(term) ?? 0) + n);
  return {
    docs: all.reduce((n, s) => n + s.docs, 0),
    tokens: all.reduce((n, s) => n + s.tokens, 0),
    df: [...df],
  };
}

/** What a page that isn't in the store is scored from, so its text needn't be sent. */
export interface WikiWeights {
  /** How often each of the terms is in it, in their order, a title's counted TITLE_WEIGHT times. */
  readonly hits: readonly number[];
  /** How many words it holds. */
  readonly length: number;
}

/** `title` and `text` weighed for `terms`, looking only in the column `only` names when it does. */
export function weigh(
  terms: readonly string[],
  title: string,
  text: string,
  only?: "title" | "text",
): WikiWeights {
  const at = new Map(terms.map((t, i) => [t, i]));
  const hits = terms.map(() => 0);
  const count = (words: readonly string[], weight: number): void => {
    for (const w of words) {
      const i = at.get(w);
      if (i !== undefined) hits[i] = (hits[i] ?? 0) + weight;
    }
  };
  const t = tokenize(title);
  const x = tokenize(text);
  if (only !== "text") count(t, TITLE_WEIGHT);
  if (only !== "title") count(x, 1);
  return { hits, length: t.length + x.length };
}

/**
 * The score of a page the store doesn't have, as if it did: FTS5's bm25() over the public pages'
 * statistics, made positive. So a reader's own pages and everyone's come in one order.
 */
export function scoreOf(
  stats: WikiStats,
  terms: readonly string[],
  w: WikiWeights,
): number {
  const df = new Map(stats.df);
  const average = stats.docs === 0 ? w.length : stats.tokens / stats.docs;
  return terms.reduce((score, term, i) => {
    const n = df.get(term) ?? 0;
    const hits = w.hits[i] ?? 0;
    const idf = Math.max(1e-6, Math.log((stats.docs - n + 0.5) / (n + 0.5)));
    return (
      score +
      idf *
        ((hits * (K1 + 1)) /
          (hits + K1 * (1 - B + (B * w.length) / Math.max(average, 1))))
    );
  }, 0);
}
