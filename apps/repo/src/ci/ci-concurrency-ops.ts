// `concurrency:` groups. A group is held by at most one running run or job, per repository,
// case-insensitive, shared by runs and jobs, and one more waits for it, or up to a hundred where they
// ask for `queue: max`. The planner works the group out; a run asks for it as it's registered, a job
// once it's ready. Arriving in a group:
//
//   - a pending one there is replaced, unless it or the newcomer asked for `queue: max`: it ends
//     cancelled, nothing of it having run;
//   - with cancel-in-progress, the running one is told to stop (ci-cancel-ops.ts);
//   - the newcomer goes on if nobody holds the group, else waits (pending) until its holder is over. Whoever started waiting first goes
//     first, and one that finds a hundred waiting ends cancelled itself.
//
// A run is new by when its dispatch was made, not by when it's registered: a dispatch that had to be
// tried again may register after a newer push's. Such a run takes no place and gives way to the newer
// one there, unless it asked for `queue: max`, when none of them gives way. A re-run is a dispatch of its own, so it's as new as its asking.
//
// A job in a group its own run holds would wait forever: it's cancelled at once (a deadlock, as
// GitHub says). When a run's job or the run itself is over, its next step gives its places back and
// lets whoever waited go on (`release`). Every function here runs in its caller's transaction and
// makes no subrequest.
import { countItems } from "@githost/lib/row-meter-part";
import type * as Repo from "../repo/repo.ts";
import * as CiCancelOps from "./ci-cancel-ops.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiConcurrencySql from "./ci-concurrency-sql.ts";
import type * as CiJobsOps from "./ci-jobs-ops.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** What ending a run takes besides its jobs, in the items a use counts (countItems): its state, events and charge. */
const ENDED_RUN_ITEMS = 3;

/** A group's most characters, as main's. */
const MAX_GROUP = 400;

/** GitHub's: how many wait for a group at once. */
const MAX_WAITING = 100;

/** The places in a line that count as one item of its caller's rows (countItems). */
const WAITING_AN_ITEM = 50;

/** What a job is told: go on, wait to be let go, or it was ended already. */
type ConcurrencyAnswer = CiConcurrencySql.State | "cancelled";

/** The newer run that a run arriving late gives way to. */
interface ConcurrencyNewer {
  readonly newer: number;
}

/** A run's or job's group, as the planner worked it out. */
interface ConcurrencyGroup {
  readonly group: string;
  readonly cancelInProgress: boolean;
  readonly queueMax?: boolean | undefined;
}

/** A run that found the line full: it ends as it's registered, saying so. */
interface ConcurrencyFull {
  readonly full: CiJobsOps.Failure;
}

/** Why a group can't be one, or null. An empty one is no group at all, for the caller to leave out. */
const wrongGroup = (g: ConcurrencyGroup): string | null =>
  g.group.length > MAX_GROUP
    ? "concurrency.group is at most " + String(MAX_GROUP) + " characters"
    : null;

/** Whether a place's run or job has finished, or is gone, or is a superseded attempt's. */
function finished(
  sql: Repo.Context["sql"],
  repoId: number,
  place: CiConcurrencySql.Val,
): boolean {
  const run = CiRunsSql.selectRun(sql, repoId, place.runId);
  if (run === undefined || run.status === "completed") return true;
  if (place.kind === "run") return false;
  const job = CiRunsSql.selectJob(sql, repoId, place.id);
  return (
    job === undefined ||
    job.status === "completed" ||
    job.attempt !== run.attempt
  );
}

