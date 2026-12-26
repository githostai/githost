// The Tenant's spent aspect (githost/githost#388): where the money went. What each agent spent itself, and
// on what, over the last days, beside what Home's listing rows keep (each agent with everyone below it).

import type * as Listing from "../listing/listing.ts";

/** Micro-dollars, and what they went to. */
interface On {
  /**
   * An issue's `owner/name#12`, a goal's words in double quotes, "" for no goal (auth's Session.goalKey),
   * or UNNAMED.
   */
  readonly goal: string;
  readonly microUsd: number;
}

/** What was spent on goals nobody named: before githost kept what for, or past the few a telling names. */
const UNNAMED = "?";
/** Goals one telling names, UNNAMED included (auth's Ledger.TOLD_GOALS and one). */
const MAX_TOLD = 6;
/** The longest a goal is here: a repository's name and a number, or 200 of its words' characters. */
const MAX_GOAL = 300;

/** What someone spent in the days asked: each of them, and in all. */
interface Sum {
  readonly microUsd: number;
  readonly days: readonly number[];
}

interface SpentGoal extends Sum {
  readonly goal: string;
}

/** An agent's own spend, without what the agents it made spent: that's `below`. */
interface SpentAgent extends Sum {
  readonly accountId: number;
  /** Its name in its login; null once it's deleted. */
  readonly login: string | null;
  readonly retired: boolean;
  /** What the agents it made spent in the same days, and those they made, all the way down. */
  readonly below: number;
  /** What it spent most on, the most first. */
  readonly on: readonly SpentGoal[];
  /** When spending of its own was last heard of, whichever days were asked for: up to ten minutes after it. */
  readonly lastAt: number | null;
  /** Whether it's spending now: heard of within NOW_MS, and it's in a turn that nothing has stopped. */
  readonly now: boolean;
}

/** How many agents are spending now; `more` where there may be others past those one read looks at. */
interface SpendingNow {
  readonly agents: number;
  readonly more: boolean;
  /** Them, the first NAMED: those that spent most in the days asked, then those heard of last. */
  readonly who: readonly {
    readonly accountId: number;
    /** As an agent's own. */
    readonly login: string | null;
  }[];
}

/** GET /agents/spent's answer, in micro-dollars. With `of`, `agents` and `goals` are of that day alone. */
interface Spent {
  /** The whole team's. */
  readonly team: Sum;
  /** When counting began; null before anything was heard. */
  readonly since: number | null;
  /** The agents that spent most, the most first: what the rest spent is the team's less theirs. */
  readonly agents: readonly SpentAgent[];
  /** How many agents spent something; null where there may be more than one read looks at. */
  readonly agentsCount: number | null;
  readonly spendingNow: SpendingNow;
  /** How it ends, as of now, whichever days were asked for. */
  readonly budgets: Listing.Budgets;
  /** What most was spent on, over the whole team, the most first; the rest is the team's less theirs. */
  readonly goals: readonly SpentGoal[];
}

/** What some agents spent since an instant, and since when that's counted: later than asked, or null, where less is kept. */
interface SpentBelow {
  readonly microUsd: number;
  readonly since: number | null;
}

/** That, with what each agent listed spent of it. */
interface SpentSince extends SpentBelow {
  /** What each agent listed spent of it itself, in the list's order: the rest is by those it doesn't list. */
  readonly own: readonly number[];
}

/**
 * How lately an agent spending now was heard of: its account tells every five minutes, those are added up every five,
 * and two to spare.
 */
const NOW_MS = 12 * 60_000;

/** A row's goals as it keeps them. */
const onOf = (text: string | null): On[] =>
  // Written by the listing row's setSpend alone.
  text === null ? [] : (JSON.parse(text) as On[]);

/**
 * `held` and `more` together, adding up to `total` exactly, at most MAX_TOLD: what neither names is
 * UNNAMED, and where they name more than there is (the row heard of some of it before), the least go.
 */
function shared(
  held: readonly On[],
  more: readonly On[],
  total: number,
): readonly On[] {
  const sums = new Map<string, number>();
  for (const { goal, microUsd } of [...held, ...more])
    if (goal !== UNNAMED) sums.set(goal, (sums.get(goal) ?? 0) + microUsd);
  let left = total;
  const out: On[] = [];
  const most = [...sums].toSorted((a, b) => b[1] - a[1]);
  for (const [goal, n] of most.slice(0, MAX_TOLD - 1)) {
    const microUsd = Math.min(n, left);
    if (microUsd <= 0) break;
    out.push({ goal, microUsd });
    left -= microUsd;
  }
  return left > 0 ? [...out, { goal: UNNAMED, microUsd: left }] : out;
}

export type {
  On,
  Spent as Val,
  SpentAgent as Agent,
  SpentBelow as Below,
  SpendingNow as Now,
  SpentGoal as Goal,
  SpentSince as Since,
  Sum,
};
export { MAX_GOAL, MAX_TOLD, NOW_MS, UNNAMED, onOf, shared };
