// The sessions aspect's tables: the queue's view of the sessions on its runner, and the agents'
// folders the runner last reported. Only this module writes them.
import type { SessionAsking } from "@githost/lib/session-asking";
import type { SessionFailedTurn } from "@githost/lib/session-failed-turn";
import type { SessionSetup } from "@githost/lib/session-setup";
import type { Cause } from "@githost/lib/causes";
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0004 from "../../../migrations/runner-queue/sessions/0004-tables.sql";
import migration0005 from "../../../migrations/runner-queue/sessions/0005-link.sql";
import migration0006 from "../../../migrations/runner-queue/sessions/0006-cause.sql";
import asking0001 from "../../../migrations/runner-queue/session-asking/0001-asking.sql";
import failedTurn0001 from "../../../migrations/runner-queue/session-failed-turn/0001-failed-turn.sql";
import setup0001 from "../../../migrations/runner-queue/session-setup/0001-setup.sql";
import { ranOnOf, type RanOn } from "@githost/lib/agent-model";
import type { Migration } from "@githost/lib/migrate";
import {
  remoteControlLinkOf,
  type RemoteControlLink,
} from "@githost/lib/remote-control";
import type * as RunnerQueue from "../runner-queue.ts";

const sessionsMigrations: readonly Migration[] = [
  { aspect: "sessions", version: 4, name: "tables", sql: migration0004 },
  { aspect: "sessions", version: 5, name: "link", sql: migration0005 },
  { aspect: "sessions", version: 6, name: "cause", sql: migration0006 },
];

/**
 * What a session's question is kept in, here and in the outbox's moves: an aspect of its own, after both, since
 * an object's record of theirs may hold a higher number than any file here.
 */
const askingMigrations: readonly Migration[] = [
  { aspect: "session-asking", version: 1, name: "asking", sql: asking0001 },
];

/** What its machine's setup is kept in, here and in the outbox's moves, likewise after both. */
const setupMigrations: readonly Migration[] = [
  { aspect: "session-setup", version: 1, name: "setup", sql: setup0001 },
];

/** What a running session's refused turn is kept in, here and in the outbox's moves, likewise after both. */
const failedTurnMigrations: readonly Migration[] = [
  {
    aspect: "session-failed-turn",
    version: 1,
    name: "failed-turn",
    sql: failedTurn0001,
  },
];

/** Most sessions not ended on one runner (live ones, and those starting or stopping). */
const MAX_LIVE_SESSIONS = 200;
/** How long an ended session stays in the queue's view (the agent's Account keeps the record). */
const ENDED_KEEP_MS = 30 * 86_400_000;

/** A session as stored: the contract's fields, and the login its folder is named by. */
type SessionRow = {
  readonly id: string;
  readonly agentId: number;
  readonly agentLogin: string;
  readonly state: RunnerQueue.SessionState;
  readonly nativeId: string | null;
  readonly since: number;
  readonly why: string | null;
  /** Why, as a key of lib's causes table; null where none was said. */
  readonly cause: Cause | null;
  /** Times in a row its container stopped while it worked (boot/cut-ops.ts). */
  readonly cuts: number;
  /** Times in a row it went to sleep on its owner's Claude usage limit (sessions-ops.ts). */
  readonly limitWaits: number;
  /** Its Remote Control link as its runner last said it; null without one. */
  readonly remoteControlUrl: string | null;
  /** Whether that link is live, as kept (a RemoteControlLink's JSON); null until its runner says. */
  readonly remoteControlLink: string | null;
  /** What its newest answer really ran on, as kept (a RanOn's JSON); null until a turn said. */
  readonly ran: string | null;
  /** The question Claude Code has open in it, as kept (a SessionAsking's JSON); null for none. */
  readonly asking: string | null;
  /** How its machine's setup went, as kept (a SessionSetup's JSON); null for nothing to say. */
  readonly setup: string | null;
  /** How its last turn ended, where Claude refused it, as kept (a SessionFailedTurn's JSON); null for no such thing. */
  readonly failedTurn: string | null;
};

const COLUMNS =
  "session_id AS id, agent_id AS agentId, agent_login AS agentLogin, state, " +
  "native_id AS nativeId, since, why, cause, cuts, limit_waits AS limitWaits, " +
  "remote_control_url AS remoteControlUrl, remote_control_link AS remoteControlLink, ran, asking, setup, failed_turn AS failedTurn";

const view = (r: SessionRow): RunnerQueue.QueueSession => ({
  id: r.id,
  agentId: r.agentId,
  state: r.state,
  nativeId: r.nativeId,
  since: r.since,
  why: r.why,
});

/**
 * How many rows this object's database has changed since it started (SQLite's total_changes): any
 * write moves it, so an unchanged count says nothing was written in between. Reads no row.
 */
