// The goal aspect's DO SQL (migrations/goal), at an agent's own object. Each write
// is the goal's row and its act's, together: call them in a transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0002 from "../../migrations/goal/0002-tables.sql";
import heard0001 from "../../migrations/goal-heard/0001-heard.sql";
import issueTold0001 from "../../migrations/goal-issue-told/0001-told.sql";
import pulls0001 from "../../migrations/goal-pulls/0001-pulls.sql";
import type * as Session from "../session/session.ts";
import * as Goal from "./goal.ts";
import * as GoalJson from "./goal-json.ts";

/** The goal aspect's migrations, spread into the Domain's list. Append only. */
const goalMigrations: readonly Migration[] = [
  { aspect: "goal", version: 2, name: "tables", sql: migration0002 },
  { aspect: "goal-heard", version: 1, name: "heard", sql: heard0001 },
  { aspect: "goal-pulls", version: 1, name: "pulls", sql: pulls0001 },
  { aspect: "goal-issue-told", version: 1, name: "told", sql: issueTold0001 },
];

type GoalRow = {
  sentence: string;
  body: string;
  issue: string | null;
  state: Goal.State;
  stateAt: number;
  setBy: number;
  setAt: number;
  version: number;
  acts: number;
  claim: string | null;
  lastCall: string | null;
  heardAt: number | null;
  pulls: string | null;
};

const COLUMNS =
  "sentence, body, issue, state, stateAt, setBy, setAt, version, acts, claim, lastCall, heardAt, pulls";

const valOf = (row: GoalRow): Goal.Val => ({
  ...row,
  issue: GoalJson.issue(row.issue),
  claim: GoalJson.claim(row.claim),
  lastCall: GoalJson.lastCall(row.lastCall),
  pulls: GoalJson.pulls(row.pulls),
});

