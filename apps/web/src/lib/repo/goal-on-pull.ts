// The goal an agent's pull request answers, read for the pull request's own page (lib/goal-on-pull.ts).
//
// Bounds, in subrequests: 1 (the agent's goal), and none for anybody whose merge it isn't.
import * as GoalClient from "@githost/auth/goal-client";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Pulls from "@githost/repo/pulls";
import { onAccount } from "../account/sessions";
import { goalOnPull, type GoalOnPull } from "../goal-on-pull";
import type { Services } from "../services/request";

/**
 * What merging `pull` says, or said, of its agent's goal. Read only for whoever may be the one to say so: signed in,
 * and able to merge it (`writes`) or the one who did. Null where it can't be read now: the page then says nothing of it.
 */
export async function readGoalOnPull(
  s: Services,
  repo: string,
  number: number,
  pull: Pick<Pulls.Val, "issue" | "merged">,
  writes: boolean,
): Promise<GoalOnPull | null> {
  const me = s.viewerId;
  const { author, state } = pull.issue;
  const { merged } = pull;
  const asks =
    merged === null
      ? writes && state === "open"
      : merged.method !== "push" &&
        "accountId" in merged.by &&
        merged.by.accountId === me;
  if (
    me === null ||
    !asks ||
    !("accountId" in author) ||
    !isAgentId(author.accountId)
  )
    return null;
  const { accountId } = author;
  try {
    const view = await onAccount(s, "auth goal", (a) =>
      GoalClient.getGoal(a, { accountId }),
    );
    return goalOnPull(
      view,
      me,
      { repo, number, mergedAt: merged?.at ?? null },
      (await s.env()).PUBLIC_ORIGIN,
    );
  } catch (e) {
    if (e instanceof HttpError) return null;
    throw e;
  }
}