/** If whoever holds the group is over, or nobody does, the first in line that isn't over itself goes on. */
function settle(access: Repo.ContextAccess, grp: string, now: number): void {
  const { sql, entity } = access.context;
  const holder = CiConcurrencySql.selectHolder(sql, grp);
  if (holder !== undefined) {
    if (!finished(sql, entity.repoId, holder)) return;
    CiConcurrencySql.delete(sql, holder);
  }
  for (const next of CiConcurrencySql.selectLine(sql, grp)) {
    if (finished(sql, entity.repoId, next)) {
      CiConcurrencySql.delete(sql, next);
      continue;
    }
    CiConcurrencySql.markRunning(sql, next, now);
    if (next.kind === "run") {
      CiPlansSql.releaseRun(sql, next.id);
      CiPlansSql.armStep(sql, next.id, now);
    } else {
      CiPlansSql.leaveGroup(sql, next.id);
      CiPlansSql.armPump(sql, now);
    }
    return;
  }
}

/** Run `runId`'s places, and its jobs', go if they're over; who waited for them goes on. */
function release(access: Repo.ContextAccess, runId: number, now: number): void {
  const { sql, entity } = access.context;
  const places = CiConcurrencySql.selectPlacesOf(sql, runId);
  // One that waited and was canceled leaves the line now: it would count among the hundred until its turn.
  for (const place of places)
    if (finished(sql, entity.repoId, place))
      CiConcurrencySql.delete(sql, place);
  for (const grp of new Set(places.map((p) => p.grp))) settle(access, grp, now);
}

/** Job `jobId` never went: the place it had goes to whoever waits for it. */
function giveBack(
  access: Repo.ContextAccess,
  jobId: number,
  now: number,
): void {
  const { sql } = access.context;
  const place = CiConcurrencySql.select(sql, { kind: "job", id: jobId });
  if (place === undefined) return;
  CiConcurrencySql.delete(sql, place);
  settle(access, place.grp, now);
}

/** As GitHub says it, on the check runs of what's stopped for another of its group. */
const superseded = (label: string): CiJobsOps.Failure => ({
  title: "Cancelled",
  why:
    "Canceling since a higher priority waiting request for '" +
    label +
    "' exists",
});

/** On the check runs of what found a hundred waiting already. */
const lineFull = (label: string): CiJobsOps.Failure => ({
  title: "Cancelled",
  why:
    "Canceling since " +
    String(MAX_WAITING) +
    " are already waiting for '" +
    label +
    "', the most that wait at once",
  cancelled: true,
});

/**
 * Take a place in `g` for run `runId` as dispatch `d` registers it, or say which newer run there it
 * gives way to: its caller ends it (`giveWay`) once its jobs are made. Or say that too many wait already.
 */
function acquireRun(
  access: Repo.ContextAccess,
  d: Dispatch.Ref,
  runId: number,
  g: ConcurrencyGroup,
  now: number,
): CiConcurrencySql.State | ConcurrencyNewer | ConcurrencyFull {
  const { sql } = access.context;
  if (g.queueMax !== true) {
    const grp = g.group.trim().toLowerCase();
    settle(access, grp, now);
    const holder = CiConcurrencySql.selectHolder(sql, grp);
    const there = CiConcurrencySql.selectLine(sql, grp);
    if (holder !== undefined) there.push(holder);
    const newer = CiDispatchSql.newerRun(
      sql,
      d,
      there.map((p) => p.runId),
    );
    if (newer !== undefined) return { newer };
  }
  const ended = new Set<number>();
  const place = acquire(
    access,
    { kind: "run", id: runId },
    runId,
    g,
    ended,
    now,
  );
  CiCancelOps.settleRuns(access, ended, now);
  return place === "cancelled" ? { full: lineFull(g.group.trim()) } : place;
}

/** End run `runId`, replaced by run `by`, and count what that takes to the use that does it. */
function endRun(
  access: Repo.ContextAccess,
  runId: number,
  by: number,
  said: CiJobsOps.Failure,
  now: number,
): void {
  const why = { kind: "replaced", run: by } as const;
  countItems(
    ENDED_RUN_ITEMS + CiCancelOps.cancelRun(access, runId, now, why, said),
  );
}

