// A fork's branch brought up to a pull request's base in another repository of its network (#622):
// what PUT /pulls/:n/update-branch in the base answers a front to ask for here, on the caller's own seal.
//
// The request is only names: the base's repository and branch, the method, and the tip the caller expects.
// Nothing the base said is taken as fact. This fork judges the caller as their push to the branch (can(),
// then everything takeIn checks), and asks the base for its branch's tip itself, as merge-upstream asks its
// parent (forks/lend): the base lends only within the network, to someone who reads it, and never to a
// repository more widely read than it is.
//
// Nor can this fork tell there's a pull request: it may be asked directly, for any branch of the network
// the caller reads, one they made for this included. So what the base brings is judged as the caller's
// own change (`judges`), and is trusted only from the parent's default branch (`under`).
//
// Subrequests, a fixed bound: can() ≤5, the base's loan 1, the ledger's borrow ≤1, then takeIn's ≤11
// (update-branch.ts). ≤18.
import { HttpError } from "@githost/lib/http-error";
import * as Acts from "../acts/acts.ts";
import type * as Merge from "../merge/merge.ts";
import { MOVED_HEAD, takeIn, updated } from "../merge/update-branch.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { callerOf, can, sameCaller } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Forks from "./forks.ts";
import * as ForksSql from "./forks-sql.ts";
import { takePacks } from "./forks-upstream.ts";

const HEADS = "refs/heads/";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

const forbidden = (message: string): never => {
  throw new HttpError({ status: 403, type: "forbidden", message });
};

/**
 * POST /forks/update-branch: `asked.branch` here takes in `asked.base`, by a merge commit or by replaying
 * its commits. The refusals are update-branch's; 403 when the caller can't push to the branch or can't
 * read the base.
 */
async function updateFromBase(
  access: Repo.ContextAccess,
  asked: Merge.UpdateFromBase,
  now: number,
): Promise<Merge.UpdatedBranch> {
  const { context } = access;
  const { sql, entity } = context;
  const ref = HEADS + asked.branch;
  const allowed = await can(access, "contents:write", {
    ref,
    force: asked.method === "rebase",
    maintainers: true,
  });
  const { subject } = allowed;
  // The base is read for the caller, so there has to be one.
  if (subject.accountId === null)
    return forbidden(
      "updating a fork's branch reads the base for a person or an agent",
    );
  const ours = RefsSql.select(sql, ref)?.oid;
  if (ours === undefined) return invalid("the head branch doesn't exist");
  if (asked.expected !== undefined && asked.expected !== ours)
    return invalid(MOVED_HEAD);
  const networkId = ForksSql.selectNetwork(sql);
  if (networkId === undefined || asked.base.repoId === entity.repoId)
    return invalid("the base isn't in this repository's fork network");
  const borrower: Forks.Borrower = {
    repoId: entity.repoId,
    visibility: entity.visibility,
  };
  const lent = await context.ports.forks.upstream(
    asked.base.repoId,
    borrower,
    networkId,
    asked.base.branch,
    allowed.act,
    sameCaller(callerOf(access), {
      accountId: subject.accountId,
      ownerId: subject.ownerId,
    }),
  );
  if (lent === "unreadable")
    return forbidden("you can't read the pull request's base repository");
  if (lent === "refused")
    return invalid(
      "the base's commits can't go into this fork: it isn't in the same fork network, or more people can read the fork than the base",
    );
  const theirs = lent.tip ?? null;
  if (theirs === null) return invalid("the base branch doesn't exist");
  if (theirs === ours)
    return invalid("There are no new commits on the base branch.");
  return updated(
    await takeIn(access, allowed, {
      branch: asked.branch,
      base: asked.base.branch,
      ours,
      theirs,
      method: asked.method,
      borrowed: await takePacks(
        context,
        networkId,
        borrower,
        { ...lent, repoId: asked.base.repoId },
        now,
      ),
      from: asked.base.repoId,
      judges: ["branch", "base"],
      // Who pushed the base's branch isn't known here, so only the parent's branch this fork's default one
      // follows counts as the repository's own, as syncing it does. The same name in any other
      // repository of the network says nothing: anyone may have a fork.
      under:
        asked.base.repoId === entity.parentId &&
        asked.base.branch === entity.defaultBranch
          ? null
          : Acts.nobody,
    }),
  );
}

export { updateFromBase };
