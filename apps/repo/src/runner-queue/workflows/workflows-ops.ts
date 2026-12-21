// The workflows aspect's ops (githost#463): which repositories a computer takes workflow jobs for, as
// its person says. The domain's edge has let in only the computer's
// owner as a person (a person's own computer, or an owner of the organization's, as for its capacity);
// here a fine-grained token is refused too, since offering points someone's machine at a repository.
// Each runs inside the caller's transaction and makes no subrequest. The repository's own list
// (repo's ci-computers) is written first on an offer and last on a withdrawal, so a change half done
// leaves this queue refusing.
import { HttpError } from "@githost/lib/http-error";
import type { OpenedClaims } from "@githost/lib/claims";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import { MAX_WORKFLOW_REPOS } from "../runner-queue.ts";
import * as JobsOps from "../jobs/jobs-ops.ts";
import * as WorkflowsSql from "./workflows-sql.ts";

const forbidden = (message: string): never => {
  throw new HttpError({ status: 403, type: "forbidden", message });
};

/**
 * The person changing this computer's workflows: on a full credential, since a fine-grained token's
 * holder isn't answerable for a machine; and a computer githost runs, or one removed, has none.
 */
function requireChanger(
  context: Ctx.Context,
  opened: OpenedClaims | undefined,
): number {
  const c = opened?.claims;
  if (c?.kind !== "user")
    return forbidden("A computer's workflows are changed by its person");
  if (c.token !== null)
    return forbidden(
      "A fine-grained token can't offer a computer for workflows: use a full-access token or sign in",
    );
  const r = context.entity;
  if (r.kind === "container")
    throw new HttpError({
      status: 409,
      type: "container",
      message: "githost's own machines take no workflow jobs from here",
    });
  if (r.revokedAt !== null)
    throw new HttpError({
      status: 403,
      type: "revoked",
      message: "This computer was removed",
    });
  return c.id;
}

/** `GET /workflows`: what it is, whether it takes workflow jobs, and for which repositories. */
function view(context: Ctx.Context): RunnerQueue.WorkflowsAnswer {
  const r = context.entity;
  return {
    name: r.name,
    os: r.os,
    arch: r.arch,
    refused: JobsOps.workflowsRefused(r),
    repos: WorkflowsSql.selectRepos(context.sql),
  };
}

/**
 * `PUT /workflows/repos/:repoId`: the repository offered, or offered again. At most
 * MAX_WORKFLOW_REPOS: one past it is 409 `workflows-full`. Whether the repository is the person's to
 * offer is the repository's to say, on its own list, written before this.
 */
function offer(
  context: Ctx.Context,
  opened: OpenedClaims | undefined,
  repoId: number,
  body: RunnerQueue.WorkflowOfferBody,
  now: number,
): RunnerQueue.WorkflowRepo {
  const by = requireChanger(context, opened);
  const sql = context.sql;
  if (
    WorkflowsSql.selectRepo(sql, repoId) === undefined &&
    WorkflowsSql.countRepos(sql) >= MAX_WORKFLOW_REPOS
  )
    throw new HttpError({
      status: 409,
      type: "workflows-full",
      message:
        "A computer takes workflow jobs for " +
        String(MAX_WORKFLOW_REPOS) +
        " repositories at most: take one off first",
    });
  return WorkflowsSql.upsertRepo(sql, {
    repoId,
    fullName: body.fullName,
    offeredBy: by,
    offeredAt: now,
  });
}

/**
 * `DELETE /workflows/repos/:repoId`: the repository taken off; it takes none of its jobs from now, and
 * githostd, asked for a report at once, is told to stop those running (`toStop`). The repository has no
 * say in it: whoever's computer this is may hold no role there any more. Idempotent.
 */
function withdraw(
  context: Ctx.Context,
  opened: OpenedClaims | undefined,
  repoId: number,
): void {
  requireChanger(context, opened);
  WorkflowsSql.deleteRepo(context.sql, repoId);
}

/** Of the workflow jobs a report says are running, those whose repository it isn't offered to now. */
function toStop(
  context: Ctx.Context,
  report: RunnerQueue.Report,
): readonly string[] {
  return (report.workflows?.running ?? []).filter(
    (j) =>
      WorkflowsSql.selectRepo(context.sql, Number(j.split("/")[0])) ===
      undefined,
  );
}

export { offer, toStop, view, withdraw };
