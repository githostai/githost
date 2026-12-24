// "Which of my agents aren't running, and why?" (program#379, githost#675): the agents of a person's or an
// organization's that ran and aren't at work, newest first, from the same rows /agents reads (the owner's
// Tenant listing, sort=stopped). Each says why in /agents' own words (condition.ts), since when, the goal
// it had, and how the viewer brings it back. An agent githost never ran hasn't stopped, and isn't here.
//
// Bounds, in subrequests: the listing 1, which goals' repositories the viewer reads 1: 2 at
// most, however many agents.
import { causeWords } from "@githost/auth/cause-words";
import * as Tenant from "@githost/repo/tenant";
import type { Goal } from "../sessions";
import type { Services } from "../services/request";
import type { AgentsOwner } from "./agents";
import { conditionOf } from "./condition";
import { onTenant } from "./on-tenant";
import type { Again } from "./start-again";
import { goalsRead, shownGoal } from "./tree";

/** How many agents a page shows. */
const STOPPED_PAGE = 30;

/** An agent that isn't at work. */
export interface StoppedRow {
  /** `owner/name`. */
  readonly login: string;
  /** Why, as a person reads it: "Stopped by you: too slow", "Out of budget". */
  readonly why: string;
  /** Something went wrong, that nobody chose and that won't pass by itself. */
  readonly failed: boolean;
  /** Since when, by what stopped it; null where the viewer isn't told. */
  readonly since: number | null;
  /** When githost starts it again by itself; null where it won't. */
  readonly until: number | null;
  /** The goal it had, where the viewer may read its repository. */
  readonly on: Goal | null;
  /** How the viewer brings it back; null where they can't, or it goes on by itself. */
  readonly act: "fund" | "take" | "renew" | Again | null;
}

export interface StoppedPage {
  readonly rows: readonly StoppedRow[];
  /** The cursor for the next page; null: the last. */
  readonly next: string | null;
}

/**
 * A page of `owner`'s agents that aren't at work, or of those `maker` made (an agent reading its own),
 * after `after` (null: the newest). Null where the listing isn't the viewer's to read. A cursor it refuses
 * reads the first page.
 */
export async function stoppedPage(
  s: Services,
  owner: AgentsOwner,
  maker: number | null,
  after: string | null,
  viewer: string | null,
): Promise<StoppedPage | null> {
  const page = await onTenant(s, "tenant agents listing", (a) =>
    Tenant.listing(
      a,
      { tenantId: owner.id },
      {
        sort: "stopped",
        incident: null,
        below: null,
        ready: false,
        withMe: false,
        creator: maker,
        repo: null,
        // A place in this order is a time and an id: anything else reads from the newest.
        after: after !== null && /^\d+\.\d+$/.test(after) ? after : null,
        limit: STOPPED_PAGE,
      },
    ),
  );
  if (page === null) return null;
  const reads = await goalsRead(s, page.agents);
  return {
    rows: page.agents.map((a) =>
      rowOf(a, owner.login, reads, viewer, s.viewerId),
    ),
    next: page.next,
  };
}

function rowOf(
  a: Tenant.Listing.Listed,
  owner: string,
  reads: ReadonlySet<string>,
  viewer: string | null,
  viewerId: number | null,
): StoppedRow {
  const c = conditionOf(a, viewer);
  // They answer for it (auth judges the act itself), and it isn't them.
  const steers = !a.spendWithheld && a.accountId !== viewerId;
  // What stopped it ends at a time (its Claude usage comes back), and githost starts it again then.
  const until = a.stop === null ? (a.incident?.until ?? null) : null;
  const passes = until !== null;
  return {
    // The listing keeps an agent's name; its login is its owner's and that.
    login: `${owner}/${a.login}`,
    why: whyWords(a, viewer),
    failed: c.state === "stopped" && !c.chosen && !a.creatorLeft && !passes,
    since: c.since,
    until,
    on: shownGoal(a.goal, reads, !a.spendWithheld),
    act:
      !steers || a.unavailable || passes
        ? null
        : a.creatorLeft
          ? "take"
          : c.state === "exhausted"
            ? "fund"
            : a.stop === null &&
                a.run.state === "asleep" &&
                a.incident?.cause === "no-plugin"
              ? "renew"
              : {
                  stopped: a.stop !== null,
                  by:
                    a.run.state === "none"
                      ? a.run.last === null
                        ? null
                        : "start"
                      : "wake",
                },
  };
}

/** Why an agent isn't at work: what holds it, as /agents says it, else how its last session ended. */
export function whyWords(
  a: Tenant.Listing.Listed,
  viewer: string | null,
): string {
  const c = conditionOf(a, viewer);
  switch (c.state) {
    case "unavailable":
      return "Not available";
    case "exhausted":
      return "Out of budget";
    case "stopped":
      return c.chosen
        ? `Stopped ${c.why ?? ""}`
        : `Can't go on: ${c.why ?? ""}`;
    case "away":
      return `Waiting: ${c.why ?? ""}`;
    default: {
      const words =
        a.run.cause === null
          ? "its session ended"
          : causeWords(a.run.cause, undefined, a.run.state === "asleep");
      return words.charAt(0).toUpperCase() + words.slice(1);
    }
  }
}
