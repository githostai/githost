// The outbox aspect's tables: session moves on their way to each agent's Account, and the send's
// mark. Only this module writes them.
import {
  type SessionAsking,
  sessionAskingOfRow,
} from "@githost/lib/session-asking";
import {
  type SessionFailedTurn,
  sessionFailedTurnOfRow,
} from "@githost/lib/session-failed-turn";
import {
  type SessionSetup,
  sessionSetupOfRow,
} from "@githost/lib/session-setup";
import type { Cause } from "@githost/lib/causes";
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0004 from "../../../migrations/runner-queue/outbox/0004-tables.sql";
import { ranOnOf, type RanOn } from "@githost/lib/agent-model";
import migration0005 from "../../../migrations/runner-queue/outbox/0005-link.sql";
import cut0001 from "../../../migrations/runner-queue/outbox-cut/0001-cut.sql";
import stop0001 from "../../../migrations/runner-queue/outbox-stop/0001-by.sql";
import cause0001 from "../../../migrations/runner-queue/outbox-cause/0001-cause.sql";
import deleted0001 from "../../../migrations/runner-queue/outbox-deleted/0001-deleted.sql";
import work0001 from "../../../migrations/runner-queue/outbox-work/0001-work.sql";
import {
  type DeletedWith,
  deletedWithOf,
} from "@githost/lib/codespace-deleted";
import type { Migration } from "@githost/lib/migrate";
import type { RemoteControlLink } from "@githost/lib/remote-control";
import { linkOfRow } from "../sessions/sessions-sql.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import { readKept } from "../stored.ts";

const outboxMigrations: readonly Migration[] = [
  { aspect: "outbox", version: 4, name: "tables", sql: migration0004 },
  { aspect: "outbox", version: 5, name: "link", sql: migration0005 },
];

/** The outbox's `cut`, in an aspect of its own. */
const cutMigrations: readonly Migration[] = [
  { aspect: "outbox-cut", version: 1, name: "cut", sql: cut0001 },
];

/** The outbox's `by_id`, in an aspect of its own. */
const stopMigrations: readonly Migration[] = [
  { aspect: "outbox-stop", version: 1, name: "by", sql: stop0001 },
];

/** The outbox's `cause`, in an aspect of its own. */
const causeMigrations: readonly Migration[] = [
  { aspect: "outbox-cause", version: 1, name: "cause", sql: cause0001 },
];

/** The outbox's `work`, in an aspect of its own. */
const workMigrations: readonly Migration[] = [
  { aspect: "outbox-work", version: 1, name: "work", sql: work0001 },
];

/** The outbox's `deleted`, in an aspect of its own. */
const deletedMigrations: readonly Migration[] = [
  { aspect: "outbox-deleted", version: 1, name: "deleted", sql: deleted0001 },
];

/** A move as the outbox holds it, before the runner's id is added on the way out. */
interface OutboxMove {
  readonly seq: number;
  readonly session: string;
  readonly agentId: number;
  readonly state: RunnerQueue.SessionState;
  readonly why: string | null;
  /** Why, as a key of lib's causes table; null where none was said. */
  readonly cause: Cause | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly kept: readonly RunnerQueue.KeptWork[] | null;
  /** Asleep on its owner's Claude limit until then (ms); null otherwise. */
  readonly until: number | null;
  /** Its Remote Control link as of the move; null without one. */
  readonly remoteControlUrl: string | null;
  /** Whether that link is live as of the move; null until its runner says. */
  readonly remoteControlLink: RemoteControlLink | null;
  /** What its newest answer really ran on as of the move; null until a turn said. */
  readonly ran: RanOn | null;
  /** The question Claude Code has open in it as of the move; null for none. */
  readonly asking: SessionAsking | null;
  /** How its machine's setup went, as of the move; null for nothing to say. */
  readonly setup: SessionSetup | null;
  /** How its last turn ended, where Claude refused it and it's still up, as of the move; null for no such thing. */
  readonly failedTurn: SessionFailedTurn | null;
  /** The cause it shares with other moves (`runner:<id>:<report>`); null for its own. */
  readonly incident: string | null;
  /** Asleep because its machine stopped under its turn, and how; absent or null for any other move. */
  readonly cut?: string | null | undefined;
  /** Who asked for a stopping move of the runner itself (stopSessions); absent or null for any other. */
  readonly by?: number | null | undefined;
  /** A retire's end in a codespace: what became of the agent's work there; null for any other. */
  readonly work: string | null;
  /** Its codespace was deleted, and what went with it; null for any other move. */
  readonly deleted: DeletedWith | null;
}

type OutboxRow = {
  readonly seq: number;
  readonly session: string;
  readonly agentId: number;
  readonly state: RunnerQueue.SessionState;
  readonly why: string | null;
  readonly cause: Cause | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly kept: string | null;
  readonly until: number | null;
  /** Its Remote Control link as of the move; null without one. */
  readonly remoteControlUrl: string | null;
  readonly remoteControlLink: string | null;
  readonly ran: string | null;
  readonly asking: string | null;
  readonly setup: string | null;
  readonly failedTurn: string | null;
  readonly incident: string | null;
  readonly cut: string | null;
  readonly by: number | null;
  readonly work: string | null;
  readonly deleted: string | null;
};

