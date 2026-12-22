// The agent-time aspect's tables (migrations/agent-time/), and the only code that reads or writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type * as AgentTime from "./agent-time.ts";
import migration0001 from "../../../migrations/agent-time/0001-tables.sql";

const migrations: readonly Migration[] = [
  { aspect: "agent-time", version: 1, name: "tables", sql: migration0001 },
];

/** An amount of each kind, as a row holds it. */
type Amount = { readonly [K in keyof AgentTime.Amount]: number };

const NONE: Amount = { machineMs: 0, ciSeconds: 0 };

/** Agent `agentId`'s own total out of `budgetId`, which is the one it was last counted to from now. */
function addOwn(
  sql: SqlStorage,
  agentId: number,
  budgetId: number,
  { machineMs, ciSeconds }: Amount,
  now: number,
): void {
  sql.exec(
    "INSERT INTO agent_time (agent_id, budget_id, machine_ms, ci_seconds, at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (agent_id, budget_id) DO UPDATE SET machine_ms = machine_ms + excluded.machine_ms, " +
      "ci_seconds = ci_seconds + excluded.ci_seconds, at = excluded.at",
    agentId,
    budgetId,
    machineMs,
    ciSeconds,
    now,
  );
}

/** Agent `agentId` used `amount`, spending from `budgetId`: both totals. */
function add(
  sql: SqlStorage,
  agentId: number,
  budgetId: number,
  amount: Amount,
  now: number,
): void {
  addOwn(sql, agentId, budgetId, amount, now);
  sql.exec(
    "INSERT INTO agent_time_budgets (budget_id, machine_ms, ci_seconds) VALUES (?, ?, ?) " +
      "ON CONFLICT (budget_id) DO UPDATE SET machine_ms = machine_ms + excluded.machine_ms, " +
      "ci_seconds = ci_seconds + excluded.ci_seconds",
    budgetId,
    amount.machineMs,
    amount.ciSeconds,
  );
}

/** What everyone spending from `budgetId` used. */
function selectBudget(sql: SqlStorage, budgetId: number): Amount {
  return (
    sql
      .exec<Amount>(
        "SELECT machine_ms AS machineMs, ci_seconds AS ciSeconds FROM agent_time_budgets WHERE budget_id = ?",
        budgetId,
      )
      .toArray()[0] ?? NONE
  );
}

/** What agent `agentId` itself used, spending from `budgetId`. */
function selectOwn(sql: SqlStorage, agentId: number, budgetId: number): Amount {
  return (
    sql
      .exec<Amount>(
        "SELECT machine_ms AS machineMs, ci_seconds AS ciSeconds FROM agent_time " +
          "WHERE agent_id = ? AND budget_id = ?",
        agentId,
        budgetId,
      )
      .toArray()[0] ?? NONE
  );
}

/** The budget agent `agentId` was last counted to; undefined: none yet. A row for each it has had, a few. */
function selectLastBudget(
  sql: SqlStorage,
  agentId: number,
): number | undefined {
  return sql
    .exec<{ budgetId: number }>(
      "SELECT budget_id AS budgetId FROM agent_time WHERE agent_id = ? ORDER BY at DESC LIMIT 1",
      agentId,
    )
    .toArray()[0]?.budgetId;
}

/** When counting began, where there were agents already. */
function selectSince(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ at: number }>("SELECT at FROM agent_time_since WHERE k = 1")
      .toArray()[0]?.at ?? null
  );
}

export type { Amount };
export {
  NONE,
  add,
  addOwn,
  migrations,
  selectBudget,
  selectLastBudget,
  selectOwn,
  selectSince,
};
