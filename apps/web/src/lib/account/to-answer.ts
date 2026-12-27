// Where to say whether an agent's goal is done (githost/githost#1142): on the page of the commit it gave to show it, where
// the request, what's gone and what's new stand over the question. New readers sent from Home to the agent's own page
// went round by the code and the file's history before they found that.
import * as GoalClient from "@githost/auth/goal-client";
import { agentsByLogins } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { commitPath } from "../format.ts";
import { answeredOnIts } from "./answers-for.ts";
import { onAccount } from "./sessions.ts";
import { onlyCommit } from "./shows-done.ts";

/**
 * Where agent `login`'s goal is answered. The commit's page sends its reader on to the agent's own where it can't take
 * their answer, so what only it can tell isn't worked out here. 2 calls.
 */
export async function whereAnswered(
  s: Services,
  login: string,
  origin: string,
): Promise<string> {
  const its = answeredOnIts(login);
  if (s.viewerId === null) return its;
  try {
    const dir = await s.directory();
    s.budget.spend("directory agent by login");
    const agent = (await agentsByLogins(dir, [login])).get(login.toLowerCase());
    if (agent === undefined) return its;
    const { goal, mayCall } = await onAccount(s, "auth goal", (a) =>
      GoalClient.getGoal(a, { accountId: agent.id }),
    );
    const commit =
      mayCall && goal?.state === "says_done"
        ? onlyCommit(goal.claim?.evidence ?? [], origin)
        : null;
    return commit === null
      ? its
      : `${commitPath(commit.repo, commit.oid)}?${new URLSearchParams({ answer: login }).toString()}`;
  } catch (e) {
    if (e instanceof HttpError) return its;
    throw e;
  }
}
