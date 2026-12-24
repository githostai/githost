// The machine-time aspect's tables (migrations/machine-time/), and the only code that reads or
// writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentSize } from "@githost/lib/agent-size";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/machine-time/0001-machine-time.sql";
import migration0002 from "../../../migrations/machine-time/0002-reached.sql";
import migration0003 from "../../../migrations/machine-time/0003-own.sql";
import migration0004 from "../../../migrations/machine-time/0004-running.sql";
import migration0005 from "../../../migrations/machine-time/0005-agent.sql";
import migration0006 from "../../../migrations/machine-time/0006-workflows.sql";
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
  { aspect: "machine-time", version: 4, name: "running", sql: migration0004 },
  { aspect: "machine-time", version: 5, name: "agent", sql: migration0005 },
  { aspect: "machine-time", version: 6, name: "workflows", sql: migration0006 },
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

function addMonth(sql: SqlStorage, period: string, micros: number): void {
  sql.exec(
    "INSERT INTO machine_months (period, micros) VALUES (?, ?) " +
      "ON CONFLICT (period) DO UPDATE SET micros = micros + excluded.micros",
    period,
    micros,
  );
}

function addSpent(
  sql: SqlStorage,
  period: string,
  machine: MachineTime.Machine,
  micros: number,
): void {
  addMonth(sql, period, micros);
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

/** A workflow's job, in the month and in what its workflow used of it. */
function addJob(
  sql: SqlStorage,
  period: string,
  job: MachineTime.Job,
  micros: number,
): void {
  addMonth(sql, period, micros);
  sql.exec(
    "INSERT INTO machine_workflows (period, repo_id, path, name, jobs, ms, micros) VALUES (?, ?, ?, ?, 1, ?, ?) " +
      "ON CONFLICT (period, repo_id, path) DO UPDATE SET name = excluded.name, jobs = jobs + 1, " +
      "ms = ms + excluded.ms, micros = micros + excluded.micros",
    period,
    job.repoId,
    job.path,
    job.name,
    job.ms,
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

/**
 * What `period`'s limit is changed, so its people hear of the new one: at 80% of it, and at it. Whether
 * they'd been told of the old one.
 */
function clearNoticed(sql: SqlStorage, period: string): boolean {
  return (
    sql
      .exec(
        "UPDATE machine_months SET noticed = 0 WHERE period = ? AND noticed > 0 RETURNING period",
        period,
      )
      .toArray().length > 0
  );
}

type WorkflowRow = {
  readonly repoId: number;
  readonly path: string;
  readonly name: string;
  readonly jobs: number;
  readonly ms: number;
  readonly micros: number;
};

/** As the contract's, but a workflow's repository by its id alone. */
type Used = (MachineTime.User | Omit<WorkflowRow, "micros">) & {
  readonly micros: number;
};

/** The `limit` agents, the `limit` codespaces and the `limit` workflows charged the most in `period`. */
function selectMost(sql: SqlStorage, period: string, limit: number): Used[] {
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
    ...sql.exec<WorkflowRow>(
      "SELECT repo_id AS repoId, path, name, jobs, ms, micros FROM machine_workflows WHERE period = ? " +
        "ORDER BY micros DESC LIMIT ?",
      period,
      limit,
    ),
  ];
}

/** What the workflow `path` of repository `repoId` was charged in `period`; null when nothing was. */
function selectWorkflow(
  sql: SqlStorage,
  period: string,
  repoId: number,
  path: string,
): MachineTime.WorkflowUse | null {
  return (
    sql
      .exec<{ jobs: number; ms: number; micros: number }>(
        "SELECT jobs, ms, micros FROM machine_workflows WHERE period = ? AND repo_id = ? AND path = ?",
        period,
        repoId,
        path,
      )
      .toArray()[0] ?? null
  );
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

/** Up to when each machine of agent `agentId`'s that runs now is charged: one, or none. */
function selectAgentChargedTo(sql: SqlStorage, agentId: number): number[] {
  return sql
    .exec<{ chargedTo: number }>(
      "SELECT charged_to AS chargedTo FROM machines WHERE agent_id = ? AND agent_id > 0",
      agentId,
    )
    .toArray()
    .map((m) => m.chargedTo);
}

/** The machines running now, by size: how many, and the sum of the times each is charged up to. */
type Running = {
  readonly size: string;
  readonly machines: number;
  readonly chargedSum: number;
};

/**
 * What runs now, a row a size, each time taken no earlier than `start` (the month's): a row last
 * written before the month began has every machine charged up to before it, so each counts from
 * `start`.
 */
function selectRunning(sql: SqlStorage, start: number): Running[] {
  return sql
    .exec<Running>(
      "SELECT size, machines, " +
        "CASE WHEN since < ? THEN machines * ? ELSE charged_sum END AS chargedSum " +
        "FROM machine_running",
      start,
      start,
    )
    .toArray();
}

/** The totals as of the month that begins at `start`, before one changes (`selectRunning`). */
function rollRunning(sql: SqlStorage, start: number): void {
  sql.exec(
    "UPDATE machine_running SET charged_sum = machines * ?, since = ? WHERE since < ?",
    start,
    start,
    start,
  );
}

/** Take `runnerId`'s machine out of `machines` and the totals, as of the month that begins at `start`. */
function takeMachine(sql: SqlStorage, runnerId: string, start: number): void {
  const gone = sql
    .exec<{ size: string; chargedTo: number }>(
      "DELETE FROM machines WHERE runner_id = ? RETURNING size, charged_to AS chargedTo",
      runnerId,
    )
    .toArray()[0];
  if (gone === undefined) return;
  rollRunning(sql, start);
  sql.exec(
    "UPDATE machine_running SET machines = machines - 1, charged_sum = charged_sum - ? WHERE size = ?",
    Math.max(gone.chargedTo, start),
    gone.size,
  );
}

/**
 * The machine, and the totals with it, in one place: these two are the only writes to `machines`, so
 * `machine_running` always adds up to it. `start` is the month's.
 */
function putMachine(sql: SqlStorage, m: RunningMachine, start: number): void {
  takeMachine(sql, m.runnerId, start);
  rollRunning(sql, start);
  sql.exec(
    "INSERT INTO machines (runner_id, agent_id, codespace, size, charged_to) VALUES (?, ?, ?, ?, ?)",
    m.runnerId,
    "agentId" in m ? m.agentId : 0,
    "codespace" in m ? m.codespace : null,
    m.size,
    m.chargedTo,
  );
  sql.exec(
    "INSERT INTO machine_running (size, machines, charged_sum, since) VALUES (?, 1, ?, ?) " +
      "ON CONFLICT (size) DO UPDATE SET machines = machines + 1, " +
      "charged_sum = charged_sum + excluded.charged_sum",
    m.size,
    Math.max(m.chargedTo, start),
    start,
  );
}

function deleteMachine(sql: SqlStorage, runnerId: string, start: number): void {
  takeMachine(sql, runnerId, start);
}

export type { Running, RunningMachine, Whose };
export {
  addJob,
  addSpent,
  clearNoticed,
  deleteMachine,
  deleteWaits,
  migrations,
  putLimit,
  putMachine,
  putWait,
  raiseNoticed,
  selectAgentChargedTo,
  selectLimit,
  selectMachine,
  selectMost,
  selectReachedAt,
  selectRunning,
  selectSpent,
  selectWaits,
  selectWorkflow,
  setReachedAt,
};
