// The feed aspect's table: the Tenant's repositories' events, as ingest writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0009 from "../../../migrations/feed/0009-tables.sql";
import migration0010 from "../../../migrations/feed/0010-no-titles.sql";
import migration0011 from "../../../migrations/feed/0011-actor-repo.sql";
import type { Migration } from "@githost/lib/migrate";
import { excerptIn, POSTED_SQL, type Excerpt } from "../../events/excerpt.ts";
import type * as Ingest from "../ingest/ingest.ts";
import * as ReachSql from "../reach/reach-sql.ts";

const feedMigrations: readonly Migration[] = [
  { aspect: "feed", version: 9, name: "tables", sql: migration0009 },
  { aspect: "feed", version: 10, name: "no-titles", sql: migration0010 },
  { aspect: "feed", version: 11, name: "actor-repo", sql: migration0011 },
];

/** Append an event, at the seq after every one there has been (high_seq: those gone). */
function insertEvent(sql: SqlStorage, e: Ingest.FeedEvent): number {
  return sql
    .exec<{ readonly seq: number }>(
      "INSERT INTO feed_events " +
        "(seq, at, repo_id, actor_id, kind, payload, involved, subject_kind, subject_id, title) " +
        "VALUES (MAX(COALESCE((SELECT MAX(seq) FROM feed_events), 0), " +
        "COALESCE((SELECT high_seq FROM feed_window WHERE id = 1), 0)) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      e.at,
      e.repoId,
      e.actorId,
      e.kind,
      JSON.stringify(e.payload),
      JSON.stringify(e.involved),
      e.subject.kind,
      e.subject.id,
      e.title,
    )
    .one().seq;
}

/** Replace the words on the one row that posted `subject` (a comment, a review), by its index. */
function rewordEvent(
  sql: SqlStorage,
  repoId: number,
  subject: Ingest.Subject,
  excerpt: Excerpt,
): void {
  sql.exec(
    "UPDATE feed_events SET payload = json_set(payload, '$.excerpt', json(?)) " +
      "WHERE repo_id = ? AND subject_kind = ? AND subject_id = ? AND " +
      POSTED_SQL,
    JSON.stringify(excerpt),
    repoId,
    subject.kind,
    subject.id,
  );
}

/** Every tag of a repository at once, as feed_replaced names them. */
const ALL_TAGS = "refs/tags/";

/** `ref` (or ALL_TAGS) of `repoId` was taken back as of feed row `seq`. */
function markReplaced(
  sql: SqlStorage,
  repoId: number,
  ref: string,
  seq: number,
): void {
  sql
    .exec(
      "INSERT INTO feed_replaced (repo_id, ref, seq) VALUES (?, ?, ?) " +
        "ON CONFLICT (repo_id, ref) DO UPDATE SET seq = excluded.seq RETURNING seq",
      repoId,
      ref,
      seq,
    )
    .toArray();
}

/** The feed row `ref` of `repoId` was last taken back at, or 0: one seek. */
function selectReplaced(sql: SqlStorage, repoId: number, ref: string): number {
  return (
    sql
      .exec<{ readonly seq: number }>(
        "SELECT seq FROM feed_replaced WHERE repo_id = ? AND ref = ?",
        repoId,
        ref,
      )
      .toArray()[0]?.seq ?? 0
  );
}

/** A removed repository's events go with it; the newest's seq stays used (high_seq). */
function removeRepoEvents(sql: SqlStorage, repoId: number): number {
  sql.exec(
    "INSERT INTO feed_window (id, low_seq, low_at, high_seq) " +
      "SELECT 1, 0, 0, MAX(seq) FROM feed_events HAVING MAX(seq) IS NOT NULL " +
      "ON CONFLICT (id) DO UPDATE SET high_seq = MAX(high_seq, excluded.high_seq)",
  );
  sql
    .exec("DELETE FROM feed_replaced WHERE repo_id = ? RETURNING seq", repoId)
    .toArray();
  return sql
    .exec("DELETE FROM feed_events WHERE repo_id = ? RETURNING seq", repoId)
    .toArray().length;
}

/** A feed row as stored: one row of the feed's own index, nothing joined. */
type FeedRow = {
  readonly seq: number;
  readonly at: number;
  readonly repoId: number;
  readonly actorId: number | null;
  readonly kind: string;
  readonly payload: string;
  readonly subjectKind: string | null;
  readonly subjectId: string | null;
  readonly title: string | null;
};

/** What a reader holds on a repository: their rank (0: not theirs, or it's gone), and whether it's open. */
type RepoRank = {
  readonly rank: number;
  /** 1 where anyone reads the repository. */
  readonly open: number;
};

/** A feed row with the reader's rank on its repository. */
type EventRow = FeedRow & RepoRank;

