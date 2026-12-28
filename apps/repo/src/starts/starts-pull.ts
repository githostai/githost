// A program's start in a repository whose default branch takes changes only by pull request (githost/program#493): its
// files go on a branch of the start's own, in a pull request in the name of the person who pressed, and the start reads
// that pull request until somebody merges or closes it. auth alone asks, acting for that person, who is judged as they
// stand at each request. Nothing here merges: that's a person's, by the branch's own rule.
import { HttpError } from "@githost/lib/http-error";
import * as CommitsHttp from "../commits/commits-http.ts";
import * as CommitsOps from "../commits/commits-ops.ts";
import * as Parse from "../issues/issues-parse.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { isStarts } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { actingOf } from "../repo/acting.ts";
import { canOrProgram } from "../repo/program.ts";
import * as LeakedWords from "../repo/leaked-words.ts";
import type * as Repo from "../repo/repo.ts";
import * as StartsGuide from "./starts-guide.ts";
import type * as Starts from "./starts.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

/**
 * POST /starts/pull `{branch, title, body, message, edits}`: the files in one commit on `branch`, new from the default
 * branch, and a pull request from it. Asked again, as when an answer was lost, it makes only what isn't there: the
 * branch is this start's own, so what's on it is what an earlier try made.
 */
async function open(
  access: Repo.ContextAccess,
  body: unknown,
  now: number,
): Promise<Starts.PullMade> {
  const { context } = access;
  const { sql, entity } = context;
  const b = Parse.record(body);
  const branch = b["branch"];
  const title = b["title"];
  const says = b["body"];
  if (typeof branch !== "string" || !isStarts(branch))
    throw invalid("branch: a start's own, githost/start-<id>");
  if (typeof title !== "string" || typeof says !== "string")
    throw invalid("title and body: the pull request's words");
  const base = entity.defaultBranch;
  const writes = await canOrProgram(access, "contents:write", {
    ref: "refs/heads/" + branch,
  });
  const acting = actingOf(access, await canOrProgram(access, "pulls:write"));
  const held = PullsSql.selectNewestFrom(sql, entity.repoId, branch);
  if (held !== undefined) return { number: held };
  // The description quotes what the person asked for.
  await LeakedWords.refuseInWords(
    access,
    acting,
    "this pull request",
    [
      { where: "its title", now: title },
      { where: "its description", now: says },
    ],
    now,
  );
  if (RefsSql.select(sql, "refs/heads/" + branch) === undefined)
    await CommitsOps.commitFiles(
      access,
      writes,
      CommitsHttp.parseCommit(
        { branch, from: base, message: b["message"], edits: b["edits"] },
        () => base,
      ),
    );
  // Nothing is awaited from here to the write.
  return context.storage.transactionSync(() => {
    const made = PullsSql.selectNewestFrom(sql, entity.repoId, branch);
    if (made !== undefined) return { number: made };
    const pull = PullsOps.openPull(
      access,
      acting,
      {
        create: {
          title,
          body: says,
          head: { ref: branch, repoId: entity.repoId },
          base: { ref: base, repoId: entity.repoId },
        },
        mentions: [],
      },
      now,
    );
    MergeOps.opened(access, pull.number, pull.base.ref, now);
    return { number: pull.number };
  });
}

/**
 * GET /starts/pull/:number `?role=`: whether it's merged, closed or open, and who closed it. Merged, whether a
 * start in the role could be made from the default branch's tip now: a reviewer may have changed the files, and the start goes
 * on from what was merged. Only a refused pulls:read, or no such pull request, is a refusal of the whole.
 */
async function read(
  access: Repo.ContextAccess,
  number: number,
  role: string,
): Promise<Starts.PullStands> {
  await canOrProgram(access, "pulls:read");
  const { merged, issue } = PullsOps.mustPull(access, number);
  if (merged !== null)
    return {
      state: "merged",
      commit: merged.oid,
      wrong: await wrongFor(access, role),
    };
  if (issue.state === "open") return { state: "open" };
  const by =
    issue.closedBy?.outside === undefined
      ? issue.closedBy?.accountId
      : undefined;
  return {
    state: "closed",
    by:
      by === undefined
        ? null
        : ((await access.context.ports.directory.logins([by])).get(by) ?? null),
  };
}

/** Why a start in `role` would be refused from what was merged, as the person it's for reads it; null: it wouldn't. */
async function wrongFor(
  access: Repo.ContextAccess,
  role: string,
): Promise<string | null> {
  let answer: Awaited<ReturnType<typeof canOrProgram>>;
  try {
    answer = await canOrProgram(access, "contents:read");
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return "you can't read the repository's files now";
    throw error;
  }
  return await StartsGuide.wrongWith(access, answer, role);
}

export { open, read };
