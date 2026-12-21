// The machine-time aspect's tables (migrations/machine-time/), and the only code that reads or
// writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentSize } from "@githost/lib/agent-size";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/machine-time/0001-machine-time.sql";
import migration0002 from "../../../migrations/machine-time/0002-reached.sql";
import migration0003 from "../../../migrations/machine-time/0003-own.sql";
import type * as MachineTime from "./machine-time.ts";

const migrations: readonly Migration[] = [
  {
    aspect: "machine-time",
    version: 1,
    name: "machine-time",
    sql: migration0001,
  },
  { aspect: "machine-time", version: 2, name: "reached", sql: migration0002 },
  { aspect: "machine-time", version: 3, name: "own", sql: migration0003 },
];

type RunningMachine = MachineTime.Machine & {
  readonly runnerId: string;
  readonly chargedTo: number;
};

/** Whose limit: whoever runs the githost's, or the account's own. */
type Whose = "site" | "own";

const LIMITS = { site: "machine_limit", own: "machine_own_limit" } as const;

function selectLimit(sql: SqlStorage, whose: Whose): number | null {
  return (
    sql
      .exec<{ micros: number }>(
        "SELECT micros FROM " + LIMITS[whose] + " WHERE k = 1",
      )
      .toArray()[0]?.micros ?? null
  );
}

function putLimit(sql: SqlStorage, whose: Whose, micros: number | null): void {
  if (micros === null) sql.exec("DELETE FROM " + LIMITS[whose]);
  else
    sql.exec(
      "INSERT INTO " +
        LIMITS[whose] +
        " (k, micros) VALUES (1, ?) " +
        "ON CONFLICT (k) DO UPDATE SET micros = excluded.micros",
      micros,
    );
}

/** What was charged in `period`, everyone's together. */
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
  machine: MachineTime.Machine,
  micros: number,
): void {
  sql.exec(
    "INSERT INTO machine_months (period, micros) VALUES (?, ?) " +
      "ON CONFLICT (period) DO UPDATE SET micros = micros + excluded.micros",
    period,
    micros,
  );
  if ("agentId" in machine)
    sql.exec(
      "INSERT INTO machine_spend (period, agent_id, micros) VALUES (?, ?, ?) " +
        "ON CONFLICT (period, agent_id) DO UPDATE SET micros = micros + excluded.micros",
      period,
      machine.agentId,
      micros,
    );
  else
    sql.exec(
      "INSERT INTO machine_codespaces (period, name, micros) VALUES (?, ?, ?) " +
        "ON CONFLICT (period, name) DO UPDATE SET micros = micros + excluded.micros",
      period,
      machine.codespace,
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

/** The `limit` agents, and the `limit` codespaces, charged the most in `period`. */
function selectMost(
  sql: SqlStorage,
  period: string,
  limit: number,
): MachineTime.Used[] {
  return [
    ...sql.exec<{ agentId: number; micros: number }>(
      "SELECT agent_id AS agentId, micros FROM machine_spend WHERE period = ? " +
        "ORDER BY micros DESC LIMIT ?",
      period,
      limit,
    ),
    ...sql.exec<{ codespace: string; micros: number }>(
      "SELECT name AS codespace, micros FROM machine_codespaces WHERE period = ? " +
        "ORDER BY micros DESC LIMIT ?",
      period,
      limit,
    ),
  ];
}

/** What each of these was charged in `period`, where it was. */
function selectUsed(
  sql: SqlStorage,
  period: string,
  machines: readonly MachineTime.Machine[],
): MachineTime.Used[] {
  const agents = machines.flatMap((m) => ("agentId" in m ? [m.agentId] : []));
  const names = machines.flatMap((m) =>
    "codespace" in m ? [m.codespace] : [],
  );
  return [
    ...sql.exec<{ agentId: number; micros: number }>(
      "SELECT agent_id AS agentId, micros FROM machine_spend " +
        "WHERE period = ? AND agent_id IN (SELECT value FROM json_each(?))",
      period,
      JSON.stringify(agents),
    ),
    ...sql.exec<{ codespace: string; micros: number }>(
      "SELECT name AS codespace, micros FROM machine_codespaces " +
        "WHERE period = ? AND name IN (SELECT value FROM json_each(?))",
      period,
      JSON.stringify(names),
    ),
  ];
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
  readonly codespace: string | null;
  readonly size: string;
  readonly chargedTo: number;
};

const COLUMNS =
  "runner_id AS runnerId, agent_id AS agentId, codespace, size, charged_to AS chargedTo";

function machineOf({
  runnerId,
  agentId,
  codespace,
  size,
  chargedTo,
}: MachineRow): RunningMachine[] {
  if (!isAgentSize(size)) return [];
  const user = codespace === null ? { agentId } : { codespace };
  return [{ runnerId, ...user, size, chargedTo }];
}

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
    "INSERT INTO machines (runner_id, agent_id, codespace, size, charged_to) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (runner_id) DO UPDATE SET agent_id = excluded.agent_id, " +
      "codespace = excluded.codespace, size = excluded.size, charged_to = excluded.charged_to",
    m.runnerId,
    "agentId" in m ? m.agentId : 0,
    "codespace" in m ? m.codespace : null,
    m.size,
    m.chargedTo,
  );
}

function deleteMachine(sql: SqlStorage, runnerId: string): void {
  sql.exec("DELETE FROM machines WHERE runner_id = ?", runnerId);
}

export type { RunningMachine as Running, Whose };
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
  selectMost,
  selectReachedAt,
  selectSpent,
  selectUsed,
  selectWaits,
  setReachedAt,
};