/** The agent's goal as last set, held or not; undefined when none ever was. */
function select(sql: SqlStorage, accountId: number): Goal.Val | undefined {
  const row = sql
    .exec<GoalRow>(
      "SELECT " + COLUMNS + " FROM Goal WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : valOf(row);
}

interface ActBy {
  readonly by: number;
  readonly now: number;
}

function insertAct(
  sql: SqlStorage,
  accountId: number,
  goal: Goal.Val,
  { by, now }: ActBy,
  act: Goal.ActSaid,
): void {
  const { kind, ...said } = act;
  sql
    .exec(
      "INSERT INTO GoalAct (accountId, seq, kind, at, by, version, said) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      accountId,
      goal.acts,
      kind,
      now,
      by,
      goal.version,
      JSON.stringify(said),
    )
    .one();
}

/** Set the goal anew (a new version, any claim gone with the old one), and say so in its history. */
function set(
  sql: SqlStorage,
  accountId: number,
  words: Goal.Words,
  act: ActBy,
): Goal.Val {
  const goal = valOf(
    sql
      .exec<GoalRow>(
        "INSERT INTO Goal (accountId, sentence, body, issue, state, stateAt, setBy, setAt, version, acts, heardAt) " +
          "VALUES (?1, ?2, ?3, ?4, 'working', ?5, ?6, ?5, 1, 1, 0) ON CONFLICT (accountId) DO UPDATE SET " +
          "sentence = excluded.sentence, body = excluded.body, issue = excluded.issue, state = 'working', " +
          "stateAt = excluded.stateAt, setBy = excluded.setBy, setAt = excluded.setAt, " +
          "version = version + 1, acts = acts + 1, claim = NULL, heardAt = 0, pulls = NULL RETURNING " +
          COLUMNS,
        accountId,
        words.sentence,
        words.body,
        words.issue === null ? null : JSON.stringify(words.issue),
        act.now,
        act.by,
      )
      .one(),
  );
  insertAct(sql, accountId, goal, act, {
    kind: "set",
    goal: { sentence: words.sentence, body: words.body, issue: words.issue },
  });
  return goal;
}

/** The goal held moved to `state`, its claim as given: an agent that claims it has read it. Its act is the caller's to write. */
function move(
  sql: SqlStorage,
  accountId: number,
  state: Goal.State,
  claim: Goal.Claim | null,
  now: number,
): Goal.Val {
  return valOf(
    sql
      .exec<GoalRow>(
        "UPDATE Goal SET state = ?1, stateAt = ?2, claim = ?3, acts = acts + 1, " +
          "heardAt = CASE WHEN heardAt = 0 AND ?3 IS NOT NULL THEN ?2 ELSE heardAt END WHERE accountId = ?4 RETURNING " +
          COLUMNS,
        state,
        now,
        claim === null ? null : JSON.stringify(claim),
        accountId,
      )
      .one(),
  );
}

/** The agent has read its goal as it is now: the first time it's said stands. Written only then. */
function noteHeard(sql: SqlStorage, accountId: number, at: number): void {
  sql
    .exec(
      "UPDATE Goal SET heardAt = ? WHERE accountId = ? AND heardAt = 0 RETURNING accountId",
      at,
      accountId,
    )
    .toArray();
}

/** What whoever set the goal did on the agent's pull requests since. */
function setPulls(
  sql: SqlStorage,
  accountId: number,
  pulls: readonly Goal.OnPull[],
): Goal.Val {
  return valOf(
    sql
      .exec<GoalRow>(
        "UPDATE Goal SET pulls = ? WHERE accountId = ? RETURNING " + COLUMNS,
        JSON.stringify(pulls),
        accountId,
      )
      .one(),
  );
}

/** The goal held is worked on, or idle: no act of anyone's, so none is written. */
function setState(
  sql: SqlStorage,
  accountId: number,
  state: "working" | "idle",
  now: number,
): void {
  sql
    .exec(
      "UPDATE Goal SET state = ?, stateAt = ? WHERE accountId = ? RETURNING accountId",
      state,
      now,
      accountId,
    )
    .one();
}

/**
 * Count a nudge the session's last turn followed, and whether that turn used a tool. A status or a
 * claim uses one too, so it doesn't say the goal got any further (githost/githost#250).
 */
function countNudge(sql: SqlStorage, ref: Session.Ref, worked: boolean): void {
  sql
    .exec(
      "INSERT INTO GoalRest (accountId, session, nudges, nudgesWorked) VALUES (?1, ?2, 1, ?3) " +
        "ON CONFLICT (accountId, session) DO UPDATE SET nudges = nudges + 1, " +
        "nudgesWorked = nudgesWorked + ?3 RETURNING session",
      ref.accountId,
      ref.id,
      worked ? 1 : 0,
    )
    .one();
}

/** The session's last rest; null before one. */
function selectRest(sql: SqlStorage, ref: Session.Ref): Session.Rest | null {
  const text = sql
    .exec<{ rest: string | null }>(
      "SELECT rest FROM GoalRest WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0]?.rest;
  return text === null || text === undefined ? null : GoalJson.rest(text);
}

/** The rows of sessions moved to the past (SessionSql.prune), in one statement. */
function forgetRests(
  sql: SqlStorage,
  accountId: number,
  sessions: readonly string[],
): void {
  if (sessions.length === 0) return;
  sql
    .exec(
      "DELETE FROM GoalRest WHERE accountId = ? AND session IN (SELECT value FROM json_each(?)) " +
        "RETURNING session",
      accountId,
      JSON.stringify(sessions),
    )
    .toArray();
}

function setRest(sql: SqlStorage, ref: Session.Ref, rest: Session.Rest): void {
  sql
    .exec(
      "INSERT INTO GoalRest (accountId, session, rest) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT (accountId, session) DO UPDATE SET rest = ?3 RETURNING session",
      ref.accountId,
      ref.id,
      JSON.stringify(rest),
    )
    .one();
}

/** Clear the goal it has, and say so in its history. */
function clear(sql: SqlStorage, accountId: number, act: ActBy): Goal.Val {
  const goal = move(sql, accountId, "cleared", null, act.now);
  insertAct(sql, accountId, goal, act, { kind: "set", goal: null });
  return goal;
}

/** The agent says it's done. */
function claim(
  sql: SqlStorage,
  accountId: number,
  evidence: readonly Goal.Evidence[],
  now: number,
): Goal.Val {
  const goal = move(sql, accountId, "says_done", { at: now, evidence }, now);
  insertAct(
    sql,
    accountId,
    goal,
    { by: accountId, now },
    {
      kind: "claim",
      evidence,
    },
  );
  return goal;
}

/** Its supervisor called it: `before` is the goal as it stood in this same transaction. A Not yet it's told waits to be read, as the goal did. */
function call(
  sql: SqlStorage,
  accountId: number,
  before: Goal.Val,
  called: Goal.Called,
  { by, now }: ActBy,
): Goal.Val {
  const lastCall: Goal.LastCall = {
    ...called,
    seq: before.acts + 1,
    by,
    at: now,
    version: before.version,
  };
  const goal = valOf(
    sql
      .exec<GoalRow>(
        "UPDATE Goal SET state = ?1, stateAt = ?2, claim = NULL, acts = acts + 1, lastCall = ?3, " +
          "heardAt = CASE WHEN ?4 = 1 THEN 0 ELSE heardAt END WHERE accountId = ?5 RETURNING " +
          COLUMNS,
        called.verdict === "done" ? "done" : "working",
        now,
        JSON.stringify(lastCall),
        Goal.isToldNotYet(called) ? 1 : 0,
        accountId,
      )
      .one(),
  );
  insertAct(sql, accountId, goal, { by, now }, { kind: "call", ...called });
  return goal;
}

type ActRow = {
  seq: number;
  kind: Goal.Act["kind"];
  at: number;
  by: number;
  version: number;
  said: string;
};

/** Its acts before `before` (all when null), newest first, at most `limit`. */
function selectActs(
  sql: SqlStorage,
  accountId: number,
  before: number | null,
  limit: number,
): Goal.Act[] {
  return sql
    .exec<ActRow>(
      "SELECT seq, kind, at, by, version, said FROM GoalAct WHERE accountId = ? AND seq < ? " +
        "ORDER BY seq DESC LIMIT ?",
      accountId,
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map(({ said, ...row }) => ({ ...row, ...GoalJson.said(row.kind, said) }));
}

const BRIEFLESS =
  "SELECT seq, kind, at, by, version, CASE WHEN said ->> '$.goal' IS NULL THEN said ELSE json_set(said, '$.goal.body', '') END AS said ";

/** Its last `limit` acts, newest first, their briefs left out but for whether there was one (`briefed`). */
function selectLastActs(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): (Goal.Act & { readonly briefed: boolean })[] {
  return sql
    .exec<ActRow & { briefed: number }>(
      BRIEFLESS +
        ", COALESCE(TRIM(said ->> '$.goal.body') <> '', 0) AS briefed " +
        "FROM GoalAct WHERE accountId = ? ORDER BY seq DESC LIMIT ?",
      accountId,
      limit,
    )
    .toArray()
    .map(({ said, briefed, ...row }) => ({
      ...row,
      ...GoalJson.said(row.kind, said),
      briefed: briefed === 1,
    }));
}

/**
 * Its acts before `before` (all when null), newest first, back to the one that gave it the `goals`th goal, their briefs
 * left out; `more`: it was given others before those.
 */
function selectGoalsPage(
  sql: SqlStorage,
  accountId: number,
  before: number | null,
  goals: number,
): { readonly acts: Goal.Act[]; readonly more: boolean } {
  const given = sql
    .exec<{ seq: number }>(
      "SELECT seq FROM GoalAct WHERE accountId = ? AND seq < ? AND kind = 'set' AND said ->> '$.goal' IS NOT NULL " +
        "ORDER BY seq DESC LIMIT ?",
      accountId,
      before ?? Number.MAX_SAFE_INTEGER,
      goals + 1,
    )
    .toArray();
  const oldest = given[Math.min(given.length, goals) - 1]?.seq;
  if (oldest === undefined) return { acts: [], more: false };
  const acts = sql
    .exec<ActRow>(
      BRIEFLESS +
        "FROM GoalAct WHERE accountId = ? AND seq < ? AND seq >= ? ORDER BY seq DESC",
      accountId,
      before ?? Number.MAX_SAFE_INTEGER,
      oldest,
    )
    .toArray()
    .map(({ said, ...row }) => ({ ...row, ...GoalJson.said(row.kind, said) }));
  return { acts, more: given.length > goals };
}

/**
 * Where a page of its acts begins that has the goal set at `setAt` first: the act that gave it the next, or null where
 * there's none. One that took it away is on the page, since that's how it ended.
 */
function selectAfterGoal(
  sql: SqlStorage,
  accountId: number,
  setAt: number,
): number | null {
  return (
    sql
      .exec<{ seq: number }>(
        "SELECT seq FROM GoalAct WHERE accountId = ? AND kind = 'set' AND at > ? AND said ->> '$.goal' IS NOT NULL ORDER BY seq LIMIT 1",
        accountId,
        setAt,
      )
      .toArray()[0]?.seq ?? null
  );
}

/** What the repository of the issue that's its goal was told last. */
interface IssueTold {
  /** Null where there was no such repository. */
  readonly repoId: number | null;
  readonly version: number;
  /** How often this version wasn't kept there. */
  readonly refused: number;
  /** When it's told again, where it wasn't kept; null once it was, or was refused too often. */
  readonly again: number | null;
}

/** What was told last of an issue being its goal; undefined where nothing stands told. */
function selectIssueTold(
  sql: SqlStorage,
  accountId: number,
): IssueTold | undefined {
  return sql
    .exec<{
      repoId: number | null;
      version: number;
      refused: number;
      again: number | null;
    }>(
      "SELECT repoId, version, refused, again FROM GoalIssueTold WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

/** Keep what was told; undefined once it was told that the goal ended. */
function setIssueTold(
  sql: SqlStorage,
  accountId: number,
  told: IssueTold | undefined,
): void {
  if (told === undefined)
    sql.exec("DELETE FROM GoalIssueTold WHERE accountId = ?", accountId);
  else
    sql.exec(
      "INSERT INTO GoalIssueTold (accountId, repoId, version, refused, again) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId) DO UPDATE SET repoId = excluded.repoId, version = excluded.version, refused = excluded.refused, again = excluded.again",
      accountId,
      told.repoId,
      told.version,
      told.refused,
      told.again,
    );
}

export {
  goalMigrations as migrations,
  selectIssueTold,
  setIssueTold,
  call,
  claim,
  clear,
  select,
  selectActs,
  selectAfterGoal,
  selectGoalsPage,
  selectLastActs,
  set,
  setPulls,
  setState,
  noteHeard,
  countNudge,
  forgetRests,
  selectRest,
  setRest,
};
export type { IssueTold };
