// The sessions aspect's ops: how a session moves, what the runner says of its sessions, and its
// reconcile.
// Every move the runner made, rather than one githost asked for, is told to the agent's Account
// through the outbox.
import type * as Inbound from "@githost/lib/inbound";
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
import type { RanOn } from "@githost/lib/agent-model";
import type { RemoteControlLink } from "@githost/lib/remote-control";
import type { RunnerVersions } from "@githost/lib/runner-versions";
import type { Cause } from "@githost/lib/causes";
import type { DeletedWith } from "@githost/lib/codespace-deleted";
import { failedCause } from "@githost/lib/failed-turn";
import * as OutboxActor from "../outbox/outbox-actor.ts";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerQueue from "../runner-queue.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import * as LinkOps from "../link/link-ops.ts";
import * as RunnerSql from "../runner-queue-sql.ts";
import * as SaidActor from "../said/said-actor.ts";
import * as SessionsSql from "./sessions-sql.ts";

interface MoveOptions {
  readonly nativeId?: string | undefined;
  readonly workdir?: string | undefined;
  readonly why?: string | undefined;
  /** Why, as a key of lib's causes table: as its runner said it, or githost's own for a move it made. */
  readonly cause?: Cause | null | undefined;
  /** A move githost asked for (a stop, a renew): the agent's record has it already. */
  readonly quiet?: boolean | undefined;
  /** Ending: what the runner kept of its work. */
  readonly kept?: readonly RunnerQueue.KeptWork[] | undefined;
  /** Asleep on its owner's Claude limit until then (ms): told to the agent's Account. */
  readonly until?: number | undefined;
  /** Its Remote Control link, as its runner said it (an ack or a report): told only when it's new. */
  readonly remoteControlUrl?: string | undefined;
  /** Whether that link is live, as a report said it: told only when it's new. */
  readonly remoteControlLink?: RemoteControlLink | undefined;
  /**
   * Out of stopping into `state`: a renewal its runner never answered, whose old session was never
   * ended there (jobs-ops.ts finish). Nothing else leaves stopping but for ended.
   */
  readonly unstop?: boolean | undefined;
  /** What its newest answer really ran on, as a report said it: told only when it's new. */
  readonly ran?: RanOn | undefined;
  /** The question Claude Code has open in it, or null for none, as a report said: told only when it's new. */
  readonly asking?: SessionAsking | null | undefined;
  /** How its machine's setup went, or null for nothing to say, as a report said: told only when it's new. */
  readonly setup?: SessionSetup | null | undefined;
  /** How its last turn ended, where Claude refused it and it's still up, or null, as a report said: told only when it's new. */
  readonly failedTurn?: SessionFailedTurn | null | undefined;
  /** The cause it shares with other moves: one runner report ending several sessions. */
  readonly incident?: string | undefined;
  /** Asleep because its machine stopped under its turn, and how: its Account wakes it (cut-ops.ts). */
  readonly cut?: string | undefined;
  /** Stopping because a person asked its runner to stop everything it runs: their account (githost#245). */
  readonly by?: number | undefined;
  /** A retire's answer in a codespace: what became of the agent's work there. */
  readonly work?: Inbound.RetiredWork | undefined;
  /** Its codespace was deleted, and what went with it. */
  readonly deleted?: DeletedWith | undefined;
}

function tellOf(
  context: Ctx.Context,
  s: SessionsSql.SessionRow,
  o: MoveOptions,
  now: number,
): void {
  OutboxActor.tell(
    context,
    {
      session: s.id,
      agentId: s.agentId,
      state: s.state,
      why: s.why,
      cause: s.cause,
      nativeId: s.nativeId,
      workdir: o.workdir ?? null,
      kept: o.kept ?? null,
      until: o.until ?? null,
      remoteControlUrl: s.remoteControlUrl,
      remoteControlLink: SessionsSql.linkOfRow(s.remoteControlLink),
      ran: SessionsSql.ranOfRow(s.ran),
      asking: sessionAskingOfRow(s.asking),
      setup: sessionSetupOfRow(s.setup),
      failedTurn: sessionFailedTurnOfRow(s.failedTurn),
      incident: o.incident ?? null,
      cut: o.cut,
      by: o.by,
      work: o.work ?? null,
      deleted: o.deleted ?? null,
    },
    now,
  );
}

/**
 * What became of a retired agent's work in a codespace, said of a session that ended before its machine could look:
 * its agent's Account waits to hear it's saved.
 */
