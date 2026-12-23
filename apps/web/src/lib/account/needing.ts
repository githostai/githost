// Just the agents that need one thing of the reader, for one cause, as Home counts them (githost#388): "8 agents aren't
// getting messages", and which 8. Page: /agents/needs, where Home's entries about several agents lead.
//
// Who they are is the reader's own Tenant's to say (GET /user/home/needs), so it's the same agents Home counts, at most 20
// of them by name. What each last said and what's wrong with it is its owner's list's, asked as finding one by name asks
// it (./find-agents.ts), so nothing more is told of an agent here than there.
//
// Bounds, in subrequests: 11. What needs them, and the names (2); those agents' owners (1); the reader's organizations (1);
// the owners' Tenants (≤ MAX_OWNERS, 4); and what the rows take (3, find-agents.ts agentsShown).
import {
  isAgentId,
  namedByIds,
  type AgentNamed,
} from "@githost/directory/read";
import { MAX_OWNERS } from "@githost/rest/owners";
import * as HomeRest from "@githost/rest/home";
import { soonAt } from "../format";
import { isOwnNeed, needSaid, type NeedSaid } from "../home/answer.ts";
import type { Services } from "../services/request";
import {
  agentsShown,
  askOwners,
  listsOf,
  type FoundAgents,
} from "./find-agents";

export interface AgentsNeeding extends Pick<
  FoundAgents,
  "agents" | "unread" | "links"
> {
  readonly said: NeedSaid;
}

/** The agents with this `need` and `why`, longest first; undefined where none has it now, or for an agent, who has no Home. */
export async function agentsNeeding(
  s: Services,
  of: { readonly need: string; readonly why: string | null },
  me: string,
): Promise<AgentsNeeding | undefined> {
  if (s.viewerId === null || isAgentId(s.viewerId)) return undefined;
  const needs = await s.withSeal(async (on) => {
    s.budget.spend("tenant needs");
    s.budget.spend("directory names of what needs them");
    return HomeRest.homeNeeds(await s.rest(on), of);
  });
  const said = needSaid(needs, of, me, soonAt);
  if (said === undefined) return undefined;
  const ids = needs.agents.filter(isOwnNeed).map((a) => a.agent.id);
  s.budget.spend("directory agents by id");
  const [{ agents: named }, mine] = await Promise.all([
    s.directory().then((d) => namedByIds(d, ids)),
    listsOf(s, me),
  ]);
  const listed = ids.flatMap((id): AgentNamed[] => {
    const a = named.get(id);
    return a === undefined
      ? []
      : [
          {
            id,
            login: a.login,
            ownerId: a.ownerId,
            owner: a.owner,
            ownerType: a.ownerType,
            retired: a.retiredAt !== undefined,
            revoked: a.revoked,
          },
        ];
  });
  const owners = [...Map.groupBy(listed, (a) => a.ownerId).values()];
  const answer = await askOwners(s, "", owners.slice(0, MAX_OWNERS));
  // One whose owner wasn't asked, or didn't answer, is still there, by name.
  return { said, ...(await agentsShown(s, listed, answer, mine)) };
}
