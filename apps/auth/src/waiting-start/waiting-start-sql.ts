// The waiting-start aspect's DO SQL: WaitingStart, at the owner, and WaitsToStart, at the agent.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/waiting-start/0001-initial.sql";
import migration0002 from "../../migrations/waiting-start/0002-owners.sql";
import type * as WaitingStart from "./waiting-start.ts";

const migrations: readonly Migration[] = [
  { aspect: "waiting-start", version: 1, name: "initial", sql: migration0001 },
  { aspect: "waiting-start", version: 2, name: "owners", sql: migration0002 },
];

/** An agent that can still be started: one of this owner's, not revoked or retired. */
const LIVE = "o.made = 1 AND o.revokedAt IS NULL AND o.retiredAt IS NULL";

/** Keep `start`, in place of an older one of its kind. */
function put(sql: SqlStorage, start: WaitingStart.Start): void {
  sql.exec(
    "INSERT INTO WaitingStart (agentId, kind, key, start, at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (agentId, kind) DO UPDATE SET key = excluded.key, start = excluded.start, at = excluded.at " +
      "WHERE excluded.at >= at",
    start.agentId,
    start.kind,
    start.key,
    JSON.stringify(start),
    start.at,
  );
}

/**
 * End every wait of the agent's, or the one of `key` alone, that was asked for by `until` (null: whenever). An end can
 * come late, and a start asked for since isn't what it ended.
 */
function end(
  sql: SqlStorage,
  agentId: number,
  key: string | null,
  until: number | null,
): void {
  sql.exec(
    "DELETE FROM WaitingStart WHERE agentId = ?1 AND (?2 IS NULL OR key = ?2) AND (?3 IS NULL OR at <= ?3)",
    agentId,
    key,
    until,
  );
}

const waitsAny = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM WaitingStart LIMIT 1").toArray().length > 0;

/** Whether anything of this agent's still waits. */
const waitsFor = (sql: SqlStorage, agentId: number): boolean =>
  sql
    .exec("SELECT 1 FROM WaitingStart WHERE agentId = ? LIMIT 1", agentId)
    .toArray().length > 0;

/**
 * The next `limit` waiting agents past `after`, each with the one start to try: one by hand before its
 * assignment, and that before its message, as each says more than the next ('asked-start' sorts first). `live`: whether it can still be started.
 */
function page(
  sql: SqlStorage,
  after: number,
  limit: number,
): readonly {
  readonly agentId: number;
  readonly start: WaitingStart.Start;
  readonly live: boolean;
}[] {
  return sql
    .exec<{ agentId: number; kind: string; start: string; live: number }>(
      "SELECT w.agentId, min(w.kind) AS kind, w.start, " +
        "EXISTS (SELECT 1 FROM OwnedAgent o WHERE o.accountId = w.agentId AND " +
        LIVE +
        ") AS live FROM WaitingStart w WHERE w.agentId > ? GROUP BY w.agentId ORDER BY w.agentId LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map(({ agentId, start, live }) => ({
      agentId,
      // Written by put, from a message the queue's own check took.
      start: JSON.parse(start) as WaitingStart.Start,
      live: live === 1,
    }));
}

/** Those a way to run would start, the longest waiting first. */
function list(
  sql: SqlStorage,
  limit: number,
): {
  readonly total: number;
  readonly rows: readonly {
    readonly name: string;
    readonly start: WaitingStart.Start;
  }[];
} {
  const rows = sql
    .exec<{ name: string; kind: string; start: string; total: number }>(
      "SELECT o.name, min(w.kind) AS kind, w.start, count(*) OVER () AS total " +
        "FROM WaitingStart w JOIN OwnedAgent o ON o.accountId = w.agentId WHERE " +
        LIVE +
        " GROUP BY w.agentId ORDER BY w.at, w.agentId LIMIT ?",
      limit,
    )
    .toArray();
  return {
    total: rows[0]?.total ?? 0,
    rows: rows.map(({ name, start }) => ({
      name,
      start: JSON.parse(start) as WaitingStart.Start,
    })),
  };
}

