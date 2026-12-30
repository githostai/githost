// The session aspect's DO SQL (migrations/session). At an agent's own object: its
// sessions, their guides and its SessionState row; at an owner's, nothing: an agent's compact
// state, usage and budget as told are its listing row (agents-sql.ts, putListing). Every
// statement reads by a key or an index; the list is a page, and a start moves PRUNE_SESSIONS at most
// to the past (SessionPast).
import type { SessionAsking } from "@githost/lib/session-asking";
import type { SessionFailedTurn } from "@githost/lib/session-failed-turn";
import type { SessionSetup } from "@githost/lib/session-setup";
import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  ModelChoice,
  RanOn,
  RunsOn,
  RunsOnFrom,
} from "@githost/lib/agent-model";
import type * as Inbound from "@githost/lib/inbound";
import type { Migration } from "@githost/lib/migrate";
import { isCause, type Cause } from "@githost/lib/causes";
import type { DeletedWith } from "@githost/lib/codespace-deleted";
import type { RemoteControlLink } from "@githost/lib/remote-control";
import migration0001 from "../../migrations/model-choice/0001-tables.sql";
import session0013 from "../../migrations/session/0013-tables.sql";
import overflowed0001 from "../../migrations/session-overflowed/0001-overflowed.sql";
import overflowed0002 from "../../migrations/session-overflowed/0002-removed.sql";
import overflowed0003 from "../../migrations/session-overflowed/0003-cannot-start.sql";
import link0001 from "../../migrations/session-link/0001-link.sql";
import place0001 from "../../migrations/session-place/0001-githost.sql";
import retiredWork0001 from "../../migrations/session-retired-work/0001-retired-work.sql";
import question0001 from "../../migrations/session-question/0001-since.sql";
import repos0001 from "../../migrations/session-repos/0001-repos.sql";
import offline0001 from "../../migrations/session-offline/0001-offline.sql";
import deletedWith0001 from "../../migrations/session-deleted-with/0001-deleted-with.sql";
import left0001 from "../../migrations/session-left/0001-left.sql";
import from0001 from "../../migrations/session-from/0001-initial.sql";
import limit0001 from "../../migrations/session-limit/0001-limit.sql";
import open0001 from "../../migrations/session-open/0001-indexes.sql";
import open0002 from "../../migrations/session-open/0002-by-ends.sql";
import queued0001 from "../../migrations/session-queued/0001-state.sql";
import turns0001 from "../../migrations/session-turns/0001-marks.sql";
import state0001 from "../../migrations/session-state/0001-no-compact.sql";
import stops0001 from "../../migrations/session-stops/0001-stops-by.sql";
import resting0001 from "../../migrations/session-resting/0001-told.sql";
import machineAsk0001 from "../../migrations/session-machine-ask/0001-ask.sql";
import owed0001 from "../../migrations/session-owed/0001-owed.sql";
import linkTold0001 from "../../migrations/session-link-told/0001-told.sql";
import stopCause0001 from "../../migrations/session-stop-cause/0001-stop-cause.sql";
import moments0001 from "../../migrations/session-moments/0001-gone.sql";
import told0001 from "../../migrations/session-told/0001-told.sql";
import told0002 from "../../migrations/session-told/0002-starter.sql";
import waits0001 from "../../migrations/session-waits/0001-waits.sql";
import type * as Started from "./started.ts";
import asking0001 from "../../migrations/session-asking/0001-asking.sql";
import activityWaits0001 from "../../migrations/session-activity-waits/0001-waits.sql";
import activityStarted0002 from "../../migrations/session-activity-waits/0002-started.sql";
import { isAgentSize, type AgentSize } from "@githost/lib/agent-size";
import { isMachineState, type MachineState } from "@githost/lib/machine-state";
import past0001 from "../../migrations/session-past/0001-past.sql";
import failedTurn0001 from "../../migrations/session-failed-turn/0001-failed-turn.sql";
import setup0001 from "../../migrations/session-setup/0001-setup.sql";
import earlyTry0001 from "../../migrations/session-early-try/0001-early-try.sql";
import earlyTry0002 from "../../migrations/session-early-try/0002-answered.sql";
import wakeAgain0001 from "../../migrations/session-wake-again/0001-wake-again.sql";
import pruned0001 from "../../migrations/session-pruned/0001-gone.sql";
import * as Ending from "./ending.ts";
import * as Session from "./session.ts";

/** The session aspect's migrations, spread into the Domain's list. Append only. */
const sessionMigrations: readonly Migration[] = [
  { aspect: "session", version: 13, name: "tables", sql: session0013 },
  { aspect: "model-choice", version: 1, name: "tables", sql: migration0001 },
  // Why a session is on githost when its computer comes first: a column of Session, an aspect of its own.
  {
    aspect: "session-overflowed",
    version: 1,
    name: "overflowed",
    sql: overflowed0001,
  },
  {
    aspect: "session-overflowed",
    version: 2,
    name: "removed",
    sql: overflowed0002,
  },
  {
    aspect: "session-overflowed",
    version: 3,
    name: "cannot-start",
    sql: overflowed0003,
  },
  // The limit its starter's own set, held for the session's life: a column of Session, an aspect of its own.
  { aspect: "session-limit", version: 1, name: "limit", sql: limit0001 },
  // The open sessions and the last end, by indexes of Session's: an aspect of its own.
  { aspect: "session-open", version: 1, name: "indexes", sql: open0001 },
  { aspect: "session-open", version: 2, name: "by-ends", sql: open0002 },
  // Likewise a column of Session.
  { aspect: "session-link", version: 1, name: "link", sql: link0001 },
  // How long a stopping one has, when it isn't its runner's hour: likewise a column of Session.
  { aspect: "session-stops", version: 1, name: "stops-by", sql: stops0001 },
  // Why it isn't working, as a key of the causes table, filled from its words (ending.ts).
  {
    aspect: "session-stop-cause",
    version: 1,
    name: "stop-cause",
    sql: stopCause0001,
  },
  // One that ended, or was refused a wake, while its runner's words were still read by whoever asked.
  {
    aspect: "session-stop-cause",
    version: 2,
    name: "unnamed",
    run: (storage) => {
      nameCauses(storage.sql);
    },
  },
  // What a session between turns still has going of its own: columns of Session, an aspect of their own.
  {
    aspect: "session-activity-waits",
    version: 1,
    name: "waits",
    sql: activityWaits0001,
  },
  {
    aspect: "session-activity-waits",
    version: 2,
    name: "started",
    sql: activityStarted0002,
  },
];

/**
 * When a conversation that began in an earlier session did (SessionFrom): an aspect of its own, after
 * session's, so it runs on every object whatever numbers that aspect's record holds. Append only.
 */
const fromMigrations: readonly Migration[] = [
  { aspect: "session-from", version: 1, name: "initial", sql: from0001 },
  // SessionState's machine column remade to hold `Queued`: here, after session-from, for the same reason.
  // session's own numbers start at 13, folded from older ones, so an object's record of that aspect
  // may hold a higher number than any file here under another name, and a session/0014 would stop it
  // from starting (MigrationNameError).
  { aspect: "session-queued", version: 1, name: "state", sql: queued0001 },
  // How far each writer's turns are counted (SessionTurnMark): here for the same reason.
  { aspect: "session-turns", version: 1, name: "marks", sql: turns0001 },
  // SessionState no longer keeps a copy of the compact state: after session-queued, which remakes a
  // column of the same table.
  { aspect: "session-state", version: 1, name: "no-compact", sql: state0001 },
  // When its home was told it's between turns: a column of SessionState, after session-state.
  { aspect: "session-resting", version: 1, name: "told", sql: resting0001 },
  // A start held on its person: a column of SessionState, after session-resting.
  {
    aspect: "session-machine-ask",
    version: 1,
    name: "ask",
    sql: machineAsk0001,
  },
  // What its home was last told, and which sessions moved since: columns of SessionState and Session,
  // after session-machine-ask.
  { aspect: "session-told", version: 1, name: "told", sql: told0001 },
  // Why a message would wait, as its Inbox was told (githost#200): a column of SessionState, after session-told.
  { aspect: "session-waits", version: 1, name: "waits", sql: waits0001 },
  // No session moments any more (githost#373): Session's momentToldAt goes, after everything that made it.
  { aspect: "session-moments", version: 1, name: "gone", sql: moments0001 },
  // That its person was told its Remote Control link is down: a column of SessionState, after session-waits.
  { aspect: "session-link-told", version: 1, name: "told", sql: linkTold0001 },
  // What Session.place says (githost/program#494): rows of Session, after everything that made its columns.
  { aspect: "session-place", version: 1, name: "githost", sql: place0001 },
  // The question open in it (githost#760): a column of Session, after session-place.
  { aspect: "session-asking", version: 1, name: "asking", sql: asking0001 },
  // What a retired agent left to save in a codespace (githost/program#474): a column of Session, after session-place.
  {
    aspect: "session-retired-work",
    version: 1,
    name: "retired-work",
    sql: retiredWork0001,
  },
  // That its agent left it for another machine (githost#780): a column of Session, after session-retired-work, which
  // its indexes read.
  { aspect: "session-left", version: 1, name: "left", sql: left0001 },
  // Sessions past those kept as rows of Session (githost#765): an aspect of its own,
  // after everything that makes Session's columns.
  { aspect: "session-past", version: 1, name: "past", sql: past0001 },
  // SessionState no longer says which sessions were let go: after everything that made its columns.
  { aspect: "session-pruned", version: 1, name: "gone", sql: pruned0001 },
  // What somebody has to put right about it (githost#821): a column of SessionState, after session-pruned.
  { aspect: "session-owed", version: 1, name: "owed", sql: owed0001 },
  // When its Inbox wakes it again (githost#815): a column of Session, after session-past.
  {
    aspect: "session-wake-again",
    version: 1,
    name: "wake-again",
    sql: wakeAgain0001,
  },
  // How its machine's setup went (githost#569, githost#314): columns of Session, after session-wake-again.
  { aspect: "session-setup", version: 1, name: "setup", sql: setup0001 },
  // How its last turn failed while it's still up (githost#915): a column of Session, after session-wake-again.
  {
    aspect: "session-failed-turn",
    version: 1,
    name: "failed-turn",
    sql: failedTurn0001,
  },
  // What went with its codespace when that was deleted (githost#860): a column of Session, after session-wake-again.
  {
    aspect: "session-deleted-with",
    version: 1,
    name: "deleted-with",
    sql: deletedWith0001,
  },
  // Since when a question its plugin sent waits (githost#841): a column of Session, after session-deleted-with.
  { aspect: "session-question", version: 1, name: "since", sql: question0001 },
  // Which repositories its start had cloned (githost#237): a column of Session, after session-question.
  { aspect: "session-repos", version: 1, name: "repos", sql: repos0001 },
  // When the computer it sleeps on for being offline left (githost#944): a column of Session, after session-repos.
  { aspect: "session-offline", version: 1, name: "offline", sql: offline0001 },
  // Whom its live session was started for, as the computer's owner was told (githost#1037): a column of SessionState,
  // after everything that remade that table.
  { aspect: "session-told", version: 2, name: "starter", sql: told0002 },
  // A try before its Claude limit resets (githost#1049): a column of Session, after session-offline.
  {
    aspect: "session-early-try",
    version: 1,
    name: "early-try",
    sql: earlyTry0001,
  },
  {
    aspect: "session-early-try",
    version: 2,
    name: "answered",
    sql: earlyTry0002,
  },
];

