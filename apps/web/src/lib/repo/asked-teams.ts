// The teams asked to review a pull request, by name, for its sidebar and its timeline. A repository keeps a team's
// id alone; its organization's Tenant names it, on the viewer's own seal, so only somebody inside the organization
// learns what its teams are called. Anyone else reads "a team".
//
// Bounds, in subrequests: 1, and none where no team is named, for a stranger, or where the owner is a person.

import type * as Issues from "@githost/repo/issues";
import type * as Pulls from "@githost/repo/pulls";
import * as TenantClient from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant";
import type { AskedTeam } from "../collab";
import type { Services } from "../services/request";
import { windowItems } from "./collab";

/** The most one read names: the Tenant's own limit. A team past it reads as "a team". */
const MAX_NAMED = 100;

/** What each team the viewer may know of is called, by id. */
export type TeamNames = ReadonlyMap<number, NonNullable<AskedTeam["named"]>>;

/** The teams a pull request and its timeline name. */
export function askedTeamIds(
  pull: Pulls.Stored,
  timeline: Issues.TimelineWindow,
): readonly number[] {
  const inTimeline = windowItems(timeline).flatMap((t) =>
    t.kind === "event" && "team" in t.event.data && t.event.data.team !== null
      ? [t.event.data.team]
      : [],
  );
  return [...new Set([...pull.requestedTeams, ...inTimeline])];
}

/** `ids`, named for the viewer, in the repository `owner` owns. */
export async function teamNames(
  s: Services,
  owner: { readonly id: number; readonly login: string },
  ids: readonly number[],
): Promise<TeamNames> {
  if (ids.length === 0 || s.viewerId === null) return new Map();
  const answer = await onTenant(s, "tenant teams asked", (a) =>
    TenantClient.teamsWhich(
      a,
      { tenantId: owner.id },
      { ids: ids.slice(0, MAX_NAMED) },
    ),
  );
  return new Map(
    (answer?.teams ?? []).map((t) => [
      t.teamId,
      { org: owner.login, slug: t.slug, name: t.name },
    ]),
  );
}
