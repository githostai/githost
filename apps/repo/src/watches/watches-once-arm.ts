// What tells a watch that answers once to look again: a thing it may wait on moved. Called inside
// the transaction of the write that moved it. One indexed read, and one message when someone waits;
// whether the thing is done is watches-once-ops.ts's to judge, from where it stands then. Apart from
// that module so that CI, which it reads, can call this without a cycle.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Dispatch from "../ci/ci-dispatch.ts";
import type * as Events from "../events/events.ts";
import type * as Repo from "../repo/repo.ts";
import type { WebhookEvent } from "@githost/github-shapes/webhooks";
import type * as Watches from "./watches.ts";
import * as WatchesSql from "./watches-sql.ts";

function thingMoved(sql: Repo.Context["sql"], thing: Watches.Thing): void {
  if (!WatchesSql.anyWaiting(sql, thing)) return;
  QueueSql.enqueue(
    sql,
    { type: "watches/done", thing },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * Deployment `deploymentId` went out to `environment`, or failed: whoever waits for a commit there is told, if it
 * has theirs (watches/live). Called for each status that says so.
 */
function deployed(
  sql: Repo.Context["sql"],
  environment: string,
  deploymentId: number,
  failed: boolean,
): void {
  if (WatchesSql.nextLive(sql, environment, "") === undefined) return;
  QueueSql.enqueue(
    sql,
    { type: "watches/live", environment, deploymentId, failed, after: "" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * Run `runId` finished, and not well: where it was to put a commit somewhere and never got that far, no deployment says
 * so, and whoever waits for the commit there is told from here (watches/unsent).
 */
function runEnded(
  sql: Repo.Context["sql"],
  runId: number,
  conclusion: unknown,
): void {
  if (conclusion === "success" || conclusion === "skipped") return;
  if (WatchesSql.nextLiveThing(sql, "") === undefined) return;
  QueueSql.enqueue(
    sql,
    { type: "watches/unsent", runId, after: "" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** A commit's builds moved. */
const commitMoved = (sql: Repo.Context["sql"], oid: string): void =>
  thingMoved(sql, `commit/${oid}`);

/**
 * An event as GitHub names it, so a watch hears what a webhook does. A run held for approval is
 * `requested` and completed in one, so a run counts by its status and not by its action.
 */
function eventRecorded(
  sql: Repo.Context["sql"],
  event: Events.Def,
  named: readonly WebhookEvent[],
): void {
  const { id } = event.subject;
  for (const n of named) {
    if (n.event === "workflow_run" && event.payload.status === "completed") {
      thingMoved(sql, `run/${id}`);
      runEnded(sql, Number(id), event.payload.conclusion);
      const oid = event.payload.headOid;
      if (typeof oid === "string") commitMoved(sql, oid);
    }
    if (n.event === "issues" && n.action === "closed")
      thingMoved(sql, `issue/${id}`);
    if (n.event === "pull_request" && n.action === "closed")
      thingMoved(sql, `pull/${id}`);
  }
}

/**
 * A dispatch moved with no event to say so: it ended with nothing started, its runner chose among
 * its workflows, or went silent. `runs` are the runs that ended or went with it.
 */
function dispatchMoved(
  sql: Repo.Context["sql"],
  body: Dispatch.Body,
  runs: readonly number[] = [],
): void {
  const rerun = body.rerun?.runId;
  for (const runId of rerun === undefined ? runs : [...runs, rerun])
    thingMoved(sql, `run/${String(runId)}`);
  commitMoved(sql, body.sha);
}

export { deployed, dispatchMoved, eventRecorded };