function tellRetired(
  context: Ctx.Context,
  id: string,
  o: MoveOptions & { readonly why: string; readonly cause: Cause },
  now: number,
): void {
  const s = SessionsSql.selectSession(context.sql, id);
  if (s?.state === "ended")
    tellOf(context, { ...s, why: o.why, cause: o.cause }, o, now);
}

/** What became of what an agent left here as it went on somewhere else, said of its session, which has ended. */
function tellSaved(
  context: Ctx.Context,
  id: string,
  o: Pick<MoveOptions, "kept" | "work" | "deleted">,
  now: number,
): void {
  const s = SessionsSql.selectSession(context.sql, id);
  if (s?.state === "ended")
    tellOf(context, { ...s, why: null, cause: null }, o, now);
}

/**
 * A session a person's stop moved to stopping (quietly, as every stop githost asks for): told to its
 * agent's Account all the same, with who asked, since that Account didn't ask (jobs-ops.ts stopAll).
 */
function tellStopping(
  context: Ctx.Context,
  id: string,
  by: number,
  now: number,
): void {
  const s = SessionsSql.selectSession(context.sql, id);
  if (s?.state === "stopping") tellOf(context, s, { by }, now);
}

/**
 * Move a session to `state`; the change, or undefined if it was already so. Ended is final, and
 * stopping goes only to ended: a start answered after its stop was queued keeps the session
 * stopping, its native id noted, for the stop to end.
 */
function moveSession(
  context: Ctx.Context,
  id: string,
  state: RunnerQueue.SessionState,
  now: number,
  o: MoveOptions = {},
): RunnerQueue.QueueSession | undefined {
  const sql = context.sql;
  const before = SessionsSql.selectSession(sql, id);
  if (before === undefined || before.state === "ended") return undefined;
  // A new link is told even when nothing else moved: a respawn says the same one, which tells nobody,
  // and a resume that couldn't reattach says its new one.
  const linked =
    o.remoteControlUrl === undefined
      ? undefined
      : SessionsSql.setRemoteControlUrl(sql, id, o.remoteControlUrl);
  // So are whether the link is live, what it ran on, what it asks, how its setup went and how its last turn failed:
  // the row read last has them all.
  const link =
    o.remoteControlLink === undefined
      ? undefined
      : SessionsSql.setRemoteControlLink(sql, id, o.remoteControlLink);
  const ran =
    o.ran === undefined ? undefined : SessionsSql.setRan(sql, id, o.ran);
  const asked =
    o.asking === undefined
      ? undefined
      : SessionsSql.setAsking(sql, id, o.asking);
  const setUp =
    o.setup === undefined ? undefined : SessionsSql.setSetup(sql, id, o.setup);
  // It's of the session as it was: asleep or up again, its runner says anew. Few have one, so most moves read no row for it.
  const failed =
    (o.failedTurn === undefined && before.state === state) ||
    (before.failedTurn === null && (o.failedTurn ?? null) === null)
      ? undefined
      : SessionsSql.setFailedTurn(sql, id, o.failedTurn ?? null);
  const noted = failed ?? setUp ?? asked ?? ran ?? link ?? linked;
  if (before.state === "stopping" && state !== "ended" && o.unstop !== true) {
    if (o.nativeId !== undefined) {
      const named = SessionsSql.setNativeId(sql, id, o.nativeId);
      if (named !== undefined && o.quiet !== true)
        tellOf(context, named, o, now);
    }
    return undefined;
  }
  if (before.state === state && o.nativeId === undefined) {
    if (noted !== undefined && o.quiet !== true) tellOf(context, noted, o, now);
    return undefined;
  }
  const after = SessionsSql.updateState(
    sql,
    id,
    state,
    now,
    o.nativeId ?? null,
    o.why ?? null,
    o.cause ?? null,
  );
  if (after === undefined) return undefined;
  if (o.quiet !== true) tellOf(context, after, o, now);
  return SessionsSql.view(after);
}

/**
 * A session asleep already sleeps for `why`: said to its agent's Account, unless it was already.
 * `again` says it even so: a wake asked again and refused again is over, and its Account has to hear
 * that it is. The session as it now is, or undefined when nothing was said.
 */
