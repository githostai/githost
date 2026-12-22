// The wiki-text aspect's read: pages of this Tenant's wikis that not everyone may read, for a search
// across wikis (githost/githost#385). The public ones are in the fact stores, so none of them is here.
import {
  CLOSE,
  CUT,
  OPEN,
  PASSAGE_WORDS,
  TITLE_WEIGHT,
  WIKI_WALK,
  weigh,
} from "@githost/directory/wiki-pages";
import { missing } from "../../events/event-permissions.ts";
import type * as Directory from "../directory/directory.ts";
import * as DirectoryOps from "../directory/directory-ops.ts";
import type * as Tenant from "../tenant.ts";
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
  now: number,
): {
  readonly wikis: readonly WikiText.Found[];
  readonly withheld?: readonly string[];
} {
  if (missing(reader).has("contents"))
    return { wikis: [], withheld: ["contents"] };
  const { match, terms } = wordsOf(q, narrow.in);
  const rank = DirectoryOps.readerRank(reader, false);
  const granted = DirectoryOps.readerGrants(reader, now);
  // FTS5 orders by its own rank, and the rows joined follow: what's read past the last page taken is
  // nothing, and only those taken are marked. The reader's rank and grant are in the query, so pages
  // they can't read use up none of the limit; WIKI_WALK bounds how many matches are looked at.
  const rows = context.sql.exec<FoundRow>(
    "SELECT w.repo_id AS repoId, r.owner_id AS ownerId, COALESCE(o.login, '') AS ownerLogin, r.name AS repoName, " +
      "r.visibility, w.path, highlight(wiki_text_fts, 0, ?, ?) AS title, " +
      "snippet(wiki_text_fts, 1, ?, ?, ?, ?) AS passage, w.updated_at AS updatedAt, w.updated_by AS updatedBy, " +
      "wiki_text_fts.title AS plainTitle, wiki_text_fts.text AS text " +
      "FROM wiki_text_fts CROSS JOIN wiki_text w ON w.id = wiki_text_fts.rowid " +
      "CROSS JOIN repos r ON r.repo_id = w.repo_id LEFT JOIN accounts o ON o.account_id = r.owner_id " +
      "WHERE wiki_text_fts MATCH ? AND wiki_text_fts.rank MATCH 'bm25(" +
      String(TITLE_WEIGHT) +
      ".0, 1.0)' AND wiki_text_fts.rowid >= (SELECT min(id) FROM (SELECT rowid AS id FROM wiki_text_fts " +
      "WHERE wiki_text_fts MATCH ? ORDER BY rowid DESC LIMIT ?)) AND r.visibility <> 'public' AND r.has_wiki = 1 AND " +
      rank.sql +
      " > 0" +
      (granted === null
        ? ""
        : " AND w.repo_id IN (SELECT value FROM json_each(?))") +
      (narrow.owner === undefined ? "" : " AND lower(o.login) = ?") +
      " ORDER BY wiki_text_fts.rank LIMIT ?",
    OPEN,
    CLOSE,
    OPEN,
    CLOSE,
    CUT,
    PASSAGE_WORDS,
    match,
    match,
    WIKI_WALK,
    ...rank.args,
    ...(granted === null ? [] : [JSON.stringify(granted)]),
    ...(narrow.owner === undefined ? [] : [narrow.owner.toLowerCase()]),
    limit,
  );
  // One at a time, so no more than one page's text is held.
  const wikis = Array.from(rows, ({ plainTitle, text, ...page }) => ({
    ...page,
    ...weigh(terms, plainTitle, text, narrow.in),
  }));
  return { wikis };
}

export { found };
