// Waiting for a commit to go out (githost#1138): "tell me when 8b1f0c2 is live on production".
//
// - It answers at a deployment that has the commit: one that went out, or one that failed, as a build that failed
//   ends the wait for it. Whether it has it is where the two histories meet (Deployments.has). A deployment from
//   before the commit, or one parted from it, where a copy of the change may be in it, says nothing: waiting on is
//   true either way.
// - And at a build that was to deploy it and ended before it did, which leaves no deployment (githost#1159). A job that
//   never began doesn't say where it would have deployed, so it's told by its workflow and branch: the ones that made
//   the newest deployment there.
// - It's refused where nothing was ever deployed: the wait would never end, and its watcher would rest on it.
// - Bounds: one engine call when it's asked, and one a step, which judges one commit and queues the next.
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import type * as Ci from "../ci/ci.ts";
import { codeGrant } from "../code/code-ops.ts";
import * as Deployments from "../deployments/deployments.ts";
import * as DeploymentsSql from "../deployments/deployments-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Watches from "./watches.ts";
import * as WatchesOnceOps from "./watches-once-ops.ts";
import * as WatchesSql from "./watches-sql.ts";

/** A step of telling whoever waits in `environment`: the deployment it's about, and the last commit judged. */
interface LiveStep {
  readonly environment: string;
  readonly deploymentId: number;
  readonly failed: boolean;
  readonly after: string;
}

const liveThing = (environment: string, oid: Repo.Oid): Watches.Thing =>
  `live/${encodeURIComponent(environment)}/${oid}`;

/**
 * Whether what was deployed, `sha`, has `oid`. The engine 1, and none for the commit itself. `status` where it
 * couldn't say.
 */
async function has(
  context: Repo.Context,
  oid: Repo.Oid,
  sha: Repo.Oid,
): Promise<boolean | { readonly status: number; readonly message: string }> {
  if (oid === sha) return true;
  const got = await context.ports.engine.code<CodeActions["compare"]["answer"]>(
    await codeGrant(context, null),
    "compare",
    { base: oid, head: sha, page: 1, perPage: 1, files: false, hl: false },
  );
  return got.ok
    ? Deployments.has(oid, sha, got.value.mergeBase) === "has"
    : got;
}

const wentOut = (d: Deployments.Val, environment: string): Watches.Done => ({
  what: "live on " + environment,
  how: "deployed",
  by: d.creator,
  site: d.environmentUrl,
});

const failedOut = (d: Deployments.Val, environment: string): Watches.Done => ({
  what: "not live: the deployment to " + environment + " that has it failed",
  how: "deployed",
  by: d.creator,
});

const NOTHING_THERE =
  "so githost would never see your commit go out, and you'd wait for nothing. Tell your person that it's merged, and that you can't see when it goes live";

/** The environment a wait names, or where production is; refused where nothing was ever deployed. */
function placeOf(sql: Repo.Context["sql"], named: string): string {
  const refuse = (message: string): never => {
    throw new HttpError({ status: 422, type: "invalid", message });
  };
  if (named === "")
    return (
      DeploymentsSql.production(sql) ??
      refuse(
        "nothing deployed to production is on record here, " +
          NOTHING_THERE +
          ". If it goes out under another name, give that as the environment",
      )
    );
  // By the name it has here, whatever capitals it's asked in: a wait is found by it.
  return (
    DeploymentsSql.newestIn(sql, named)?.environment ??
    refuse("nothing was ever deployed to " + named + " here, " + NOTHING_THERE)
  );
}

/**
 * What a wait for a commit to go out finds as it's asked: the thing with its environment by name, and what stands
 * there. A commit that isn't here is a 404: mistyped, it would wait for good.
 */
