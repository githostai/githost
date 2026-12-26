// The Tenant's outcomes aspect's tables (migrations/outcomes): each issue closed as done, and what a
// closed one offers to try, kept 9 days.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/outcomes/0001-tables.sql";
import migration0002 from "../../../migrations/outcomes/0002-offers.sql";
import migration0003 from "../../../migrations/outcomes/0003-offer-comment.sql";
import migration0004 from "../../../migrations/outcomes/0004-offer-pull.sql";
import migration0005 from "../../../migrations/outcomes/0005-direct.sql";
import * as DeletedIssuesSql from "../deleted-issues/deleted-issues-sql.ts";
import type * as ReachSql from "../reach/reach-sql.ts";
import type { Did, Offer, Outcome } from "./outcomes.ts";

const outcomesMigrations: readonly Migration[] = [
  { aspect: "outcomes", version: 1, name: "tables", sql: migration0001 },
  { aspect: "outcomes", version: 2, name: "offers", sql: migration0002 },
  {
    aspect: "outcomes",
    version: 3,
    name: "offer-comment",
    sql: migration0003,
  },
  { aspect: "outcomes", version: 4, name: "offer-pull", sql: migration0004 },
  { aspect: "outcomes", version: 5, name: "direct", sql: migration0005 },
];

/**
 * An issue closed as done: by a merge in `outcomes`, where the same (repository, issue, pull request) again changes
 * nothing, and with no pull request in `outcomes_direct`, where the last closing stands.
 */
function insert(sql: SqlStorage, o: Outcome): void {
  if (o.pull === null)
    sql
      .exec(
        "INSERT INTO outcomes_direct (repo_id, issue, commit_oid, title, closed_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (repo_id, issue) DO UPDATE SET commit_oid = excluded.commit_oid, comment_id = NULL, title = excluded.title, " +
          "closed_at = excluded.closed_at RETURNING repo_id",
        o.repoId,
        o.issue,
        o.commit ?? null,
        o.title,
        o.closedAt,
      )
      .toArray();
  else
    sql
      .exec(
        "INSERT INTO outcomes (repo_id, issue, pull, title, closed_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (repo_id, issue, pull) DO NOTHING RETURNING repo_id",
        o.repoId,
        o.issue,
        o.pull,
        o.title,
        o.closedAt,
      )
      .toArray();
}

/** What an agent did of an issue it closed by itself, as it stands now: nothing where it isn't held as closed so. */
function did(sql: SqlStorage, repoId: number, issue: number, d: Did): void {
  sql
    .exec(
      "UPDATE outcomes_direct SET commit_oid = ?1, comment_id = ?2 WHERE repo_id = ?3 AND issue = ?4 " +
        "AND (commit_oid IS NOT ?1 OR comment_id IS NOT ?2) RETURNING repo_id",
      d.commit,
      d.comment,
      repoId,
      issue,
    )
    .toArray();
}

/** An issue opened again: nothing it was closed by counts as done any more, nor what it offered. */
function reopened(sql: SqlStorage, repoId: number, issue: number): void {
  for (const from of ["DELETE FROM outcomes", "DELETE FROM outcomes_direct"])
    sql
      .exec(
        from + " WHERE repo_id = ? AND issue = ? RETURNING repo_id",
        repoId,
        issue,
      )
      .toArray();
  removeOffer(sql, repoId, issue);
}

/** An outcome as SQL answers it: a row type, as exec wants one. */
type OutcomeRow = {
  readonly repoId: number;
  readonly issue: number;
  readonly pull: number | null;
  readonly commitOid: string | null;
  readonly commentId: number | null;
  readonly title: string;
  readonly closedAt: number;
};

/**
 * The newest `scan` closed after `since`, with a pull request or without, by each table's index on when each closed (so at
 * most `scan` rows of each), an issue once, as it was last closed. Of those, the ones the
 * reader ranks at least `least` on (`rank`, over the `repos` row `r`) and, where `granted` isn't null,
 * in one of its repositories. Their order is the caller's to set: at most `scan` rows.
 */