function saySleepsWhy(
  context: Ctx.Context,
  id: string,
  why: string,
  now: number,
  again = false,
  cause: Cause | null = null,
  incident?: string,
): RunnerQueue.QueueSession | undefined {
  const s = SessionsSql.selectSession(context.sql, id);
  if (s?.state !== "asleep" || (s.why === why && !again)) return undefined;
  const after = SessionsSql.updateState(
    context.sql,
    id,
    "asleep",
    now,
    null,
    why,
    cause,
  );
  if (after === undefined) return undefined;
  tellOf(context, after, { why, incident }, now);
  return SessionsSql.view(after);
}

/** How long a session asleep on a limit that named no reset waits before it's woken to try again. */
const LIMIT_RETRY_MS = 3_600_000;

/**
 * Waits on the limit in a row after which it isn't woken to try again: its maker hears it's still
 * waiting (as a refused wake, once), rather than hourly wakes failing unseen for ever.
 */
const LIMIT_WAITS_MAX = 24;

/**
 * `PUT /sessions/:id/state`: only a live session sleeps or wakes. 404 for an unknown session. One
 * asleep because its last turn failed says why, as a wake that couldn't start does, and isn't woken
 * for it: what failed for good would fail again. One asleep on its owner's Claude limit says until
 * when (`until`, or LIMIT_RETRY_MS from now where it named no reset), and the agent's Account holds its
 * wakes till then. LIMIT_WAITS_MAX such waits in a row end the waiting, said to its maker once.
 */
function sessionState(
  context: Ctx.Context,
  id: string,
  { state, why, until, cause }: RunnerQueue.StateBody,
  now: number,
): {
  readonly found: boolean;
  readonly moved: RunnerQueue.QueueSession | undefined;
} {
  const s = SessionsSql.selectSession(context.sql, id);
  if (s === undefined) return { found: false, moved: undefined };
  if (s.state !== "running" && s.state !== "asleep")
    return { found: true, moved: undefined };
  // It finished what it was doing: whatever cut it off before is over.
  if (state === "asleep" && s.cuts > 0) SessionsSql.setCuts(context.sql, id, 0);
  const limit =
    state === "asleep" &&
    (cause === "limit" || (why === undefined && until !== undefined));
  // Waits on the limit in a row; anything else it sleeps for starts the count again.
  const waits = limit ? s.limitWaits + 1 : 0;
  if (state === "asleep" && waits !== s.limitWaits)
    SessionsSql.setLimitWaits(context.sql, id, waits);
  return {
    found: true,
    moved: moveSession(
      context,
      id,
      state,
      now,
      state === "asleep" ? asleepAs(why, until, waits, now, cause) : {},
    ),
  };
}

/**
 * Why a session's last turn failed, as its cause (failed-turn.ts): a runner is a program on somebody's
 * computer, so only words githost knows go on to whoever sees the session.
 */
const turnFailed = (why: string): string =>
  "its last turn failed: " +
  failedCause(why.replace(/^its last turn failed: ?/, "").trimStart());

/** How a session reported asleep sleeps: plainly, until a limit resets, or failed. */
function asleepAs(
  why: string | undefined,
  until: number | undefined,
  limitWaits: number,
  now: number,
  cause: Cause | undefined,
): MoveOptions {
  if (limitWaits >= LIMIT_WAITS_MAX)
    return {
      cause: "limit",
      why:
        "failed: still on its owner's Claude usage limit after " +
        String(limitWaits) +
        " waits in a row, so it isn't woken again until someone does",
    };
  if (limitWaits > 0)
    return { cause: cause ?? "limit", until: until ?? now + LIMIT_RETRY_MS };
  if (why !== undefined)
    return {
      why: "failed: " + turnFailed(why),
      cause: cause ?? "turn-refused",
    };
  return { cause: cause ?? null };
}

/** A disk free this far from what's stored is written: what's read of a runner once it's gone. */
const DISK_STEP = 1 << 30;
/** How old the stored time of a connected computer's last report may grow: its socket says it's there. */
const SEEN_STEP_MS = 3_600_000;
/** A folder this far from its stored size (or a tenth of it, if more) is written. */
const FOLDER_STEP = 256 << 20;

function moved(
  stored: number | null | undefined,
  now: number | null,
  step: number,
): boolean {
  if (stored === undefined || stored === null || now === null)
    return stored !== now;
  return Math.abs(now - stored) >= Math.max(step, stored / 10);
}

