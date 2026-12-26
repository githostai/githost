// The rows of taking back what a team hasn't spent, at its top (migrations/ledger-gather). The step
// reads by BudgetGatherMember_due.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as Gather from "./gather.ts";

type WalkRow = {
  rev: number;
  phase: Gather.Walk["phase"];
  more: number;
  byId: number;
  byLogin: string;
  admin: number;
  at: number;
  cause: string | null;
  toldLeft: number | null;
  toldAt: number | null;
  late: number;
};

/** The one going on from this agent, if one is. */
function select(sql: SqlStorage, accountId: number): Gather.Walk | undefined {
  const row = sql
    .exec<WalkRow>(
      "SELECT rev, phase, more, byId, byLogin, admin, at, cause, toldLeft, toldAt, late FROM BudgetGather WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        rev: row.rev,
        phase: row.phase,
        more: row.more,
        by: { id: row.byId, login: row.byLogin, admin: row.admin === 1 },
        at: row.at,
        // This object wrote it.
        cause:
          row.cause === null ? null : Audit.parseCause(JSON.parse(row.cause)),
        toldLeft: row.toldLeft,
        toldAt: row.toldAt,
        late: row.late === 1,
      };
}

/** Whether budgets are being taken back to here: what's left is still to be lowered. */
const isTaking = (sql: SqlStorage, accountId: number): boolean =>
  select(sql, accountId)?.phase === "take";

/** A press: from the start again, whatever was going on. */
function press(
  sql: SqlStorage,
  accountId: number,
  walk: Pick<Gather.Walk, "more" | "by" | "at" | "cause">,
): void {
  sql
    .exec(
      "INSERT INTO BudgetGather (accountId, rev, phase, more, byId, byLogin, admin, at, cause) " +
        "VALUES (?, 1, 'take', ?, ?, ?, ?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET rev = BudgetGather.rev + 1, " +
        "phase = 'take', more = excluded.more, byId = excluded.byId, byLogin = excluded.byLogin, " +
        "admin = excluded.admin, at = excluded.at, cause = excluded.cause, toldLeft = NULL, toldAt = NULL, " +
        "short = NULL, shortAgents = NULL, shortLogin = NULL RETURNING rev",
      accountId,
      walk.more,
      walk.by.id,
      walk.by.login,
      walk.by.admin ? 1 : 0,
      walk.at,
      walk.cause === null ? null : JSON.stringify(walk.cause),
    )
    .one();
  sql
    .exec(
      "DELETE FROM BudgetGatherMember WHERE accountId = ? RETURNING memberId",
      accountId,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO BudgetGatherMember (accountId, memberId, seq, state, dueAt) " +
        "SELECT ?1, childId, row_number() OVER (ORDER BY childId), 'ask', ?2 FROM TreeChild RETURNING memberId",
      accountId,
      walk.at,
    )
    .toArray();
}

/** More, given while it goes on: they may spend that too. */
function addMore(sql: SqlStorage, accountId: number, amount: number): void {
  sql
    .exec(
      "UPDATE BudgetGather SET more = more + ? WHERE accountId = ? AND phase = 'take' RETURNING rev",
      amount,
      accountId,
    )
    .toArray();
}

/** The number is set, or the walk is called off: every agent it knows of hears how it stands. */
function tell(
  sql: SqlStorage,
  accountId: number,
  left: number | null,
  now: number,
): void {
  sql
    .exec(
      "UPDATE BudgetGather SET rev = rev + 1, phase = 'tell', toldLeft = ?, toldAt = ? WHERE accountId = ? RETURNING rev",
      left,
      now,
      accountId,
    )
    .toArray();
}

/** It's over, everybody told. What the number was set without stays, to be read. */
function end(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "UPDATE BudgetGather SET phase = 'short' WHERE accountId = ? AND short IS NOT NULL RETURNING rev",
      accountId,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM BudgetGather WHERE accountId = ? AND short IS NULL RETURNING rev",
      accountId,
    )
    .toArray();
}

/** The number is set without this much. */
function setShort(
  sql: SqlStorage,
  accountId: number,
  { microUsd, agents, login }: Gather.Missing,
): void {
  sql
    .exec(
      "UPDATE BudgetGather SET short = ?, shortAgents = ?, shortLogin = ? WHERE accountId = ? RETURNING rev",
      microUsd,
      agents,
      login,
      accountId,
    )
    .toArray();
}

