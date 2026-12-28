// The asked-for aspect's tables (migrations/asked-for): a row for each goal, and its words in FTS5.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/asked-for/0001-tables.sql";
import migration0002 from "../../../migrations/asked-for/0002-jobs.sql";
import migration0003 from "../../../migrations/asked-for/0003-old-gone.sql";
import done0001 from "../../../migrations/asked-for-done/0001-index.sql";
import left0001 from "../../../migrations/asked-for-left/0001-index.sql";
import open0001 from "../../../migrations/asked-for-open/0001-index.sql";
import type * as AskedFor from "./asked-for.ts";

const askedForMigrations: readonly Migration[] = [
  { aspect: "asked-for", version: 1, name: "tables", sql: migration0001 },
  { aspect: "asked-for", version: 2, name: "jobs", sql: migration0002 },
  { aspect: "asked-for", version: 3, name: "old-gone", sql: migration0003 },
  { aspect: "asked-for-done", version: 1, name: "index", sql: done0001 },
  { aspect: "asked-for-left", version: 1, name: "index", sql: left0001 },
  { aspect: "asked-for-open", version: 1, name: "index", sql: open0001 },
];

/** How many goals set in one millisecond have an id of their own (0002-jobs.sql). */
const IN_ONE_MS = 512;

type Row = Omit<AskedFor.Kept, "now"> & { readonly now: number };

const COLUMNS =
  "j.id, j.account_id AS accountId, j.set_at AS setAt, j.set_by AS setBy, j.words, j.repo_id AS repoId, j.number, " +
  "j.title, j.now, j.state, j.claim, j.called, j.said_id AS saidId";

const keptOf = (row: Row): AskedFor.Kept => ({ ...row, now: row.now === 1 });

function select(
  sql: SqlStorage,
  accountId: number,
  setAt: number,
): AskedFor.Kept | undefined {
  const row = sql
    .exec<Row>(
      "SELECT " + COLUMNS + " FROM job j WHERE account_id = ? AND set_at = ?",
      accountId,
      setAt,
    )
    .toArray()[0];
  return row === undefined ? undefined : keptOf(row);
}

/** The goals of `accountId` set after `after` and by `until`, oldest first. */
const selectBetween = (
  sql: SqlStorage,
  accountId: number,
  after: number,
  until: number,
): readonly AskedFor.Kept[] =>
  sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM job j WHERE account_id = ? AND set_at > ? AND set_at <= ? ORDER BY set_at",
      accountId,
      after,
      until,
    )
    .toArray()
    .map(keptOf);

/** The agent's present goal: one, or none. */
const selectNow = (
  sql: SqlStorage,
  accountId: number,
): readonly AskedFor.Kept[] =>
  sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM job j INDEXED BY job_now WHERE account_id = ? AND now = 1",
      accountId,
    )
    .toArray()
    .map(keptOf);

/** Whether the agent was given another goal after the one set at `setAt`. */
const hadLater = (sql: SqlStorage, accountId: number, setAt: number): boolean =>
  sql
    .exec(
      "SELECT 1 FROM job WHERE account_id = ? AND set_at > ? LIMIT 1",
      accountId,
      setAt,
    )
    .toArray().length > 0;

/** An id for a goal set at `setAt`: after every other set by then. */
const nextId = (sql: SqlStorage, setAt: number): number =>
  sql
    .exec<{ id: number }>(
      "SELECT COALESCE(max(id) + 1, ?1) AS id FROM job WHERE id BETWEEN ?1 AND ?1 + ?2",
      setAt * IN_ONE_MS,
      IN_ONE_MS - 1,
    )
    .one().id;

