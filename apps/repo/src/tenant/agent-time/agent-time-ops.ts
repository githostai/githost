// What an owner's agents used besides model calls, run inside their owner's Tenant (githost#456).
//
// Each charge is added as it arrives, to the budget its agent spends from then: the nearest at or above
// it, as its spend is counted. So a page reads one total, however long the agent has worked or however
// many are below it. It isn't in the budget's ledger, which is money.
//
// A machine is charged each hour and as it ends (machine-time), so another agent's running stretch joins
// within the hour. The agent's own is added as it's asked for.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CreatorPath from "@githost/lib/creator-path";
import * as ListingSql from "../listing/listing-sql.ts";
import * as MachineTimeSql from "../machine-time/machine-time-sql.ts";
import type * as MachineTime from "../machine-time/machine-time.ts";
import * as UsageOps from "../usage/usage-ops.ts";
import * as AgentTimeSql from "./agent-time-sql.ts";
import type * as AgentTime from "./agent-time.ts";

/**
 * Whose budget agent `agentId` spends from, by its place among the owner's agents: the nearest with a
 * budget, itself first, or else the first in its line. One that has retired: the one it was last
 * counted to. undefined: no agent of this owner's.
 */
function budgetOf(sql: SqlStorage, agentId: number): number | undefined {
  const place = ListingSql.selectBudgetsAbove(sql, agentId);
  return place === undefined
    ? AgentTimeSql.selectLastBudget(sql, agentId)
    : budgetAt(place);
}

function budgetAt(place: ListingSql.BudgetsAbove): number | undefined {
  // The owner is the path's first.
  const line = CreatorPath.idsOf(place.path).slice(1);
  return line.findLast((id) => place.budgeted.includes(id)) ?? line[0];
}

function add(
  sql: SqlStorage,
  agentId: number,
  amount: AgentTimeSql.Amount,
  now: number,
): void {
  const budgetId = budgetOf(sql, agentId);
  if (budgetId !== undefined)
    AgentTimeSql.add(sql, agentId, budgetId, amount, now);
}

/** A stretch an agent's machine was up, in the transaction that charges it, so once. */
function addMachine(
  sql: SqlStorage,
  stretch: MachineTime.Stretch,
  now: number,
): void {
  const machineMs = stretch.to - stretch.from;
  if ("agentId" in stretch && machineMs > 0)
    add(sql, stretch.agentId, { machineMs, ciSeconds: 0 }, now);
}

/** The CI of a run attempt agent `agentId` set going, once by its key. */
function addCi(
  sql: SqlStorage,
  agentId: number,
  { chargeKey, seconds }: AgentTime.CiBody,
  now: number,
): void {
  // Its payer's charge is often kept here too, under the key as it came.
  if (UsageOps.isFirst(sql, "agent:" + chargeKey, seconds, now))
    add(sql, agentId, { machineMs: 0, ciSeconds: seconds }, now);
}

/**
 * Agent `agentId` is leaving the owner's agents: what's still to come of its machine and its runs goes
 * to the budget it has now. In the transaction that takes its place away, before it does.
 */
function leaving(sql: SqlStorage, agentId: number, now: number): void {
  const place = ListingSql.selectBudgetsAbove(sql, agentId);
  const budgetId = place === undefined ? undefined : budgetAt(place);
  if (budgetId !== undefined)
    AgentTimeSql.addOwn(sql, agentId, budgetId, AgentTimeSql.NONE, now);
}

/** What agent `agentId`'s budget used, or what it did itself out of another's, its machine now included. */
function read(
  sql: SqlStorage,
  agentId: number,
  over: AgentTime.Over,
  now: number,
): AgentTime.Val {
  const running = MachineTimeSql.selectAgentChargedTo(sql, agentId).reduce(
    (ms, to) => ms + Math.max(0, now - to),
    0,
  );
  const upToNow = ({
    machineMs,
    ciSeconds,
  }: AgentTime.Amount): AgentTime.Amount => ({
    machineMs: machineMs + running,
    ciSeconds,
  });
  const budgetId = over === "budget" ? agentId : budgetOf(sql, agentId);
  const own = upToNow(
    budgetId === undefined
      ? AgentTimeSql.NONE
      : AgentTimeSql.selectOwn(sql, agentId, budgetId),
  );
  return {
    ...(over === "budget"
      ? upToNow(AgentTimeSql.selectBudget(sql, agentId))
      : own),
    own,
    countedSince: AgentTimeSql.selectSince(sql),
  };
}

export { addCi, addMachine, leaving, read };