/** The budget was set again since: what the last number was set without says nothing now. */
function clearShort(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM BudgetGather WHERE accountId = ? AND phase = 'short' RETURNING rev",
      accountId,
    )
    .toArray();
  // While they're still being told, the walk goes on without it.
  sql
    .exec(
      "UPDATE BudgetGather SET short = NULL, shortAgents = NULL, shortLogin = NULL " +
        "WHERE accountId = ? AND short IS NOT NULL RETURNING rev",
      accountId,
    )
    .toArray();
}

/** Whoever pressed hears that it's taking long, or that this is over. */
function setLate(sql: SqlStorage, accountId: number, late: boolean): void {
  sql
    .exec(
      "UPDATE BudgetGather SET late = ? WHERE accountId = ? RETURNING rev",
      late ? 1 : 0,
      accountId,
    )
    .toArray();
}

/** What the last number was set without; undefined when nothing, or it isn't set yet. */
function short(sql: SqlStorage, accountId: number): Gather.Missing | undefined {
  return sql
    .exec<{ [K in keyof Gather.Missing]: Gather.Missing[K] }>(
      "SELECT short AS microUsd, shortAgents AS agents, shortLogin AS login FROM BudgetGather " +
        "WHERE accountId = ? AND short IS NOT NULL",
      accountId,
    )
    .toArray()[0];
}

/** Agents found, to be asked from `now`; one already known is left as it is. */
function add(
  sql: SqlStorage,
  accountId: number,
  ids: readonly number[],
  now: number,
): void {
  for (const id of ids)
    sql
      .exec(
        "INSERT INTO BudgetGatherMember (accountId, memberId, seq, state, dueAt) " +
          "SELECT ?1, ?2, coalesce(max(seq), 0) + 1, 'ask', ?3 FROM BudgetGatherMember WHERE accountId = ?1 " +
          "ON CONFLICT (accountId, memberId) DO NOTHING RETURNING memberId",
        accountId,
        id,
        now,
      )
      .toArray();
}

const MEMBER = "memberId, state, after, attempt, again, login";

/** One the walk knows of. */
function selectMember(
  sql: SqlStorage,
  accountId: number,
  memberId: number,
): Gather.Member | undefined {
  return sql
    .exec<{ [K in keyof Gather.Member]: Gather.Member[K] }>(
      "SELECT " +
        MEMBER +
        " FROM BudgetGatherMember WHERE accountId = ? AND memberId = ?",
      accountId,
      memberId,
    )
    .toArray()[0];
}

/** The agents in `state` that are due, the soonest due first and then the earliest found. */
function due(
  sql: SqlStorage,
  accountId: number,
  state: Gather.Member["state"],
  now: number,
  limit: number,
): Gather.Member[] {
  return sql
    .exec<{ [K in keyof Gather.Member]: Gather.Member[K] }>(
      "SELECT " +
        MEMBER +
        " FROM BudgetGatherMember WHERE accountId = ? AND state = ? AND dueAt <= ? ORDER BY dueAt, seq LIMIT ?",
      accountId,
      state,
      now,
      limit,
    )
    .toArray();
}

/** When the next agent in one of `states` is due; undefined when there's none. */
function nextDue(
  sql: SqlStorage,
  accountId: number,
  states: readonly Gather.Member["state"][],
): number | undefined {
  const all = states.flatMap((state) =>
    sql
      .exec<{ dueAt: number }>(
        "SELECT dueAt FROM BudgetGatherMember WHERE accountId = ? AND state = ? ORDER BY dueAt LIMIT 1",
        accountId,
        state,
      )
      .toArray()
      .map((r) => r.dueAt),
  );
  return all.length === 0 ? undefined : Math.min(...all);
}

/** What one answered, or that it's to be asked again at `dueAt`. */
function answered(
  sql: SqlStorage,
  accountId: number,
  memberId: number,
  said: {
    readonly state: Gather.Member["state"];
    /** Null: it isn't there, or isn't under here. */
    readonly login: string | null;
    readonly after: number;
    readonly dueAt: number;
    /** Its tries so far, where it's waited for and not failing. */
    readonly attempt: number;
    /** What it's waited for, once that's long enough to say. */
    readonly why: string | null;
  },
): void {
  sql
    .exec(
      "UPDATE BudgetGatherMember SET state = ?, login = coalesce(?, login), after = ?, dueAt = ?, attempt = ?, failed = ? " +
        "WHERE accountId = ? AND memberId = ? RETURNING memberId",
      said.state,
      said.login,
      said.after,
      said.dueAt,
      said.attempt,
      said.why,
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
      "UPDATE BudgetGatherMember SET attempt = attempt + 1, failed = ?, dueAt = ? " +
        "WHERE accountId = ? AND memberId = ? RETURNING memberId",
      why,
      dueAt,
      accountId,
      memberId,
    )
    .toArray();
}