function newest(
  sql: SqlStorage,
  q: Reading & { readonly since: number; readonly scan: number },
): { readonly rows: Outcome[]; readonly scanned: number } {
  const scanned = sql
    .exec<OutcomeRow>(
      "SELECT * FROM (SELECT repo_id AS repoId, issue, pull, NULL AS commitOid, NULL AS commentId, title, closed_at AS closedAt " +
        "FROM outcomes INDEXED BY outcomes_closed WHERE closed_at > ? ORDER BY closed_at DESC LIMIT ?) " +
        "UNION ALL SELECT * FROM (SELECT repo_id, issue, NULL, commit_oid, comment_id, title, closed_at " +
        "FROM outcomes_direct INDEXED BY outcomes_direct_closed WHERE closed_at > ? ORDER BY closed_at DESC LIMIT ?)",
      q.since,
      q.scan,
      q.since,
      q.scan,
    )
    .toArray()
    .toSorted((a, b) => b.closedAt - a.closedAt)
    .slice(0, q.scan);
  const once = new Set<string>();
  const window: Outcome[] = [];
  for (const { commitOid, commentId, ...o } of scanned) {
    const key = `${String(o.repoId)}/${String(o.issue)}`;
    if (once.has(key)) continue;
    once.add(key);
    window.push({
      ...o,
      ...(commitOid === null ? {} : { commit: commitOid }),
      ...(commentId === null ? {} : { comment: commentId }),
    });
  }
  if (window.length === 0) return { rows: [], scanned: 0 };
  return { rows: shown(sql, window, q), scanned: scanned.length };
}

/** A pull request's title as it's held now; undefined where it isn't held. */
function pullTitle(
  sql: SqlStorage,
  repoId: number,
  number: number,
): string | undefined {
  return sql
    .exec<{ readonly title: string }>(
      "SELECT title FROM reviews WHERE repo_id = ? AND number = ? AND kind = 'pull'",
      repoId,
      number,
    )
    .toArray()[0]?.title;
}

/** Whom a read is for: their rank as SQL over the `repos` row `r`, the least that reads, and their grant's repositories. */
interface Reading {
  readonly rank: ReachSql.RankSql;
  readonly least: number;
  readonly granted: readonly number[] | null;
}

/** Of `window`, those in a repository the reader may read now, their issue not deleted since. */
function shown<T extends { readonly repoId: number; readonly issue: number }>(
  sql: SqlStorage,
  window: readonly T[],
  q: Reading,
): T[] {
  const repoIds = [...new Set(window.map((o) => o.repoId))].filter(
    (id) => q.granted === null || q.granted.includes(id),
  );
  if (repoIds.length === 0) return [];
  // Placeholders, not json_each: at most `scan` of them, and each json_each value is a row read.
  const readable = new Set(
    sql
      .exec<{ readonly repoId: number }>(
        "SELECT r.repo_id AS repoId FROM repos AS r WHERE r.repo_id IN (" +
          repoIds.map(() => "?").join(", ") +
          ") AND " +
          q.rank.sql +
          " >= ?",
        ...repoIds,
        ...q.rank.args,
        q.least,
      )
      .toArray()
      .map((r) => r.repoId),
  );
  // Not those deleted since: they come back with their issue (deleted-issues).
  return window.filter(
    (o) =>
      readable.has(o.repoId) &&
      DeletedIssuesSql.select(sql, o.repoId, o.issue) === undefined,
  );
}

const OFFER_COLUMNS =
  "repo_id AS repoId, issue, title, opened_by AS openedBy, closed_at AS closedAt, " +
  "author_id AS authorId, words, href, image, image_alt AS imageAlt, comment, pull";

/** An offer as SQL answers it: a row type, as exec wants one. */
type OfferRow = {
  readonly repoId: number;
  readonly issue: number;
  readonly title: string;
  readonly openedBy: number;
  readonly closedAt: number;
  readonly authorId: number;
  readonly words: string;
  readonly href: string;
  readonly image: string | null;
  readonly imageAlt: string | null;
  readonly comment: number | null;
  readonly pull: number | null;
};

function offerOf({ image, imageAlt, ...row }: OfferRow): Offer {
  return {
    ...row,
    image: image === null ? null : { src: image, alt: imageAlt ?? "" },
  };
}