/** The issue that a goal names in one of this owner's repositories, its title '' until it's told; undefined for another owner's. */
function selectNamed(
  sql: SqlStorage,
  ownerId: number,
  { owner, name, number }: AskedFor.Named,
): AskedFor.OnIssue | undefined {
  return sql
    .exec<{ repoId: number; number: number; title: string }>(
      "SELECT r.repo_id AS repoId, CAST(?1 AS INTEGER) AS number, COALESCE(v.title, '') AS title " +
        "FROM accounts o CROSS JOIN repos r ON r.owner_id = o.account_id AND r.name_lc = lower(?2) " +
        "LEFT JOIN reviews v ON v.repo_id = r.repo_id AND v.number = ?1 " +
        "WHERE o.account_id = ?3 AND lower(o.login) = ?4",
      number,
      name,
      ownerId,
      owner,
    )
    .toArray()[0];
}

/** The issue a goal is, its title as it's held now: '' while it isn't there. */
const issueNow = (
  sql: SqlStorage,
  repoId: number,
  number: number,
): AskedFor.OnIssue => ({
  repoId,
  number,
  title:
    sql
      .exec<{ title: string }>(
        "SELECT title FROM reviews WHERE repo_id = ? AND number = ?",
        repoId,
        number,
      )
      .toArray()[0]?.title ?? "",
});

/** It isn't its agent's present goal. Its entry in the index is written with the rest of it, as that's told. */
function setPast(sql: SqlStorage, id: number): void {
  sql.exec("UPDATE job SET now = 0 WHERE id = ?", id);
  sql.exec(
    "UPDATE job_words SET who = 'xwas' || substr(who, 5) WHERE rowid = ? AND who LIKE 'xnow %'",
    id,
  );
}

/** The goal as it stands now, in place of what was kept of it. */
function put(sql: SqlStorage, job: AskedFor.Kept): void {
  sql.exec(
    "INSERT INTO job (id, account_id, set_at, set_by, words, repo_id, number, title, now, state, claim, called, said_id) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET set_by = excluded.set_by, " +
      "words = excluded.words, repo_id = excluded.repo_id, number = excluded.number, title = excluded.title, " +
      "now = excluded.now, state = excluded.state, claim = excluded.claim, called = excluded.called, " +
      "said_id = excluded.said_id",
    job.id,
    job.accountId,
    job.setAt,
    job.setBy,
    job.words,
    job.repoId,
    job.number,
    job.title,
    job.now ? 1 : 0,
    job.state,
    job.claim,
    job.called,
    job.saidId,
  );
}

/** Its words in the index as these; null: it has none there. Written only where that changes something. */
function index(
  sql: SqlStorage,
  id: number,
  entry: { readonly asked: string; readonly who: string } | null,
): void {
  const held = sql
    .exec<{ asked: string; who: string }>(
      "SELECT asked, who FROM job_words WHERE rowid = ?",
      id,
    )
    .toArray()[0];
  if (held?.asked === entry?.asked && held?.who === entry?.who) return;
  if (held !== undefined) sql.exec("DELETE FROM job_words WHERE rowid = ?", id);
  if (entry !== null)
    sql.exec(
      "INSERT INTO job_words (rowid, asked, who) VALUES (?, ?, ?)",
      id,
      entry.asked,
      entry.who,
    );
}

function remove(sql: SqlStorage, id: number): void {
  sql.exec("DELETE FROM job_words WHERE rowid = ?", id);
  sql.exec("DELETE FROM job WHERE id = ?", id);
}

/** The agent's newest status since `since`: nothing where it said none, or took it back. */
const lastSaid = (
  sql: SqlStorage,
  accountId: number,
  since: number,
): number | null =>
  sql
    .exec<{ seq: number; at: number; gone: number }>(
      "SELECT seq, at, removed_at IS NOT NULL AS gone FROM status INDEXED BY status_agent WHERE agent_id = ? ORDER BY seq DESC LIMIT 1",
      accountId,
    )
    .toArray()
    .find((s) => s.at >= since && s.gone === 0)?.seq ?? null;

