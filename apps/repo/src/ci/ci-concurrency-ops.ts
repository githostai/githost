// `concurrency:` groups. A group is held by at most one running and one pending run or job, per
// repository, case-insensitive, shared by runs and jobs. The planner works the group out; a run asks
// for it as it's registered, a job once it's ready. Arriving in a group:
//
//   - a pending one there is replaced: it ends cancelled, nothing of it having run;
//   - with cancel-in-progress, the running one is told to stop (ci-cancel-ops.ts);
//   - the newcomer goes on if nobody holds the group, else waits (pending) until its holder is over.
//
// A run is new by when its dispatch was made, not by when it's registered: a dispatch that had to be
// tried again may register after a newer push's. Such a run takes no place and gives way to the newer
// one there. A re-run is a dispatch of its own, so it's as new as its asking.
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

/** A group's places as they stand: the finished ones gone, and whoever waited let go if nobody holds it. */
function settle(
  access: Repo.ContextAccess,
  grp: string,
  now: number,
): CiConcurrencySql.Val[] {
  const { sql, entity } = access.context;
  const places = CiConcurrencySql.selectGroup(sql, grp).filter((p) => {
    if (!finished(sql, entity.repoId, p)) return true;
    CiConcurrencySql.delete(sql, p);
    return false;
  });
  const next = places[0];
  if (next === undefined || places.some((p) => p.state === "running"))
    return places;
  CiConcurrencySql.markRunning(sql, next, now);
  if (next.kind === "run") {
    CiPlansSql.releaseRun(sql, next.id);
    CiPlansSql.armStep(sql, next.id, now);
  } else {
    CiPlansSql.leaveGroup(sql, next.id);
    CiPlansSql.armPump(sql, now);
  }
  return places.map((p) => (p === next ? { ...p, state: "running" } : p));
}

/** Run `runId`'s places, and its jobs', go if they're over; who waited for them goes on. */
function release(access: Repo.ContextAccess, runId: number, now: number): void {
  const { sql } = access.context;
  for (const grp of CiConcurrencySql.selectGroupsOf(sql, runId))
    settle(access, grp, now);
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

/**
 * Take a place in `g` for run `runId` as dispatch `d` registers it, or say which newer run there it
 * gives way to: its caller ends it (`giveWay`) once its jobs are made.
 */
function acquireRun(
  access: Repo.ContextAccess,
  d: Dispatch.Ref,
  runId: number,
  g: ConcurrencyGroup,
  now: number,
): CiConcurrencySql.State | ConcurrencyNewer {
  const { sql } = access.context;
  const places = settle(access, g.group.trim().toLowerCase(), now);
  const newer = CiDispatchSql.newerRun(
    sql,
    d,
    places.map((p) => p.runId),
  );
  if (newer !== undefined) return { newer };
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
  // Only a job can be ended as it asks, by the group its own run holds.
  if (place === "cancelled") throw new Error("a run ended as it asked");
  return place;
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
  const places = settle(access, grp, now);
  if (
    ref.kind === "job" &&
    places.some((p) => p.kind === "run" && p.runId === runId)
  ) {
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
  for (const p of places.filter((q) => q.state === "pending")) {
    CiConcurrencySql.delete(sql, p);
    stop(p);
  }
  const holder = places.find((p) => p.state === "running");
  if (holder !== undefined && g.cancelInProgress) stop(holder);
  // One that had nothing running is over at once, so its place is free already.
  const held = holder !== undefined && !finished(sql, repoId, holder);
  if (holder !== undefined && !held) CiConcurrencySql.delete(sql, holder);
  const state = held ? "pending" : "running";
  CiConcurrencySql.insert(sql, { ...ref, runId, grp, label, state }, now);
  return state;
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
