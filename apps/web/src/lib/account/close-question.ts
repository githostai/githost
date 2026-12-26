// Closing what an agent asked the viewer, without answering it (githost/githost#886): from beside the question on
// Home, the Agents list and the agent's own page. The question ends where it's kept, and the agent is told that
// it was closed; those pages follow a few seconds later, once the agent's own account has heard.
//
// Subrequests: the agent by login, and the repository by name where it asked on an issue (2 at most, together), then
// the close at the Tenant that keeps the question (1).
import { agentsByLogins, repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";
import { messageAskedIn, placeOf } from "./closed-question.ts";

/** The agent `login`'s question to the viewer, closed: `on` is the page it asked on or the message (messageAsked), or null for one no page knows the id of. */
export async function closeQuestion(
  s: Services,
  login: string,
  on: string | null,
): Promise<void> {
  const message = on === null ? undefined : messageAskedIn(on);
  const place = on === null || message !== undefined ? null : placeOf(on);
  if (place === undefined)
    throw new HttpError({
      status: 422,
      type: "no-question",
      message: "That isn't an issue or a pull request",
    });
  const dir = await s.directory();
  s.budget.spend("directory agent by login");
  if (place !== null) s.budget.spend("directory repo by name");
  const [agents, repo] = await Promise.all([
    agentsByLogins(dir, [login]),
    place === null ? null : repoByName(dir, place.owner, place.name),
  ]);
  const agent = agents.get(login.toLowerCase());
  if (agent === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `There's no agent called ${login}`,
    });
  // Nothing was asked there, which is what a repository they can't read answers too: neither says which it was.
  if (repo === undefined) return;
  await s.withSeal(async (seal) => {
    s.budget.spend("tenant close question");
    return Tenant.closeQuestions(
      {
        TenantDomain: (await s.env()).TenantDomain,
        token: seal ?? undefined,
      },
      { tenantId: repo === null ? agent.ownerId : repo.ownerId },
      {
        asker: agent.id,
        on:
          repo === null || place === null
            ? null
            : { repoId: repo.id, number: place.number },
        message,
      },
    );
  });
}
