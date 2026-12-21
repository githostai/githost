// The walk's rows at its top (migrations/stop/0003): the last stop of everyone under it, and each
// agent it knows of. The step reads by StopWalkMember_waiting, the view by the order found.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import type * as Stop from "./stop.ts";
import type * as Walk from "./stop-walk.ts";

type WalkRow = {
  going: Walk.Going;
  rev: number;
  at: number;
  byId: number;
  byLogin: string;
  rank: Stop.Rank;
  why: string;
  asked: string;
  askedAt: number;
  cause: string;
};

/** The last stop of everyone under this account, if there was one. */
function select(sql: SqlStorage, accountId: number): Walk.Walk | undefined {
  const row = sql
    .exec<WalkRow>(
      "SELECT going, rev, at, byId, byLogin, rank, why, asked, askedAt, cause FROM StopWalk WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        going: row.going,
        rev: row.rev,
        mark: {
          at: row.at,
          by: { id: row.byId, login: row.byLogin, rank: row.rank },
          why: row.why,
        },
        // This object wrote it.
        asked: JSON.parse(row.asked) as Stop.Standing,
        askedAt: row.askedAt,
        cause: Audit.parseCause(JSON.parse(row.cause)),
      };
}

/** A press: the walk goes `going`, and every agent it knows of is to be asked again, from now. */
function press(
  sql: SqlStorage,
  accountId: number,
  walk: {
    readonly going: Walk.Going;
    readonly mark: Stop.Mark;
    readonly asked: Stop.Standing;
    readonly cause: Audit.Cause;
  },
  now: number,
): void {
  const { going, mark, asked, cause } = walk;
  sql
    .exec(
      "INSERT INTO StopWalk (accountId, going, rev, at, byId, byLogin, rank, why, asked, askedAt, cause) " +
        "VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId) DO UPDATE SET going = excluded.going, rev = StopWalk.rev + 1, " +
        "at = excluded.at, byId = excluded.byId, byLogin = excluded.byLogin, rank = excluded.rank, " +
        "why = excluded.why, asked = excluded.asked, askedAt = excluded.askedAt, cause = excluded.cause RETURNING rev",
      accountId,
      going,
      mark.at,
      mark.by.id,
      mark.by.login,
      mark.by.rank,
      mark.why,
      JSON.stringify(asked),
      now,
      JSON.stringify(cause),
    )
    .one();
  sql
    .exec(
      "UPDATE StopWalkMember SET waiting = 1, dueAt = ?, after = 0, attempt = 0, failed = NULL " +
        "WHERE accountId = ? RETURNING memberId",
      now,
      accountId,
    )
    .toArray();
}

/** Forget the agents of the last one, which a new stop finds again. */
function clear(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM StopWalkMember WHERE accountId = ? RETURNING memberId",
      accountId,
    )
    .toArray();
}

/** Agents found, to be asked from `now`; one already known is left as it is, unless `again`. */
function add(
  sql: SqlStorage,
  accountId: number,
  ids: readonly number[],
  now: number,
  again = false,
): void {
  for (const id of ids)
    sql
      .exec(
        "INSERT INTO StopWalkMember (accountId, memberId, seq, waiting, dueAt) " +
          "SELECT ?1, ?2, coalesce(max(seq), 0) + 1, 1, ?3 FROM StopWalkMember WHERE accountId = ?1 " +
          (again
            ? "ON CONFLICT (accountId, memberId) DO UPDATE SET waiting = 1, dueAt = excluded.dueAt, after = 0 "
            : "ON CONFLICT (accountId, memberId) DO NOTHING ") +
          "RETURNING memberId",
        accountId,
        id,
        now,
      )
      .toArray();
}

/** The agents this account made itself, found as `add` finds them: a row for each. */
function addChildren(sql: SqlStorage, accountId: number, now: number): void {
  sql
    .exec(
      "INSERT INTO StopWalkMember (accountId, memberId, seq, waiting, dueAt) " +
        "SELECT ?1, childId, (SELECT coalesce(max(seq), 0) FROM StopWalkMember WHERE accountId = ?1) + " +
        "row_number() OVER (ORDER BY childId), 1, ?2 FROM TreeChild WHERE true " +
        "ON CONFLICT (accountId, memberId) DO NOTHING RETURNING memberId",
      accountId,
      now,
    )
    .toArray();
}

type MemberRow = {
  memberId: number;
  seq: number;
  waiting: number;
  after: number;
  attempt: number;
  failed: string | null;
  stands: string | null;
};

const MEMBER = "memberId, seq, waiting, after, attempt, failed, stands";

const fromRow = (row: MemberRow): Walk.Member => ({
  memberId: row.memberId,
  seq: row.seq,
  waiting: row.waiting === 1,
  after: row.after,
  attempt: row.attempt,
  failed: row.failed,
  // This object wrote it, from a body it had checked.
  stands: row.stands === null ? null : (JSON.parse(row.stands) as Walk.Stands),
});

