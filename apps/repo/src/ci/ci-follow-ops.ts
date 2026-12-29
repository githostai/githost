// `on: workflow_run`: a run that moved (requested, in_progress, completed) starts the default branch's workflows that
// wait for it, as GitHub's. What starts and with what is ci/trigger's and ci/dispatch's (ci-default-ops.ts,
// ci-dispatch-ops.ts), as an issue's is. Here is what the started run takes from the one before it, read in the
// transaction that moved that one, since either may be run again or change afterward.
//
// A run started this way has no secrets where the one that started it had none, however many runs on and however often it's run
// again. GitHub gives it the repository's secrets and a token that writes whatever started it, so a stranger's pull
// request sets off a run that has them. Here it has them only where the first run did (docs/contributing/ci-runner.md,
// "A run that another one starts").
import { isBuiltinBot } from "@githost/directory/read";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import { cacheRefs } from "./ci-cache-refs.ts";
import * as CiDefaultSql from "./ci-default-sql.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** GitHub's: how many runs on from the first one a chain goes. */
const MAX_DEPTH = 3;

/** What of a run starts others: GitHub's `workflow_run` types. */
type Moved = "requested" | "in_progress" | "completed";

/** Why a run started by `run`, which has no secrets, has none either: a clause, as noSecretsWhy's are. */
function sameWhy(run: Ci.RunVal, body: Dispatch.Body): string {
  const { after, pr } = body;
  if (after !== undefined && after.noSecrets !== null) return after.noSecrets;
  if (pr?.fork === true && body.event !== "pull_request_target")
    return (
      "It was started by a run of pull request #" +
      String(pr.number) +
      ", which comes from a fork"
    );
  const why = run.noSecrets;
  return why === null
    ? "The run that started it has no secrets"
    : "The run that started it has no secrets either: " +
        why.charAt(0).toLowerCase() +
        why.slice(1);
}

/**
 * What a run started by `run` takes from it, as it stands in this transaction. Undefined where it starts nothing: it's
 * the third in a row, or it never went. One held for approval or by an admin's setting, or that couldn't be read or
 * paid for, has no plan for this attempt, and nothing has said what it may have.
 */
function takenFrom(
  { sql, entity }: Repo.Context,
  run: Ci.RunVal,
): Dispatch.After | undefined {
  const went = CiPlansSql.selectTrust(sql, run.runId, run.attempt);
  const d = CiDispatchSql.selectRegistering(sql, run.runId, run.attempt);
  if (went === undefined || d === undefined) return undefined;
  const { after, rerun } = d.body;
  const depth = (after?.depth ?? 0) + 1;
  if (depth > MAX_DEPTH) return undefined;
  return {
    runId: run.runId,
    attempt: run.attempt,
    depth,
    ref: after?.ref ?? went.ref,
    noSecrets:
      went.trusted && run.noSecrets === null ? null : sameWhy(run, d.body),
    cache: cacheRefs(d.body, entity.defaultBranch),
    // Whoever ran this one again set it going then; else it was going since the first.
    setGoingAt:
      rerun === undefined && after !== undefined
        ? after.setGoingAt
        : d.createdAt,
    scheduled: run.event === "schedule" || after?.scheduled === true,
    foreign: CiRunsSql.selectBy(sql, entity.repoId, run.runId).foreign === true,
  };
}

/**
 * Run `run` moved, recorded as event `seq` in this transaction: the workflows waiting for it are looked for. One lookup
 * where none is, and local SQL alone.
 */
function moved(
  context: Repo.Context,
  run: Ci.RunVal,
  action: Moved,
  seq: number,
  now: number,
): void {
  const { sql, entity } = context;
  if (isBuiltinBot(run.triggeringActor.accountId)) return;
  // Not all read yet: whether anything waits for it is found out when the message runs.
  if (
    CiDefaultSql.unread(sql, "refs/heads/" + entity.defaultBranch) ===
      undefined &&
    CiDefaultSql.listening(sql, "workflow_run", action).length === 0
  )
    return;
  const after = takenFrom(context, run);
  if (after === undefined) return;
  QueueSql.ensure(
    sql,
    {
      type: "ci/trigger",
      seq,
      act: CiRunsSql.selectAct(sql, run.runId),
      after,
    },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

export { MAX_DEPTH, moved };
