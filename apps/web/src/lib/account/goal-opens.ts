// Whether an agent can open the repository its goal's issue is in (githost#1002), for whoever may give it a goal.
//
// Bounds, in subrequests: opens 2 (the agent by its login, then its Account); opensFor 1.
import * as GoalClient from "@githost/auth/goal-client";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { agentNamed } from "./sessions";

/** Agent `accountId`; true where the viewer isn't told, so nothing is said of an agent that isn't theirs to steer. */
export async function opensFor(
  s: Services,
  accountId: number,
  repo: string,
): Promise<boolean> {
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("auth goal opens");
      return GoalClient.goalOpens(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId },
        repo,
      );
    });
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return true;
    throw e;
  }
}

/** The same, by the agent's login. */
export const opens = async (
  s: Services,
  login: string,
  repo: string,
): Promise<boolean> => opensFor(s, (await agentNamed(s, login)).id, repo);
