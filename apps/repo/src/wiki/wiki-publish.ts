// POST /wiki/publish in a wiki: a branch of it brought into the default one, which is what its readers see.
// What an agent hadn't pushed when its session ended is on such a branch (`ended/<agent>/<time>`), and so is
// anything someone pushed there to be looked at first. A wiki takes no pull requests, so this is its merge.
//
// It lands as one merge commit by whoever publishes, over the branch's own commits, whose authors stay.
// They're judged as pushing it: contents:write on the default branch, their path grants over what the
// branch changes, and the push hooks. Changes to different lines are both kept, as two saves of a page are
// (wiki-ops.ts savePage); to the same lines, nothing is written and the answer names the files.
//
// Subrequests, a fixed bound: its repository asked 1, then takeIn's as PUT /pulls/:n/update-branch has them.
import { HttpError } from "@githost/lib/http-error";
import * as Acts from "../acts/acts.ts";
import { takeIn } from "../merge/update-branch.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { headOf } from "./wiki-files.ts";
import type * as Wiki from "./wiki.ts";

const HEADS = "refs/heads/";

const refuse = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

async function publish(
  access: Repo.ContextAccess,
  ask: Wiki.Publish,
): Promise<Wiki.Published> {
  const { context } = access;
  if (context.entity.wikiOf === null)
    return refuse(422, "validation", "this repository isn't a wiki");
  const { branch, tip: ours } = headOf(context);
  // Asked before anything is said of the branch: whoever may write here is shown saved work too.
  const allowed = await can(access, "contents:write", { ref: HEADS + branch });
  if (ours === undefined)
    return refuse(422, "validation", "this wiki has no pages to add to yet");
  const from = HEADS + ask.branch;
  const theirs = RefsSql.select(context.sql, from)?.oid;
  if (theirs === undefined)
    return refuse(422, "validation", "this wiki has no such branch");
  if (theirs !== ask.expected)
    return refuse(
      409,
      "conflict",
      "the branch has changed since: look at it again, then publish it",
    );
  const taken = await takeIn(access, allowed, {
    branch,
    base: ask.branch,
    ours,
    theirs,
    method: "merge",
    borrowed: [],
    judges: ["base"],
    message: `Publish ${ask.branch}\n`,
    linear:
      "rebase the branch onto " +
      branch +
      " with git, and push it there instead",
    under: RefsSql.selectPushAct(context.sql, from, theirs) ?? Acts.nobody,
  });
  if ("conflicts" in taken)
    return { published: false, conflicts: taken.conflicts };
  if ("nothing" in taken)
    return { published: true, commit: ours, unchanged: true };
  return { published: true, commit: taken.oid, unchanged: false };
}

export { publish };
