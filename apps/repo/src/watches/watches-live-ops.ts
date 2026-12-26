// Waiting for a commit to go out (githost#1138): "tell me when 8b1f0c2 is live on production".
//
// - It answers at a deployment that has the commit: one that went out, or one that failed, as a build that failed
//   ends the wait for it. Whether it has it is where the two histories meet (Deployments.has). A deployment from
//   before the commit, or one parted from it, where a copy of the change may be in it, says nothing: waiting on is
//   true either way.
// - It's refused where nothing was ever deployed: the wait would never end, and its watcher would rest on it.
// - Bounds: one engine call when it's asked, and one a step, which judges one commit and queues the next.
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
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

export { liveStep, look };
