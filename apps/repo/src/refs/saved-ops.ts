// Who saved work is shown to. An agent's session ends, or a codespace's person loses access, and
// githost saves what wasn't pushed to an ended/ branch (refs.ts isEnded). Nobody chose to publish it,
// so in a public repository it's there only for people who can write in it: to anyone else no list, count
// or log has it, and its name is "not found" (githost#776). In a private or internal repository
// whoever reads the repository reads it.
//
// This hides the branch, not its commits: one can still be read by its id, as a review ref's can.
import { rank } from "../repo/actions.ts";
import { type Answer as CanAnswer, can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { isEnded } from "./refs.ts";
import * as RefsSql from "./refs-sql.ts";

/**
 * Whether the caller is someone saved work is shown to: anyone in a repository that isn't public, else
 * by the role they hold, not by what their credential may write, so a writer's read-only token and an
 * archived repository's writers still see it. In a public repository it asks the owner's Tenant (1),
 * for a caller who's signed in; ask only when there's saved work to show or leave out.
 */
async function writesHere(access: Repo.ContextAccess): Promise<boolean> {
  return (
    access.context.entity.visibility !== "public" ||
    shownTo(access.context, await can(access, "contents:read"))
  );
}

/** As writesHere, by an answer can() (never allows(), whose role is only the floor's) already gave. */
const shownTo = (
  context: Repo.Context,
  answer: Pick<CanAnswer, "role" | "visitor">,
): boolean =>
  context.entity.visibility !== "public" ||
  (answer.visitor !== true && rank(answer.role) >= rank("write"));

/** Whether a list leaves saved work out for this caller. No call where there's none here, or nobody to hide it from. */
async function hidesSaved(access: Repo.ContextAccess): Promise<boolean> {
  const { sql, entity } = access.context;
  if (entity.visibility !== "public" || !RefsSql.hasSaved(sql)) return false;
  return !(await writesHere(access));
}

/** Whether any of `refs` (full names) is saved work this caller isn't shown: for a read that names it. */
async function hidesAny(
  access: Repo.ContextAccess,
  refs: readonly string[],
): Promise<boolean> {
  return refs.some(isEnded) && !(await writesHere(access));
}

export { hidesAny, hidesSaved, shownTo };
