// Whom somebody asked already, for the page where they ask for something new (githost#1107): a change to a thing
// they have goes to the agent that made it, and asked for as something new it would cost a second budget, for a
// lead that doesn't know the first. It's Home's own read (../home/agents.ts), so both pages name the same agents.
//
// Bounds, in subrequests: 6 (whose agents 1, their words HOME_OWNERS at most, the names 1, what they were asked for 1).

import { messagesPath } from "../format";
import { agentsSaid, readsOf } from "../home/agents";
import { goalNamed, goalRefs } from "../home/led";
import { people } from "../repo/collab";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import { onlyRef } from "../status-refs";

/** The most of them named: past it, the Agents page has them all. */
const SHOWN = 3;

export interface AskedAlready {
  /** Those who spoke last first, each with where to write to it. */
  readonly agents: readonly {
    readonly login: string;
    /** What it was asked for, in words; null where it has no goal, or the goal is an issue the reader can't see. */
    readonly made: string | null;
    readonly href: string;
  }[];
  /** They lead more than these. */
  readonly more: boolean;
}

/** The agents `viewer` leads; null where there are none, or they couldn't be read: the page asks its question without them. */
export async function askedAlready(
  s: Services,
  viewer: string,
): Promise<AskedAlready | null> {
  const { led } = await agentsSaid(s, await readsOf(s), viewer, SHOWN);
  const more = led.more || led.quiet > 0;
  if (led.agents.length === 0) return more ? { agents: [], more } : null;
  const [who, links] = await Promise.all([
    people(
      s,
      led.agents.map((a) => a.agentId),
    ),
    readStatusLinks(
      s,
      goalRefs(led.agents).map((issue) => ({ text: "", issue })),
    ),
  ]);
  return {
    agents: led.agents.flatMap((a) => {
      const u = who(a.agentId);
      if (u.type !== "Bot") return [];
      const { goal } = goalNamed(a, links);
      return [
        {
          login: u.login,
          made:
            goal === null || onlyRef(goal.sentence) !== null
              ? null
              : goal.sentence,
          href: messagesPath(u.login),
        },
      ];
    }),
    more,
  };
}
