// The wake aspect's table (wake). Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/wake/0001-tables.sql";
import migration0002 from "../../../migrations/wake/0002-no-mark.sql";
import migration0003 from "../../../migrations/wake/0003-live-window.sql";
import migration0004 from "../../../migrations/wake/0004-ended-sessions.sql";
import type { Migration } from "@githost/lib/migrate";

const wakeMigrations: readonly Migration[] = [
  { aspect: "wake", version: 1, name: "tables", sql: migration0001 },
  { aspect: "wake", version: 2, name: "no-mark", sql: migration0002 },
  { aspect: "wake", version: 3, name: "live-window", sql: migration0003 },
  { aspect: "wake", version: 4, name: "ended-sessions", sql: migration0004 },
];

type WakeRow = {
  /** When the agent first listened (or its session slept): null for an Inbox nobody listened to. */
  readonly tookAt: number | null;
  readonly sentAt: number | null;
  readonly tries: number;
  readonly said: string | null;
  readonly tookPending: number;
  /**
   * Null: nothing said since the agent last listened. 0: its runner said its session slept. Later: when
   * auth was told nothing listens any more (wake-ops.ts "gone"). Either way, it's judged at once.
   */
  readonly goneAt: number | null;
};

const COLUMNS =
  "took_at AS tookAt, sent_at AS sentAt, tries, said, took_pending AS tookPending, gone_at AS goneAt";

function selectWake(sql: SqlStorage): WakeRow | undefined {
  return sql
    .exec<WakeRow>("SELECT " + COLUMNS + " FROM wake WHERE id = 1")
    .toArray()[0];
}

/**
 * Whether a listen changes anything: an Inbox never listened to, a session that slept or was told
 * gone, or a wake said since the agent last listened. Otherwise a listen writes nothing (docs/contributing/agents.md,
 * "Listening and taking write nothing": connecting writes nothing; presence is the open socket).
 */
const listenChanges = (row: WakeRow | undefined): boolean =>
  row === undefined ||
  row.tookAt === null ||
  row.goneAt !== null ||
  row.sentAt !== null;

/**
 * The agent is listening, and that changes something (listenChanges): the Inbox has been listened
 * to, the session is awake, and a wake or a gone said since is cleared. When one was, a "took" is owed
 * (sent by wake/judge). Whether one is.
 */
function listened(
  sql: SqlStorage,
  at: number,
  row: WakeRow | undefined,
): boolean {
  const owed =
    row !== undefined && (row.sentAt !== null || (row.goneAt ?? 0) > 0);
  sql
    .exec(
      "INSERT INTO wake (id, took_at, sent_at, tries, said, took_pending, gone_at) VALUES (1, ?, NULL, 0, NULL, ?, NULL) " +
        "ON CONFLICT (id) DO UPDATE SET took_at = COALESCE(wake.took_at, excluded.took_at), sent_at = NULL, tries = 0, " +
        "said = NULL, gone_at = NULL, took_pending = MAX(wake.took_pending, excluded.took_pending) RETURNING id",
      at,
      owed ? 1 : 0,
    )
    .toArray();
  return owed;
}

/**
 * The session went to sleep: what settles is judged at once until the agent listens again, and auth,
 * which said so, isn't told it's gone (gone_at 0). A wake said since the agent last listened (sent_at,
 * which a listen clears) is kept with its tries: a session that wakes and sleeps again without ever
 * taking what waits is woken on the backoff (REWAKE_MS, at most WAKE_TRIES), never again at once.
 * A session put to sleep before it ever listened (its first take failed, say) took nothing: its row
 * is made, so what already waits wakes it, on the same backoff. `again`: those tries are let go.
 */
function slept(sql: SqlStorage, again = false): void {
  sql
    .exec(
      "INSERT INTO wake (id, took_at, sent_at, tries, said, took_pending, gone_at) VALUES (1, 0, NULL, 0, NULL, 0, 0) " +
        "ON CONFLICT (id) DO UPDATE SET gone_at = 0" +
        (again ? ", sent_at = NULL, tries = 0" : "") +
        " RETURNING id",
    )
    .toArray();
}

/** auth is being told, at `at`, that nothing listens any more (marked first). */
function setGone(sql: SqlStorage, at: number): void {
  sql
    .exec("UPDATE wake SET gone_at = ? WHERE id = 1 RETURNING id", at)
    .toArray();
}

/** The gone marked told at `at` wasn't sent: unmarked, unless a listen since cleared it. */
function unsayGone(sql: SqlStorage, at: number): void {
  sql
    .exec(
      "UPDATE wake SET gone_at = NULL WHERE id = 1 AND gone_at = ? RETURNING id",
      at,
    )
    .toArray();
}

/** The owed "took" is being sent (cleared first; set again if the send fails). */
function setTookPending(sql: SqlStorage, pending: boolean): void {
  sql
    .exec(
      "UPDATE wake SET took_pending = ? WHERE id = 1 RETURNING id",
      pending ? 1 : 0,
    )
    .toArray();
}

/** A wake marked said: when, how often, and every cause it has named. */
function sayWake(
  sql: SqlStorage,
  at: number,
  tries: number,
  said: readonly string[],
): void {
  sql
    .exec(
      "UPDATE wake SET sent_at = ?, tries = ?, said = ? WHERE id = 1 RETURNING id",
      at,
      tries,
      JSON.stringify(said),
    )
    .toArray();
}