function changes(sql: SqlStorage): number {
  return sql.exec<{ readonly n: number }>("SELECT total_changes() AS n").one()
    .n;
}

function selectSession(sql: SqlStorage, id: string): SessionRow | undefined {
  return sql
    .exec<SessionRow>(
      "SELECT " + COLUMNS + " FROM sessions WHERE session_id = ?",
      id,
    )
    .toArray()[0];
}

/** The sessions not ended, oldest first (at most MAX_LIVE_SESSIONS). */
function selectLive(sql: SqlStorage): SessionRow[] {
  return sql
    .exec<SessionRow>(
      "SELECT " +
        COLUMNS +
        " FROM sessions WHERE state != 'ended' ORDER BY since LIMIT ?",
      MAX_LIVE_SESSIONS,
    )
    .toArray();
}

/**
 * Each agent's newest session here that began a conversation and has ended, of those kept (ENDED_KEEP_MS): at most as
 * many as may be live.
 */
function selectLastRan(sql: SqlStorage): SessionRow[] {
  return sql
    .exec<SessionRow>(
      // SQLite takes a group's other columns from the row its one max() is in, so this is a single pass.
      "SELECT * FROM (SELECT " +
        COLUMNS +
        ", max(since) AS newest FROM sessions WHERE state = 'ended' AND native_id IS NOT NULL GROUP BY agent_id) " +
        "ORDER BY newest DESC LIMIT ?",
      MAX_LIVE_SESSIONS,
    )
    .toArray();
}

function insertSession(
  sql: SqlStorage,
  s: {
    readonly id: string;
    readonly agentId: number;
    readonly agentLogin: string;
    readonly state: RunnerQueue.SessionState;
    readonly since: number;
    readonly why: string | null;
  },
): SessionRow {
  return sql
    .exec<SessionRow>(
      "INSERT INTO sessions (session_id, agent_id, agent_login, state, since, why) " +
        "VALUES (?, ?, ?, ?, ?, ?) RETURNING " +
        COLUMNS,
      s.id,
      s.agentId,
      s.agentLogin,
      s.state,
      s.since,
      s.why,
    )
    .one();
}

/** Note a native id on a session without moving it (a start answered after its stop was queued). */
function setNativeId(
  sql: SqlStorage,
  id: string,
  nativeId: string,
): SessionRow | undefined {
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET native_id = ? WHERE session_id = ? RETURNING " +
        COLUMNS,
      nativeId,
      id,
    )
    .toArray()[0];
}

/** Note its Remote Control link: the session, only when the link is new to it. */
function setRemoteControlUrl(
  sql: SqlStorage,
  id: string,
  url: string,
): SessionRow | undefined {
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET remote_control_url = ? " +
        "WHERE session_id = ? AND remote_control_url IS NOT ? RETURNING " +
        COLUMNS,
      url,
      id,
      url,
    )
    .toArray()[0];
}

/** Note what its newest answer ran on: the session, only when that's new to it. */
function setRan(
  sql: SqlStorage,
  id: string,
  ran: RanOn,
): SessionRow | undefined {
  const said = JSON.stringify({ model: ran.model, effort: ran.effort });
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET ran = ? WHERE session_id = ? AND ran IS NOT ? RETURNING " +
        COLUMNS,
      said,
      id,
      said,
    )
    .toArray()[0];
}

/** Note whether its Remote Control link is live: the session, only when that's new to it. */
function setRemoteControlLink(
  sql: SqlStorage,
  id: string,
  link: RemoteControlLink,
): SessionRow | undefined {
  const said = JSON.stringify(link);
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET remote_control_link = ? " +
        "WHERE session_id = ? AND remote_control_link IS NOT ? RETURNING " +
        COLUMNS,
      said,
      id,
      said,
    )
    .toArray()[0];
}

/** Note the question Claude Code has open in it, or that none is: the session, only when that's new to it. */
function setAsking(
  sql: SqlStorage,
  id: string,
  asking: SessionAsking | null,
): SessionRow | undefined {
  const said = asking === null ? null : JSON.stringify(asking);
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET asking = ? " +
        "WHERE session_id = ? AND asking IS NOT ? RETURNING " +
        COLUMNS,
      said,
      id,
      said,
    )
    .toArray()[0];
}

/** Note how its machine's setup went, or that there's nothing to say: the session, only when that's new to it. */
function setSetup(
  sql: SqlStorage,
  id: string,
  setup: SessionSetup | null,
): SessionRow | undefined {
  const said = setup === null ? null : JSON.stringify(setup);
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET setup = ? " +
        "WHERE session_id = ? AND setup IS NOT ? RETURNING " +
        COLUMNS,
      said,
      id,
      said,
    )
    .toArray()[0];
}

