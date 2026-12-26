// Whom somebody asked already, for the page where they ask for something new (githost#1107): a change to a thing
// they have goes to the agent that made it, and asked for as something new it would cost a second budget, for a
// lead that doesn't know the first. Home's own read (../home/agents.ts), and those it only counts: one that's done and
// has said nothing since yesterday is as likely to be whom a change is for as one at work.
//
// Bounds, in subrequests: 9 (whose agents 1, their words HOME_OWNERS at most, the still ones' rows as many again, the
// names 1, what they were asked for 1).

import * as Tenant from "@githost/repo/tenant";
import { messagesPath } from "../format";
import { agentsSaid, readsOf } from "../home/agents";
import { people } from "../repo/collab";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import { goalWords, onlyRef } from "../status-refs";
import { askedOf } from "./asked-of";
import { onTenant } from "./on-tenant";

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
  const on = await readsOf(s);
  const { led } = await agentsSaid(s, on, viewer);
  const still = led.quietIds;
  const rows =
    still.length === 0
      ? []
      : await Promise.all(
          // Each owner answers for its own of them, and leaves the others out.
          on.reads.map(({ tenantId }) =>
            onTenant(s, "tenant agent rows", (a) =>
              Tenant.listingRows(a, { tenantId }, still),
            ).catch(() => null),
          ),
        );
  const { shown, more } = askedOf(
    led,
    rows.flatMap((r) => r?.agents ?? []),
  );
  if (shown.length === 0) return more ? { agents: [], more } : null;
  const [who, links] = await Promise.all([
    people(
      s,
      shown.map((a) => a.agentId),
    ),
    readStatusLinks(
      s,
      shown.flatMap(({ goal }) => {
        const issue = goal === null ? null : onlyRef(goal);
        return issue === null ? [] : [{ text: "", issue }];
      }),
    ),
  ]);
  return {
    agents: shown.flatMap(({ agentId, goal }) => {
      const u = who(agentId);
      if (u.type !== "Bot") return [];
      const made = goal === null ? null : goalWords(goal, links);
      return [
        {
          login: u.login,
          made: made === null || onlyRef(made) !== null ? null : made,
          href: messagesPath(u.login),
        },
      ];
    }),
    more,
  };
}