const FEED_COLUMNS =
  "f.seq, f.at, f.repo_id AS repoId, f.actor_id AS actorId, f.kind, f.payload, " +
  "f.subject_kind AS subjectKind, f.subject_id AS subjectId, f.title";

/**
 * The reader's rank on each of `repoIds` that's still here, and whether it's open: once a repository,
 * however many of a page's rows are in it. One absent is gone, and ranks 0.
 */
function repoRanks(
  sql: SqlStorage,
  repoIds: readonly number[],
  rank: ReachSql.RankSql,
): Map<number, RepoRank> {
  if (repoIds.length === 0) return new Map();
  return new Map(
    sql
      .exec<RepoRank & { readonly repoId: number }>(
        "SELECT r.repo_id AS repoId, " +
          rank.sql +
          " AS rank, r.visibility = 'public' AS open FROM repos AS r " +
          "WHERE r.repo_id IN (SELECT value FROM json_each(?))",
        ...rank.args,
        JSON.stringify(repoIds),
      )
      .toArray()
      .map(({ repoId, rank: held, open }) => [repoId, { rank: held, open }]),
  );
}

/**
 * The events before `before` (all, for null), newest first, at most `limit`, each with the reader's
 * rank: a page of the feed's own index, by seq. One actor's are actorRun's.
 */
function eventsPage(
  sql: SqlStorage,
  q: {
    readonly before: number | null;
    readonly repoId: number | null;
    readonly limit: number;
  },
): FeedRow[] {
  const where: string[] = [];
  const args: number[] = [];
  if (q.repoId !== null) {
    where.push("f.repo_id = ?");
    args.push(q.repoId);
  }
  if (q.before !== null) {
    where.push("f.seq < ?");
    args.push(q.before);
  }
  return sql
    .exec<FeedRow>(
      "SELECT " +
        FEED_COLUMNS +
        " FROM feed_events AS f" +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        " ORDER BY f.seq DESC LIMIT ?",
      ...args,
      q.limit,
    )
    .toArray();
}

/** The events after `after`, oldest first, at most `limit`, each with the reader's rank: the tail. */
function eventsAfter(
  sql: SqlStorage,
  q: {
    readonly after: number;
    readonly repoId: number | null;
    readonly limit: number;
  },
): FeedRow[] {
  const where = ["f.seq > ?"];
  const args = [q.after];
  if (q.repoId !== null) {
    where.push("f.repo_id = ?");
    args.push(q.repoId);
  }
  return sql
    .exec<FeedRow>(
      "SELECT " +
        FEED_COLUMNS +
        " FROM feed_events AS f" +
        " WHERE " +
        where.join(" AND ") +
        " ORDER BY f.seq ASC LIMIT ?",
      ...args,
      q.limit,
    )
    .toArray();
}

/**
 * Whose events a read by repository walks: one actor's, or everybody's (null). The index is named in each:
 * given both ends of a run, SQLite would take the repository's for an actor's and walk everybody's events
 * between them.
 */
const eventsOf = (
  actorId: number | null,
): { readonly by: string; readonly where: string; readonly args: number[] } =>
  actorId === null
    ? { by: " INDEXED BY feed_events_repo ", where: "WHERE ", args: [] }
    : {
        by: " INDEXED BY feed_events_actor_repo ",
        where: "WHERE actor_id = ?1 AND ",
        args: [actorId],
      };

/** What `actorId` posted in a repository at `at`, as an excerpt, among the `scan` things they did there last. */
function selectPostedAt(
  sql: SqlStorage,
  actorId: number,
  repoId: number,
  at: number,
  scan: number,
): Excerpt | undefined {
  const row = sql
    .exec<{ readonly excerpt: string | null }>(
      "SELECT json_extract(payload, '$.excerpt') AS excerpt FROM (SELECT at, kind, payload FROM feed_events " +
        "INDEXED BY feed_events_actor_repo WHERE actor_id = ? AND repo_id = ? ORDER BY seq DESC LIMIT ?) " +
        "WHERE at = ? AND " +
        POSTED_SQL,
      actorId,
      repoId,
      scan,
      at,
    )
    .toArray()[0];
  return row === undefined || row.excerpt === null
    ? undefined
    : (excerptIn(JSON.parse(row.excerpt)) ?? undefined);
}

/** Something posted: its words, when, and which issue or pull request it's on; `comment`, its id where it's in the conversation. */
interface Posted extends Excerpt {
  readonly at: number;
  readonly number: number;
  readonly isPull: boolean;
  readonly comment: number | null;
}

/**
 * What `actorId` last posted in a repository since `since` that names `login`, among the `scan`
 * things they did there last. One that names them only past its excerpt isn't found.
 */