/** Note how a running session's last turn failed, or that it didn't: the session, only when that's new to it. */
function setFailedTurn(
  sql: SqlStorage,
  id: string,
  failed: SessionFailedTurn | null,
): SessionRow | undefined {
  const said = failed === null ? null : JSON.stringify(failed);
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET failed_turn = ? " +
        "WHERE session_id = ? AND failed_turn IS NOT ? RETURNING " +
        COLUMNS,
      said,
      id,
      said,
    )
    .toArray()[0];
}

/** A link's state, as a row keeps it. */
function linkOfRow(link: string | null): RemoteControlLink | null {
  return link === null ? null : (remoteControlLinkOf(JSON.parse(link)) ?? null);
}

/** What ran, as a row keeps it. */
function ranOfRow(ran: string | null): RanOn | null {
  return ran === null ? null : (ranOnOf(JSON.parse(ran)) ?? null);
}

/** Set how many times in a row it slept on the usage limit. */
function setLimitWaits(sql: SqlStorage, id: string, waits: number): void {
  sql.exec(
    "UPDATE sessions SET limit_waits = ? WHERE session_id = ?",
    waits,
    id,
  );
}

/** Set how many times in a row it was cut off; the number set. */
function setCuts(sql: SqlStorage, id: string, cuts: number): number {
  sql
    .exec<SessionRow>(
      "UPDATE sessions SET cuts = ? WHERE session_id = ? RETURNING " + COLUMNS,
      cuts,
      id,
    )
    .toArray();
  return cuts;
}

/**
 * Move a session: its state, since (kept when the state is unchanged), its native id (kept when
 * none is given), and why (kept only for ended and running).
 */
function updateState(
  sql: SqlStorage,
  id: string,
  state: RunnerQueue.SessionState,
  now: number,
  nativeId: string | null,
  why: string | null,
  cause: Cause | null,
): SessionRow | undefined {
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET state = ?, since = CASE WHEN state = ? THEN since ELSE ? END, " +
        "native_id = coalesce(?, native_id), why = ?, cause = ? WHERE session_id = ? RETURNING " +
        COLUMNS,
      state,
      state,
      now,
      nativeId,
      why,
      cause,
      id,
    )
    .toArray()[0];
}

/** Ended sessions past ENDED_KEEP_MS go, a few at a time. */
function pruneEnded(sql: SqlStorage, now: number): number {
  return sql
    .exec<{ readonly id: string }>(
      "DELETE FROM sessions WHERE session_id IN (SELECT session_id FROM sessions " +
        "WHERE state = 'ended' AND since < ? LIMIT 20) RETURNING session_id AS id",
      now - ENDED_KEEP_MS,
    )
    .toArray().length;
}

// ---- folders ----

type FolderRow = {
  readonly agent: string;
  readonly bytes: number;
  readonly at: number;
};

/** The runner's folders, replaced whole by a report (at most REPORT_MAX_FOLDERS). */
function replaceFolders(
  sql: SqlStorage,
  folders: readonly { readonly agent: string; readonly bytes: number }[],
  now: number,
): void {
  sql
    .exec<FolderRow>(
      "DELETE FROM folders RETURNING agent_login AS agent, bytes, at",
    )
    .toArray();
  for (const f of folders)
    sql
      .exec<FolderRow>(
        "INSERT INTO folders (agent_login, bytes, at) VALUES (?, ?, ?) " +
          "ON CONFLICT (agent_login) DO UPDATE SET bytes = excluded.bytes " +
          "RETURNING agent_login AS agent, bytes, at",
        f.agent.toLowerCase(),
        f.bytes,
        now,
      )
      .toArray();
}

function removeFolder(sql: SqlStorage, agentLogin: string): void {
  sql
    .exec<FolderRow>(
      "DELETE FROM folders WHERE agent_login = ? RETURNING agent_login AS agent, bytes, at",
      agentLogin.toLowerCase(),
    )
    .toArray();
}

function selectFolders(sql: SqlStorage): FolderRow[] {
  return sql
    .exec<FolderRow>(
      "SELECT agent_login AS agent, bytes, at FROM folders ORDER BY agent_login LIMIT 500",
    )
    .toArray();
}

export type { SessionRow };
export {
  askingMigrations,
  setupMigrations,
  failedTurnMigrations,
  setFailedTurn,
  setAsking,
  setSetup,
  changes,
  linkOfRow,
  ranOfRow,
  setRemoteControlLink,
  setRan,
  ENDED_KEEP_MS,
  MAX_LIVE_SESSIONS,
  sessionsMigrations as migrations,
  insertSession,
  pruneEnded,
  removeFolder,
  replaceFolders,
  selectFolders,
  selectLastRan,
  selectLive,
  selectSession,
  setCuts,
  setLimitWaits,
  setNativeId,
  setRemoteControlUrl,
  updateState,
  view,
};