/** The wake marked said wasn't sent: the mark goes back, unless a listen or a newer wake replaced it. */
function unsayWake(
  sql: SqlStorage,
  at: number,
  before: {
    readonly sentAt: number | null;
    readonly tries: number;
    readonly said: string | null;
  },
): void {
  sql
    .exec(
      "UPDATE wake SET sent_at = ?, tries = ?, said = ? WHERE id = 1 AND sent_at = ? RETURNING id",
      before.sentAt,
      before.tries,
      before.said,
      at,
    )
    .toArray();
}

/** The newest live generation a window's take has carried (githost#315); 0 when none has. */
function selectLiveWindow(sql: SqlStorage): number {
  return (
    sql
      .exec<{ gen: number }>("SELECT gen FROM live_window WHERE id = 1")
      .toArray()[0]?.gen ?? 0
  );
}

/** A newer window is live (1 W). */
function setLiveWindow(sql: SqlStorage, gen: number): void {
  sql.exec(
    "INSERT INTO live_window (id, gen) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET gen = excluded.gen",
    gen,
  );
}

/** Every ended session still kept, by id: read once into memory (inbox-context.ts `ended`). */
function selectEnded(sql: SqlStorage): Map<string, number> {
  return new Map(
    sql
      .exec<{ session: string; at: number }>(
        "SELECT session, at FROM ended_sessions",
      )
      .toArray()
      .map((r) => [r.session, r.at]),
  );
}

/** A session ended at `at` (1 W; nothing when it's known). */
function insertEnded(sql: SqlStorage, session: string, at: number): void {
  sql.exec(
    "INSERT INTO ended_sessions (session, at) VALUES (?, ?) ON CONFLICT (session) DO NOTHING",
    session,
    at,
  );
}

/** What a slot was before a session's acknowledgment changed it (slots-ops.ts ack). */
type Before = {
  readonly delivered: string | null;
  readonly seen: string;
  readonly by: string;
  readonly reach: string | null;
  readonly due: number | null;
  readonly firstAt: number | null;
};

type SessionAck = {
  readonly key: string;
  readonly at: number;
  /** The ring the acknowledgment heard: the slot's `delivered` from then on. */
  readonly fired: string;
  readonly before: Before;
};

/** A session acknowledged a slot's ring at `at` (1 W a line: the row replaces that session's last for the slot). */
function insertAck(sql: SqlStorage, session: string, ack: SessionAck): void {
  sql.exec(
    "INSERT INTO session_acks (session, key, at, fired, before) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (session, key) DO UPDATE SET at = excluded.at, fired = excluded.fired, before = excluded.before",
    session,
    ack.key,
    ack.at,
    ack.fired,
    JSON.stringify(ack.before),
  );
}

/** What the session acknowledged at or after `since`, then all its rows go (a seek on the session). */
function takeAcks(
  sql: SqlStorage,
  session: string,
  since: number,
): SessionAck[] {
  const rows = sql
    .exec<{ key: string; at: number; fired: string; before: string }>(
      "SELECT key, at, fired, before FROM session_acks WHERE session = ? AND at >= ?",
      session,
      since,
    )
    .toArray();
  sql.exec("DELETE FROM session_acks WHERE session = ?", session);
  return rows.map((r) => ({
    key: r.key,
    at: r.at,
    fired: r.fired,
    before: JSON.parse(r.before) as Before,
  }));
}

/** A slot was put back from a session that ended at `endedAt` (1 W). */
function putBack(sql: SqlStorage, key: string, endedAt: number): void {
  sql.exec(
    "INSERT INTO put_back (key, ended_at) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET ended_at = excluded.ended_at",
    key,
    endedAt,
  );
}

/** When the session the slots were first handed to ended, for those put back from one. */
function selectPutBack(
  sql: SqlStorage,
  keys: readonly string[],
): Map<string, number> {
  if (keys.length === 0) return new Map();
  return new Map(
    sql
      .exec<{ key: string; endedAt: number }>(
        "SELECT key, ended_at AS endedAt FROM put_back WHERE key IN (SELECT value FROM json_each(?))",
        JSON.stringify(keys),
      )
      .toArray()
      .map((r) => [r.key, r.endedAt]),
  );
}

/** The slots were acknowledged by a live session: what was put back is heard now. */
function clearPutBack(sql: SqlStorage, keys: readonly string[]): void {
  if (keys.length > 0)
    sql.exec(
      "DELETE FROM put_back WHERE key IN (SELECT value FROM json_each(?))",
      JSON.stringify(keys),
    );
}

/**
 * Ended sessions and acknowledgments older than `before` go, as each end is heard (wake-ops.ts ended).
 * Both hold about a day of one agent's sessions: an acknowledgment's rows mostly go with its session's end.
 */
function pruneSessions(sql: SqlStorage, before: number): void {
  sql.exec("DELETE FROM ended_sessions WHERE at < ?", before);
  sql.exec("DELETE FROM session_acks WHERE at < ?", before);
}

export type { Before, SessionAck, WakeRow };
export {
  clearPutBack,
  insertAck,
  insertEnded,
  listenChanges,
  listened,
  pruneSessions,
  putBack,
  selectEnded,
  selectPutBack,
  takeAcks,
  sayWake,
  selectLiveWindow,
  selectWake as select,
  setLiveWindow,
  setGone,
  setTookPending,
  slept,
  unsayGone,
  unsayWake,
  wakeMigrations as migrations,
};