/**
 * A report heard: held in memory (`context.heard`), and written only when what's stored would
 * mislead once the object is gone (the wiki's What-githost-may-cost, rule 3). So the first report since the object
 * started writes (the runner row and its folders), unless the computer's socket is open: between an idle
 * one's reports this object sleeps, so each is the first since it started, and it's held to what's
 * stored, written once that's SEEN_STEP_MS old. Past that only a change: whether it keeps
 * budgets, what stands on it (its conditions), how many it runs at once (its capacity), what it runs (its versions; left out, none is known), whether Claude Code is signed in there, what stops agents from starting, its platform and its word on workflow jobs (the same), its disk free by DISK_STEP, its folders' set or one's size by FOLDER_STEP. A report
 * that changes nothing writes nothing.
 */
function noteHeard(
  context: Ctx.Context,
  report: RunnerQueue.Report,
  now: number,
): void {
  const sql = context.sql;
  const before = context.heard;
  const diskFree = report.disk_free ?? null;
  const conditions = report.conditions ?? [];
  const versions = report.versions ?? {};
  const signedIn = report.claude_signed_in ?? null;
  const cannotStart = report.cannot_start ?? null;
  const folders = report.folders.map((f) => ({
    agent: f.agent.toLowerCase(),
    bytes: f.bytes,
  }));
  const { seenAt } = context.entity;
  const fresh =
    before === undefined &&
    (seenAt === null ||
      now - seenAt > SEEN_STEP_MS ||
      !LinkOps.connected(context));
  // One that doesn't say takes none, whatever else it says of itself: a yes is only ever said.
  const workflowsRefused =
    report.workflows === undefined
      ? RunnerQueue.WORKFLOWS_UNSAID
      : report.workflows.refused;
  let storedDiskFree =
    before === undefined ? context.entity.diskFree : before.storedDiskFree;
  if (
    fresh ||
    report.budgets !== context.entity.budgets ||
    !sameConditions(conditions, context.entity.conditions) ||
    !sameVersions(versions, context.entity) ||
    !samePlatform(report.platform, context.entity) ||
    workflowsRefused !== context.entity.workflowsRefused ||
    signedIn !== context.entity.claudeSignedIn ||
    cannotStart !== context.entity.cannotStart ||
    moved(storedDiskFree, diskFree, DISK_STEP)
  ) {
    const entity = RunnerSql.seen(sql, now, {
      diskFree,
      budgets: report.budgets,
      conditions,
      versions,
      platform: report.platform,
      workflowsRefused,
      claudeSignedIn: signedIn,
      cannotStart,
    });
    if (entity !== undefined) context.entity = entity;
    SaidActor.queueSaid(context, now);
    storedDiskFree = diskFree;
  } else if (before === undefined) {
    // The first word since this object started, which may be on newer code that tells its owner more than was told.
    SaidActor.queueSaid(context, now);
  }
  // Said in every report since, so it's new only where its own time for it is.
  const update = report.update;
  if (
    update !== undefined &&
    !context.entity.updates.some((u) => u.saidAt === update.at)
  ) {
    const entity = RunnerSql.addUpdate(
      sql,
      update,
      context.entity.updates,
      now,
    );
    if (entity !== undefined) context.entity = entity;
  }
  // A person's computer, or their codespace, is sized by its own config file: what it says it runs at once
  // is its capacity (1 W, only when that changes), and its owner hears. An agent's own container is githost's.
  const capacity = report.capacity;
  if (
    context.entity.kind !== "container" &&
    capacity !== undefined &&
    capacity !== context.entity.capacity
  ) {
    const entity = RunnerSql.setCapacity(sql, capacity);
    if (entity !== undefined) context.entity = entity;
    SaidActor.queueSaid(context, now);
  }
  let storedFolders =
    before?.storedFolders ??
    new Map(SessionsSql.selectFolders(sql).map((f) => [f.agent, f.bytes]));
  if (
    fresh ||
    storedFolders.size !== folders.length ||
    folders.some((f) => moved(storedFolders.get(f.agent), f.bytes, FOLDER_STEP))
  ) {
    SessionsSql.replaceFolders(sql, folders, now);
    storedFolders = new Map(folders.map((f) => [f.agent, f.bytes]));
  }
  context.heard = {
    at: now,
    diskFree,
    folders: folders.map((f) => ({ ...f, at: now })),
    storedDiskFree,
    storedFolders,
  };
  context.entity = withHeard(context.entity, context.heard);
}

function sameConditions(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((c, i) => c === b[i]);
}

