// The machine-time aspect's tables (migrations/machine-time/), and the only code that reads or
// writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentSize, type AgentSize } from "@githost/lib/agent-size";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/machine-time/0001-machine-time.sql";
import migration0002 from "../../../migrations/machine-time/0002-reached.sql";

const migrations: readonly Migration[] = [
  {
    aspect: "machine-time",
    version: 1,
    name: "machine-time",
    sql: migration0001,
  },
  { aspect: "machine-time", version: 2, name: "reached", sql: migration0002 },
];

interface RunningMachine {
  readonly runnerId: string;
  readonly agentId: number;
  readonly size: AgentSize;
  readonly chargedTo: number;
}

function selectLimit(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ micros: number }>("SELECT micros FROM machine_limit WHERE k = 1")
      .toArray()[0]?.micros ?? null
  );
}

function putLimit(sql: SqlStorage, micros: number | null): void {
  if (micros === null) sql.exec("DELETE FROM machine_limit");
  else
    sql.exec(
      "INSERT INTO machine_limit (k, micros) VALUES (1, ?) " +
        "ON CONFLICT (k) DO UPDATE SET micros = excluded.micros",
      micros,
    );
}

/** What was charged in `period`, every agent's together. */
function selectSpent(sql: SqlStorage, period: string): number {
  return (
    sql
      .exec<{ micros: number }>(
        "SELECT micros FROM machine_months WHERE period = ?",
        period,
      )
      .toArray()[0]?.micros ?? 0
  );
}

function addSpent(
  sql: SqlStorage,
  period: string,
  agentId: number,
  micros: number,
): void {
  sql.exec(
    "INSERT INTO machine_months (period, micros) VALUES (?, ?) " +
      "ON CONFLICT (period) DO UPDATE SET micros = micros + excluded.micros",
    period,
    micros,
  );
  sql.exec(
    "INSERT INTO machine_spend (period, agent_id, micros) VALUES (?, ?, ?) " +
      "ON CONFLICT (period, agent_id) DO UPDATE SET micros = micros + excluded.micros",
    period,
    agentId,
    micros,
  );
}

/** When `period`'s limit was first seen reached; null while it isn't. */
function selectReachedAt(sql: SqlStorage, period: string): number | null {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT reached_at AS at FROM machine_months WHERE period = ?",
        period,
      )
      .toArray()[0]?.at ?? null
  );
}

function setReachedAt(
  sql: SqlStorage,
  period: string,
  at: number | null,
): void {
  sql.exec(
    "INSERT INTO machine_months (period, micros, reached_at) VALUES (?, 0, ?) " +
      "ON CONFLICT (period) DO UPDATE SET reached_at = excluded.reached_at",
    period,
    at,
  );
}

/** The month's highest level told of is `level` now; whether it was lower. */
function raiseNoticed(
  sql: SqlStorage,
  period: string,
  level: 80 | 100,
): boolean {
  return (
    sql
      .exec(
        "INSERT INTO machine_months (period, micros, noticed) VALUES (?1, 0, ?2) " +
          "ON CONFLICT (period) DO UPDATE SET noticed = ?2 WHERE noticed < ?2 RETURNING period",
        period,
        level,
      )
      .toArray().length > 0
  );
}

/** What `period`'s limit is changed, so its people hear of the new one: at 80% of it, and at it. */
function clearNoticed(sql: SqlStorage, period: string): void {
  sql.exec(
    "UPDATE machine_months SET noticed = 0 WHERE period = ? AND noticed > 0",
    period,
  );
}

/** What each agent was charged in `period`. */
function selectSpend(
  sql: SqlStorage,
  period: string,
): { readonly id: number; readonly micros: number }[] {
  return sql
    .exec<{ id: number; micros: number }>(
      "SELECT agent_id AS id, micros FROM machine_spend WHERE period = ?",
      period,
    )
    .toArray();
}

/** A runner whose agent waits on the limit, and how many times it was refused. */
type Wait = { readonly runnerId: string; readonly refused: number };

/** `runnerId`'s agent was refused, and waits. */
function putWait(sql: SqlStorage, runnerId: string): void {
  sql.exec(
    "INSERT INTO machine_waits (runner_id, refused) VALUES (?, 1) " +
      "ON CONFLICT (runner_id) DO UPDATE SET refused = refused + 1",
    runnerId,
  );
}

/** Up to `limit` of the runners that wait. */
function selectWaits(sql: SqlStorage, limit: number): Wait[] {
  return sql
    .exec<Wait>(
      "SELECT runner_id AS runnerId, refused FROM machine_waits ORDER BY runner_id LIMIT ?",
      limit,
    )
    .toArray();
}

/** These heard, and wait no more; but one refused again since it was read does. */
function deleteWaits(sql: SqlStorage, heard: readonly Wait[]): void {
  sql.exec(
    "DELETE FROM machine_waits WHERE (runner_id, refused) IN " +
      "(SELECT value ->> 'runnerId', value ->> 'refused' FROM json_each(?))",
    JSON.stringify(heard),
  );
}

type MachineRow = {
  readonly runnerId: string;
  readonly agentId: number;
  readonly size: string;
  readonly chargedTo: number;
};

const COLUMNS =
  "runner_id AS runnerId, agent_id AS agentId, size, charged_to AS chargedTo";

const machineOf = (r: MachineRow): RunningMachine[] =>
  isAgentSize(r.size) ? [{ ...r, size: r.size }] : [];

/** The machines of `runners`, those that hold a place now. */
function selectMachines(
  sql: SqlStorage,
  runners: readonly string[],
): RunningMachine[] {
  return sql
    .exec<MachineRow>(
      "SELECT " +
        COLUMNS +
        " FROM machines WHERE runner_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(runners),
    )
    .toArray()
    .flatMap(machineOf);
}

function selectMachine(
  sql: SqlStorage,
  runnerId: string,
): RunningMachine | undefined {
  return sql
    .exec<MachineRow>(
      "SELECT " + COLUMNS + " FROM machines WHERE runner_id = ?",
      runnerId,
    )
    .toArray()
    .flatMap(machineOf)[0];
}

function putMachine(sql: SqlStorage, m: RunningMachine): void {
  sql.exec(
    "INSERT INTO machines (runner_id, agent_id, size, charged_to) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (runner_id) DO UPDATE SET agent_id = excluded.agent_id, size = excluded.size, " +
      "charged_to = excluded.charged_to",
    m.runnerId,
    m.agentId,
    m.size,
    m.chargedTo,
  );
}

function deleteMachine(sql: SqlStorage, runnerId: string): void {
  sql.exec("DELETE FROM machines WHERE runner_id = ?", runnerId);
}

export type { RunningMachine as Running };
export {
  addSpent,
  clearNoticed,
  deleteMachine,
  deleteWaits,
  migrations,
  putLimit,
  putMachine,
  putWait,
  raiseNoticed,
  selectLimit,
  selectMachine,
  selectMachines,
  selectReachedAt,
  selectSpend,
  selectSpent,
  selectWaits,
  setReachedAt,
};