/** Ask one again from `dueAt`, with those it made: a budget still counts some as handed to it. */
function askAgain(
  sql: SqlStorage,
  accountId: number,
  memberId: number,
  dueAt: number,
): void {
  sql
    .exec(
      "UPDATE BudgetGatherMember SET state = 'ask', after = 0, attempt = 0, again = again + 1, dueAt = ? " +
        "WHERE accountId = ? AND memberId = ? RETURNING memberId",
      dueAt,
      accountId,
      memberId,
    )
    .toArray();
}

/** `by` still has some on its way to these: they're asked again once it hasn't (landed). One that's owed already stays so. */
function owe(
  sql: SqlStorage,
  accountId: number,
  by: number,
  ids: readonly number[],
): void {
  for (const id of ids)
    sql
      .exec(
        "UPDATE BudgetGatherMember SET owedBy = ? WHERE accountId = ? AND memberId = ? AND owedBy IS NULL RETURNING memberId",
        by,
        accountId,
        id,
      )
      .toArray();
}

/** What `by` had on its way has landed: whoever it was for is asked again, if it had answered. */
function landed(
  sql: SqlStorage,
  accountId: number,
  by: number,
  now: number,
): void {
  sql
    .exec(
      "UPDATE BudgetGatherMember SET owedBy = NULL, " +
        "after = CASE state WHEN 'took' THEN 0 ELSE after END, dueAt = CASE state WHEN 'took' THEN ?3 ELSE dueAt END, " +
        "state = CASE state WHEN 'took' THEN 'ask' ELSE state END " +
        "WHERE accountId = ?1 AND owedBy = ?2 RETURNING memberId",
      accountId,
      by,
      now,
    )
    .toArray();
}

/** It has been asked often enough: the number is set without `microUsd` it may still have. */
function without(
  sql: SqlStorage,
  accountId: number,
  { id, microUsd }: Gather.Out,
): void {
  sql
    .exec(
      "UPDATE BudgetGatherMember SET missing = ? WHERE accountId = ? AND memberId = ? RETURNING memberId",
      microUsd,
      accountId,
      id,
    )
    .toArray();
}

/** All the number is set without: a row read for each agent. */
function missing(sql: SqlStorage, accountId: number): Gather.Missing {
  return sql
    .exec<{ [K in keyof Gather.Missing]: Gather.Missing[K] }>(
      "SELECT total(missing) AS microUsd, count(missing) AS agents, " +
        "max(CASE WHEN missing IS NOT NULL THEN login END) AS login FROM BudgetGatherMember WHERE accountId = ?",
      accountId,
    )
    .one();
}

/** One that has heard, or isn't there any more. */
function drop(sql: SqlStorage, accountId: number, memberId: number): void {
  sql
    .exec(
      "DELETE FROM BudgetGatherMember WHERE accountId = ? AND memberId = ? RETURNING memberId",
      accountId,
      memberId,
    )
    .toArray();
}

/** How far it has got: a row read for each agent. Undefined unless budgets are being taken back to here. */
function view(sql: SqlStorage, accountId: number): Gather.View | undefined {
  const walk = select(sql, accountId);
  if (walk?.phase !== "take") return undefined;
  const { more, by, at } = walk;
  const counts = sql
    .exec<Record<"agents" | "waiting" | "kept", number>>(
      "SELECT count(*) AS agents, total(state = 'ask') AS waiting, total(state = 'kept') AS kept " +
        "FROM BudgetGatherMember WHERE accountId = ?",
      accountId,
    )
    .one();
  const silent = sql
    .exec<{ [K in keyof Gather.Silent]: Gather.Silent[K] }>(
      "SELECT memberId AS id, login, failed AS why FROM BudgetGatherMember " +
        "WHERE accountId = ? AND state = 'ask' AND failed IS NOT NULL ORDER BY seq LIMIT ?",
      accountId,
      Gather.SILENT_PAGE,
    )
    .toArray();
  return { more, by: by.login, at, ...counts, silent };
}

export {
  add,
  addMore,
  answered,
  askAgain,
  clearShort,
  drop,
  due,
  end,
  failed,
  isTaking,
  landed,
  missing,
  nextDue,
  owe,
  press,
  select,
  selectMember,
  setLate,
  setShort,
  short,
  tell,
  view,
  without,
};
