// Closes the issue an agent's goal was set on, from the agent's page once the goal was called done
// (components/agents/GoalLine.astro, githost#1109). Repo decides who may: triage there, or whoever opened it.
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../api-error";
import { repoIssueWrites } from "../repo/collab-writes";
import type { Services } from "../services/request";
import { goalRepo } from "./transcript-view";

/** Closes `issue` (`owner/name#12`) as completed: null, or why not. 2 calls: its repository by name, the write. */
export async function closeIssue(
  s: Services,
  issue: string,
): Promise<string | null> {
  const [, full = null, number] = /^([^#]+)#(\d{1,15})$/.exec(issue) ?? [];
  const repo = await goalRepo(s, full);
  if (repo === null) return "That issue isn't there.";
  try {
    await repoIssueWrites(s, repo, Number(number)).update({
      state: "closed",
      state_reason: "completed",
    });
    return null;
  } catch (e) {
    if (e instanceof ApiError) return e.message;
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return `${issue} wasn't closed: ${e.message}.`;
  }
}
