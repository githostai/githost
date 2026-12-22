// The wiki-text aspect's tables (migrations/wiki-text): a row a page and its words in FTS5.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/wiki-text/0001-pages.sql";
import migration0002 from "../../../migrations/wiki-text/0002-repository.sql";
import type * as WikiText from "./wiki-text.ts";

const wikiTextMigrations: readonly Migration[] = [
  { aspect: "wiki-text", version: 1, name: "pages", sql: migration0001 },
  { aspect: "wiki-text", version: 2, name: "repository", sql: migration0002 },
];

/** A repository as the index's word for it, in its own column. */
const repoWord = (repoId: number): string => "r" + String(repoId);

/** Write `page`, replacing what its repository sent for that file before. */
function upsertPage(sql: SqlStorage, page: WikiText.Page): void {
  const { id } = sql
    .exec<{ id: number }>(
      "INSERT INTO wiki_text (repo_id, path, title, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, path) DO UPDATE SET title = excluded.title, " +
        "updated_at = excluded.updated_at, updated_by = excluded.updated_by RETURNING id",
      page.repoId,
      page.path,
      page.title,
      page.updatedAt,
      page.updatedBy,
    )
    .one();
  sql.exec("DELETE FROM wiki_words WHERE rowid = ?", id);
  sql.exec(
    "INSERT INTO wiki_words (rowid, title, text, repo) VALUES (?, ?, ?, ?)",
    id,
    page.title,
    page.text,
    repoWord(page.repoId),
  );
}

function removePage(sql: SqlStorage, repoId: number, path: string): void {
  // The index entry first: its subquery reads the row about to go.
  sql.exec(
    "DELETE FROM wiki_words WHERE rowid IN (SELECT id FROM wiki_text WHERE repo_id = ? AND path = ?)",
    repoId,
    path,
  );
  sql.exec(
    "DELETE FROM wiki_text WHERE repo_id = ? AND path = ?",
    repoId,
    path,
  );
}

/** Every page of `repoId`'s wiki: the repository left this Tenant. */
function removeRepoPages(sql: SqlStorage, repoId: number): void {
  sql.exec(
    "DELETE FROM wiki_words WHERE rowid IN (SELECT id FROM wiki_text WHERE repo_id = ?)",
    repoId,
  );
  sql.exec("DELETE FROM wiki_text WHERE repo_id = ?", repoId);
}

type StoredPage = Omit<WikiText.Page, "repoId">;

const STORED_PAGE =
  "SELECT w.path, f.title, f.text, w.updated_at AS updatedAt, w.updated_by AS updatedBy " +
  "FROM wiki_text w CROSS JOIN wiki_words f ON f.rowid = w.id WHERE w.repo_id = ? ";

/** Those of `paths` that are pages of `repoId`'s wiki. */
function selectPages(
  sql: SqlStorage,
  repoId: number,
  paths: readonly string[],
): StoredPage[] {
  return sql
    .exec<StoredPage>(
      STORED_PAGE + "AND w.path IN (SELECT value FROM json_each(?))",
      repoId,
      JSON.stringify(paths),
    )
    .toArray();
}

/** At most `limit` pages of `repoId`'s wiki after `after`, by file. */
function selectPagesAfter(
  sql: SqlStorage,
  repoId: number,
  after: string,
  limit: number,
): StoredPage[] {
  return sql
    .exec<StoredPage>(
      STORED_PAGE + "AND w.path > ? ORDER BY w.path LIMIT ?",
      repoId,
      after,
      limit,
    )
    .toArray();
}

export {
  wikiTextMigrations as migrations,
  repoWord,
  removePage,
  removeRepoPages,
  selectPages,
  selectPagesAfter,
  upsertPage,
};