/** What a closed issue offers to try, in place of what it did. */
function putOffer(sql: SqlStorage, o: Offer): void {
  sql.exec(
    "INSERT INTO offers (repo_id, issue, title, opened_by, closed_at, author_id, words, href, image, image_alt, comment, pull) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET title = excluded.title, " +
      "closed_at = excluded.closed_at, author_id = excluded.author_id, words = excluded.words, " +
      "href = excluded.href, image = excluded.image, image_alt = excluded.image_alt, comment = excluded.comment, pull = excluded.pull",
    o.repoId,
    o.issue,
    o.title,
    o.openedBy,
    o.closedAt,
    o.authorId,
    o.words,
    o.href,
    o.image?.src ?? null,
    o.image?.alt ?? null,
    o.comment,
    o.pull,
  );
}

/** What the issue offers now: undefined where it offers nothing. */
function selectOffer(
  sql: SqlStorage,
  repoId: number,
  issue: number,
): Offer | undefined {
  const [row] = sql
    .exec<OfferRow>(
      "SELECT " +
        OFFER_COLUMNS +
        " FROM offers WHERE repo_id = ? AND issue = ?",
      repoId,
      issue,
    )
    .toArray();
  return row === undefined ? undefined : offerOf(row);
}

function removeOffer(sql: SqlStorage, repoId: number, issue: number): void {
  sql.exec("DELETE FROM offers WHERE repo_id = ? AND issue = ?", repoId, issue);
}

/**
 * What there is to try from the issues closed after `since`: of the newest `scan` the reader opened and
 * the newest `scan` anybody did, those the reader may read, the reader's own first, then the newest.
 * `whole` where neither range had more than it read.
 */
function toTry(
  sql: SqlStorage,
  q: Reading & {
    readonly since: number;
    readonly scan: number;
    readonly reader: number;
  },
): { readonly rows: Offer[]; readonly whole: boolean } {
  const all = sql
    .exec<OfferRow>(
      "SELECT " +
        OFFER_COLUMNS +
        " FROM offers INDEXED BY offers_closed WHERE closed_at > ? ORDER BY closed_at DESC LIMIT ?",
      q.since,
      q.scan,
    )
    .toArray();
  if (all.length === 0) return { rows: [], whole: true };
  const whole = all.length < q.scan;
  // The newest of anybody's are all there are, or the reader's own may lie past them.
  const own = whole
    ? []
    : sql
        .exec<OfferRow>(
          "SELECT " +
            OFFER_COLUMNS +
            " FROM offers INDEXED BY offers_opened WHERE opened_by = ? AND closed_at > ? " +
            "ORDER BY closed_at DESC LIMIT ?",
          q.reader,
          q.since,
          q.scan,
        )
        .toArray();
  // Each range is newest first already, and `own` holds the reader's newest where `all` isn't the whole.
  const window = [
    ...(whole ? all.filter((o) => o.openedBy === q.reader) : own),
    ...all.filter((o) => o.openedBy !== q.reader),
  ];
  return { rows: shown(sql, window, q).map(offerOf), whole };
}

/** A page of each table's closed before `cutoff`, oldest first: how many went of whichever had more. */
function prune(sql: SqlStorage, cutoff: number, limit: number): number {
  const gone = [
    "DELETE FROM outcomes WHERE rowid IN (SELECT rowid FROM outcomes INDEXED BY outcomes_closed " +
      "WHERE closed_at < ? ORDER BY closed_at LIMIT ?) RETURNING 1",
    "DELETE FROM outcomes_direct WHERE rowid IN (SELECT rowid FROM outcomes_direct INDEXED BY outcomes_direct_closed " +
      "WHERE closed_at < ? ORDER BY closed_at LIMIT ?) RETURNING 1",
    "DELETE FROM offers WHERE rowid IN (SELECT rowid FROM offers INDEXED BY offers_closed " +
      "WHERE closed_at < ? ORDER BY closed_at LIMIT ?) RETURNING 1",
  ].map((page) => sql.exec(page, cutoff, limit).toArray().length);
  return Math.max(...gone);
}

function any(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 WHERE EXISTS (SELECT 1 FROM outcomes) OR EXISTS (SELECT 1 FROM outcomes_direct) " +
          "OR EXISTS (SELECT 1 FROM offers)",
      )
      .toArray().length > 0
  );
}

export {
  any,
  did,
  insert,
  newest,
  outcomesMigrations as migrations,
  prune,
  pullTitle,
  putOffer,
  removeOffer,
  selectOffer,
  reopened,
  toTry,
};
