// The wake aspect's table (wake). Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/wake/0001-tables.sql";
import migration0002 from "../../../migrations/wake/0002-no-mark.sql";
import migration0003 from "../../../migrations/wake/0003-live-window.sql";
import migration0004 from "../../../migrations/wake/0004-ended-sessions.sql";
import migration0005 from "../../../migrations/wake/0005-acks-by-slot.sql";
import migration0006 from "../../../migrations/wake/0006-lost-wake.sql";
import migration0007 from "../../../migrations/wake/0007-asleep-session.sql";
import migration0008 from "../../../migrations/wake/0008-agent-waits.sql";
import migration0009 from "../../../migrations/wake/0009-given-again.sql";
import migration0010 from "../../../migrations/wake/0010-waits-on.sql";
import migration0011 from "../../../migrations/wake/0011-goal-open.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Inbox from "../inbox.ts";

const wakeMigrations: readonly Migration[] = [
  { aspect: "wake", version: 1, name: "tables", sql: migration0001 },
  { aspect: "wake", version: 2, name: "no-mark", sql: migration0002 },
  { aspect: "wake", version: 3, name: "live-window", sql: migration0003 },
  { aspect: "wake", version: 4, name: "ended-sessions", sql: migration0004 },
  { aspect: "wake", version: 5, name: "acks-by-slot", sql: migration0005 },
  { aspect: "wake", version: 6, name: "lost-wake", sql: migration0006 },
  {
    aspect: "wake",
    version: 7,
    name: "asleep-session",
    sql: migration0007,
  },
  { aspect: "wake", version: 8, name: "agent-waits", sql: migration0008 },
  { aspect: "wake", version: 9, name: "given-again", sql: migration0009 },
  { aspect: "wake", version: 10, name: "waits-on", sql: migration0010 },
  { aspect: "wake", version: 11, name: "goal-open", sql: migration0011 },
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
  /** When githost-dead last said a wake was lost, while one waits to be asked again (githost#668). */
  readonly lostAt: number | null;
  /** How many wakes it has asked again for lost ones since the agent last listened. */
  readonly lostTries: number;
  /** 1 when its goal was open as its session last slept (githost#1039). It says nothing of an agent that's awake. */
  readonly goalOpen: number;
};

const COLUMNS =
  "took_at AS tookAt, sent_at AS sentAt, tries, said, took_pending AS tookPending, gone_at AS goneAt, lost_at AS lostAt, lost_tries AS lostTries, goal_open AS goalOpen";

function selectWake(sql: SqlStorage): WakeRow | undefined {
  return sql
    .exec<WakeRow>("SELECT " + COLUMNS + " FROM wake WHERE id = 1")
    .toArray()[0];
}

/**
 * Its session was told gone, and something has listened since that names no window (listened): a window opened
 * before its session began, or another of the agent's programs. The session told gone is still gone.
 */
const GONE_YET = -1;

/** Whether nothing has listened since the session slept, or was told gone. */
const notHeardSince = (row: WakeRow): boolean =>
  row.goneAt !== null && row.goneAt !== GONE_YET;

/** Whether the agent sleeps with its goal open: a merge of its pull request then wakes it (githost#1039). */
const sleepsOnGoal = (row: WakeRow | undefined): boolean =>
  row !== undefined && row.goneAt === 0 && row.goalOpen === 1;

/**
 * Whether the agent's plugin may still be listening, as far as the row says: something listened once, and its
 * session hasn't slept or been told gone since. A `window` told gone is still gone while only something that
 * names none has listened (GONE_YET).
 */
const mayListen = (row: WakeRow | undefined, window: boolean): boolean =>
  row !== undefined &&
  row.tookAt !== null &&
  (window ? row.goneAt === null : !notHeardSince(row));

/**
 * Whether a listen changes anything: an Inbox never listened to, a session that slept or was told
 * gone, or a wake said since the agent last listened. Otherwise a listen writes nothing (docs/contributing/agents.md,
 * "Listening and taking write nothing": connecting writes nothing; presence is the open socket).
 */