/**
 * Each session that isn't working and keeps no cause, or only a general one, takes what its words say,
 * as a move does now.
 */
function nameCauses(sql: SqlStorage): void {
  const unnamed = sql
    .exec<{
      id: string;
      state: string;
      endedWhy: string | null;
      wakeRefused: string | null;
      stopCause: string | null;
    }>(
      "SELECT id, state, endedWhy, wakeRefused, stopCause FROM Session " +
        "WHERE coalesce(stopCause, 'ended') IN ('ended', 'start-failed', 'wake-refused') " +
        "AND (state = 'ended' OR (state = 'asleep' AND wakeRefused IS NOT NULL))",
    )
    .toArray();
  for (const s of unnamed) {
    const kept = isCause(s.stopCause) ? s.stopCause : null;
    const cause =
      s.state === "ended"
        ? Ending.causeOfEnd(s.endedWhy ?? "", kept)
        : Ending.causeOfRefusal(s.wakeRefused ?? "", kept);
    if (cause !== kept)
      sql.exec("UPDATE Session SET stopCause = ? WHERE id = ?", cause, s.id);
  }
}

const COLUMNS =
  "accountId, id, runner, runnerOwnerId, harness, state, since, startedAt, startedBy, goal, " +
  "message, renews, resumes, resumed, freshWhy, nativeId, workdir, endedAt, endedWhy, unheardAt, " +
  "goalSetAt, goalSetBy, goalVersion, endedBy, wokenBy, wokenAt, wokenFrom, overflowed, kept, lastMoveSeq, wakeRefused, cause, waitsUntil, " +
  "remoteControlUrl, remoteControlLink, activity, activitySince, activityAt, activityWaits, activityWakeAt, activityStarted, metered, " +
  "model, effort, modelFrom, effortFrom, ranModel, ranEffort, place, wokenAlso, stopsBy, asking, retiredWork, leftAt, wakeAgainAt, deletedWith, setup, questionSince, failedTurn, offlineAt, earlyTry, wokeFrom, answerToldAt";

/** A session row with its guide's columns: the one SELECT every read shares. */
const SELECT =
  "SELECT " +
  COLUMNS.split(", ")
    .map((c) => "s." + c)
    .join(", ") +
  ", s.stopCause, g.role AS gRole, g.program AS gProgram, g.commitId AS gCommit, g.files AS gFiles, " +
  "g.cut AS gCut, g.text AS gText, g.setAt AS gSetAt, g.setBy AS gSetBy " +
  "FROM Session s LEFT JOIN SessionGuide g ON g.accountId = s.accountId AND g.session = s.id ";

const STATE_COLUMNS =
  "accountId, heardAt, listedGeneration, listedDirty, stopped, heldAt, restingSince, " +
  "toldState, toldSince, toldSession, toldCause, toldLast, toldComputer, toldWaits, linkTold, machineAsk, owed, toldStarter";

const LIVE = "('starting', 'running', 'asleep')";
/**
 * Live (starting, running or asleep) as Session's indexes say it (session-open/0002): neither
 * stopping nor ended, by columns only a stop or an end sets, so a move between live states writes
 * no index. `s.` for the reads that join the guide.
 */
const LIVE_BY_ENDS = "endedAt IS NULL AND stoppingAt IS NULL";
const S_LIVE_BY_ENDS = "s.endedAt IS NULL AND s.stoppingAt IS NULL";