function selectLastNaming(
  sql: SqlStorage,
  actorId: number,
  repoId: number,
  login: string,
  since: number,
  scan: number,
): Posted | undefined {
  const rows = sql
    .exec<{
      readonly at: number;
      readonly excerpt: string | null;
      readonly issue: number | null;
      readonly pull: number | null;
      readonly isPull: number | null;
      readonly comment: string | null;
    }>(
      "SELECT at, json_extract(payload, '$.excerpt') AS excerpt, json_extract(payload, '$.issue') AS issue, " +
        "json_extract(payload, '$.pull') AS pull, json_extract(payload, '$.isPull') AS isPull, " +
        "CASE subject_kind WHEN 'issue-comment' THEN subject_id END AS comment " +
        "FROM (SELECT seq, at, kind, payload, subject_kind, subject_id FROM feed_events " +
        "INDEXED BY feed_events_actor_repo WHERE actor_id = ? AND repo_id = ? ORDER BY seq DESC LIMIT ?) " +
        "WHERE at >= ? AND " +
        POSTED_SQL +
        " ORDER BY seq DESC",
      actorId,
      repoId,
      scan,
      since,
    )
    .toArray();
  // Not the start of a longer name, nor of an agent's of theirs: @mona, and never @mona-lisa or @mona/quill.
  const names = new RegExp(`(^|[^\\w/-])@${login}(?![\\w/-])`, "i");
  for (const { at, excerpt, issue, pull, isPull, comment } of rows) {
    const posted = excerpt === null ? null : excerptIn(JSON.parse(excerpt));
    const number = issue ?? pull;
    if (posted !== null && number !== null && names.test(posted.text))
      return {
        ...posted,
        at,
        number,
        isPull: pull !== null || isPull === 1,
        comment: comment === null ? null : Number(comment),
      };
  }
  return undefined;
}

/** The repositories an actor (null: anybody) has events in here, newest made first, at most `limit`: a seek each. */
function actorRepos(
  sql: SqlStorage,
  actorId: number | null,
  limit: number,
): number[] {
  const { by, where, args } = eventsOf(actorId);
  return sql
    .exec<{ readonly repoId: number }>(
      "WITH RECURSIVE acted (id) AS (SELECT MAX(repo_id) FROM feed_events" +
        by +
        where +
        "repo_id > 0 " +
        "UNION ALL SELECT (SELECT MAX(repo_id) FROM feed_events" +
        by +
        where +
        "repo_id < acted.id) " +
        "FROM acted WHERE acted.id IS NOT NULL) " +
        "SELECT id AS repoId FROM acted WHERE id IS NOT NULL LIMIT " +
        String(limit),
      ...args,
    )
    .toArray()
    .map((r) => r.repoId);
}

/** Which way a read of the feed goes from where it starts: to older events, or newer. */
type Way = "older" | "newer";

/** An actor's (null: anybody's) first event past `from` (null: the newest) in each of `repoIds` that has one: a seek each. */
function actorHeads(
  sql: SqlStorage,
  q: {
    readonly actorId: number | null;
    readonly repoIds: readonly number[];
    readonly from: number | null;
    readonly way: Way;
  },
): { readonly repoId: number; readonly seq: number }[] {
  const older = q.way === "older";
  const { by, where, args } = eventsOf(q.actorId);
  return sql
    .exec<{ readonly repoId: number; readonly seq: number | null }>(
      "SELECT j.value AS repoId, (SELECT " +
        (older ? "MAX" : "MIN") +
        "(seq) FROM feed_events" +
        by +
        where +
        "repo_id = j.value" +
        (q.from === null ? "" : " AND seq " + (older ? "<" : ">") + " ?") +
        ") AS seq FROM json_each(?) AS j",
      ...args,
      ...(q.from === null ? [] : [q.from]),
      JSON.stringify(q.repoIds),
    )
    .toArray()
    .flatMap(({ repoId, seq }) => (seq === null ? [] : [{ repoId, seq }]));
}

/** An actor's events in one repository from `from`, itself included, up to `until` (null: no end), at most `limit`. */
function actorRun(
  sql: SqlStorage,
  q: {
    readonly actorId: number | null;
    readonly repoId: number;
    readonly from: number;
    readonly until: number | null;
    readonly way: Way;
    readonly limit: number;
  },
): FeedRow[] {
  const older = q.way === "older";
  const { by, where, args } = eventsOf(q.actorId);
  return sql
    .exec<FeedRow>(
      "SELECT " +
        FEED_COLUMNS +
        " FROM feed_events AS f" +
        by +
        where +
        "f.repo_id = ? AND f.seq " +
        (older ? "<=" : ">=") +
        " ?" +
        (q.until === null ? "" : " AND f.seq " + (older ? ">" : "<") + " ?") +
        " ORDER BY f.seq " +
        (older ? "DESC" : "ASC") +
        " LIMIT ?",
      ...args,
      q.repoId,
      q.from,
      ...(q.until === null ? [] : [q.until]),
      q.limit,
    )
    .toArray();
}