/** The agents due to be asked, the soonest due first and then the earliest found. */
function due(
  sql: SqlStorage,
  accountId: number,
  now: number,
  limit: number,
): Walk.Member[] {
  return sql
    .exec<MemberRow>(
      "SELECT " +
        MEMBER +
        " FROM StopWalkMember WHERE accountId = ? AND waiting = 1 AND dueAt <= ? " +
        "ORDER BY dueAt, seq LIMIT ?",
      accountId,
      now,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** When the next agent is due to be asked; undefined when none waits. */
function nextDue(sql: SqlStorage, accountId: number): number | undefined {
  return sql
    .exec<{ dueAt: number }>(
      "SELECT dueAt FROM StopWalkMember WHERE accountId = ? AND waiting = 1 ORDER BY dueAt LIMIT 1",
      accountId,
    )
    .toArray()[0]?.dueAt;
}

/** How one stands, as it said: asked again from `after` while it has more agents to name. */
function answered(
  sql: SqlStorage,
  accountId: number,
  memberId: number,
  stands: Walk.Stands,
  next: { readonly after: number; readonly at: number } | null,
): void {
  sql
    .exec(
      "UPDATE StopWalkMember SET waiting = ?, after = ?, dueAt = ?, attempt = 0, failed = NULL, " +
        "stands = " +
        KEEP_WORKING +
        ", state = ? WHERE accountId = ? AND memberId = ? RETURNING memberId",
      next === null ? 0 : 1,
      next?.after ?? 0,
      next?.at ?? 0,
      accountId,
      JSON.stringify(stands),
      JSON.stringify(stands),
      stands.state,
      accountId,
      memberId,
    )
    .toArray();
}

/**
 * A member's new stands (the next two parameters, after the top's id), keeping that it was working
 * while they're being started again: the agent forgets it once that stop is off it, and it's what
 * the count of those that carry on is.
 */
const KEEP_WORKING =
  "CASE WHEN (SELECT going FROM StopWalk WHERE accountId = ?) = 'start' " +
  "AND coalesce(stands ->> 'working', 0) = 1 THEN json_set(?, '$.working', json('true')) ELSE ? END";

/** How one stands now, as it told the top by itself; nothing for one the walk doesn't know. */
function told(
  sql: SqlStorage,
  accountId: number,
  memberId: number,
  stands: Walk.Stands,
): void {
  sql
    .exec(
      "UPDATE StopWalkMember SET stands = " +
        KEEP_WORKING +
        ", state = ? WHERE accountId = ? AND memberId = ? AND state IS NOT 'spared' RETURNING memberId",
      accountId,
      JSON.stringify(stands),
      JSON.stringify(stands),
      stands.state,
      accountId,
      memberId,
    )
    .toArray();
}

/** A try to reach one failed, for `why`: the next is at `dueAt`. */
function failed(
  sql: SqlStorage,
  accountId: number,
  memberId: number,
  why: string,
  dueAt: number,
): void {
  sql
    .exec(
      "UPDATE StopWalkMember SET attempt = attempt + 1, failed = ?, dueAt = ? " +
        "WHERE accountId = ? AND memberId = ? RETURNING memberId",
      why,
      dueAt,
      accountId,
      memberId,
    )
    .toArray();
}

/** One that isn't under here any more. */
function drop(sql: SqlStorage, accountId: number, memberId: number): void {
  sql
    .exec(
      "DELETE FROM StopWalkMember WHERE accountId = ? AND memberId = ? RETURNING memberId",
      accountId,
      memberId,
    )
    .toArray();
}

/** The agents in the order they were found, past `after`. */
function page(
  sql: SqlStorage,
  accountId: number,
  which: Walk.Which,
  after: number,
  limit: number,
): Walk.Member[] {
  return sql
    .exec<MemberRow>(
      "SELECT " +
        MEMBER +
        " FROM StopWalkMember WHERE accountId = ? AND seq > ? " +
        (which === "open"
          ? "AND (waiting = 1 OR state IN ('stopping', 'spared') OR stands ->> 'outside' " +
            "OR stands ->> 'own' IS NOT NULL OR stands ->> 'refused' IS NOT NULL) "
          : "") +
        "ORDER BY seq LIMIT ?",
      accountId,
      after,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** How many stand how: a row read for each agent. */
function counts(sql: SqlStorage, accountId: number): Walk.Counts {
  return sql
    .exec<Record<keyof Walk.Counts, number>>(
      "SELECT count(*) AS agents, total(waiting) AS waiting, " +
        "total(waiting = 0 AND state = 'stopping') AS stopping, " +
        "total(waiting = 0 AND state = 'stopped') AS stopped, " +
        "total(waiting = 0 AND state = 'started') AS started, " +
        "total(coalesce(stands ->> 'working', 0)) AS working, " +
        "total(coalesce(stands ->> 'outside', 0)) AS outside, " +
        "total(stands ->> 'own' IS NOT NULL) AS own, " +
        "total(stands ->> 'refused' IS NOT NULL) AS refused, " +
        "total(state IS 'spared') AS spared " +
        "FROM StopWalkMember WHERE accountId = ?",
      accountId,
    )
    .one();
}

export {
  add,
  addChildren,
  answered,
  clear,
  counts,
  drop,
  due,
  failed,
  nextDue,
  page,
  press,
  select,
  told,
};