/** What the agent said since `since`, newest first, but for what was taken back: one range of its statuses. */
const saidSince = (
  sql: SqlStorage,
  accountId: number,
  since: number,
): readonly { readonly id: number; readonly at: number }[] =>
  sql
    .exec<{ id: number; at: number }>(
      "SELECT seq AS id, at FROM status INDEXED BY status_agent WHERE agent_id = ? AND at >= ? AND removed_at IS NULL ORDER BY seq DESC",
      accountId,
      since,
    )
    .toArray();

/** What the agent last said during each goal it had, set from `from` to `to`: the newest `limit`, but for what was taken back. */
const saidDuring = (
  sql: SqlStorage,
  accountId: number,
  from: number,
  to: number,
  limit: number,
): AskedFor.During["said"] =>
  sql
    .exec<{ setAt: number; at: number; text: string }>(
      "SELECT j.set_at AS setAt, s.at, s.text FROM job j CROSS JOIN status s ON s.seq = j.said_id " +
        "WHERE j.account_id = ? AND j.set_at BETWEEN ? AND ? AND j.now = 0 AND s.removed_at IS NULL AND s.text <> '' " +
        "ORDER BY j.set_at DESC LIMIT ?",
      accountId,
      from,
      to,
      limit,
    )
    .toArray();

function setSaid(sql: SqlStorage, id: number, saidId: number): void {
  sql.exec("UPDATE job SET said_id = ? WHERE id = ?", saidId, id);
}

/** When the agent's first goal after `after` was set; undefined for none. */
const selectNextAt = (
  sql: SqlStorage,
  accountId: number,
  after: number,
): number | undefined =>
  sql
    .exec<{ at: number }>(
      "SELECT set_at AS at FROM job WHERE account_id = ? AND set_at > ? ORDER BY set_at LIMIT 1",
      accountId,
      after,
    )
    .toArray()[0]?.at;

/**
 * The issue `number` of `repoId`, or every one of its issues (null), changed, went or came back: the words of each goal
 * that is it are its title as `reviews` holds it now, and none while it's gone. What's held there decides, never the
 * delivery, which may be an older one.
 */
function retitle(sql: SqlStorage, repoId: number, number: number | null): void {
  const stale = sql
    .exec<{ id: number; title: string }>(
      "SELECT j.id, COALESCE(v.title, '') AS title FROM job j INDEXED BY job_issue " +
        "LEFT JOIN reviews v ON v.repo_id = j.repo_id AND v.number = j.number WHERE j.repo_id = ? " +
        (number === null ? "" : "AND j.number = ? ") +
        "AND j.title <> COALESCE(v.title, '')",
      repoId,
      ...(number === null ? [] : [number]),
    )
    .toArray();
  for (const { id, title } of stale) {
    sql.exec("UPDATE job SET title = ? WHERE id = ?", title, id);
    sql.exec("UPDATE job_words SET asked = ? WHERE rowid = ?", title, id);
  }
}

/** The goals whose entry matches: at most `limit`, those asked last, newest first. */
const matching = (
  sql: SqlStorage,
  match: string,
  limit: number,
): readonly AskedFor.Kept[] =>
  sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM job_words CROSS JOIN job j ON j.id = job_words.rowid " +
        "WHERE job_words MATCH ? ORDER BY job_words.rowid DESC LIMIT ?",
      match,
      limit,
    )
    .toArray()
    .map(keptOf);

/** The goals `setBy` set that were called done after `since`, the latest first: at most `limit`, by the index on that. */
const selectDoneBy = (
  sql: SqlStorage,
  setBy: number,
  since: number,
  limit: number,
): readonly AskedFor.Kept[] =>
  sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM job j INDEXED BY job_done_by WHERE state = 'done' AND set_by = ? AND json_extract(called, '$.at') > ? " +
        "ORDER BY json_extract(called, '$.at') DESC LIMIT ?",
      setBy,
      since,
      limit,
    )
    .toArray()
    .map(keptOf);