/** The newest event's seq and time; zeros before the first. */
function selectHead(sql: SqlStorage): { seq: number; at: number } {
  return (
    sql
      .exec<{ readonly seq: number; readonly at: number }>(
        "SELECT seq, at FROM feed_events ORDER BY seq DESC LIMIT 1",
      )
      .toArray()[0] ?? { seq: 0, at: 0 }
  );
}

/**
 * The seq the feed had reached by the moment `at`: that of its first event from then on, or the one after its
 * newest. A search by halves over the seqs, a row each time (at most 54): the feed is in the order events came,
 * which their times follow to within how late one came.
 */
function seqFrom(sql: SqlStorage, at: number): number {
  let low = selectLowSeq(sql);
  let high = selectHead(sql).seq + 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const row = sql
      .exec<{ readonly at: number }>(
        "SELECT at FROM feed_events WHERE seq >= ? ORDER BY seq LIMIT 1",
        middle,
      )
      .toArray()[0];
    if (row === undefined || row.at >= at) high = middle;
    else low = middle + 1;
  }
  return high;
}

/** The oldest seq retention kept (0: nothing pruned yet). */
function selectLowSeq(sql: SqlStorage): number {
  return (
    sql
      .exec<{ readonly lowSeq: number }>(
        "SELECT low_seq AS lowSeq FROM feed_window WHERE id = 1",
      )
      .toArray()[0]?.lowSeq ?? 0
  );
}

/**
 * The repositories here an agent has a role of its own on, counted to at most `cap`, and the rank of the highest
 * (0 for none). The index has them highest first, so past the cap that's still the highest. As given: a withdrawal
 * from above lowers these rows a moment later, from the queue.
 */
function ownRoles(
  sql: SqlStorage,
  accountId: number,
  cap: number,
): { readonly n: number; readonly rank: number } {
  const rank = ReachSql.roleRank("role");
  return sql
    .exec<{ readonly n: number; readonly rank: number }>(
      "SELECT COUNT(*) AS n, COALESCE(MAX(rank), 0) AS rank FROM (SELECT " +
        rank +
        " AS rank FROM access INDEXED BY access_by_rank WHERE account_id = ? ORDER BY " +
        rank +
        " DESC LIMIT ?)",
      accountId,
      cap,
    )
    .one();
}

/**
 * Prune the oldest events from before `cutoff`, at most `limit`, by seq: every seq below the window's
 * new low goes, so a cursor below it is 410, never a page with holes. How many went.
 */
function pruneEvents(sql: SqlStorage, cutoff: number, limit: number): number {
  const oldest = sql
    .exec<{ readonly seq: number; readonly at: number }>(
      "SELECT seq, at FROM feed_events ORDER BY seq LIMIT ?",
      limit,
    )
    .toArray();
  let through = 0;
  let throughAt = 0;
  for (const r of oldest) {
    if (r.at >= cutoff) break;
    through = r.seq;
    throughAt = r.at;
  }
  if (through === 0) return 0;
  // A mark at or before the window's new low has no event left to speak of.
  sql
    .exec(
      "DELETE FROM feed_replaced WHERE (repo_id, ref) IN " +
        "(SELECT repo_id, ref FROM feed_replaced WHERE seq <= ? ORDER BY seq LIMIT ?) RETURNING seq",
      through,
      limit,
    )
    .toArray();
  const gone = sql
    .exec("DELETE FROM feed_events WHERE seq <= ? RETURNING seq", through)
    .toArray().length;
  sql
    .exec(
      "INSERT INTO feed_window (id, low_seq, low_at, high_seq) VALUES (1, ?, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET low_seq = MAX(feed_window.low_seq, excluded.low_seq), " +
        "low_at = excluded.low_at, high_seq = MAX(feed_window.high_seq, excluded.high_seq) RETURNING id",
      through + 1,
      throughAt,
      through,
    )
    .toArray();
  return gone;
}

/** Whether any event is held (retention keeps running while one is). */
function anyEvents(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM feed_events LIMIT 1").toArray().length > 0;
}

export type { EventRow, FeedRow, RepoRank, Way };
export {
  selectLastNaming,
  selectPostedAt,
  ALL_TAGS,
  feedMigrations as migrations,
  markReplaced,
  selectReplaced,
  ownRoles,
  actorHeads,
  actorRepos,
  actorRun,
  anyEvents,
  eventsPage,
  pruneEvents,
  insertEvent,
  rewordEvent as reword,
  removeRepoEvents,
  eventsAfter,
  repoRanks,
  selectHead,
  selectLowSeq,
  seqFrom,
};
