// The wiki-text aspect's read: pages of this Tenant's wikis that not everyone may read, for a search
// across wikis (githost/githost#385). The public ones are in the fact stores, so none of them is here.
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  CLOSE,
  CUT,
  OPEN,
  PASSAGE_WORDS,
  TITLE_WEIGHT,
  WIKI_WALK,
  scoreOf,
  weigh,
} from "@githost/directory/wiki-pages";
import { missing } from "../../events/event-permissions.ts";
import type * as Directory from "../directory/directory.ts";
import * as DirectoryOps from "../directory/directory-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as WikiTextSql from "./wiki-text-sql.ts";
import { wordsOf } from "./wiki-text-query.ts";
import type * as WikiText from "./wiki-text.ts";

type FoundRow = {
  readonly repoId: number;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly visibility: Directory.Visibility;
  readonly path: string;
  readonly title: string;
  readonly passage: string;
  readonly updatedAt: number | null;
  readonly updatedBy: number | null;
  readonly plainTitle: string;
  readonly text: string;
};

/** Repositories one search takes pages from, for a reader who doesn't read every one here: the most recently pushed. */
const MAX_WIKIS = 100;
/** Of their pages, how many that match are weighed: the newest. */
const WEIGHED = 250;

const COLUMNS =
  "SELECT w.repo_id AS repoId, r.owner_id AS ownerId, COALESCE(o.login, '') AS ownerLogin, r.name AS repoName, " +
  "r.visibility, w.path, highlight(wiki_words, 0, ?, ?) AS title, " +
  "snippet(wiki_words, 1, ?, ?, ?, ?) AS passage, w.updated_at AS updatedAt, w.updated_by AS updatedBy, " +
  "wiki_words.title AS plainTitle, wiki_words.text AS text " +
  "FROM wiki_words CROSS JOIN wiki_text w ON w.id = wiki_words.rowid " +
  "CROSS JOIN repos r ON r.repo_id = w.repo_id LEFT JOIN accounts o ON o.account_id = r.owner_id " +
  "WHERE wiki_words MATCH ? AND r.visibility <> 'public' AND r.has_wiki = 1";
const MARKS = [OPEN, CLOSE, OPEN, CLOSE, CUT, PASSAGE_WORDS] as const;

/** What a search found, and whether it stopped before the last of what the reader may read. */
interface Best {
  readonly wikis: readonly WikiText.Found[];
  readonly incomplete: boolean;
}

/** `rows` weighed for `terms` one at a time, so no more than one page's text is held. */
const weighed = (
  rows: Iterable<FoundRow>,
  terms: readonly string[],
  only: WikiText.Narrow["in"],
): WikiText.Found[] =>
  Array.from(rows, ({ plainTitle, text, ...page }) => ({
    ...page,
    ...weigh(terms, plainTitle, text, only),
  }));

/** For a reader who reads every repository here: the index's own best, of the newest WIKI_WALK that match. */
function ofAll(
  sql: SqlStorage,
  words: ReturnType<typeof wordsOf>,
  narrow: WikiText.Narrow,
  limit: number,
): Best {
  const newest = sql
    .exec<{ n: number; first: number | null }>(
      "SELECT count(*) AS n, min(id) AS first FROM (SELECT rowid AS id FROM wiki_words " +
        "WHERE wiki_words MATCH ? ORDER BY rowid DESC LIMIT ?)",
      words.match,
      WIKI_WALK + 1,
    )
    .one();
  if (newest.first === null) return { wikis: [], incomplete: false };
  // FTS5 orders by its own rank, and the rows joined follow: what's read past the last page taken is
  // nothing, and only those taken are marked.
  // The cast: a number is bound as REAL, which FTS5 takes for no bound at all.
  const rows = sql.exec<FoundRow>(
    COLUMNS +
      " AND wiki_words.rank MATCH 'bm25(" +
      String(TITLE_WEIGHT) +
      ".0, 1.0, 0.0)' AND wiki_words.rowid >= CAST(? AS INTEGER)" +
      (narrow.owner === undefined ? "" : " AND lower(o.login) = ?") +
      " ORDER BY wiki_words.rank LIMIT ?",
    ...MARKS,
    words.match,
    newest.first,
    ...(narrow.owner === undefined ? [] : [narrow.owner.toLowerCase()]),
    limit,
  );
  return {
    wikis: weighed(rows, words.terms, narrow.in),
    incomplete: newest.n > WIKI_WALK,
  };
}

