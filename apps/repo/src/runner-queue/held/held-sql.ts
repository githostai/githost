// The held aspect's DO SQL (migrations/runner-queue/held/): what holds this runner's starts on its person,
// and each queued start told so to its agent's Account (program#474). Every statement reads by a key or an
// index, and touches at most the runner's open jobs (MAX_OPEN_JOBS).
import type { SqlStorage } from "@cloudflare/workers-types";
import { type CannotStart, cannotStartOf } from "@githost/lib/cannot-start";
import {
  type CodespaceShut,
  isCodespaceShut,
} from "@githost/lib/codespace-shut";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/runner-queue/held/0001-tables.sql";
import migration0002 from "../../../migrations/runner-queue/held/0002-stopped.sql";
import migration0003 from "../../../migrations/runner-queue/held/0003-cannot-start.sql";
import migration0004 from "../../../migrations/runner-queue/held/0004-full.sql";
import migration0005 from "../../../migrations/runner-queue/held/0005-limit.sql";
import migration0006 from "../../../migrations/runner-queue/held/0006-setup.sql";
import migration0007 from "../../../migrations/runner-queue/held/0007-shut.sql";

const heldMigrations: readonly Migration[] = [
  { aspect: "held", version: 1, name: "tables", sql: migration0001 },
  { aspect: "held", version: 2, name: "stopped", sql: migration0002 },
  { aspect: "held", version: 3, name: "cannot-start", sql: migration0003 },
  { aspect: "held", version: 4, name: "full", sql: migration0004 },
  { aspect: "held", version: 5, name: "limit", sql: migration0005 },
  { aspect: "held", version: 6, name: "setup", sql: migration0006 },
  { aspect: "held", version: 7, name: "shut", sql: migration0007 },
];

/**
 * What holds the runner's starts: a codespace that's shut to its person, and why, its two reasons, or that it's still being set up, a limit for the month that keeps it asleep, a computer that's offline or where no agent can start
 * now, or either one full, which holds those that need room alone.
 */
type HeldRunnerReason =
  | "runner"
  | "sign-in"
  | "limit"
  | "setup"
  | "offline"
  | "full"
  | CodespaceShut
  | CannotStart;

/** What holds one start: what holds them all, or that its person stopped their codespace on it. */
type HeldReason = HeldRunnerReason | "stopped";

const isRunnerReason = (v: unknown): v is HeldRunnerReason =>
  v === "runner" ||
  v === "sign-in" ||
  v === "limit" ||
  v === "setup" ||
  v === "offline" ||
  v === "full" ||
  isCodespaceShut(v) ||
  cannotStartOf(v) !== null;

const isReason = (v: unknown): v is HeldReason =>
  isRunnerReason(v) || v === "stopped";

/** A start to tell its agent's Account of: `reason` null says it's no longer held. */
interface HeldUntold {
  readonly job: string;
  readonly agentId: number;
  readonly at: number;
  readonly reason: HeldReason | null;
}

/** What holds the runner's starts, as last noted (1 R). */
function selectState(sql: SqlStorage): HeldRunnerReason | null {
  const reason = sql
    .exec<{ reason: string | null }>(
      "SELECT reason FROM held_state WHERE k = 1",
    )
    .toArray()[0]?.reason;
  return isRunnerReason(reason) ? reason : null;
}

/** It holds them for `reason` now, or nothing does (1 W). */
function setState(sql: SqlStorage, reason: HeldRunnerReason | null): void {
  sql.exec("UPDATE held_state SET reason = ? WHERE k = 1", reason);
}

/** Whether a limit for the month keeps the codespace asleep, as last answered; null: not asked since it slept (1 R). */
function selectLimited(sql: SqlStorage): boolean | null {
  const limited =
    sql
      .exec<{ limited: number | null }>(
        "SELECT limited FROM held_state WHERE k = 1",
      )
      .toArray()[0]?.limited ?? null;
  return limited === null ? null : limited === 1;
}

function setLimited(sql: SqlStorage, limited: boolean | null): void {
  sql.exec(
    "UPDATE held_state SET limited = ? WHERE k = 1",
    limited === null ? null : Number(limited),
  );
}

/** Whether any start is held now (a row at most, past those only waiting to have their end told). */
function anyHeld(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM held WHERE reason IS NOT NULL LIMIT 1").toArray()
      .length > 0
  );
}

/** Whether any start's agent is still to be told how it stands, through held_untold (a row at most). */
function anyUntold(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM held INDEXED BY held_untold WHERE reason IS NOT told LIMIT 1",
      )
      .toArray().length > 0
  );
}

/**
 * These queued starts are held for `reason`: each one new from `now`, each one already held keeping when
 * it began. Only a new start or a changed reason writes a row; the rows written.
 */
function hold(
  sql: SqlStorage,
  starts: readonly { readonly id: string; readonly agentId: number }[],
  reason: HeldReason,
  now: number,
): number {
  let written = 0;
  for (const s of starts)
    written += sql.exec(
      "INSERT INTO held (job, agent_id, at, reason, told) VALUES (?, ?, ?, ?, NULL) " +
        "ON CONFLICT (job) DO UPDATE SET reason = excluded.reason WHERE reason IS NOT excluded.reason",
      s.id,
      s.agentId,
      now,
      reason,
    ).rowsWritten;
  return written;
}

/** The jobs held or told, by id (one read of the table, which holds at most the runner's open jobs). */
function selectJobs(sql: SqlStorage): readonly string[] {
  return sql
    .exec<{ job: string }>("SELECT job FROM held")
    .toArray()
    .map((r) => r.job);
}

/**
 * These are held no longer: each told before has its clear to tell, and each never told goes at once.
 * One not held writes nothing; the rows written.
 */
function release(sql: SqlStorage, jobs: readonly string[]): number {
  let written = 0;
  for (const job of jobs) {
    written += sql.exec(
      "DELETE FROM held WHERE job = ? AND told IS NULL",
      job,
    ).rowsWritten;
    written += sql.exec(
      "UPDATE held SET reason = NULL WHERE job = ? AND reason IS NOT NULL",
      job,
    ).rowsWritten;
  }
  return written;
}

/** Up to `limit` starts whose agent hasn't been told how they stand now, through held_untold. */
function selectUntold(sql: SqlStorage, limit: number): HeldUntold[] {
  return sql
    .exec<{ job: string; agentId: number; at: number; reason: string | null }>(
      "SELECT job, agent_id AS agentId, at, reason FROM held INDEXED BY held_untold " +
        "WHERE reason IS NOT told ORDER BY job LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({
      job: r.job,
      agentId: r.agentId,
      at: r.at,
      reason: isReason(r.reason) ? r.reason : null,
    }));
}

/**
 * These were told as they stood when read: each marked told, unless it changed meanwhile, and each clear
 * told goes (2 W each).
 */
function told(sql: SqlStorage, sent: readonly HeldUntold[]): void {
  for (const s of sent) {
    sql.exec(
      "UPDATE held SET told = reason WHERE job = ? AND reason IS ?",
      s.job,
      s.reason,
    );
    sql.exec(
      "DELETE FROM held WHERE job = ? AND reason IS NULL AND told IS NULL",
      s.job,
    );
  }
}

export type {
  HeldReason as Reason,
  HeldRunnerReason as RunnerReason,
  HeldUntold as Untold,
};
export {
  anyHeld,
  anyUntold,
  heldMigrations as migrations,
  hold,
  release,
  selectJobs,
  selectLimited,
  selectState,
  selectUntold,
  setLimited,
  setState,
  told,
};