const listenChanges = (row: WakeRow | undefined, window: boolean): boolean =>
  row === undefined ||
  row.tookAt === null ||
  notHeardSince(row) ||
  (window && row.goneAt === GONE_YET) ||
  row.sentAt !== null;

/** What a "took" owed says of who listens: the agent's live window (its session's own), or something that names none. */
const TOOK = 1;
const TOOK_WINDOW = 2;

/**
 * The agent is listening, and that changes something (listenChanges): the Inbox has been listened
 * to, the session is awake, and a wake or a gone said since is cleared. When one was, a "took" is owed
 * (sent by wake/judge). Whether one is. Listening as no `window`, it leaves a session told gone marked so
 * (GONE_YET): that session's own window may still come back, and only that says it runs again.
 */
function listened(
  sql: SqlStorage,
  at: number,
  row: WakeRow | undefined,
  window: boolean,
): boolean {
  const gone = row !== undefined && row.goneAt !== null && row.goneAt !== 0;
  const owed = row !== undefined && (row.sentAt !== null || gone);
  sql
    .exec(
      "INSERT INTO wake (id, took_at, sent_at, tries, said, took_pending, gone_at) VALUES (1, ?, NULL, 0, NULL, ?, NULL) " +
        "ON CONFLICT (id) DO UPDATE SET took_at = COALESCE(wake.took_at, excluded.took_at), sent_at = NULL, tries = 0, " +
        "said = NULL, gone_at = ?, lost_at = NULL, lost_tries = 0, took_pending = MAX(wake.took_pending, excluded.took_pending) RETURNING id",
      at,
      owed ? (window ? TOOK_WINDOW : TOOK) : 0,
      gone && !window ? GONE_YET : null,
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
 * `goalOpen`: it has a goal it hasn't said is done.
 */
function slept(sql: SqlStorage, again: boolean, goalOpen: boolean): void {
  sql
    .exec(
      "INSERT INTO wake (id, took_at, sent_at, tries, said, took_pending, gone_at, goal_open) VALUES (1, 0, NULL, 0, NULL, 0, 0, ?) " +
        "ON CONFLICT (id) DO UPDATE SET gone_at = 0, goal_open = excluded.goal_open" +
        (again
          ? ", sent_at = NULL, tries = 0, lost_at = NULL, lost_tries = 0"
          : "") +
        " RETURNING id",
      goalOpen ? 1 : 0,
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

/** The owed "took" is being sent. */
function clearTook(sql: SqlStorage): void {
  sql
    .exec("UPDATE wake SET took_pending = 0 WHERE id = 1 RETURNING id")
    .toArray();
}

/** A "took" is owed (or owed again, its send having failed): of the live window's, if either is. */
function oweTook(sql: SqlStorage, window: boolean): void {
  sql
    .exec(
      "UPDATE wake SET took_pending = MAX(took_pending, ?) WHERE id = 1 RETURNING id",
      window ? TOOK_WINDOW : TOOK,
    )
    .toArray();
}

/** Whether the "took" a row owes is of the agent's live window. */
const tookByWindow = (row: WakeRow): boolean => row.tookPending === TOOK_WINDOW;

/**
 * A wake marked said: when, how often, and every cause it has named. `lost`: it asks again for one
 * the queue lost, so that's counted and no longer waits.
 */
function sayWake(
  sql: SqlStorage,
  at: number,
  tries: number,
  said: readonly string[],
  lost = false,
): void {
  sql
    .exec(
      "UPDATE wake SET sent_at = ?, tries = ?, said = ?" +
        (lost ? ", lost_at = NULL, lost_tries = lost_tries + 1" : "") +
        " WHERE id = 1 RETURNING id",
      at,
      tries,
      JSON.stringify(said),
    )
    .toArray();
}

/** What the last wake said, with a mark beside it (wake-ops.ts GAVE_UP): its time and tries stay (1 W). */
function setSaid(sql: SqlStorage, said: readonly string[]): void {
  sql
    .exec(
      "UPDATE wake SET said = ? WHERE id = 1 RETURNING id",
      JSON.stringify(said),
    )
    .toArray();
}

/**
 * githost-dead said a wake was lost (githost#668): kept, while one has been said since the agent
 * last listened. Whether it was.
 */
function setLost(sql: SqlStorage, at: number): boolean {
  return (
    sql
      .exec(
        "UPDATE wake SET lost_at = ? WHERE id = 1 AND sent_at IS NOT NULL RETURNING id",
        at,
      )
      .toArray().length > 0
  );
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

/** When the session ended, if it has (one seek); undefined while it hasn't. */
function selectEnded(sql: SqlStorage, session: string): number | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT at FROM ended_sessions WHERE session = ?",
      session,
    )
    .toArray()[0]?.at;
}

/** A session ended at `at`, or again then (2 W: its row and its index; nothing when that's known). */
function insertEnded(sql: SqlStorage, session: string, at: number): void {
  sql.exec(
    "INSERT INTO ended_sessions (session, at) VALUES (?, ?) ON CONFLICT (session) DO UPDATE SET at = excluded.at " +
      "WHERE excluded.at > ended_sessions.at",
    session,
    at,
  );
}

/** A session taken as ended goes on after all, as of `at` (2 W): an end said later than that stays. */
function clearEnded(sql: SqlStorage, session: string, at: number): void {
  sql.exec(
    "DELETE FROM ended_sessions WHERE session = ? AND at <= ?",
    session,
    at,
  );
}

type WaitsRow = {
  readonly cause: string | null;
  /** The codespace or computer it's held on, as it shows, and its person; null for any other cause. */
  readonly machine: string | null;
  readonly personId: number | null;
};

/** Why a message to the agent would wait, as auth last told it (githost#200), or undefined (1 R). */
function selectWaits(sql: SqlStorage): WaitsRow | undefined {
  return sql
    .exec<WaitsRow>(
      "SELECT cause, machine, person_id AS personId FROM agent_waits WHERE id = 1",
    )
    .toArray()[0];
}

/** auth says why a message would wait as of `at`: kept unless a newer telling is (1 W, or none). */
function setWaits(sql: SqlStorage, told: Inbox.WaitsBody): void {
  sql.exec(
    "INSERT INTO agent_waits (id, cause, at, machine, person_id) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET " +
      "cause = excluded.cause, at = excluded.at, machine = excluded.machine, person_id = excluded.person_id WHERE excluded.at >= agent_waits.at",
    told.waits,
    told.at,
    told.on?.machine ?? null,
    told.on?.personId ?? null,
  );
}

/** The session githost last called asleep, its runner, and when (githost#229). */
type AsleepSession = {
  readonly session: string;
  readonly runner: string;
  readonly at: number;
};

/** The session githost last called asleep (githost#229), or undefined (1 R). */
function selectAsleep(sql: SqlStorage): AsleepSession | undefined {
  return sql
    .exec<AsleepSession>(
      "SELECT session, runner, at FROM asleep_session WHERE id = 1",
    )
    .toArray()[0];
}

/** `session` went asleep at `at` on `runner`, in place of any before it (1 W). */
function setAsleep(
  sql: SqlStorage,
  session: string,
  runner: string,
  at: number,
): void {
  sql.exec(
    "INSERT INTO asleep_session (id, session, runner, at) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET session = excluded.session, runner = excluded.runner, at = excluded.at",
    session,
    runner,
    at,
  );
}

/**
 * `session` isn't asleep now: woken, or ended (1 W when it was the asleep one). Given `at`, only the
 * mark made then goes, so an answer that predates a newer `/asleep` can't clear it.
 */
function clearAsleep(sql: SqlStorage, session: string, at?: number): void {
  if (at === undefined)
    sql.exec(
      "DELETE FROM asleep_session WHERE id = 1 AND session = ?",
      session,
    );
  else
    sql.exec(
      "DELETE FROM asleep_session WHERE id = 1 AND session = ? AND at = ?",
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

/** One acknowledgment of a slot's ring, and what the slot was before it. */
type Acked = {
  readonly at: number;
  /** The ring the acknowledgment heard: the slot's `delivered` from then on. */
  readonly fired: string;
  readonly before: Before;
};

/** A slot's last acknowledgment by a session, with the few that session made of it before, oldest first. */
type SessionAck = Acked & {
  readonly key: string;
  readonly earlier: readonly Acked[];
  /** How often it was given again before this, its conversation having gone back (githost#742). */
  readonly times: number;
};

/** The most acknowledgments kept of a slot before its session's last. */
const EARLIER_MOST = 4;

/**
 * A session acknowledged a slot's ring at `at`: the slot's last acknowledgment by a session, in place of
 * the one before, which joins `earlier` when it was the same session's (a row and its index entry a line).
 */
function insertAck(
  sql: SqlStorage,
  session: string,
  ack: Acked & { readonly key: string; readonly times: number },
): void {
  sql.exec(
    "INSERT INTO session_acks (key, session, at, fired, before, times) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (key) DO UPDATE SET earlier = CASE WHEN session_acks.session = excluded.session THEN " +
      "json_insert(CASE WHEN json_array_length(session_acks.earlier) >= ? THEN json_remove(session_acks.earlier, '$[0]') " +
      "ELSE session_acks.earlier END, '$[#]', json_object('at', session_acks.at, 'fired', session_acks.fired, " +
      "'before', json(session_acks.before))) ELSE '[]' END, session = excluded.session, at = excluded.at, " +
      "fired = excluded.fired, before = excluded.before, times = excluded.times",
    ack.key,
    session,
    ack.at,
    ack.fired,
    JSON.stringify(ack.before),
    ack.times,
    EARLIER_MOST,
  );
}

type AckRow = {
  key: string;
  at: number;
  fired: string;
  before: string;
  earlier: string;
  times: number;
};
const ACK_COLUMNS = "key, at, fired, before, earlier, times";

const ackOf = (r: AckRow): SessionAck => ({
  key: r.key,
  at: r.at,
  fired: r.fired,
  before: JSON.parse(r.before) as Before,
  earlier: JSON.parse(r.earlier) as Acked[],
  times: r.times,
});

/**
 * What the session acknowledged at or after `since`, the newest `most`, by one seek on the
 * session; those rows go. A slot acknowledged since by another session is that one's, and isn't here.
 */
function takeAcks(
  sql: SqlStorage,
  session: string,
  since: number,
  most: number,
): SessionAck[] {
  return sql
    .exec<AckRow>(
      "DELETE FROM session_acks WHERE key IN (SELECT key FROM session_acks INDEXED BY session_acks_session " +
        "WHERE session = ? AND at >= ? ORDER BY at DESC LIMIT ?) RETURNING " +
        ACK_COLUMNS,
      session,
      since,
      most,
    )
    .toArray()
    .map(ackOf);
}

/** The newest slots a session acknowledged, newest first, at most `most`, by one seek on the session. */
function selectAcks(
  sql: SqlStorage,
  session: string,
  most: number,
): SessionAck[] {
  return sql
    .exec<AckRow>(
      "SELECT " +
        ACK_COLUMNS +
        " FROM session_acks INDEXED BY session_acks_session WHERE session = ? ORDER BY at DESC LIMIT ?",
      session,
      most,
    )
    .toArray()
    .map(ackOf);
}

/**
 * What a slot's acknowledgments say had been seen of it no longer says these facets: their words were
 * taken back (1 row read, and written if they said any).
 */
function forgetSeen(
  sql: SqlStorage,
  key: string,
  gone: (facet: string) => boolean,
): void {
  const row = sql
    .exec<AckRow>(
      "SELECT " + ACK_COLUMNS + " FROM session_acks WHERE key = ?",
      key,
    )
    .toArray()[0];
  if (row === undefined) return;
  const without = <T extends Acked>(a: T): T => {
    const seen = Object.entries(JSON.parse(a.before.seen) as object);
    return {
      ...a,
      before: {
        ...a.before,
        seen: JSON.stringify(
          Object.fromEntries(seen.filter(([facet]) => !gone(facet))),
        ),
      },
    };
  };
  const ack = ackOf(row);
  const before = JSON.stringify(without(ack).before);
  const earlier = JSON.stringify(ack.earlier.map(without));
  if (before === row.before && earlier === row.earlier) return;
  sql.exec(
    "UPDATE session_acks SET before = ?, earlier = ? WHERE key = ?",
    before,
    earlier,
    key,
  );
}

/** The newest `most` a session acknowledged are now session `to`'s. How many. */
function moveAcks(
  sql: SqlStorage,
  session: string,
  to: string,
  most: number,
): number {
  return sql
    .exec(
      "UPDATE session_acks SET session = ? WHERE key IN (SELECT key FROM session_acks INDEXED BY session_acks_session " +
        "WHERE session = ? ORDER BY at DESC LIMIT ?) RETURNING key",
      to,
      session,
      most,
    )
    .toArray().length;
}

/** The slots went (retention): their last acknowledgments go with them. */
function forgetAcks(sql: SqlStorage, keys: readonly string[]): void {
  if (keys.length > 0)
    sql.exec(
      "DELETE FROM session_acks WHERE key IN (SELECT value FROM json_each(?))",
      JSON.stringify(keys),
    );
}

/** Why a slot was put back, and when: its session ended at `at`, or was given it at `at` and lost it. */
type PutBack = {
  readonly at: number;
  readonly lost: boolean;
  /** How often it's been given again as lost, this time included. */
  readonly times: number;
};

/** A slot was put back (1 W). */
function putBack(sql: SqlStorage, key: string, back: PutBack): void {
  sql.exec(
    "INSERT INTO put_back (key, ended_at, lost, times) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET " +
      "ended_at = excluded.ended_at, lost = excluded.lost, times = excluded.times",
    key,
    back.at,
    back.lost ? 1 : 0,
    back.times,
  );
}

/** Whether any slot was put back and not acknowledged since (1 R): hardly ever. */
function anyPutBack(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM put_back LIMIT 1").toArray().length > 0;
}

/** Of these slots, those put back and not acknowledged since. */
function selectPutBack(
  sql: SqlStorage,
  keys: readonly string[],
): Map<string, PutBack> {
  if (keys.length === 0) return new Map();
  return new Map(
    sql
      .exec<{ key: string; at: number; lost: number; times: number }>(
        "SELECT key, ended_at AS at, lost, times FROM put_back WHERE key IN (SELECT value FROM json_each(?))",
        JSON.stringify(keys),
      )
      .toArray()
      .map((r) => [r.key, { at: r.at, lost: r.lost === 1, times: r.times }]),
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

/** The most ended sessions one end lets go of: ends come about as often as sessions begin. */
const ENDED_PRUNE = 5;

/** Ended sessions from before `before` go, a few at a time, by when they ended (wake-ops.ts ended). */
function pruneEnded(sql: SqlStorage, before: number): void {
  sql.exec(
    "DELETE FROM ended_sessions WHERE session IN (SELECT session FROM ended_sessions INDEXED BY ended_sessions_at " +
      "WHERE at < ? LIMIT ?)",
    before,
    ENDED_PRUNE,
  );
}

export type { Acked, Before, PutBack, SessionAck, WakeRow };
export type { AsleepSession };
export {
  anyPutBack,
  clearAsleep,
  clearPutBack,
  insertAck,
  insertEnded,
  clearEnded,
  listenChanges,
  listened,
  mayListen,
  forgetAcks,
  forgetSeen,
  moveAcks,
  pruneEnded,
  putBack,
  selectAcks,
  selectAsleep,
  selectWaits,
  selectEnded,
  selectPutBack,
  takeAcks,
  sayWake,
  setSaid,
  selectLiveWindow,
  selectWake as select,
  setLiveWindow,
  setAsleep,
  setWaits,
  setGone,
  setLost,
  clearTook,
  notHeardSince,
  sleepsOnGoal,
  oweTook,
  slept,
  tookByWindow,
  unsayGone,
  unsayWake,
  wakeMigrations as migrations,
};
