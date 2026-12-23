// Where the money went (pages/agents/spend.astro, githost#388), read as GET /user/spend reads it
// (@githost/rest/spent), then the titles of the issues it names.
//
// Bounds, in subrequests: 7. The viewer's organizations (1), each owner's Tenant (4), the owners' names (1),
// and what the issues are (1).
import { dateOf, dayStart, zoneOf } from "@githost/rest/home";
import * as SpentRest from "@githost/rest/spent";
import { currentZone } from "../format";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import type { RefsNow } from "../status-refs.ts";
import { refsIn } from "./spent-words.ts";

export interface SpentRead {
  readonly spent: SpentRest.Spent;
  /** What the issues it names are now, where the viewer may see them. */
  readonly links: RefsNow;
}

/** The viewer's date, as 2026-12-23. */
export const today = (): string =>
  dateOf(zoneOf(currentZone() ?? null), Date.now());

/**
 * What the agents the viewer answers for spent in their last `days` days: one owner's with `only`. With `asked`, the
 * lists are of that day alone, where it's one of them.
 */
export async function readSpent(
  s: Services,
  days: number,
  asked: string | null,
  only: number | undefined,
): Promise<SpentRead> {
  const zone = zoneOf(currentZone() ?? null);
  const day = Array.from({ length: days }, (_, i) =>
    dateOf(zone, dayStart(zone, Date.now(), i)),
  ).find((d) => d === asked);
  const spent = await s.withSeal(async (on) => {
    // Whom they answer for, each owner's Tenant, and the names: as many as it may take.
    for (let i = 0; i < SpentRest.BOUNDS.spent; i++)
      s.budget.spend("where the money went");
    return SpentRest.spent(await s.rest(on), {
      timeZone: zone,
      days,
      day,
      only,
    });
  });
  return {
    spent,
    links: await readStatusLinks(
      s,
      refsIn(spent).map((issue) => ({ text: "", issue })),
      // From the midnight the money starts at, so the two are of the same days.
      // Over a single day past it isn't asked: a day's merges are mostly other days' money.
      day === undefined
        ? { landedSince: dayStart(zone, Date.now(), days - 1) }
        : {},
    ),
  };
}