async function look(
  context: Repo.Context,
  thing: Watches.Thing,
): Promise<{ readonly thing: Watches.Thing; readonly seen: Watches.Seen }> {
  const { sql } = context;
  const asked = WatchesOnceOps.liveOf(WatchesOnceOps.partsOf(thing).id);
  const { oid } = asked;
  const environment = placeOf(sql, asked.environment);
  const there = DeploymentsSql.standing(sql, environment);
  const found =
    there === undefined ? false : await has(context, oid, there.sha);
  if (typeof found === "object" && found.status === 404)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no commit " + oid + " here",
    });
  return {
    thing: liveThing(environment, oid),
    seen: {
      environment,
      // Where the engine couldn't say, what stands there is judged again from the queue (WatchesOnceOps.put).
      deploymentId: typeof found === "object" ? undefined : there?.deploymentId,
      done:
        there !== undefined && found === true
          ? wentOut(there, environment)
          : undefined,
      unsent: lastUnsent(context, environment),
    },
  };
}

/**
 * The deployment a chain of steps judges, while it's still the one that counts: what stands in the environment, or, for
 * one that failed, the newest there. Else a success said again of an old one, one taken back, or a failure since put
 * right would tell somebody what isn't so. Nobody is lost by stopping: what took its place queued a chain of its own.
 */
function counting(
  sql: Repo.Context["sql"],
  { environment, deploymentId, failed }: LiveStep,
): Deployments.Val | undefined {
  const d = failed
    ? DeploymentsSql.newestIn(sql, environment)
    : DeploymentsSql.standing(sql, environment);
  if (d?.deploymentId !== deploymentId) return undefined;
  return !failed || d.state === "failure" || d.state === "error"
    ? d
    : undefined;
}

