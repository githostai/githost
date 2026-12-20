// The workflows aspect's ops (githost#463): which repositories a computer takes workflow jobs for, and
// what its jobs may also read, as its person says. The domain's edge has let in only the computer's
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

/** `GET /workflows`: what it is, whether it takes workflow jobs, for which repositories, and its read list. */
function view(context: Ctx.Context): RunnerQueue.WorkflowsAnswer {
  const r = context.entity;
  return {
    name: r.name,
    os: r.os,
    arch: r.arch,
    refused: JobsOps.workflowsRefused(r),
    sandbox: r.workflowsSandbox,
    repos: WorkflowsSql.selectRepos(context.sql),
    read: WorkflowsSql.selectRead(context.sql),
  };
}

/**
 * `PUT /workflows/repos/:repoId`: the repository offered, or its offer changed (its forks). At most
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
    forks: body.forks,
    offeredBy: by,
    offeredAt: now,
  });
}

/**
 * `DELETE /workflows/repos/:repoId`: the repository taken off; it takes none of its jobs from now. A
 * job it holds already runs on: githostd's take at the repository is what's checked then. Idempotent.
 */
function withdraw(
  context: Ctx.Context,
  opened: OpenedClaims | undefined,
  repoId: number,
): void {
  requireChanger(context, opened);
  WorkflowsSql.deleteRepo(context.sql, repoId);
}

/** `PUT /workflows/read`: the folders outside its own a job may also read, replaced whole. */
function setRead(
  context: Ctx.Context,
  opened: OpenedClaims | undefined,
  body: RunnerQueue.WorkflowReadBody,
): readonly string[] {
  requireChanger(context, opened);
  WorkflowsSql.setRead(context.sql, body.paths);
  return body.paths;
}

export { offer, setRead, view, withdraw };