/** Whether a report's versions are those stored, a version not said matching none stored. */
function sameVersions(said: RunnerVersions, stored: RunnerQueue.Val): boolean {
  return (
    (said.running ?? null) === stored.runnerVersion &&
    (said.installed ?? null) === stored.runnerInstalledVersion &&
    (said.claude ?? null) === stored.claudeCodeVersion &&
    (said.updates === true) === stored.canUpdate
  );
}

/** Whether a report's platform is the one stored, one not said matching none stored. */
function samePlatform(
  said: RunnerQueue.ReportPlatform | undefined,
  stored: RunnerQueue.Val,
): boolean {
  return (
    (said?.os ?? null) === stored.os && (said?.arch ?? null) === stored.arch
  );
}

/** The runner row with what was heard since the object started in place of what's stored. */
function withHeard(
  entity: RunnerQueue.Val,
  heard: Ctx.Heard | undefined,
): RunnerQueue.Val {
  return heard === undefined
    ? entity
    : { ...entity, seenAt: heard.at, diskFree: heard.diskFree };
}

/**
 * `POST /report`: the runner's reconcile. A session ended here but live there is to stop; one
 * unknown here is reported back; one the runner says ended has ended. Leaving a session out says
 * only that it isn't running there: a running one is asleep, an asleep one stays so (githost is the
 * record of what's asleep). Folders are replaced whole.
 */
function reconcile(
  context: Ctx.Context,
  report: RunnerQueue.Report,
  now: number,
): {
  readonly answer: RunnerQueue.ReportAnswer;
  readonly moved: RunnerQueue.QueueSession[];
} {
  const sql = context.sql;
  noteHeard(context, report, now);
  // githostd says the same every few minutes. Unless this database has changed since a reconcile
  // that moved nothing, the same sessions get that answer again: nothing here is read.
  const said = JSON.stringify(report.sessions);
  const changes = SessionsSql.changes(sql);
  const last = context.reconciled;
  if (last !== undefined && last.said === said && last.changes === changes)
    return { answer: last.answer, moved: [] };
  const stop: string[] = [];
  const unknown: string[] = [];
  const moved: RunnerQueue.QueueSession[] = [];
  const held = new Set<string>();
  // The sessions this report ends unasked share one cause: their makers hear one line for them all.
  const incident = "runner:" + context.entity.runnerId + ":" + String(now);
  for (const s of report.sessions) {
    const mine = SessionsSql.selectSession(sql, s.session);
    if (s.state !== "ended") held.add(s.session);
    if (mine === undefined) {
      if (s.state !== "ended") unknown.push(s.session);
      continue;
    }
    if (mine.state === "ended") {
      if (s.state !== "ended") stop.push(s.session);
      continue;
    }
    // Starting and stopping wait for their jobs' answers; so does a session with a job in flight,
    // since the report may be older than the lease.
    if (mine.state === "starting" || mine.state === "stopping") continue;
    if (s.state !== "ended" && JobsSql.inFlight(sql, s.session)) continue;
    const m =
      s.state === "ended"
        ? moveSession(context, s.session, "ended", now, {
            why: s.why ?? "ended on the runner",
            cause: s.cause ?? "ended",
            incident,
          })
        : moveSession(context, s.session, s.state, now, {
            // Said again each report: only a new one is a move.
            nativeId: s.native_id === mine.nativeId ? undefined : s.native_id,
            remoteControlUrl: s.remote_control_url,
            remoteControlLink: s.remote_control_link,
            ran: s.ran,
            asking: s.asking ?? null,
            setup: s.setup ?? null,
            failedTurn: s.failed_turn ?? null,
          });
    if (m !== undefined) moved.push(m);
  }
  for (const s of SessionsSql.selectLive(sql)) {
    if (s.state !== "running" || held.has(s.id) || JobsSql.inFlight(sql, s.id))
      continue;
    const m = moveSession(context, s.id, "asleep", now);
    if (m !== undefined) moved.push(m);
  }
  const answer = { stop, unknown };
  // Kept only when it wrote nothing: a write here may yet be rolled back with its transaction.
  context.reconciled =
    SessionsSql.changes(sql) === changes
      ? { said, changes, answer }
      : undefined;
  return { answer, moved };
}

export type { MoveOptions };
export {
  moveSession,
  reconcile,
  saySleepsWhy,
  sessionState,
  tellRetired,
  tellSaved,
  tellStopping,
  withHeard,
};