const COLUMNS =
  "seq, session, agent_id AS agentId, state, why, cause, native_id AS nativeId, workdir, kept, until, " +
  "remote_control_url AS remoteControlUrl, remote_control_link AS remoteControlLink, ran, asking, setup, failed_turn AS failedTurn, incident, cut, by_id AS by, work, deleted";

function insertMove(sql: SqlStorage, move: Omit<OutboxMove, "seq">): number {
  return sql
    .exec<{ readonly seq: number }>(
      "INSERT INTO outbox (session, agent_id, state, why, cause, native_id, workdir, kept, until, remote_control_url, remote_control_link, ran, asking, setup, failed_turn, incident, cut, by_id, work, deleted) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      move.session,
      move.agentId,
      move.state,
      move.why,
      move.cause,
      move.nativeId,
      move.workdir,
      move.kept !== null && move.kept.length > 0
        ? JSON.stringify(move.kept)
        : null,
      move.until,
      move.remoteControlUrl,
      move.remoteControlLink === null
        ? null
        : JSON.stringify(move.remoteControlLink),
      move.ran === null ? null : JSON.stringify(move.ran),
      move.asking === null ? null : JSON.stringify(move.asking),
      move.setup === null ? null : JSON.stringify(move.setup),
      move.failedTurn === null ? null : JSON.stringify(move.failedTurn),
      move.incident,
      move.cut ?? null,
      move.by ?? null,
      move.work,
      move.deleted === null ? null : JSON.stringify(move.deleted),
    )
    .one().seq;
}

/** The oldest moves not yet sent, at most `limit`. */
function selectUnsent(sql: SqlStorage, limit: number): OutboxMove[] {
  return sql
    .exec<OutboxRow>(
      "SELECT " + COLUMNS + " FROM outbox ORDER BY seq LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({
      ...r,
      kept: r.kept === null ? null : readKept(r.kept),
      remoteControlLink: linkOfRow(r.remoteControlLink),
      ran: r.ran === null ? null : (ranOnOf(JSON.parse(r.ran)) ?? null),
      asking: sessionAskingOfRow(r.asking),
      setup: sessionSetupOfRow(r.setup),
      failedTurn: sessionFailedTurnOfRow(r.failedTurn),
      deleted:
        r.deleted === null
          ? null
          : (deletedWithOf(JSON.parse(r.deleted)) ?? null),
    }));
}

/** The sent moves go, through `seq`. */
function deleteThrough(sql: SqlStorage, seq: number): number {
  return sql
    .exec<{ readonly seq: number }>(
      "DELETE FROM outbox WHERE seq <= ? RETURNING seq",
      seq,
    )
    .toArray().length;
}

type StateRow = {
  readonly sendQueued: number;
  readonly failures: number;
  readonly lastError: string | null;
};

const STATE_COLUMNS =
  "send_queued AS sendQueued, failures, last_error AS lastError";

function selectState(sql: SqlStorage): StateRow {
  return (
    sql
      .exec<StateRow>(
        "SELECT " + STATE_COLUMNS + " FROM outbox_state WHERE k = 1",
      )
      .toArray()[0] ?? {
      sendQueued: 0,
      failures: 0,
      lastError: null,
    }
  );
}

/** Set the send's mark; whether it was unset (so the caller queues the one message). */
function markSend(sql: SqlStorage): boolean {
  const before = selectState(sql).sendQueued;
  sql
    .exec<StateRow>(
      "INSERT INTO outbox_state (k, send_queued) VALUES (1, 1) " +
        "ON CONFLICT (k) DO UPDATE SET send_queued = 1 RETURNING " +
        STATE_COLUMNS,
    )
    .toArray();
  return before === 0;
}

function clearSend(sql: SqlStorage): void {
  sql
    .exec<StateRow>(
      "INSERT INTO outbox_state (k, send_queued) VALUES (1, 0) " +
        "ON CONFLICT (k) DO UPDATE SET send_queued = 0 RETURNING " +
        STATE_COLUMNS,
    )
    .toArray();
}

/** A send failed: counted, with why. The count is the backoff's. */
function recordFailure(sql: SqlStorage, error: string): number {
  return sql
    .exec<StateRow>(
      "INSERT INTO outbox_state (k, send_queued, failures, last_error) VALUES (1, 0, 1, ?) " +
        "ON CONFLICT (k) DO UPDATE SET failures = failures + 1, last_error = excluded.last_error " +
        "RETURNING " +
        STATE_COLUMNS,
      error,
    )
    .one().failures;
}

function recordSuccess(sql: SqlStorage): void {
  sql
    .exec<StateRow>(
      "UPDATE outbox_state SET failures = 0, last_error = NULL WHERE k = 1 RETURNING " +
        STATE_COLUMNS,
    )
    .toArray();
}

export type { OutboxMove as Move };
export {
  cutMigrations,
  stopMigrations,
  causeMigrations,
  workMigrations,
  deletedMigrations,
  outboxMigrations as migrations,
  clearSend,
  deleteThrough,
  insertMove,
  markSend,
  recordFailure,
  recordSuccess,
  selectState,
  selectUnsent,
};
