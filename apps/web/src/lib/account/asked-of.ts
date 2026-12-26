// Which agents somebody asked already, of those Home reads (./asked-already.ts). Pure, so the tests share it.
import type { Listing } from "@githost/repo/tenant";
import type { Led } from "../home/led.ts";

/** The most of them named: past it, the Agents page has them all. */
const SHOWN = 5;

export interface Asked {
  readonly agentId: number;
  readonly saidAt: number;
  /** The goal it was set, in the words it was set in. */
  readonly goal: string | null;
}

/** Those Home lists and the rows of those it only counts, as one list: whoever spoke last first. */
export function askedOf(
  led: Pick<Led, "agents" | "quietIds">,
  still: readonly Pick<Listing.Listed, "accountId" | "saidAt" | "held">[],
): { readonly shown: readonly Asked[]; readonly more: boolean } {
  const all = [
    ...led.agents.map(({ agentId, saidAt, goal }): Asked => ({
      agentId,
      saidAt,
      goal: goal?.sentence ?? null,
    })),
    ...still.map(({ accountId, saidAt, held }): Asked => ({
      agentId: accountId,
      saidAt,
      goal: held === null || held.state === "cleared" ? null : held.sentence,
    })),
  ].toSorted((a, b) =>
    b.saidAt === a.saidAt ? b.agentId - a.agentId : b.saidAt - a.saidAt,
  );
  return {
    shown: all.slice(0, SHOWN),
    // Or some of them couldn't be read.
    more:
      all.length > SHOWN ||
      all.length < led.agents.length + led.quietIds.length,
  };
}