/** watches/live: the next commit waited for in `environment`, told if the deployment has it, and the one after queued. */
async function liveStep(
  access: Repo.ContextAccess,
  message: LiveStep,
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const { environment } = message;
  const d = counting(sql, message);
  const oid = WatchesSql.nextLive(sql, environment, message.after);
  if (d === undefined || oid === undefined) return;
  const found = await has(context, oid, d.sha);
  if (typeof found === "object") {
    // The engine is away: tried again. Anything else is an answer about these two commits, and the next may do.
    if (found.status >= 500) throw new Error("compare: " + found.message);
    console.warn("watches/live: couldn't compare", oid, d.sha, found.message);
  }
  context.storage.transactionSync(() => {
    // Another went out, or this one was taken back, while the engine was asked.
    if (counting(sql, message) === undefined) return;
    const page =
      found === true
        ? WatchesSql.selectWaiting(
            sql,
            liveThing(environment, oid),
            WatchesOnceOps.TELL_PAGE + 1,
          )
        : [];
    const done = message.failed
      ? failedOut(d, environment)
      : wentOut(d, environment);
    for (const w of page.slice(0, WatchesOnceOps.TELL_PAGE))
      WatchesOnceOps.tell(access, w, done, now);
    // More wait for this one: it's the next again.
    const after = page.length > WatchesOnceOps.TELL_PAGE ? message.after : oid;
    if (WatchesSql.nextLive(sql, environment, after) !== undefined)
      QueueSql.enqueue(
        sql,
        { ...message, type: "watches/live", after },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

/** The workflow's job that made deployment `d`, from the page githost gave it; undefined for one made through the API. */
function jobOf(
  { sql, entity }: Repo.Context,
  d: Deployments.Val,
): Ci.CheckVal | undefined {
  const id = /\/job\/([1-9]\d{0,14})$/.exec(d.logUrl)?.[1];
  const job =
    id === undefined
      ? undefined
      : CiRunsSql.selectJob(sql, entity.repoId, Number(id));
  // Whoever deploys through the API may give any address as their log.
  return job?.environment?.deploymentId === d.deploymentId ? job : undefined;
}

/** The run whose job made deployment `d`, and that job's attempt; undefined for one made through the API. */
function deployedBy(
  context: Repo.Context,
  d: Deployments.Val,
): { readonly run: Ci.RunVal; readonly attempt: number | null } | undefined {
  const job = jobOf(context, d);
  if (job === undefined || job.runId === null) return undefined;
  const { sql, entity } = context;
  const run = CiRunsSql.selectRun(sql, entity.repoId, job.runId);
  return run === undefined ? undefined : { run, attempt: job.attempt };
}

/** The newest run of `run`'s workflow on its branch, of the few looked through. */
const newestLike = (
  sql: Repo.Context["sql"],
  run: Ci.RunVal,
): number | undefined =>
  CiRunsSql.selectRecent(sql, run.workflowId).find(
    (r) => r.headBranch === run.headBranch && !ofPull(r.event),
  )?.runId;

/** A run that a pull request set off: its branch is the pull request's, and may be a fork's of any name. */
const ofPull = (event: string): boolean => event.startsWith("pull_request");

/**
 * Run `runId`, if it ended without deploying to `environment`, where its workflow last deployed from its branch, and no
 * newer run of the two may still do it: that one tells as it ends.
 */
function unsent(
  context: Repo.Context,
  runId: number,
  environment: string,
): Ci.RunVal | undefined {
  const { sql, entity } = context;
  const run = CiRunsSql.selectRun(sql, entity.repoId, runId);
  if (
    run === undefined ||
    run.headBranch === null ||
    ofPull(run.event) ||
    run.status !== "completed" ||
    run.conclusion === "success" ||
    run.conclusion === "skipped" ||
    // Waiting for somebody to let it go, or about to run again.
    run.conclusion === "action_required" ||
    run.dispatch?.state === "pending" ||
    run.dispatch?.state === "sent"
  )
    return undefined;
  const newest = DeploymentsSql.newestIn(sql, environment);
  const last = newest === undefined ? undefined : deployedBy(context, newest);
  if (
    last === undefined ||
    // It got there: that deployment's own status has told.
    (last.run.runId === runId && last.attempt === run.attempt) ||
    last.run.workflowId !== run.workflowId ||
    last.run.headBranch !== run.headBranch ||
    ofPull(last.run.event)
  )
    return undefined;
  return (newestLike(sql, run) ?? runId) <= runId ? run : undefined;
}

/** The newest run that was to deploy to `environment`, if it ended before it did: said to whoever begins to wait. */
function lastUnsent(
  context: Repo.Context,
  environment: string,
): number | undefined {
  const newest = DeploymentsSql.newestIn(context.sql, environment);
  const by = newest === undefined ? undefined : deployedBy(context, newest);
  const last = by === undefined ? undefined : newestLike(context.sql, by.run);
  return last === undefined
    ? undefined
    : unsent(context, last, environment)?.runId;
}

/** watches/unsent: the next wait for a commit to go live, told if the run was to put it there; and the one after queued. */
async function unsentStep(
  access: Repo.ContextAccess,
  message: { readonly runId: number; readonly after: string },
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const { runId } = message;
  const thing = WatchesSql.nextLiveThing(sql, message.after);
  if (thing === undefined) return;
  const { environment, oid } = WatchesOnceOps.liveOf(
    WatchesOnceOps.partsOf(thing).id,
  );
  const next = (after: string): void => {
    if (WatchesSql.nextLiveThing(sql, after) !== undefined)
      QueueSql.enqueue(
        sql,
        { type: "watches/unsent", runId, after },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  };
  const run = unsent(context, runId, environment);
  if (run === undefined) {
    // Past every commit waited for in this environment: "g" sorts after hex.
    next(thing.slice(0, -oid.length) + "g");
    return;
  }
  const found = await has(context, oid, run.headOid);
  if (typeof found === "object") {
    if (found.status >= 500) throw new Error("compare: " + found.message);
    console.warn(
      "watches/unsent: couldn't compare",
      oid,
      run.headOid,
      found.message,
    );
  }
  context.storage.transactionSync(() => {
    // A newer run began, or this one runs again, while the engine was asked.
    const still = unsent(context, runId, environment);
    if (still === undefined) {
      next(thing);
      return;
    }
    const page =
      found === true
        ? WatchesSql.selectWaiting(sql, thing, WatchesOnceOps.TELL_PAGE + 1)
        : [];
    for (const w of page.slice(0, WatchesOnceOps.TELL_PAGE))
      WatchesOnceOps.tell(
        access,
        w,
        {
          what:
            "not live: build " +
            String(runId) +
            " has it, and ended before it deployed to " +
            environment +
            ": " +
            WatchesOnceOps.ended(still.conclusion),
          how: "started",
          by: still.triggeringActor,
        },
        now,
      );
    // More wait for this one: it's the next again.
    next(page.length > WatchesOnceOps.TELL_PAGE ? message.after : thing);
  });
}

export { liveStep, look, unsentStep };
