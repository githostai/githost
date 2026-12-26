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
};

/** The one going on from this agent, if one is. */
function select(sql: SqlStorage, accountId: number): Gather.Walk | undefined {
  const row = sql
    .exec<WalkRow>(
      "SELECT rev, phase, more, byId, byLogin, admin, at, cause, toldLeft, toldAt FROM BudgetGather WHERE accountId = ?",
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
        "admin = excluded.admin, at = excluded.at, cause = excluded.cause, toldLeft = NULL, toldAt = NULL RETURNING rev",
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

/** It's over, everybody told. */
function end(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM BudgetGather WHERE accountId = ? RETURNING rev",
      accountId,
    )
    .toArray();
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
    readonly login: string;
    readonly after: number;
    readonly dueAt: number;
    /** Its tries so far, where it's waited for and not failing. */
    readonly attempt: number;
  },
): void {
  sql
    .exec(
      "UPDATE BudgetGatherMember SET state = ?, login = ?, after = ?, dueAt = ?, attempt = ?, failed = NULL " +
        "WHERE accountId = ? AND memberId = ? RETURNING memberId",
      said.state,
      said.login,
      said.after,
      said.dueAt,
      said.attempt,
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

/** Ask one again from `dueAt`, with those it made: the budget here still counts some as handed to it. */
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
  drop,
  due,
  end,
  failed,
  isTaking,
  nextDue,
  press,
  select,
  selectMember,
  tell,
  view,
};
