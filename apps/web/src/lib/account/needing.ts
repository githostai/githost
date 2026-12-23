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
  agentsByLogins,
  isAgentId,
  namedByIds,
  type AgentNamed,
  type DirectoryAgent,
} from "@githost/directory/read";
import * as SessionClient from "@githost/auth/session-client";
import { MAX_OWNERS } from "@githost/rest/owners";
import * as HomeRest from "@githost/rest/home";
import { HttpError } from "@githost/lib/http-error";
import { soonAt } from "../format";
import { isOwnNeed, needSaid, type NeedSaid } from "../home/answer.ts";
import type { Services } from "../services/request";
import {
  agentsShown,
  askOwners,
  listsOf,
  type FoundAgent,
  type FoundAgents,
} from "./find-agents";
import { onAccount } from "./profile";
import type { Restarted, Since } from "./restart-words.ts";

export interface AgentsNeeding extends Pick<
  FoundAgents,
  "agents" | "unread" | "links"
> {
  readonly said: NeedSaid;
  /** The cause it's for, where the address left it out: a link made before there were two for `unheard`. */
  readonly why: string | null;
}

const agentNamed = (a: DirectoryAgent): AgentNamed => ({
  id: a.id,
  login: a.login,
  ownerId: a.ownerId,
  owner: a.owner,
  ownerType: a.ownerType,
  retired: a.retiredAt !== undefined,
  revoked: a.revoked,
});

/** The agents with this `need` and `why`, longest first; undefined where none has it now, or for an agent, who has no Home. */
export async function agentsNeeding(
  s: Services,
  asked: { readonly need: string; readonly why: string | null },
  me: string,
): Promise<AgentsNeeding | undefined> {
  if (s.viewerId === null || isAgentId(s.viewerId)) return undefined;
  const needs = await s.withSeal(async (on) => {
    s.budget.spend("tenant needs");
    s.budget.spend("directory names of what needs them");
    return HomeRest.homeNeeds(await s.rest(on), asked);
  });
  // Those that need a restart, where nobody said which; those that may come back by themselves when there are none.
  const why =
    asked.why === null && asked.need === "unheard"
      ? needs.agents.some((a) => a.why === "late")
        ? "late"
        : "recent"
      : asked.why;
  const of = { need: asked.need, why };
  const said = needSaid(needs, of, me, soonAt);
  if (said === undefined) return undefined;
  const ids = needs.agents
    .filter(
      (a) =>
        isOwnNeed(a) && (asked.why !== null || why === null || a.why === why),
    )
    .map((a) => a.agent.id);
  s.budget.spend("directory agents by id");
  const [{ agents: named }, mine] = await Promise.all([
    s.directory().then((d) => namedByIds(d, ids)),
    listsOf(s, me),
  ]);
  const listed = ids.flatMap((id): AgentNamed[] => {
    const a = named.get(id);
    return a === undefined ? [] : [agentNamed(a)];
  });
  const owners = [...Map.groupBy(listed, (a) => a.ownerId).values()];
  const answer = await askOwners(s, "", owners.slice(0, MAX_OWNERS));
  // One whose owner wasn't asked, or didn't answer, is still there, by name.
  return { said, why, ...(await agentsShown(s, listed, answer, mine)) };
}

/** How one restarted stands now. One whose owner's list couldn't be read (`unread`) isn't said to be back. */
export const sinceOf = (
  { agent: a, owner }: FoundAgent,
  unread: readonly string[],
): Since =>
  a.starting || a.waiting || unread.includes(owner)
    ? "starting"
    : a.trouble === null
      ? "back"
      : "not";

/**
 * Those of `logins` the reader owns or answers for, in that order, as they stand: who one press restarted, once what needs
 * the reader no longer has them. Bounds, in subrequests: 9. Whose they are (1), the reader's organizations (1), their
 * owners' Tenants (≤ MAX_OWNERS, 4), and what the rows take (3).
 */
export async function agentsRestarted(
  s: Services,
  logins: readonly string[],
  me: string,
): Promise<Pick<FoundAgents, "agents" | "unread" | "links">> {
  const asked = [...new Set(logins.map((l) => l.toLowerCase()))].slice(
    0,
    RESTART_MOST,
  );
  s.budget.spend("directory agents by login");
  const [named, mine] = await Promise.all([
    s.directory().then((d) => agentsByLogins(d, asked)),
    listsOf(s, me),
  ]);
  const listed = asked.flatMap((login): AgentNamed[] => {
    const a = named.get(login);
    return a === undefined || mine.get(a.ownerId) !== true
      ? []
      : [agentNamed(a)];
  });
  const owners = [...Map.groupBy(listed, (a) => a.ownerId).values()];
  const answer = await askOwners(s, "", owners.slice(0, MAX_OWNERS));
  return agentsShown(s, listed, answer, mine);
}

/** How many one press restarts: each is a call of its own to that agent's object, so the number is fixed. */
export const RESTART_MOST = 10;

/**
 * Restart those of `logins` that still need it (lib's unheard.ts `late`), each as its own page's Restart does: it goes on
 * with its conversation and files, and the turn it's in starts over. One that hears again by now isn't cut off for
 * nothing. auth decides who may restart each.
 * Bounds, in subrequests: 2 for what needs the reader now, which has their ids, then 1 for each, at most RESTART_MOST.
 */
export async function restartUnheard(
  s: Services,
  logins: readonly string[],
): Promise<Restarted> {
  const asked = [...new Set(logins)].slice(0, RESTART_MOST);
  const needs = await s.withSeal(async (on) => {
    s.budget.spend("tenant needs");
    s.budget.spend("directory names of what needs them");
    return HomeRest.homeNeeds(await s.rest(on), {
      need: "unheard",
      why: "late",
    });
  });
  const now = new Map(
    needs.agents
      .filter(isOwnNeed)
      .flatMap(({ agent }) =>
        agent.login === null
          ? []
          : [[agent.login.toLowerCase(), agent.id] as const],
      ),
  );
  const did = await Promise.all(
    asked.map(async (login) => {
      const name = login.slice(login.indexOf("/") + 1);
      const accountId = now.get(login.toLowerCase());
      if (accountId === undefined) return { name, did: "fine" as const };
      try {
        await onAccount(s, "auth restart session", (a) =>
          SessionClient.startSession(
            a,
            { accountId },
            {
              runner: null,
              goal: null,
              message: null,
              fresh: true,
              resume: true,
            },
          ),
        );
        return { name: login, did: "restarting" as const };
      } catch (e) {
        // The rest went their own way, so one that failed is said beside them, never in place of them.
        return {
          name,
          did: "refused" as const,
          why:
            e instanceof HttpError && e.status < 500
              ? e.message
              : "githost couldn't reach it just now",
        };
      }
    }),
  );
  return {
    restarting: did.flatMap((d) => (d.did === "restarting" ? [d.name] : [])),
    refused: did.flatMap((d) =>
      d.did === "refused" ? [{ name: d.name, why: d.why }] : [],
    ),
    fine: did.flatMap((d) => (d.did === "fine" ? [d.name] : [])),
  };
}