/**
 * For any other: of the repositories they read, by name in the index, so the answer, its order and
 * `incomplete` rest on their pages alone. FTS5's rank counts words across the whole index, so theirs are
 * weighed among themselves instead.
 */
function ofTheirs(
  context: Tenant.Context,
  reader: Directory.Reader,
  words: ReturnType<typeof wordsOf>,
  narrow: WikiText.Narrow,
  limit: number,
): Best {
  const rank = DirectoryOps.readerRank(reader, false);
  const granted = DirectoryOps.readerGrants(reader);
  const repos = context.sql
    .exec<{ repoId: number }>(
      "SELECT r.repo_id AS repoId FROM repos r LEFT JOIN accounts o ON o.account_id = r.owner_id " +
        "WHERE r.visibility <> 'public' AND r.has_wiki = 1 AND " +
        rank.sql +
        " > 0" +
        (granted === null
          ? ""
          : " AND r.repo_id IN (SELECT value FROM json_each(?))") +
        (narrow.owner === undefined ? "" : " AND lower(o.login) = ?") +
        " ORDER BY r.pushed_at DESC, r.repo_id DESC LIMIT ?",
      ...rank.args,
      ...(granted === null ? [] : [JSON.stringify(granted)]),
      ...(narrow.owner === undefined ? [] : [narrow.owner.toLowerCase()]),
      MAX_WIKIS + 1,
    )
    .toArray()
    .map((r) => r.repoId);
  if (repos.length === 0) return { wikis: [], incomplete: false };
  const rows = context.sql.exec<FoundRow>(
    COLUMNS + " ORDER BY wiki_words.rowid DESC LIMIT ?",
    ...MARKS,
    "{repo} : (" +
      repos.slice(0, MAX_WIKIS).map(WikiTextSql.repoWord).join(" OR ") +
      ") AND (" +
      words.match +
      ")",
    WEIGHED + 1,
  );
  const matching = weighed(rows, words.terms, narrow.in);
  const pages = matching.slice(0, WEIGHED);
  const stats = {
    docs: pages.length,
    tokens: pages.reduce((n, p) => n + p.length, 0),
    df: words.terms.map(
      (term, i) =>
        [term, pages.filter((p) => (p.hits[i] ?? 0) > 0).length] as const,
    ),
  };
  return {
    wikis: pages
      .map((page) => ({ page, score: scoreOf(stats, words.terms, page) }))
      .toSorted((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.page),
    incomplete: repos.length > MAX_WIKIS || matching.length > WEIGHED,
  };
}

/**
 * The reader's best `limit` matches of pages in repositories that aren't public: theirs to read as
 * their role, token and grant are now. One without `contents` is told so, whether or not any matched.
 */
function found(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: string,
  narrow: WikiText.Narrow,
  limit: number,
): {
  readonly wikis: readonly WikiText.Found[];
  readonly withheld?: readonly string[];
  readonly incomplete?: true;
} {
  if (missing(reader).has("contents"))
    return { wikis: [], withheld: ["contents"] };
  const words = wordsOf(q, narrow.in);
  const { wikis, incomplete } = DirectoryOps.readsAll(context, reader)
    ? ofAll(context.sql, words, narrow, limit)
    : ofTheirs(context, reader, words, narrow, limit);
  return { wikis, ...(incomplete ? { incomplete: true } : {}) };
}

export { found };