/** End run `runId`, which was registered after the newer run `newer` of its group `g`. */
function giveWay(
  access: Repo.ContextAccess,
  runId: number,
  g: ConcurrencyGroup,
  { newer }: ConcurrencyNewer,
  now: number,
): void {
  endRun(access, runId, newer, superseded(g.group.trim()), now);
}

/**
 * Take a place in `g` for a run (as it's registered) or a job (once it's ready). The runs of the jobs it
 * ends go in `ended`, for its caller to settle (CiCancelOps.settleRuns) once it has taken every place
 * it's taking: a matrix's jobs in one group each end the one before, and settling reads all of them.
 */
function acquire(
  access: Repo.ContextAccess,
  ref: CiConcurrencySql.Ref,
  runId: number,
  g: ConcurrencyGroup,
  ended: Set<number>,
  now: number,
): ConcurrencyAnswer {
  const { sql, entity } = access.context;
  const { repoId } = entity;
  const label = g.group.trim();
  const grp = label.toLowerCase();
  const stopJob = (of: number, id: number, why: CiJobsOps.Failure): void => {
    const run = CiRunsSql.selectRun(sql, repoId, of);
    const job = CiRunsSql.selectJob(sql, repoId, id);
    if (run === undefined || job === undefined) return;
    countItems(1);
    if (CiCancelOps.stopJob(access, run, job, now, why)) ended.add(of);
  };
  // A run's new attempt takes a fresh place.
  CiConcurrencySql.delete(sql, ref);
  settle(access, grp, now);
  const own =
    ref.kind === "job"
      ? CiConcurrencySql.select(sql, { kind: "run", id: runId })
      : undefined;
  if (own?.grp === grp) {
    stopJob(runId, ref.id, {
      title: "Cancelled",
      why:
        "Canceling since a deadlock for concurrency group '" +
        label +
        "' was detected between the workflow and this job",
    });
    return "cancelled";
  }
  // The group as that run named it (group names compare case-insensitively, so it's this one's group
  // whatever its spelling).
  const stop = (p: CiConcurrencySql.Val): void => {
    const said = superseded(p.label === "" ? label : p.label);
    if (p.kind === "run") return endRun(access, p.id, runId, said, now);
    stopJob(p.runId, p.id, said);
  };
  let waiting = CiConcurrencySql.countLine(sql, grp);
  if (g.queueMax === true) countItems(Math.ceil(waiting / WAITING_AN_ITEM));
  else if (waiting > 0)
    for (const p of CiConcurrencySql.selectLine(sql, grp)) {
      if (p.stays) continue;
      CiConcurrencySql.delete(sql, p);
      stop(p);
      waiting--;
    }
  if (waiting >= MAX_WAITING) {
    // A run ends as it's registered (acquireRun).
    if (ref.kind === "job") stopJob(runId, ref.id, lineFull(label));
    return "cancelled";
  }
  const holder = CiConcurrencySql.selectHolder(sql, grp);
  if (holder !== undefined && g.cancelInProgress) stop(holder);
  // One that had nothing running is over at once, so its place is free already.
  const held = holder !== undefined && !finished(sql, repoId, holder);
  if (holder !== undefined && !held) CiConcurrencySql.delete(sql, holder);
  // Those that stay in line were there first: the one at the front goes on, and this one waits behind them.
  const state = held || waiting > 0 ? "pending" : "running";
  const stays = g.queueMax === true;
  CiConcurrencySql.insert(
    sql,
    { ...ref, runId, grp, label, state, stays },
    now,
  );
  if (held || waiting === 0) return state;
  settle(access, grp, now);
  // It goes on itself if everyone in front of it was over.
  return CiConcurrencySql.select(sql, ref)?.state ?? state;
}

export type { ConcurrencyAnswer as Answer, ConcurrencyGroup as Group };
export {
  MAX_GROUP,
  acquire,
  acquireRun,
  giveBack,
  giveWay,
  release,
  wrongGroup,
};