function selectSession(
  sql: SqlStorage,
  ref: Session.Ref,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT + "WHERE s.accountId = ? AND s.id = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/** The session that renewed `ref` (its `renews` is ref's id): the newest, if more than one did. */
function selectRenewedBy(
  sql: SqlStorage,
  ref: Session.Ref,
): Session.RenewedBy | null {
  // `+startedAt`: ordered by the bare column, SQLite walks every session by SessionStarted instead of
  // finding the one by SessionRenews.
  const renewer = sql
    .exec<{
      id: string;
      startedAt: number;
      startedBy: number;
      endedAt: number | null;
      endedWhy: string | null;
    }>(
      "SELECT id, startedAt, startedBy, endedAt, endedWhy FROM Session WHERE accountId = ? AND renews = ? " +
        "ORDER BY +startedAt DESC LIMIT 1",
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  if (renewer !== undefined) {
    const { id, startedAt, startedBy, endedAt, endedWhy } = renewer;
    return {
      id,
      startedAt,
      startedBy,
      ended: endedAt === null ? null : { at: endedAt, why: endedWhy ?? "" },
    };
  }
  const past = sql
    .exec<{ renewedBy: string | null }>(
      "SELECT renewedBy FROM SessionPast WHERE accountId = ? AND id = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0]?.renewedBy;
  // Written by putPast alone.
  return past === undefined || past === null
    ? null
    : (JSON.parse(past) as Session.RenewedBy);
}

/** The agent's live session (starting, running or asleep): at most one. */
function selectLive(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT + "WHERE s.accountId = ? AND " + S_LIVE_BY_ENDS + " LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/** The agent's newest session not ended (a renew's new one over the one it stops), if any. */
function selectOpen(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.endedAt IS NULL ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/**
 * The renewal of `ref`: the last of its line, where that one was renewed too. When it was asked to stop, where it was
 * rather than ending by itself: each before the last is in stopping for its own renewal. Undefined where nothing
 * renewed it. `neverWentOn`: it was to go on with the conversation of `ref`, and never ran.
 */
function selectLastRenewal(
  sql: SqlStorage,
  ref: Session.Ref,
):
  | {
      readonly id: string;
      readonly startedAt: number;
      readonly stoppingAt: number | null;
      readonly neverWentOn: boolean;
    }
  | undefined {
  type Renewal = {
    id: string;
    startedAt: number;
    stoppingAt: number | null;
    resumes: string | null;
    nativeId: string | null;
  };
  let last: Renewal | undefined;
  for (;;) {
    // `+startedAt`: as selectRenewedBy, found by SessionRenews.
    const next = sql
      .exec<Renewal>(
        "SELECT id, startedAt, stoppingAt, resumes, nativeId FROM Session WHERE accountId = ? AND renews = ? " +
          "ORDER BY +startedAt DESC LIMIT 1",
        ref.accountId,
        last?.id ?? ref.id,
      )
      .toArray()[0];
    if (next === undefined)
      return last === undefined
        ? undefined
        : {
            id: last.id,
            startedAt: last.startedAt,
            stoppingAt: last.stoppingAt,
            neverWentOn: last.resumes === ref.id && last.nativeId === null,
          };
    last = next;
  }
}

/** When someone asked this ended session to stop; when it ended, for one stopped before that was kept. */
function selectStoppedAt(
  sql: SqlStorage,
  ref: Session.Ref,
): number | undefined {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT coalesce(stoppingAt, endedAt) AS at FROM Session WHERE accountId = ? AND id = ?",
        ref.accountId,
        ref.id,
      )
      .toArray()[0]?.at ?? undefined
  );
}

/** The agent's newest session, of those kept, whatever its state. */
function selectNewest(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/**
 * A session some runner holds, not one on a person's own machine (Machine.onMachine), which has no
 * runner to ask and no folder githost keeps.
 */
const ON_RUNNER = "AND s.runner NOT GLOB 'machine:*' ";

/** The agent's newest session on a runner, whose folder for it is there. */
function selectNewestOnRunner(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? " +
        ON_RUNNER +
        "ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/** The agent's newest session on `runner` that ran, whose work its folder there has. */
function selectLastRanOn(
  sql: SqlStorage,
  accountId: number,
  runner: string,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.runner = ? AND s.nativeId IS NOT NULL " +
        "ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
      runner,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/** The sessions its agent left on githost's own machine and in codespaces (markLeft): one at most for each. */
function selectLeft(
  sql: SqlStorage,
  accountId: number,
): readonly Session.Val[] {
  return sql
    .exec<Session.Row>(
      SELECT + "WHERE s.accountId = ? AND s.leftAt IS NOT NULL",
      accountId,
    )
    .toArray()
    .map(Session.fromRow);
}

/** Whether any of the agent's ended sessions is being saved from githost's own machine (SessionOps.askFolder). */
function isSaving(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM Session WHERE accountId = ? AND retiredWork = 'later' AND place = 'githost' LIMIT 1",
        accountId,
      )
      .toArray().length > 0
  );
}

/** The repositories its start had cloned, `owner/name` each; undefined where it named none. */
function selectRepos(
  sql: SqlStorage,
  ref: Session.Ref,
): readonly string[] | undefined {
  const [row] = sql
    .exec<{ repos: string | null }>(
      "SELECT repos FROM Session WHERE accountId = ? AND id = ?",
      ref.accountId,
      ref.id,
    )
    .toArray();
  if (row === undefined || row.repos === null) return undefined;
  const repos: unknown = JSON.parse(row.repos);
  return Array.isArray(repos)
    ? repos.filter((r) => typeof r === "string")
    : undefined;
}

/** Named as it's started, or taken from the session it goes on from. */
function setRepos(
  sql: SqlStorage,
  ref: Session.Ref,
  repos: readonly string[],
): void {
  sql.exec(
    "UPDATE Session SET repos = ? WHERE accountId = ? AND id = ?",
    JSON.stringify(repos),
    ref.accountId,
    ref.id,
  );
}

/** Its agent goes on somewhere else than where this session, its last there, ran. */
function markLeft(sql: SqlStorage, ref: Session.Ref, now: number): void {
  sql.exec(
    "UPDATE Session SET leftAt = ? WHERE accountId = ? AND id = ? AND leftAt IS NULL",
    now,
    ref.accountId,
    ref.id,
  );
}

/** The agent works on `runner` again, in its folder there: nothing of it is left, or to be saved, any more. */
function clearLeft(sql: SqlStorage, accountId: number, runner: string): void {
  sql.exec(
    "UPDATE Session SET leftAt = NULL, retiredWork = nullif(retiredWork, 'later') " +
      "WHERE accountId = ? AND leftAt IS NOT NULL AND runner = ?",
    accountId,
    runner,
  );
}

/**
 * Whether any session of the agent's ever began, past ones too, so that there may be work of its own on its machine.
 * Wherever it ran: a yes too many keeps a folder, and a no too many deletes the only copy.
 */
function everRan(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 WHERE EXISTS (SELECT 1 FROM Session WHERE accountId = ?1 AND nativeId IS NOT NULL) " +
          "OR EXISTS (SELECT 1 FROM SessionPast WHERE accountId = ?1 AND nativeId IS NOT NULL)",
        accountId,
      )
      .toArray().length > 0
  );
}

/**
 * The session an agent's calls through githost's own door are: its newest whose calls it counts. One
 * that has ended still takes what its last calls cost.
 */
function selectLastMetered(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.metered = 1 ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/** The same activity said again is written at most this often: every call to Claude says one. */
const ACTIVITY_MS = 60_000;

/**
 * What a session was doing at `at`, by its own clock: nothing changes when something newer said
 * otherwise, and since when moves only when the activity does. Whether it was written. The same again within
 * ACTIVITY_MS of the last written isn't written (0 W), so `activityAt` can be that much behind;
 * `newest`, the latest time heard and not written, stands in for it, while it's within that minute of
 * what's stored.
 *
 * `call`: one call to Claude says so, and not a turn. Claude Code makes one after a turn is over, to name
 * what state the session is in, so a call says working only while nothing has said either since the
 * session last came up.
 */
function setActivity(
  sql: SqlStorage,
  ref: Session.Ref,
  said: {
    readonly state: Session.Activity;
    readonly at: number;
    readonly call: boolean;
    /** At an idle turn's end, what it still has going of its own; a working one has none. */
    readonly waits?: Session.Waits | undefined;
    readonly started?: Started.Started | undefined;
    readonly wakeAt?: number | undefined;
  },
  now: number,
  newest: number | null = null,
): ActivityWritten {
  const written = sql
    .exec<{ moved: number }>(
      "UPDATE Session SET activitySince = CASE WHEN activity IS ?1 THEN activitySince ELSE ?2 END, " +
        "activity = ?1, activityAt = ?3, activityWaits = ?9, activityWakeAt = ?10, activityStarted = ?11 " +
        "WHERE accountId = ?4 AND id = ?5 AND (activityAt IS NULL OR activityAt <= ?3) " +
        "AND NOT coalesce(?7 > ?3 AND ?7 >= activityAt AND ?7 < activityAt + ?6, 0) " +
        "AND (activity IS NOT ?1 OR activityWaits IS NOT ?9 OR activityWakeAt IS NOT ?10 OR activityStarted IS NOT ?11 OR activityAt <= ?3 - ?6) " +
        "AND NOT (?8 AND activity IS NOT NULL AND activitySince >= since) " +
        "RETURNING activitySince = ?2 AS moved",
      said.state,
      now,
      said.at,
      ref.accountId,
      ref.id,
      ACTIVITY_MS,
      newest,
      said.call ? 1 : 0,
      said.state === "idle" ? (said.waits ?? null) : null,
      said.state === "idle" ? (said.wakeAt ?? null) : null,
      said.state === "idle" && said.started !== undefined
        ? JSON.stringify(said.started)
        : null,
    )
    .toArray();
  const row = written[0];
  return row === undefined ? "not" : row.moved === 1 ? "moved" : "again";
}

/** What setActivity wrote: nothing, the same activity again, or a new one (its since is `now`). */
type ActivityWritten = "not" | "again" | "moved";

/** When the agent's last session ended, of those kept; null when none has. */
function selectLastEnded(
  sql: SqlStorage,
  accountId: number,
):
  | {
      readonly id: string;
      readonly endedAt: number;
      readonly stopCause: string | null;
      /**
       * 1: no conversation began in it, and it went with its codespace or was called off, so a page says the agent didn't
       * start. One in a window on somebody's computer has begun, as everBegan has it.
       */
      readonly unbegun: number;
    }
  | undefined {
  return sql
    .exec<{
      id: string;
      endedAt: number;
      stopCause: string | null;
      unbegun: number;
    }>(
      "SELECT id, endedAt, stopCause, nativeId IS NULL AND (deletedWith IS NOT NULL OR " +
        "(coalesce(stopCause, '') IN ('stopped', 'called-off') AND runner NOT GLOB 'machine:*')) AS unbegun " +
        "FROM Session WHERE accountId = ? AND endedAt IS NOT NULL ORDER BY endedAt DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
}

/**
 * The agent's compact state, read from its sessions: the newest not ended (a renew's new one over the
 * one it stops), `unheard` for a running one nothing takes for, else `none` since the last ended.
 */
function selectCompact(sql: SqlStorage, accountId: number): Session.Run {
  return compactOf(sql, accountId, selectOpen(sql, accountId));
}

/** selectCompact, from the newest session not ended (selectOpen) where it's read already. */
function compactOf(
  sql: SqlStorage,
  accountId: number,
  open: Session.Val | undefined,
): Session.Run {
  if (open === undefined) {
    const last = selectLastEnded(sql, accountId);
    return {
      state: "none",
      since: last?.endedAt ?? null,
      session: null,
      cause:
        last !== undefined && isCause(last.stopCause) ? last.stopCause : null,
      last: last?.id ?? null,
      ...(last?.unbegun === 1 ? { unbegun: true } : {}),
    };
  }
  // Asleep, it's held by its owner's usage limit until that resets, or by what refused its wake;
  // anything else it does is past that.
  const cause =
    open.state !== "asleep"
      ? null
      : open.waitsUntil !== null
        ? "limit"
        : open.wakeRefused !== null
          ? open.stopCause
          : null;
  return open.state === "running" && open.unheardAt !== null
    ? {
        state: "unheard",
        since: open.unheardAt,
        session: open.id,
        cause,
        last: null,
      }
    : {
        state: open.state,
        since: open.since,
        session: open.id,
        cause,
        last: null,
      };
}

/** Neither stopping nor ended: the agent's one live session (SessionOneLive), and so its open one. */
const isLive = (s: Session.Val): boolean =>
  s.state === "starting" || s.state === "running" || s.state === "asleep";

/** The agent's newest sessions, newest first: at most `limit`. */
function selectNewestFew(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): readonly Session.Val[] {
  return sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? ORDER BY s.startedAt DESC, s.id DESC LIMIT ?",
      accountId,
      limit,
    )
    .toArray()
    .map(Session.fromRow);
}

/** Whether a session of the agent's ever began a conversation, on a runner or in a window on a person's machine. */
function everBegan(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM Session WHERE accountId = ? AND (nativeId IS NOT NULL OR runner GLOB 'machine:*') LIMIT 1",
        accountId,
      )
      .toArray().length > 0
  );
}

/** The agent's newest session that ran on a runner: a conversation was started in it. */
function selectLastRan(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.nativeId IS NOT NULL " +
        ON_RUNNER +
        "ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/**
 * The newest start that was to go on with `from`'s conversation and never ran: ended before its runner
 * said it had begun. What `from` had acknowledged was told to be its (session/left), so the next start
 * takes it from there too (githost#742).
 */
function selectNeverWentOn(
  sql: SqlStorage,
  accountId: number,
  from: Session.Val,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.startedAt >= ? AND s.resumes = ? AND s.nativeId IS NULL " +
        "ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
      from.startedAt,
      from.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/**
 * The goal the agent's last session had, for a start that names none. One on a person's own machine
 * starts without one, so it's passed over unless it was given one since.
 */
function selectLastGoal(
  sql: SqlStorage,
  accountId: number,
): Session.Val["goal"] {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND (s.goal IS NOT NULL OR s.runner NOT GLOB 'machine:*') " +
        "ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? null : Session.fromRow(row).goal;
}

/** A page of the agent's sessions, newest first, started before `before` when given. */
function listSessions(
  sql: SqlStorage,
  accountId: number,
  before: number | null,
  limit: number,
): Session.Val[] {
  return sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.startedAt < ? ORDER BY s.startedAt DESC, s.id DESC LIMIT ?",
      accountId,
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map(Session.fromRow);
}

/** Each column of a session's row as null: what a record kept before the column was there reads as. */
const NO_ROW = Object.fromEntries(
  [...COLUMNS.split(", "), "stopCause"].map((column) => [column, null]),
);

/** A SessionPast row's record as the session it was. */
function pastOf(record: string): Session.Val {
  return Session.fromRow({
    ...NO_ROW,
    ...NO_GUIDE,
    // Written by putPast alone, from a row of Session's.
    ...(JSON.parse(record) as Session.Row),
  });
}

/** The session, kept or past (SessionPast): for reading what it was. A past one never changes. */
function selectEver(
  sql: SqlStorage,
  ref: Session.Ref,
): Session.Val | undefined {
  const kept = selectSession(sql, ref);
  if (kept !== undefined) return kept;
  const past = sql
    .exec<{ record: string }>(
      "SELECT record FROM SessionPast WHERE accountId = ? AND id = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return past === undefined ? undefined : pastOf(past.record);
}

/** listSessions, with the past ones after or among those kept: every session the agent has had. */
function listEver(
  sql: SqlStorage,
  accountId: number,
  before: number | null,
  limit: number,
): Session.Val[] {
  const kept = listSessions(sql, accountId, before, limit);
  const past = sql
    .exec<{ record: string }>(
      "SELECT record FROM SessionPast WHERE accountId = ? AND startedAt < ? " +
        "ORDER BY startedAt DESC, id DESC LIMIT ?",
      accountId,
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map((r) => pastOf(r.record));
  if (past.length === 0) return kept;
  return [...kept, ...past]
    .sort((a, b) =>
      a.startedAt === b.startedAt
        ? a.id < b.id
          ? 1
          : -1
        : b.startedAt - a.startedAt,
    )
    .slice(0, limit);
}

/** Record a session, starting, as `def` says; its goal set at its start by its starter. */
function insertSession(
  sql: SqlStorage,
  def: Session.Def,
  now: number,
): Session.Val {
  sql
    .exec(
      "INSERT INTO Session (" +
        COLUMNS +
        ", limitModels, limitEffort, startKey) VALUES (?, ?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, " +
        "NULL, NULL, ?, ?, 0, NULL, NULL, NULL, NULL, ?, NULL, 0, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?) RETURNING id",
      def.accountId,
      def.id,
      def.runner,
      def.runnerOwnerId,
      Session.HARNESS,
      now,
      now,
      def.startedBy,
      def.goal === null ? null : JSON.stringify(def.goal),
      def.message,
      def.renews,
      def.resumes,
      now,
      def.saidBy ?? def.startedBy,
      def.overflowed ?? null,
      def.cause === undefined || def.cause === null
        ? null
        : JSON.stringify(def.cause),
      def.metered ? 1 : 0,
      def.chosen?.model ?? null,
      def.chosen?.effort ?? null,
      typeof def.chosen?.model === "string" ? "chosen" : null,
      typeof def.chosen?.effort === "string" ? "chosen" : null,
      def.place,
      def.limit?.models === null || def.limit?.models === undefined
        ? null
        : JSON.stringify(def.limit.models),
      def.limit?.effort ?? null,
      def.startKey ?? null,
    )
    .toArray();
  if (def.resumes !== null) goesOnFrom(sql, def, def.resumes);
  const session = selectSession(sql, def);
  if (session === undefined) throw new Error("session: the row just written");
  return session;
}

/**
 * The limit the live session's starter set (its own models and effort as the session began):
 * undefined with no live session, or none set. One row, as selectLive finds it.
 */
function selectLiveLimit(
  sql: SqlStorage,
  accountId: number,
): Session.ModelLimit | undefined {
  const row = sql
    .exec<{ limitModels: string | null; limitEffort: string | null }>(
      "SELECT limitModels, limitEffort FROM Session WHERE accountId = ? AND " +
        LIVE_BY_ENDS +
        " LIMIT 1",
      accountId,
    )
    .toArray()[0];
  if (
    row === undefined ||
    (row.limitModels === null && row.limitEffort === null)
  )
    return undefined;
  return {
    models:
      row.limitModels === null
        ? null
        : (JSON.parse(row.limitModels) as string[]),
    effort: row.limitEffort,
  };
}

/** How long a mod's start is answered as before: its message's retries are long over by then. */
const MOD_START_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** What this agent answered mod start `key`, if it was asked before (and not 30 days ago). */
function selectModStart(
  sql: SqlStorage,
  accountId: number,
  key: string,
): Session.ModStart | undefined {
  return sql
    .exec<{ key: string; session: string | null; why: string | null }>(
      "SELECT key, session, why FROM ModStart WHERE accountId = ? AND key = ?",
      accountId,
      key,
    )
    .toArray()[0];
}

/**
 * Keep what mod start `answer.key` was answered, unless it was answered already (a repeat racing it):
 * then that first answer stands, and is returned. Those past 30 days go.
 */
function insertModStart(
  sql: SqlStorage,
  accountId: number,
  answer: Session.ModStart,
  now: number,
): Session.ModStart {
  sql.exec(
    "DELETE FROM ModStart WHERE accountId = ? AND at < ?",
    accountId,
    now - MOD_START_KEPT_MS,
  );
  sql.exec(
    "INSERT INTO ModStart (accountId, key, session, why, at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (accountId, key) DO NOTHING",
    accountId,
    answer.key,
    answer.session,
    answer.why,
    now,
  );
  return selectModStart(sql, accountId, answer.key) ?? answer;
}

/**
 * How long a running session went without anything taking its messages, and what ended that: a listen,
 * or the state it moved to. Clearing `unheardAt` erases its time, so this line is its only record. It
 * names no one.
 */
function logUnheard(
  ref: Session.Ref,
  unheardAt: number | null,
  until: number,
  cleared: "listen" | Session.State,
): void {
  if (unheardAt === null) return;
  console.info("session/unheard: cleared", {
    agent: ref.accountId,
    session: ref.id,
    ms: Math.max(until - unheardAt, 0),
    cleared,
  });
}

/** What a move may carry beside its state. */
interface SessionMove {
  /** Ending: why. */
  readonly why?: string | null | undefined;
  /** Ending: why, as a key of the causes table; null or absent where nobody named one. */
  readonly cause?: Cause | null | undefined;
  readonly nativeId?: string | null | undefined;
  readonly workdir?: string | null | undefined;
  /** Moving to stopping: who asked (its endedBy). */
  readonly by?: number | undefined;
  /** Moving to stopping: when it ends if its runner hasn't stopped it; absent, an hour on. */
  readonly stopsBy?: number | undefined;
  /** Ending: what its runner kept of its work. */
  readonly kept?: readonly Inbound.KeptWork[] | null | undefined;
  /** A runner's move: what else it says. One githost makes itself says nothing more. */
  readonly said?: SessionMoveSaid | undefined;
  /** The session as this transaction read it already, so it isn't read again. */
  readonly before?: Session.Val | undefined;
}

/** What its runner's move says beside its state, written with it. */
interface SessionMoveSaid {
  /** The move's place in its runner's outbox: one told again, or late, is behind it. */
  readonly seq: number;
  /** Asleep until then on its owner's Claude limit; null otherwise. */
  readonly until: number | null;
  /** Why it can't go on from its sleep; null when nothing holds it. */
  readonly refused: string | null;
  /** With `refused`: the cause its runner named for it; null where it named none. */
  readonly refusedCause: Cause | null;
}

/**
 * Whether its plugin said what the session is doing while it was still coming up, for its first time or for a wake. Its
 * runner says that it runs only afterward, so a short turn can be over by then (githost#981).
 */
function saidComingUp(s: Session.Val): boolean {
  if (s.doing === null) return false;
  if (s.state === "starting") return s.doing.activitySince >= s.startedAt;
  // A wake asked since it went to sleep: what it was doing before that sleep isn't of this time.
  return (
    s.state === "asleep" &&
    s.wokenAt !== null &&
    s.wokenAt > s.since &&
    s.doing.activitySince >= s.wokenAt
  );
}

/**
 * Move a session. Ended is final, and stopping goes only to ended (a late start's answer notes its
 * native id and workdir). The session after, or undefined when nothing changed. Ending lets its
 * guide's text go; which role, program and commit stay.
 */
function moveSession(
  sql: SqlStorage,
  ref: Session.Ref,
  state: Session.State,
  now: number,
  move: SessionMove,
): Session.Val | undefined {
  const before = move.before ?? selectSession(sql, ref);
  if (before === undefined || before.state === "ended") return undefined;
  const to =
    before.state === "stopping" && state !== "ended" ? "stopping" : state;
  const nativeId = move.nativeId ?? null;
  const workdir = move.workdir ?? null;
  if (
    to === before.state &&
    (nativeId === null || nativeId === before.nativeId) &&
    (workdir === null || workdir === before.workdir)
  )
    return undefined;
  const kept =
    move.kept !== undefined && move.kept !== null && move.kept.length > 0
      ? JSON.stringify(move.kept)
      : null;
  const { said } = move;
  const asleep = to === "asleep";
  // It counts from when the session is up, as everything heard of it since then does.
  const doingSince = to === "running" && saidComingUp(before);
  const wakes = to === "running" && before.state === "asleep";
  const written = sql
    .exec<Omit<Session.Row, keyof typeof NO_GUIDE>>(
      // Untold: its home hears of it from the session/told pass, or the next recompact (session-ops.ts).
      "UPDATE Session SET untold = 1, unheardAt = CASE WHEN state = ? OR ? THEN unheardAt ELSE NULL END, " +
        "state = ?, since = CASE WHEN state = ? THEN since ELSE ? END, " +
        "nativeId = coalesce(?, nativeId), workdir = coalesce(?, workdir), " +
        // Only an end sets endedAt, and only a stop stoppingAt: Session's indexes are by them
        // (session-open/0002), so a column named here, even to the same value, rewrites them.
        // Every end sets untold with endedAt (takeUntold).
        (to === "ended" ? "endedAt = ?, endedWhy = ?, " : "") +
        "endedBy = coalesce(endedBy, ?), kept = coalesce(?, kept), " +
        (to === "stopping"
          ? "stoppingAt = coalesce(stoppingAt, ?), stopsBy = coalesce(stopsBy, ?), "
          : "") +
        "lastMoveSeq = coalesce(?, lastMoveSeq), " +
        // How its last turn failed is of the session while it's up: asleep, wakeRefused says it.
        (to === before.state ? "" : "failedTurn = NULL, ") +
        (doingSince ? "activitySince = ?, " : "") +
        "waitsUntil = CASE WHEN ? THEN ? ELSE waitsUntil END, " +
        // Asleep or ended, a try before its limit's reset is over, whatever came of it.
        (to === "asleep" || to === "ended" ? "earlyTry = NULL, " : "") +
        // One that never came up before the reset isn't what this wake is.
        // As it stood before this move.
        (wakes
          ? "earlyTry = CASE WHEN earlyTry > ? THEN earlyTry END, " +
            "wokeFrom = CASE WHEN waitsUntil > ? THEN waitsUntil END, " +
            // Told since it fell asleep, that was of this waking: a quick turn is over before it's said to run.
            "answerToldAt = CASE WHEN answerToldAt > since THEN answerToldAt END, "
          : "") +
        "wakeRefused = CASE WHEN ? THEN ? ELSE wakeRefused END, " +
        "stopCause = CASE WHEN ? THEN ? ELSE stopCause END " +
        "WHERE accountId = ? AND id = ? RETURNING " +
        COLUMNS +
        ", stopCause",
      to,
      // A renew stops it first. Its renewal never started, it's put back, and nothing took for it meanwhile (revert).
      to === "stopping" ? 1 : 0,
      to,
      to,
      now,
      nativeId,
      workdir,
      ...(to === "ended" ? [now, move.why ?? null] : []),
      move.by ?? null,
      kept,
      ...(to === "stopping" ? [now, move.stopsBy ?? null] : []),
      said?.seq ?? null,
      ...(doingSince ? [now] : []),
      said === undefined ? 0 : 1,
      asleep ? (said?.until ?? null) : null,
      ...(wakes ? [now, now] : []),
      said !== undefined && asleep ? 1 : 0,
      said?.refused ?? null,
      to === "ended" || (said !== undefined && asleep) ? 1 : 0,
      to === "ended"
        ? (move.cause ?? null)
        : said?.refused === null
          ? null
          : (said?.refusedCause ?? null),
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  if (to !== before.state && to !== "stopping")
    logUnheard(ref, before.unheardAt, now, to);
  if (to === "ended")
    sql
      .exec(
        "UPDATE SessionGuide SET text = '' WHERE accountId = ? AND session = ? RETURNING session",
        ref.accountId,
        ref.id,
      )
      .toArray();
  if (written === undefined) return undefined;
  // The session as written, without reading it again: its guide is the one read before, which a move
  // changes only by emptying its text at the end.
  const guide =
    before.guide === null || to !== "ended"
      ? before.guide
      : { ...before.guide, text: "" };
  return { ...Session.fromRow({ ...written, ...NO_GUIDE }), guide };
}

/** A session row's guide columns, for a row read without its guide. */
const NO_GUIDE = {
  gRole: null,
  gProgram: null,
  gCommit: null,
  gFiles: null,
  gCut: null,
  gText: null,
  gSetAt: null,
  gSetBy: null,
} as const;

/**
 * When the session's conversation began: as it started, or when an earlier one it goes on with did.
 * Undefined for no such session.
 */
function selectFrom(sql: SqlStorage, ref: Session.Ref): number | undefined {
  return (
    sql
      .exec<{ at: number }>(
        "SELECT min(s.startedAt, coalesce(f.at, s.startedAt)) AS at FROM Session AS s " +
          "LEFT JOIN SessionFrom AS f ON f.accountId = s.accountId AND f.session = s.id " +
          "WHERE s.accountId = ? AND s.id = ?",
        ref.accountId,
        ref.id,
      )
      .toArray()[0]?.at ??
    sql
      .exec<{ began: number }>(
        "SELECT began FROM SessionPast WHERE accountId = ? AND id = ?",
        ref.accountId,
        ref.id,
      )
      .toArray()[0]?.began
  );
}

/** The session's conversation holds something from `at`: it began then, unless it's known to be older. */
function beganBy(sql: SqlStorage, ref: Session.Ref, at: number): void {
  const known = selectFrom(sql, ref);
  if (known === undefined || known <= at) return;
  sql.exec(
    "INSERT INTO SessionFrom (accountId, session, at) VALUES (?, ?, ?) " +
      "ON CONFLICT (accountId, session) DO UPDATE SET at = excluded.at",
    ref.accountId,
    ref.id,
    at,
  );
}

/** The session goes on with `earlier`'s conversation, so it began when that one did. */
function goesOnFrom(sql: SqlStorage, ref: Session.Ref, earlier: string): void {
  // One githost has no record of: how old it was isn't known, so it's taken as older than anything.
  const at = selectFrom(sql, { accountId: ref.accountId, id: earlier }) ?? 0;
  beganBy(sql, ref, at);
}

/**
 * The oldest start of the agent's sessions, but `ref`, of Claude Code's conversation `nativeId`: one
 * resumed on a person's own machine is the same one. Among those kept, at most KEEP_SESSIONS, and those past.
 */
function selectNativeFrom(
  sql: SqlStorage,
  ref: Session.Ref,
  nativeId: string,
): number | undefined {
  const kept = sql
    .exec<{ at: number | null }>(
      "SELECT min(min(s.startedAt, coalesce(f.at, s.startedAt))) AS at FROM Session AS s " +
        "LEFT JOIN SessionFrom AS f ON f.accountId = s.accountId AND f.session = s.id " +
        "WHERE s.accountId = ? AND s.id <> ? AND s.nativeId = ?",
      ref.accountId,
      ref.id,
      nativeId,
    )
    .one().at;
  const past = sql
    .exec<{ at: number | null }>(
      "SELECT min(began) AS at FROM SessionPast WHERE accountId = ? AND nativeId = ?",
      ref.accountId,
      nativeId,
    )
    .one().at;
  if (kept === null || past === null) return kept ?? past ?? undefined;
  return Math.min(kept, past);
}

/**
 * The newest session of Claude Code's conversation `nativeId` on `runner` (a person's machine), if
 * it ended as `why` (githost#315: moved to another window); undefined when the newest ended otherwise,
 * or none is kept.
 */
function selectNewestEndedAs(
  sql: SqlStorage,
  accountId: number,
  nativeId: string,
  runner: string,
  why: string,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.nativeId = ? AND s.runner = ? ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
      nativeId,
      runner,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const session = Session.fromRow(row);
  return session.state === "ended" && session.endedWhy === why
    ? session
    : undefined;
}

/**
 * An ended session running again, as it was before it ended as `why` (githost#315: its window was
 * left, and its person typed there). Ended stays final for every other reason. The session after, or
 * undefined when it hadn't ended so.
 */
function reopenSession(
  sql: SqlStorage,
  ref: Session.Ref,
  why: string,
  now: number,
): Session.Val | undefined {
  const reopened = sql
    .exec(
      "UPDATE Session SET state = 'running', since = ?, endedAt = NULL, endedWhy = NULL, stopCause = NULL, " +
        "endedBy = NULL, unheardAt = NULL WHERE accountId = ? AND id = ? AND state = 'ended' " +
        "AND endedWhy = ? RETURNING id",
      now,
      ref.accountId,
      ref.id,
      why,
    )
    .toArray();
  return reopened.length === 0 ? undefined : selectSession(sql, ref);
}

/**
 * A resuming session's runner answered: it resumed (`why` "resumed"), or started fresh and why. Its
 * first answer stands; a later running move's why is about something else.
 */
function setResumed(sql: SqlStorage, ref: Session.Ref, why: string): void {
  const fresh = why.startsWith("fresh: ");
  const answered =
    sql
      .exec(
        "UPDATE Session SET resumed = ?, freshWhy = ? WHERE accountId = ? AND id = ? " +
          "AND resumes IS NOT NULL AND resumed IS NULL RETURNING id",
        why === "resumed" ? 1 : 0,
        why === "resumed" ? null : fresh ? why.slice(7) : why,
        ref.accountId,
        ref.id,
      )
      .toArray().length > 0;
  // A conversation of its own, after all: it holds nothing of the one it was to resume.
  if (answered && fresh)
    sql.exec(
      "DELETE FROM SessionFrom WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.id,
    );
}

/** Note the outbox seq of a move told: true when it's past the last one (the move is new). */
function advanceMoveSeq(
  sql: SqlStorage,
  ref: Session.Ref,
  seq: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE Session SET lastMoveSeq = ? WHERE accountId = ? AND id = ? AND lastMoveSeq < ? " +
          "RETURNING id",
        seq,
        ref.accountId,
        ref.id,
        seq,
      )
      .toArray().length > 0
  );
}

/**
 * The agent's newest session's goal is `by` versions on: the next one set isn't under a version its
 * transcript already holds.
 */
function goalPast(sql: SqlStorage, accountId: number, by: number): void {
  const newest = selectNewest(sql, accountId);
  if (newest !== undefined)
    sql.exec(
      "UPDATE Session SET goalVersion = goalVersion + ? WHERE accountId = ? AND id = ?",
      by,
      accountId,
      newest.id,
    );
}

/** What became of what an ended session hadn't pushed; `why`, as its page says a retired agent's: null keeps its own. */
function setRetiredWork(
  sql: SqlStorage,
  ref: Session.Ref,
  work: Inbound.RetiredWork,
  why: string | null,
): void {
  sql.exec(
    "UPDATE Session SET retiredWork = ?, endedWhy = coalesce(?, endedWhy) WHERE accountId = ? AND id = ? AND state = 'ended'",
    work,
    why,
    ref.accountId,
    ref.id,
  );
}

/** Its codespace was deleted, and what went with it: kept as first said, since that happens once. */
function setDeletedWith(
  sql: SqlStorage,
  ref: Session.Ref,
  deleted: DeletedWith,
): void {
  sql.exec(
    "UPDATE Session SET deletedWith = ? WHERE accountId = ? AND id = ? AND state = 'ended' AND deletedWith IS NULL",
    JSON.stringify(deleted),
    ref.accountId,
    ref.id,
  );
}

/** Nothing is asked of its work any more: why is how a retired agent's came out, null keeps its own. */
function clearRetiredWork(
  sql: SqlStorage,
  ref: Session.Ref,
  why: string | null,
): void {
  sql.exec(
    "UPDATE Session SET retiredWork = NULL, endedWhy = coalesce(?, endedWhy) WHERE accountId = ? AND id = ? AND state = 'ended'",
    why,
    ref.accountId,
    ref.id,
  );
}

/** What became of its work, as its runner said it after it had ended. */
function setKept(
  sql: SqlStorage,
  ref: Session.Ref,
  kept: readonly Inbound.KeptWork[],
): void {
  sql.exec(
    "UPDATE Session SET kept = ? WHERE accountId = ? AND id = ?",
    JSON.stringify(kept),
    ref.accountId,
    ref.id,
  );
}

/** What a goal set anew carries. */
interface SessionGoalSet {
  readonly goal: Session.Goal | null;
  readonly message: string | null;
  readonly by: number;
  readonly now: number;
}

/** A live session's goal and first words, set anew: the session after, or undefined if not live. */
function setGoal(
  sql: SqlStorage,
  ref: Session.Ref,
  set: SessionGoalSet,
): Session.Val | undefined {
  const done = sql
    .exec(
      "UPDATE Session SET goal = ?, message = ?, goalSetAt = ?, goalSetBy = ?, " +
        "goalVersion = goalVersion + 1 WHERE accountId = ? AND id = ? AND state IN " +
        LIVE +
        " RETURNING id",
      set.goal === null ? null : JSON.stringify(set.goal),
      set.message,
      set.now,
      set.by,
      ref.accountId,
      ref.id,
    )
    .toArray();
  return done.length === 0 ? undefined : selectSession(sql, ref);
}

/** A running session nothing takes deliveries for: true when newly so. */
function markUnheard(sql: SqlStorage, ref: Session.Ref, now: number): boolean {
  return (
    sql
      .exec(
        "UPDATE Session SET unheardAt = ? WHERE accountId = ? AND id = ? AND state = 'running' " +
          "AND unheardAt IS NULL RETURNING id",
        now,
        ref.accountId,
        ref.id,
      )
      .toArray().length > 0
  );
}

/**
 * Something woke it: `by` at `now` ("Woken by …"), or null, no one's act, with what of theirs it names,
 * and what else woke it beside. True when the live session took it.
 */
function markWoken(
  sql: SqlStorage,
  ref: Session.Ref,
  by: number | null,
  now: number,
  from: Inbound.WakeFrom | null = null,
  also: Session.WokenAlso | null = null,
): boolean {
  return (
    sql
      .exec(
        "UPDATE Session SET wokenBy = ?, wokenAt = ?, wokenFrom = ?, wokenAlso = ? WHERE accountId = ? AND id = ? " +
          "AND state IN " +
          LIVE +
          " RETURNING id",
        by,
        now,
        from === null ? null : JSON.stringify(from),
        also === null ? null : JSON.stringify(also),
        ref.accountId,
        ref.id,
      )
      .toArray().length > 0
  );
}

/**
 * The wake it was asked came to nothing: no longer woken by anyone. `tried`: it was given what it was
 * woken for and never took it, so its sleep counts from that wake (session-ops.ts triedAlready). From
 * the wake, not from giving up: what came in between has had no try of its own.
 */
function clearWoken(sql: SqlStorage, ref: Session.Ref, tried: boolean): void {
  sql
    .exec(
      "UPDATE Session SET wokenBy = NULL, wokenAt = NULL, wokenFrom = NULL, wokenAlso = NULL, " +
        "since = CASE WHEN ? THEN wokenAt ELSE since END " +
        "WHERE accountId = ? AND id = ? AND wokenAt IS NOT NULL RETURNING id",
      tried ? 1 : 0,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** Its deliveries are taken again: no longer unheard. True when it was. */
function markHeard(sql: SqlStorage, ref: Session.Ref): boolean {
  return (
    sql
      .exec(
        "UPDATE Session SET unheardAt = NULL WHERE accountId = ? AND id = ? AND unheardAt IS NOT NULL " +
          "RETURNING id",
        ref.accountId,
        ref.id,
      )
      .toArray().length > 0
  );
}

/** Its runner refused to wake it, and why; null once it has run and slept again. */
function setWakeRefused(
  sql: SqlStorage,
  ref: Session.Ref,
  why: string | null,
  cause: Cause | null,
): void {
  sql
    .exec(
      "UPDATE Session SET wakeRefused = ?, stopCause = ?, untold = 1 WHERE accountId = ? AND id = ? RETURNING id",
      why,
      why === null ? null : cause,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** How a try before its Claude limit resets stands (Session.Val.earlyTry). */
function setEarlyTry(
  sql: SqlStorage,
  ref: Session.Ref,
  earlyTry: number | null,
): void {
  sql
    .exec(
      "UPDATE Session SET earlyTry = ? WHERE accountId = ? AND id = ? RETURNING id",
      earlyTry,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** Its home is told that Claude answered it (Session.Val.answerToldAt). */
function setAnswerTold(sql: SqlStorage, ref: Session.Ref, at: number): void {
  sql
    .exec(
      "UPDATE Session SET answerToldAt = ? WHERE accountId = ? AND id = ? RETURNING id",
      at,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** When its Inbox wakes it again if nothing takes what waits; null: it won't, or needn't. */
function setWakeAgainAt(
  sql: SqlStorage,
  ref: Session.Ref,
  at: number | null,
): void {
  sql
    .exec(
      "UPDATE Session SET wakeAgainAt = ? WHERE accountId = ? AND id = ? RETURNING id",
      at,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** Asleep until `until` on its owner's Claude limit; null once that's over, or it ran. */
function setWaitsUntil(
  sql: SqlStorage,
  ref: Session.Ref,
  until: number | null,
): void {
  sql
    .exec(
      "UPDATE Session SET waitsUntil = ? WHERE accountId = ? AND id = ? RETURNING id",
      until,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/**
 * Put a renewed session back as it was (its renew undone): only from stopping. Running, it's still marked if nothing
 * took what was sent to it before the renew: restarting it is what failed (githost#981).
 */
function revertSession(
  sql: SqlStorage,
  ref: Session.Ref,
  state: Session.State,
  since: number,
): void {
  sql
    .exec(
      "UPDATE Session SET untold = 1, state = ?, since = ?, endedBy = NULL, stoppingAt = NULL, stopsBy = NULL, " +
        "unheardAt = CASE WHEN ? THEN unheardAt ELSE NULL END WHERE accountId = ? AND id = ? " +
        "AND state = 'stopping' RETURNING id",
      state,
      since,
      state === "running" ? 1 : 0,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** What a role set carries: the guide, and who set it when. */
interface SessionGuideSet {
  readonly role: string;
  readonly program: string;
  readonly commit: string;
  readonly files: readonly string[];
  readonly cut: boolean;
  readonly text: string;
  readonly by: number;
  readonly now: number;
}

/**
 * Record (or set anew) a session's role and guide. Set anew, its setAt is later than the last one's
 * even within the same millisecond (MAX(now, last + 1)): what the plugin says the role by.
 */
function upsertGuide(
  sql: SqlStorage,
  ref: Session.Ref,
  set: SessionGuideSet,
): void {
  sql
    .exec(
      "INSERT INTO SessionGuide (accountId, session, role, program, commitId, files, cut, text, " +
        "setAt, setBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (accountId, session) DO " +
        "UPDATE SET role = excluded.role, program = excluded.program, commitId = excluded.commitId, " +
        "files = excluded.files, cut = excluded.cut, text = excluded.text, " +
        "setAt = MAX(excluded.setAt, SessionGuide.setAt + 1), setBy = excluded.setBy RETURNING setAt",
      ref.accountId,
      ref.id,
      set.role,
      set.program,
      set.commit,
      JSON.stringify(set.files),
      set.cut ? 1 : 0,
      set.text,
      set.now,
      set.by,
    )
    .toArray();
}

/**
 * A session's start or recast still being prepared from the agent's queue (session/prepare): the
 * role whose guide is still to be read, as `by` may, then a start's runner job (JSON, as the ops
 * write it). Gone once both are done.
 */
interface SessionPrepare {
  readonly session: string;
  readonly byId: number;
  readonly byLogin: string;
  /** The starter's owner (an agent's), null for a person: where the Repo finds its standing. */
  readonly byOwner: number | null;
  /** The role whose guide is still to be read; undefined once read, or when there's none. */
  readonly role:
    | { readonly program: string; readonly role: string }
    | undefined;
  /** The runner job still to queue, JSON; undefined for a recast, or once queued. */
  readonly job: string | undefined;
  /** A recast asked at this time, whose line and wake follow its guide; undefined for a start. */
  readonly recast: { readonly at: number; readonly was: string } | undefined;
  /**
   * What the agent that started it may start agents on (its own `models` and `effort`), for what
   * the start is filled in with; undefined where nothing limits it, as for a person's start.
   */
  readonly limit?: Session.ModelLimit | undefined;
  readonly askedAt: number;
  readonly giveUpAt: number;
}

type SessionPrepareRow = {
  readonly session: string;
  readonly byId: number;
  readonly byLogin: string;
  readonly byOwner: number | null;
  readonly role: string | null;
  readonly program: string | null;
  readonly job: string | null;
  readonly recastAt: number | null;
  readonly recastWas: string | null;
  readonly limitModels: string | null;
  readonly limitEffort: string | null;
  readonly askedAt: number;
  readonly giveUpAt: number;
};

/** The session's preparation still to do, if any. */
function selectPrepare(
  sql: SqlStorage,
  ref: Session.Ref,
): SessionPrepare | undefined {
  const row = sql
    .exec<SessionPrepareRow>(
      "SELECT session, byId, byLogin, byOwner, role, program, job, recastAt, recastWas, " +
        "limitModels, limitEffort, askedAt, giveUpAt " +
        "FROM SessionPrepare WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  return {
    session: row.session,
    byId: row.byId,
    byLogin: row.byLogin,
    byOwner: row.byOwner,
    role:
      row.role === null || row.program === null
        ? undefined
        : { program: row.program, role: row.role },
    job: row.job ?? undefined,
    recast:
      row.recastAt === null
        ? undefined
        : { at: row.recastAt, was: row.recastWas ?? "" },
    limit:
      row.limitModels === null && row.limitEffort === null
        ? undefined
        : {
            models:
              row.limitModels === null
                ? null
                : (JSON.parse(row.limitModels) as string[]),
            effort: row.limitEffort,
          },
    askedAt: row.askedAt,
    giveUpAt: row.giveUpAt,
  };
}

/** Write the session's preparation as it stands now (a new one, or what's left of one). */
function upsertPrepare(
  sql: SqlStorage,
  ref: Session.Ref,
  p: SessionPrepare,
): void {
  sql.exec(
    "INSERT INTO SessionPrepare (accountId, session, byId, byLogin, byOwner, role, program, " +
      "job, recastAt, recastWas, limitModels, limitEffort, askedAt, giveUpAt) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (accountId, session) DO UPDATE SET byId = excluded.byId, byLogin = excluded.byLogin, " +
      "byOwner = excluded.byOwner, " +
      "role = excluded.role, program = excluded.program, job = excluded.job, " +
      "recastAt = excluded.recastAt, recastWas = excluded.recastWas, " +
      "limitModels = excluded.limitModels, limitEffort = excluded.limitEffort, askedAt = excluded.askedAt, " +
      "giveUpAt = excluded.giveUpAt",
    ref.accountId,
    ref.id,
    p.byId,
    p.byLogin,
    p.byOwner,
    p.role?.role ?? null,
    p.role?.program ?? null,
    p.job ?? null,
    p.recast?.at ?? null,
    p.recast?.was ?? null,
    p.limit?.models === null || p.limit?.models === undefined
      ? null
      : JSON.stringify(p.limit.models),
    p.limit?.effort ?? null,
    p.askedAt,
    p.giveUpAt,
  );
}

/** The session's preparation done, or let go. */
function deletePrepare(sql: SqlStorage, ref: Session.Ref): void {
  sql.exec(
    "DELETE FROM SessionPrepare WHERE accountId = ? AND session = ?",
    ref.accountId,
    ref.id,
  );
}

/** The start key a start by hand recorded on the session; undefined for any other. */
function selectStartKey(sql: SqlStorage, ref: Session.Ref): string | undefined {
  return (
    sql
      .exec<{ startKey: string | null }>(
        "SELECT startKey FROM Session WHERE accountId = ? AND id = ?",
        ref.accountId,
        ref.id,
      )
      .toArray()[0]?.startKey ?? undefined
  );
}

/** Who turned the agent's Remote Control on (migrations/session); undefined while it's off. */
function selectRemoteControlBy(
  sql: SqlStorage,
  accountId: number,
): number | undefined {
  return sql
    .exec<{
      setBy: number;
    }>("SELECT setBy FROM RemoteControl WHERE accountId = ?", accountId)
    .toArray()[0]?.setBy;
}

/** Whether the agent's sessions run under Remote Control. */
function selectRemoteControl(sql: SqlStorage, accountId: number): boolean {
  return selectRemoteControlBy(sql, accountId) !== undefined;
}

/** Turn the agent's Remote Control on (by a person, at a time) or off. */
function setRemoteControl(
  sql: SqlStorage,
  accountId: number,
  on: { readonly by: number; readonly at: number } | undefined,
): void {
  if (on === undefined) {
    sql.exec("DELETE FROM RemoteControl WHERE accountId = ?", accountId);
    return;
  }
  sql.exec(
    "INSERT INTO RemoteControl (accountId, setBy, setAt) VALUES (?, ?, ?) " +
      "ON CONFLICT (accountId) DO UPDATE SET setBy = excluded.setBy, setAt = excluded.setAt",
    accountId,
    on.by,
    on.at,
  );
}

/** The model and effort chosen for the agent, each null when nobody chose. */
function selectModelChoice(sql: SqlStorage, accountId: number): ModelChoice {
  return (
    sql
      .exec<{ model: string | null; effort: string | null }>(
        "SELECT model, effort FROM ModelChoice WHERE accountId = ?",
        accountId,
      )
      .toArray()[0] ?? { model: null, effort: null }
  );
}

/** Keep what was chosen for the agent, by whom and when. */
function setModelChoice(
  sql: SqlStorage,
  accountId: number,
  choice: ModelChoice,
  by: number,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ModelChoice (accountId, model, effort, setBy, setAt) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (accountId) DO UPDATE SET model = excluded.model, effort = excluded.effort, " +
      "setBy = excluded.setBy, setAt = excluded.setAt",
    accountId,
    choice.model,
    choice.effort,
    by,
    now,
  );
}

/** Fill in what a starting session still has neither from a choice nor from a nearer source. */
function fillRunsOn(
  sql: SqlStorage,
  ref: Session.Ref,
  runs: ModelChoice,
  from: RunsOnFrom,
): void {
  sql.exec(
    "UPDATE Session SET " +
      "modelFrom = CASE WHEN model IS NULL AND ?1 IS NOT NULL THEN ?3 ELSE modelFrom END, " +
      "effortFrom = CASE WHEN effort IS NULL AND ?2 IS NOT NULL THEN ?3 ELSE effortFrom END, " +
      "model = coalesce(model, ?1), effort = coalesce(effort, ?2) " +
      "WHERE accountId = ?4 AND id = ?5 AND state = 'starting'",
    runs.model,
    runs.effort,
    from,
    ref.accountId,
    ref.id,
  );
}

/** What the agent's newest session that says so runs, or ran, on; undefined when none does. */
function selectRunsOn(sql: SqlStorage, accountId: number): RunsOn | undefined {
  return sql
    .exec<RunsOn & Record<string, string>>(
      "SELECT model, effort FROM Session WHERE accountId = ? AND model IS NOT NULL " +
        "AND effort IS NOT NULL ORDER BY startedAt DESC, id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
}

/** Note a live session's Remote Control link: whether it's new to it. */
function setRemoteControlUrl(
  sql: SqlStorage,
  ref: Session.Ref,
  url: string,
): boolean {
  return (
    sql.exec(
      "UPDATE Session SET remoteControlUrl = ? WHERE accountId = ? AND id = ? " +
        "AND state != 'ended' AND remoteControlUrl IS NOT ?",
      url,
      ref.accountId,
      ref.id,
      url,
    ).rowsWritten > 0
  );
}

/** Note whether a session's Remote Control link is live: whether that's new to it. */
function setRemoteControlLink(
  sql: SqlStorage,
  ref: Session.Ref,
  link: RemoteControlLink,
): boolean {
  const said = JSON.stringify(link);
  return (
    sql.exec(
      "UPDATE Session SET remoteControlLink = ? WHERE accountId = ? AND id = ? " +
        "AND state != 'ended' AND remoteControlLink IS NOT ?",
      said,
      ref.accountId,
      ref.id,
      said,
    ).rowsWritten > 0
  );
}

/** Note how a running session's last turn failed, or that it's past that: whether that's new to it. */
function setFailedTurn(
  sql: SqlStorage,
  ref: Session.Ref,
  failed: SessionFailedTurn | null,
): boolean {
  const said = failed === null ? null : JSON.stringify(failed);
  return (
    sql.exec(
      "UPDATE Session SET failedTurn = ? WHERE accountId = ? AND id = ? AND failedTurn IS NOT ?",
      said,
      ref.accountId,
      ref.id,
      said,
    ).rowsWritten > 0
  );
}

/** Note how its machine's setup went, or that there's nothing to say. */
function setSetup(
  sql: SqlStorage,
  ref: Session.Ref,
  setup: SessionSetup | null,
): void {
  sql.exec(
    "UPDATE Session SET setup = ? WHERE accountId = ? AND id = ?",
    setup === null ? null : JSON.stringify(setup),
    ref.accountId,
    ref.id,
  );
}

/** Note that its agent is told its setup stopped at `failed`: whether that's not what it was last told. */
function setSetupTold(
  sql: SqlStorage,
  ref: Session.Ref,
  failed: string,
): boolean {
  return (
    sql.exec(
      "UPDATE Session SET setupTold = ? WHERE accountId = ? AND id = ? AND setupTold IS NOT ?",
      failed,
      ref.accountId,
      ref.id,
      failed,
    ).rowsWritten > 0
  );
}

/** When the computer a session sleeps on for being offline left: whether that's new to it. */
function setOfflineAt(
  sql: SqlStorage,
  ref: Session.Ref,
  leftAt: number,
): boolean {
  return (
    sql.exec(
      "UPDATE Session SET offlineAt = ? WHERE accountId = ? AND id = ? AND offlineAt IS NOT ?",
      leftAt,
      ref.accountId,
      ref.id,
      leftAt,
    ).rowsWritten > 0
  );
}

/** Since when a question its plugin sent waits for somebody in a session, or null: whether that's new to it. */
function setQuestionSince(
  sql: SqlStorage,
  ref: Session.Ref,
  since: number | null,
): boolean {
  return (
    sql.exec(
      "UPDATE Session SET questionSince = ? WHERE accountId = ? AND id = ? AND questionSince IS NOT ?",
      since,
      ref.accountId,
      ref.id,
      since,
    ).rowsWritten > 0
  );
}

/** Note the question Claude Code has open in a session, or that none is: whether that's new to it. */
function setAsking(
  sql: SqlStorage,
  ref: Session.Ref,
  asking: SessionAsking | null,
): boolean {
  const said = asking === null ? null : JSON.stringify(asking);
  return (
    sql.exec(
      "UPDATE Session SET asking = ? WHERE accountId = ? AND id = ? AND asking IS NOT ?",
      said,
      ref.accountId,
      ref.id,
      said,
    ).rowsWritten > 0
  );
}

/** Note what a session's newest answer ran on: whether that's new to it. */
function setRan(sql: SqlStorage, ref: Session.Ref, ran: RanOn): boolean {
  return (
    sql.exec(
      "UPDATE Session SET ranModel = ?, ranEffort = ? WHERE accountId = ? AND id = ? " +
        "AND (ranModel IS NOT ? OR ranEffort IS NOT ?)",
      ran.model,
      ran.effort,
      ref.accountId,
      ref.id,
      ran.model,
      ran.effort,
    ).rowsWritten > 0
  );
}

/** A session's role cleared: it runs with no guide. */
function clearGuide(sql: SqlStorage, ref: Session.Ref): void {
  sql
    .exec(
      "DELETE FROM SessionGuide WHERE accountId = ? AND session = ? RETURNING session",
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** How far each of `writers`' turns on the session are counted: a key read for each; absent, none. */
function selectTurnMarks(
  sql: SqlStorage,
  ref: Session.Ref,
  writers: readonly string[],
): ReadonlyMap<string, number> {
  if (writers.length === 0) return new Map();
  return new Map(
    sql
      .exec<{ writer: string; upTo: number }>(
        "SELECT writer, upTo FROM SessionTurnMark WHERE accountId = ? AND session = ? " +
          "AND writer IN (SELECT value FROM json_each(?))",
        ref.accountId,
        ref.id,
        JSON.stringify(writers),
      )
      .toArray()
      .map((r) => [r.writer, r.upTo]),
  );
}

/** Each writer's turns on the session are counted up to `upTo`, if that's further than they were. */
function raiseTurnMarks(
  sql: SqlStorage,
  ref: Session.Ref,
  marks: ReadonlyMap<string, number>,
): void {
  if (marks.size === 0) return;
  sql
    .exec(
      "INSERT INTO SessionTurnMark (accountId, session, writer, upTo) " +
        "SELECT ?, ?, value ->> '$[0]', value ->> '$[1]' FROM json_each(?) WHERE true " +
        "ON CONFLICT (accountId, session, writer) DO UPDATE SET upTo = excluded.upTo " +
        "WHERE excluded.upTo > upTo RETURNING writer",
      ref.accountId,
      ref.id,
      JSON.stringify([...marks]),
    )
    .toArray();
}

/** The marks of sessions no longer kept (pruneSessions), in one statement. */
function forgetTurnMarks(
  sql: SqlStorage,
  accountId: number,
  sessions: readonly string[],
): void {
  if (sessions.length === 0) return;
  sql
    .exec(
      "DELETE FROM SessionTurnMark WHERE accountId = ? AND session IN (SELECT value FROM json_each(?)) " +
        "RETURNING session",
      accountId,
      JSON.stringify(sessions),
    )
    .toArray();
}

/**
 * Keep the newest KEEP_SESSIONS as rows of Session: up to PRUNE_SESSIONS ended ones past them move to
 * SessionPast, where they stay (githost#765). One its agent left (markLeft) stays a row, for a retire to ask
 * for its folder and its token to save it. `askedOf` says whose computer one ran on, which the
 * machine aspect keeps. The moved ones' ids.
 */
function pruneSessions(
  sql: SqlStorage,
  accountId: number,
  askedOf: (session: string) => number | null,
): readonly string[] {
  const going = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.endedAt IS NOT NULL AND s.leftAt IS NULL " +
        "ORDER BY s.startedAt DESC, s.id DESC LIMIT ? OFFSET ?",
      accountId,
      Session.PRUNE_SESSIONS,
      Session.KEEP_SESSIONS,
    )
    .toArray();
  if (going.length === 0) return [];
  // Each is written before any goes: one may have renewed another.
  for (const row of going) putPast(sql, row, askedOf(row.id));
  const ids = going.map((row) => row.id);
  for (const [table, key] of [
    ["Session", "id"],
    ["SessionGuide", "session"],
    ["SessionFrom", "session"],
  ] as const)
    sql.exec(
      "DELETE FROM " +
        table +
        " WHERE accountId = ? AND " +
        key +
        " IN (SELECT value FROM json_each(?))",
      accountId,
      JSON.stringify(ids),
    );
  return ids;
}

/** A row of Session's as a past one, while it's still there. */
function putPast(
  sql: SqlStorage,
  row: Session.Row,
  askedId: number | null,
): void {
  const ref = { accountId: row.accountId, id: row.id };
  const renewedBy = selectRenewedBy(sql, ref);
  sql.exec(
    "INSERT INTO SessionPast (accountId, id, startedAt, began, askedId, nativeId, renewedBy, record) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    row.accountId,
    row.id,
    row.startedAt,
    selectFrom(sql, ref) ?? row.startedAt,
    askedId,
    row.nativeId,
    renewedBy === null ? null : JSON.stringify(renewedBy),
    JSON.stringify(row),
  );
}

/** Whose computer a past session ran on; undefined where it isn't a past one, or ran on none. */
function selectPastAsked(
  sql: SqlStorage,
  ref: Session.Ref,
): number | undefined {
  return (
    sql
      .exec<{ askedId: number | null }>(
        "SELECT askedId FROM SessionPast WHERE accountId = ? AND id = ?",
        ref.accountId,
        ref.id,
      )
      .toArray()[0]?.askedId ?? undefined
  );
}

/** The agent's SessionState row, made on first use: nothing heard, nothing told. */
function ensureState(sql: SqlStorage, accountId: number): Session.StateRow {
  const kept = selectState(sql, accountId);
  if (kept !== undefined) return kept;
  return sql
    .exec<Session.StateRow>(
      "INSERT INTO SessionState (" +
        STATE_COLUMNS +
        ") VALUES (?, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) RETURNING " +
        STATE_COLUMNS,
      accountId,
    )
    .one();
}

/** The agent's SessionState row, if it has one. */
function selectState(
  sql: SqlStorage,
  accountId: number,
): Session.StateRow | undefined {
  return sql
    .exec<Session.StateRow>(
      "SELECT " + STATE_COLUMNS + " FROM SessionState WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

/** What a change of the agent's compact state writes, on its one row: its marks, when one changes. */
interface SessionStateChange {
  /** What its home is told stopped it (JSON), or null. */
  readonly stopped: string | null;
  readonly heldAt: number | null;
  /** What its home is told now, when it's told: its told columns are set to it. */
  readonly told: Session.Told | undefined;
  /** The owner is to hear where it runs: the listed mark is set, and the generation goes up. */
  readonly listed: boolean;
  /** Whom the session is for that the owner is to hear of, kept where `listed`. */
  readonly starter: number | null;
}

/** The computer's owner is to be told afresh whom the agent's session is for. */
function forgetStarter(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "UPDATE SessionState SET toldStarter = NULL WHERE accountId = ? RETURNING accountId",
      accountId,
    )
    .toArray();
}

/** Keep the agent's marks, in one write of the row the caller has read (ensureState). */
function writeState(
  sql: SqlStorage,
  accountId: number,
  { stopped, heldAt, listed, starter, told }: SessionStateChange,
): void {
  sql
    .exec(
      "UPDATE SessionState SET stopped = ?1, heldAt = ?2, " +
        "listedGeneration = listedGeneration + ?3, listedDirty = max(listedDirty, ?3), " +
        "toldStarter = CASE ?3 WHEN 1 THEN ?5 ELSE toldStarter END" +
        (told === undefined ? "" : ", " + toldSet(6)) +
        " WHERE accountId = ?4 RETURNING accountId",
      stopped,
      heldAt,
      listed ? 1 : 0,
      accountId,
      starter,
      ...toldParams(told),
    )
    .toArray();
}

/** The told columns set, from parameter `from` on (toldParams). */
const toldSet = (from: number): string =>
  [
    "toldState",
    "toldSince",
    "toldSession",
    "toldCause",
    "toldLast",
    "toldComputer",
  ]
    .map((c, i) => c + " = ?" + String(from + i))
    .join(", ");

function toldParams(
  told: Session.Told | undefined,
): (string | number | null)[] {
  return told === undefined
    ? []
    : [
        told.state,
        told.since,
        told.session,
        told.cause,
        told.last,
        told.computer,
      ];
}

/** Since when its home was told it's between turns (session/resting), or null: it's in a turn again. */
/** Why a message would wait, as the agent's Inbox is now told (githost#200): 1 W. */
function setToldWaits(
  sql: SqlStorage,
  accountId: number,
  waits: string | null,
): void {
  sql
    .exec(
      "UPDATE SessionState SET toldWaits = ? WHERE accountId = ? RETURNING accountId",
      waits,
      accountId,
    )
    .toArray();
}

/** Note the down link its person is told of; null once they're told it's over. */
function setLinkTold(
  sql: SqlStorage,
  accountId: number,
  link: RemoteControlLink | null,
): void {
  sql
    .exec(
      "UPDATE SessionState SET linkTold = ? WHERE accountId = ? RETURNING accountId",
      link === null ? null : JSON.stringify(link),
      accountId,
    )
    .toArray();
}

/** What its people have to put right about it, as it stands. */
function setOwed(
  sql: SqlStorage,
  accountId: number,
  owed: readonly Session.Owed[],
): void {
  sql
    .exec(
      "UPDATE SessionState SET owed = ? WHERE accountId = ? RETURNING accountId",
      owed.length === 0 ? null : JSON.stringify(owed),
      accountId,
    )
    .toArray();
}

function setResting(
  sql: SqlStorage,
  accountId: number,
  resting: number | null,
): void {
  sql
    .exec(
      "UPDATE SessionState SET restingSince = ? WHERE accountId = ? RETURNING accountId",
      resting,
      accountId,
    )
    .toArray();
}

/**
 * The sessions that moved since its home was last told (`untold`), told now: each flag cleared, and
 * the ended ones answered oldest first, so each end is told once. They're found by Session's indexes,
 * reading only the open sessions and the ends back to the newest told one: a telling clears every
 * flag, so every end after a told one is untold. So whatever ends a session sets `untold` with its
 * `endedAt` (moveSession does): an end that didn't would stand as told, and hide every untold end
 * older than it behind the boundary for good.
 */
function takeUntold(
  sql: SqlStorage,
  accountId: number,
): {
  readonly id: string;
  readonly endedAt: number;
  readonly stopCause: string | null;
}[] {
  sql
    .exec(
      "UPDATE Session SET untold = 0 WHERE accountId = ? AND endedAt IS NULL AND untold = 1 RETURNING id",
      accountId,
    )
    .toArray();
  // Back from the newest end to the newest told one, by SessionEndedAt: the untold ends and one more.
  const ended = sql
    .exec<{ id: string; endedAt: number; stopCause: string | null }>(
      "SELECT id, endedAt, stopCause FROM Session WHERE accountId = ?1 AND endedAt IS NOT NULL AND untold = 1 " +
        "AND endedAt >= coalesce((SELECT endedAt FROM Session WHERE accountId = ?1 AND endedAt IS NOT NULL " +
        "AND untold = 0 ORDER BY endedAt DESC LIMIT 1), 0) ORDER BY endedAt",
      accountId,
    )
    .toArray();
  for (const row of ended)
    sql
      .exec(
        "UPDATE Session SET untold = 0 WHERE accountId = ? AND id = ? RETURNING id",
        accountId,
        row.id,
      )
      .toArray();
  return ended;
}

/** The start held on its person, as its queue last said; null for none, or a row that never had one. */
function selectMachineAsk(
  sql: SqlStorage,
  accountId: number,
): Session.MachineAsk | null {
  const row = sql
    .exec<{ machineAsk: string | null }>(
      "SELECT machineAsk FROM SessionState WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? null : machineAskIn(row);
}

/** The start held on its person, in a row read already. */
function machineAskIn(
  row: Pick<Session.StateRow, "machineAsk">,
): Session.MachineAsk | null {
  if (row.machineAsk === null) return null;
  const parsed: unknown = JSON.parse(row.machineAsk);
  return Session.machineAskOf(parsed);
}

/** Keep the start held on its person (null: none). */
function setMachineAsk(
  sql: SqlStorage,
  accountId: number,
  ask: Session.MachineAsk | null,
): void {
  ensureState(sql, accountId);
  sql
    .exec(
      "UPDATE SessionState SET machineAsk = ? WHERE accountId = ? RETURNING accountId",
      ask === null ? null : JSON.stringify(ask),
      accountId,
    )
    .toArray();
}

/** Since when a spent budget keeps it from waking for what waits for it; null: nothing does. */
function setHeld(
  sql: SqlStorage,
  accountId: number,
  heldAt: number | null,
): void {
  ensureState(sql, accountId);
  sql
    .exec(
      "UPDATE SessionState SET heldAt = ? WHERE accountId = ? RETURNING accountId",
      heldAt,
      accountId,
    )
    .toArray();
}

/** The latest take notify reported, on the Inbox's clock: only ever later. */
function noteHeard(sql: SqlStorage, accountId: number, at: number): void {
  ensureState(sql, accountId);
  sql
    .exec(
      "UPDATE SessionState SET heardAt = MAX(heardAt, ?) WHERE accountId = ? RETURNING accountId",
      at,
      accountId,
    )
    .toArray();
}

/** The next change the owner hears is under a generation above `past`. */
function listPast(sql: SqlStorage, accountId: number, past: number): void {
  ensureState(sql, accountId);
  sql.exec(
    "UPDATE SessionState SET listedGeneration = max(listedGeneration, ?) WHERE accountId = ?",
    past,
    accountId,
  );
}

/**
 * A change the owner should hear: the generation goes up, and the mark is set. True when the mark
 * was unset, so the caller enqueues the one session/listed message.
 */
function markListed(sql: SqlStorage, accountId: number): boolean {
  const was = ensureState(sql, accountId);
  sql
    .exec(
      "UPDATE SessionState SET listedGeneration = listedGeneration + 1, listedDirty = 1 " +
        "WHERE accountId = ? RETURNING accountId",
      accountId,
    )
    .toArray();
  return was.listedDirty === 0;
}

/**
 * The owner has generation `generation`: the mark clears, if that's still the generation (a change
 * meanwhile keeps it set). True when it cleared.
 */
function clearListed(
  sql: SqlStorage,
  accountId: number,
  generation: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE SessionState SET listedDirty = 0 WHERE accountId = ? AND listedGeneration = ? " +
          "RETURNING accountId",
        accountId,
        generation,
      )
      .toArray().length > 0
  );
}

export type {
  SessionGoalSet as GoalSet,
  SessionGuideSet as GuideSet,
  SessionMove as Move,
};
export type { SessionPrepare as Prepare };

// ---- The agent's machine (program#394, GitHub's Codespaces REST)

/** SessionState's machine columns, and what its home was last told of them. */
type MachineRow = {
  readonly machineSize: string | null;
  readonly machineState: string | null;
  readonly machineSince: number | null;
  readonly machineIdleMinutes: number | null;
  readonly machineRepoId: number | null;
  readonly machineTold: string | null;
};

function machineOfRow(row: MachineRow | undefined): Session.Machine {
  return {
    size: isAgentSize(row?.machineSize) ? row.machineSize : null,
    state: isMachineState(row?.machineState) ? row.machineState : null,
    since: row?.machineSince ?? null,
    idleMinutes: row?.machineIdleMinutes ?? null,
    repoId: row?.machineRepoId ?? null,
  };
}

/**
 * At the agent: its machine as kept, and as its home was last told it (JSON; null: never told). Undefined
 * while it has no SessionState row. One read.
 */
function selectMachineTold(
  sql: SqlStorage,
  accountId: number,
):
  | { readonly machine: Session.Machine; readonly told: string | null }
  | undefined {
  const row = sql
    .exec<MachineRow>(
      "SELECT machineSize, machineState, machineSince, machineIdleMinutes, machineRepoId, machineTold " +
        "FROM SessionState WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { machine: machineOfRow(row), told: row.machineTold };
}

/** At the agent: its container's size as its last start left it, and its state as last told. */
function selectMachine(sql: SqlStorage, accountId: number): Session.Machine {
  return selectMachineTold(sql, accountId)?.machine ?? machineOfRow(undefined);
}

/** At the agent: the repository its machine's last start was for (null: a goal in words). True when it changed. */
function setMachineRepo(
  sql: SqlStorage,
  accountId: number,
  repoId: number | null,
): boolean {
  ensureState(sql, accountId);
  return (
    sql
      .exec(
        "UPDATE SessionState SET machineRepoId = ? WHERE accountId = ? AND machineRepoId IS NOT ? " +
          "RETURNING accountId",
        repoId,
        accountId,
        repoId,
      )
      .toArray().length > 0
  );
}

/**
 * At the agent: its machine as its home was last told it is `told` (JSON); true when that's news, and
 * it's written. Its home hears each change once.
 */
function setMachineTold(
  sql: SqlStorage,
  accountId: number,
  told: string,
): boolean {
  ensureState(sql, accountId);
  return (
    sql
      .exec(
        "UPDATE SessionState SET machineTold = ? WHERE accountId = ? AND machineTold IS NOT ? " +
          "RETURNING accountId",
        told,
        accountId,
        told,
      )
      .toArray().length > 0
  );
}

/** At the agent: a start left it a machine of `size`, or none (null: a start on a computer). True when it changed. */
function setMachineSize(
  sql: SqlStorage,
  accountId: number,
  size: AgentSize | null,
): boolean {
  ensureState(sql, accountId);
  return (
    sql
      .exec(
        "UPDATE SessionState SET machineSize = ? WHERE accountId = ? AND machineSize IS NOT ? " +
          "RETURNING accountId",
        size,
        accountId,
        size,
      )
      .toArray().length > 0
  );
}

/**
 * At the agent: its machine's state as of `since`, and what its home is told of it (`told`, JSON), in one
 * write of the row the caller has read (selectMachineTold).
 */
function setMachineState(
  sql: SqlStorage,
  accountId: number,
  state: MachineState,
  since: number,
  idleMinutes: number | null,
  told: string,
): void {
  sql
    .exec(
      "UPDATE SessionState SET machineState = ?, machineSince = ?, machineIdleMinutes = ?, machineTold = ? " +
        "WHERE accountId = ? RETURNING accountId",
      state,
      since,
      idleMinutes,
      told,
      accountId,
    )
    .toArray();
}

export {
  everRan,
  setAsking,
  setSetup,
  setFailedTurn,
  setSetupTold,
  setQuestionSince,
  machineAskIn,
  selectMachineAsk,
  setMachineAsk,
  selectCompact,
  isLive,
  selectLastMetered,
  setActivity,
  setResting,
  setToldWaits,
  fillRunsOn,
  selectModelChoice,
  selectRunsOn,
  setModelChoice,
  setRan,
  setLinkTold,
  setOwed,
  setRemoteControlLink,
  setRemoteControlUrl,
  deletePrepare,
  selectPrepare,
  selectStartKey,
  selectRemoteControl,
  selectRemoteControlBy,
  setRemoteControl,
  upsertPrepare,
  selectRenewedBy,
  fromMigrations,
  beganBy,
  selectFrom,
  selectNativeFrom,
  selectNewestEndedAs,
  goalPast,
  listPast,
  reopenSession as reopen,
  sessionMigrations as migrations,
  advanceMoveSeq,
  setKept,
  setRetiredWork,
  setDeletedWith,
  clearRetiredWork,
  clearGuide,
  clearListed,
  clearWoken,
  ensureState,
  forgetStarter,
  insertSession as insert,
  selectModStart,
  insertModStart,
  listSessions as list,
  markHeard,
  markListed,
  markWoken,
  logUnheard,
  markUnheard,
  moveSession as move,
  noteHeard,
  pruneSessions as prune,
  selectPastAsked,
  selectEver,
  listEver,
  forgetTurnMarks,
  raiseTurnMarks,
  selectTurnMarks,
  revertSession as revert,
  selectLastEnded,
  selectNewest,
  selectNewestFew,
  selectStoppedAt,
  selectLastRenewal,
  selectNewestOnRunner,
  selectLeft,
  selectLastRanOn,
  isSaving,
  markLeft,
  clearLeft,
  selectRepos,
  setRepos,
  selectLastGoal,
  selectLastRan,
  everBegan,
  selectNeverWentOn,
  selectLive,
  selectLiveLimit,
  selectOpen,
  selectSession as select,
  selectState,
  setGoal,
  setResumed,
  setHeld,
  takeUntold,
  setOfflineAt,
  setWakeRefused,
  compactOf,
  setWaitsUntil,
  setWakeAgainAt,
  setEarlyTry,
  setAnswerTold,
  upsertGuide,
  writeState,
  selectMachine,
  selectMachineTold,
  setMachineRepo,
  setMachineSize,
  setMachineTold,
  setMachineState,
};