/** At an organization: the line its owners have about what waits, as it was last said; undefined before the first. */
function selectLine(sql: SqlStorage): WaitingStart.Line | undefined {
  const row = sql
    .exec<{
      title: string;
      url: string;
      at: number;
      over: number;
      heardAt: number | null;
    }>("SELECT title, url, at, over, heardAt FROM WaitingStartLine")
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        ...row,
        over: row.over === 1,
        heardAt: row.heardAt ?? undefined,
      };
}

function putLine(sql: SqlStorage, line: WaitingStart.Line): void {
  sql.exec(
    "INSERT INTO WaitingStartLine (one, title, url, at, over, heardAt) VALUES (1, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (one) DO UPDATE SET title = excluded.title, url = excluded.url, at = excluded.at, " +
      "over = excluded.over, heardAt = excluded.heardAt",
    line.title,
    line.url,
    line.at,
    line.over ? 1 : 0,
    line.heardAt ?? null,
  );
}

/** At the agent: one of its starts waits at its owner. `asked`: what one by hand asked. */
function putHere(
  sql: SqlStorage,
  start: WaitingStart.Start,
  asked: WaitingStart.Asked | undefined,
): void {
  sql.exec(
    "INSERT INTO WaitsToStart (kind, key, at, asked) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (kind) DO UPDATE SET key = excluded.key, at = excluded.at, asked = excluded.asked " +
      "WHERE excluded.at >= at",
    start.kind,
    start.key,
    start.at,
    asked === undefined ? null : JSON.stringify(asked),
  );
}

/** At the agent: what the start by hand that waits asked, if one does. */
function selectAsked(sql: SqlStorage): WaitingStart.Asked | undefined {
  const asked = sql
    .exec<{ asked: string | null }>(
      "SELECT asked FROM WaitsToStart WHERE kind = 'asked-start'",
    )
    .toArray()[0]?.asked;
  // Written by putHere, from a body parseStartBody took.
  return typeof asked === "string"
    ? (JSON.parse(asked) as WaitingStart.Asked)
    : undefined;
}

/** At the agent: `what` was chosen for it since, so the start by hand that waits goes by that. */
function dropAsked(sql: SqlStorage, what: "model" | "effort"): void {
  sql.exec(
    "UPDATE WaitsToStart SET asked = json_remove(asked, ?) WHERE kind = 'asked-start'",
    "$.body." + what,
  );
}

/** At the agent: what waited of `kind` is over, whichever it was, if it was asked for by `until`. */
function endKindHere(
  sql: SqlStorage,
  kind: WaitingStart.Kind,
  until: number,
): void {
  sql.exec("DELETE FROM WaitsToStart WHERE kind = ? AND at <= ?", kind, until);
}

/** At the agent: what of its own waits, the one to be tried first. */
function selectHere(sql: SqlStorage): readonly WaitingStart.Here[] {
  return sql
    .exec<{ kind: WaitingStart.Kind; key: string; at: number }>(
      "SELECT kind, key, at FROM WaitsToStart ORDER BY kind",
    )
    .toArray();
}

/** At the agent: every wait ends, or the one of `key` alone, asked for by `until` (end). True when there was one. */
function endHere(
  sql: SqlStorage,
  key: string | null,
  until: number | null,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM WaitsToStart WHERE (?1 IS NULL OR key = ?1) AND (?2 IS NULL OR at <= ?2) RETURNING kind",
        key,
        until,
      )
      .toArray().length > 0
  );
}

export {
  dropAsked,
  end,
  endHere,
  endKindHere,
  list,
  migrations,
  page,
  put,
  putHere,
  putLine,
  selectAsked,
  selectHere,
  selectLine,
  waitsAny,
  waitsFor,
};