/** The goals the person `setBy` set after `since` that stopped being their agent's and aren't done, the latest first: at most `limit`, by the index on that. */
const selectLeftBy = (
  sql: SqlStorage,
  setBy: number,
  since: number,
  limit: number,
): readonly AskedFor.Kept[] =>
  sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM job j INDEXED BY job_left_by WHERE set_by < 1073741824 AND now = 0 AND state <> 'done' " +
        "AND set_by = ? AND set_at > ? ORDER BY set_at DESC LIMIT ?",
      setBy,
      since,
      limit,
    )
    .toArray()
    .map(keptOf);

/** The goals the person `setBy` set that aren't done, the newest first, from before the one with id `before`: at most `limit`, by the index on that. */
const selectOpenBy = (
  sql: SqlStorage,
  setBy: number,
  before: number,
  limit: number,
): readonly AskedFor.Kept[] =>
  sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM job j INDEXED BY job_open_by WHERE set_by < 1073741824 AND state <> 'done' " +
        "AND set_by = ? AND id < ? ORDER BY id DESC LIMIT ?",
      setBy,
      before,
      limit,
    )
    .toArray()
    .map(keptOf);

/**
 * The goals `setBy` set that are done, the latest done first, from before `before`: at most `limit`. Two can be done in one
 * millisecond, so a place is that moment and the id. Those nobody knows the moment of (`at` null) come last, by id.
 */
function selectDonePage(
  sql: SqlStorage,
  setBy: number,
  { at, id }: AskedFor.Place,
  limit: number,
): readonly AskedFor.Kept[] {
  const from =
    "SELECT " +
    COLUMNS +
    " FROM job j INDEXED BY job_done_by WHERE state = 'done' AND set_by = ? AND ";
  const timed =
    at === null
      ? []
      : sql
          .exec<Row>(
            from +
              "json_extract(called, '$.at') <= ? AND (json_extract(called, '$.at') < ? OR id < ?) " +
              "ORDER BY json_extract(called, '$.at') DESC, id DESC LIMIT ?",
            setBy,
            at,
            at,
            id,
            limit,
          )
          .toArray();
  const rest =
    timed.length === limit
      ? []
      : sql
          .exec<Row>(
            from +
              "json_extract(called, '$.at') IS NULL AND id < ? ORDER BY id DESC LIMIT ?",
            setBy,
            at === null ? id : Number.MAX_SAFE_INTEGER,
            limit - timed.length,
          )
          .toArray();
  return [...timed, ...rest].map(keptOf);
}

/** The goal the agent was given after the one set at `setAt`; undefined for none. */
function selectAfter(
  sql: SqlStorage,
  accountId: number,
  setAt: number,
): AskedFor.Kept | undefined {
  const row = sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM job j WHERE account_id = ? AND set_at > ? ORDER BY set_at LIMIT 1",
      accountId,
      setAt,
    )
    .toArray()[0];
  return row === undefined ? undefined : keptOf(row);
}

/**
 * The ids from `from` on whose entry matches. A range, never a list of ids: FTS5 would go through the whole match again
 * for each of those, seconds for a few hundred (githost#1127). Cast, since a number is bound as a float, and FTS5 takes
 * only a whole one as where to begin.
 */
const matchingFrom = (
  sql: SqlStorage,
  match: string,
  from: number,
): readonly number[] =>
  sql
    .exec<{ id: number }>(
      "SELECT rowid AS id FROM job_words WHERE job_words MATCH ? AND rowid >= CAST(? AS INTEGER)",
      match,
      from,
    )
    .toArray()
    .map((r) => r.id);

export {
  askedForMigrations as migrations,
  hadLater,
  index,
  issueNow,
  lastSaid,
  matching,
  matchingFrom,
  nextId,
  put,
  remove,
  retitle,
  select,
  selectAfter,
  selectBetween,
  selectDoneBy,
  selectDonePage,
  selectLeftBy,
  selectOpenBy,
  selectNamed,
  saidDuring,
  saidSince,
  selectNextAt,
  selectNow,
  setPast,
  setSaid,
};
