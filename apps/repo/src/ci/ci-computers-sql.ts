// The computers offered to this repository for workflow jobs (migrations/ci 0036; githost#463). The
// list is the CI pump's routing read, with no call out; the computer's own queue keeps its own list of
// repositories and decides.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Plan from "@githost/engine/plan";
import type * as Ci from "./ci.ts";

/** The most computers one repository has offered to it: what a page lists and a pump matches over. */
const MAX_COMPUTERS = 20;

type ComputerRow = Omit<Ci.Computer, "forks"> & { readonly forks: number };

const COLUMNS =
  "runner_id AS runnerId, owner_id AS ownerId, name, os, arch, forks, offered_by AS offeredBy, offered_at AS offeredAt";

const fromRow = (r: ComputerRow): Ci.Computer => ({
  ...r,
  forks: r.forks !== 0,
});

/** Every computer offered here, the longest offered first. */
function selectComputers(sql: SqlStorage): Ci.Computer[] {
  return sql
    .exec<ComputerRow>(
      "SELECT " +
        COLUMNS +
        " FROM ci_computers ORDER BY offered_at, runner_id LIMIT ?",
      MAX_COMPUTERS,
    )
    .toArray()
    .map(fromRow);
}

function selectComputer(
  sql: SqlStorage,
  runnerId: string,
): Ci.Computer | undefined {
  const row = sql
    .exec<ComputerRow>(
      "SELECT " + COLUMNS + " FROM ci_computers WHERE runner_id = ?",
      runnerId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

function countComputers(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_computers").one()
    .n;
}

/** Offer a computer, or change its offer; what it was before, if it was offered. */
function putComputer(sql: SqlStorage, c: Ci.Computer): Ci.Computer | undefined {
  const before = selectComputer(sql, c.runnerId);
  sql.exec(
    "INSERT INTO ci_computers (runner_id, owner_id, name, os, arch, forks, offered_by, offered_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (runner_id) DO UPDATE SET owner_id = excluded.owner_id, " +
      "name = excluded.name, os = excluded.os, arch = excluded.arch, forks = excluded.forks, " +
      "offered_by = excluded.offered_by, offered_at = excluded.offered_at",
    c.runnerId,
    c.ownerId,
    c.name,
    c.os,
    c.arch,
    c.forks ? 1 : 0,
    c.offeredBy,
    c.offeredAt,
  );
  return before;
}

/** Take a computer off; what it was, if it was offered. */
function deleteComputer(
  sql: SqlStorage,
  runnerId: string,
): Ci.Computer | undefined {
  const row = sql
    .exec<ComputerRow>(
      "DELETE FROM ci_computers WHERE runner_id = ? RETURNING " + COLUMNS,
      runnerId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/**
 * The computers a job may go to: those whose system and processor are what it asks (any, where it
 * names none), and only those that take forks' runs when its run isn't trusted. The one sent a job
 * longest ago first, so jobs take turns.
 */
function selectMatching(
  sql: SqlStorage,
  asks: Plan.Computer,
  trusted: boolean,
): Ci.Computer[] {
  return sql
    .exec<ComputerRow>(
      "SELECT " +
        COLUMNS +
        " FROM ci_computers WHERE (?1 IS NULL OR os = ?1) AND (?2 IS NULL OR arch = ?2) AND (?3 = 1 OR forks = 1) " +
        "ORDER BY tried_at, offered_at, runner_id LIMIT ?4",
      asks.os ?? null,
      asks.arch ?? null,
      trusted ? 1 : 0,
      MAX_COMPUTERS,
    )
    .toArray()
    .map(fromRow);
}

/** A job was sent to the computer now: the others that match go first next time. */
function setTried(sql: SqlStorage, runnerId: string, now: number): void {
  sql.exec(
    "UPDATE ci_computers SET tried_at = ? WHERE runner_id = ?",
    now,
    runnerId,
  );
}

export {
  MAX_COMPUTERS,
  countComputers,
  deleteComputer,
  putComputer,
  selectComputer,
  selectComputers,
  selectMatching,
  setTried,
};
