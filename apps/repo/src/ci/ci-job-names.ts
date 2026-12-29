// The checks the default branch's workflows would make on a pull request, by name, read from their files: a rule may
// require one before anything has run here, as in a project just brought from GitHub, and it has to know githost runs it.
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import { listeningOf } from "./ci-triggers.ts";

/** The events whose runs check a pull request's commit. A job of any other would be waited for in vain. */
const CHECKS: ReadonlySet<string> = new Set([
  "push",
  "pull_request",
  "pull_request_target",
]);

/** Whether its file asks for one of them; a file that doesn't parse asks for nothing. */
const checksPulls = (content: string): boolean =>
  listeningOf(content)?.asks.some(([event]) => CHECKS.has(event)) === true;

/**
 * Each job's name as its check has it, a matrix's combinations each by its own, sorted. Left out: a job that waits for
 * an earlier one's outputs or calls another workflow, whose names nobody knows yet, and a workflow that's off. A read
 * that fails is an error, never an empty list: 2 subrequests, the files and the planner.
 */
async function jobNames({
  context,
}: Repo.ContextAccess): Promise<readonly string[]> {
  const { sql, ports, entity } = context;
  const ref = "refs/heads/" + entity.defaultBranch;
  const commit = RefsSql.select(sql, ref)?.oid;
  if (commit === undefined) return [];
  const read = await ports.engine.code<Dispatch.Workflows>(
    await codeGrant(context, null),
    "workflows",
    { commit },
  );
  if (!read.ok)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "the workflow files can't be read now: " + read.message,
    });
  const off = CiRunsSql.disabledPaths(sql);
  const files = read.value.files.filter(
    (f) => !off.has(f.path) && checksPulls(f.content),
  );
  if (files.length === 0) return [];
  const planned = await ports.planner.start({
    files,
    event: {
      repo: "",
      event: "push",
      sha: commit,
      ref,
      actor: "",
      defaultBranch: entity.defaultBranch,
    },
    only: files.map((f) => f.path),
    changedRead: true,
    changed: null,
  });
  // Final: files the planner refuses make no checks.
  if (planned.ok === undefined) return [];
  const names = planned.ok.runs.flatMap((r) =>
    r.error === undefined
      ? r.jobs.filter((j) => !j.late).map((j) => j.name)
      : [],
  );
  return [...new Set(names)].sort();
}

export { jobNames };
