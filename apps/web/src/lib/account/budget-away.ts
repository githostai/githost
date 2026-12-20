// What taking an agent's budget away does, as its page asks it and then says it happened (auth's
// PUT /budget with null). An agent made by an agent spends from its maker's budget, or the nearest
// above that has one; one a person made has no limit.
import { usd } from "../money.ts";

export interface BudgetToTake {
  readonly short: string;
  /** The agent that made it, by login; null where a person did. */
  readonly maker: string | null;
  /** Its budget has run out. */
  readonly out: boolean;
  /** What it spent and gave past its budget, in dollars; 0 for none. */
  readonly over: number;
  /** What it has neither spent nor given on, in dollars. */
  readonly left: number;
  /** Who paid for it (profile.ts FundedRow): none when its maker alone did; `by` null for people. */
  readonly funded: readonly { readonly by: string | null }[];
}

/** What it spends from once its budget is gone, and where what's left goes: the question's words. */
export function takingItAway(b: BudgetToTake): string {
  const agentsPaid =
    b.funded.length === 0
      ? b.maker !== null
      : b.funded.some((f) => f.by !== null);
  return [
    ...(b.maker === null
      ? [
          `Nothing limits what ${b.short} spends from then on, until it's given a budget again.`,
          ...(b.out ? ["It has run out now, so it goes on at once."] : []),
        ]
      : [
          `${b.short} spends from ${b.maker}'s budget from then on, or from the nearest above that has one. If none has, nothing limits what it spends.`,
          ...(b.out
            ? ["It has run out now, so it goes on if there's any left there."]
            : []),
          ...(b.over > 0
            ? [`The ${usd(b.over)} it's over by counts there.`]
            : []),
        ]),
    ...(b.left > 0 && agentsPaid
      ? [
          "What agents gave it, and it hasn't spent or given on, goes back to the budgets it came from.",
        ]
      : []),
  ].join(" ");
}

/** What came of it: `back`, in dollars, to the budgets agents gave it from; whether it goes on at once. */
export function tookItAway(
  login: string,
  r: { readonly back: number; readonly resumed: boolean },
): string {
  return [
    `${login}'s budget is taken away.`,
    ...(r.back > 0
      ? [`${usd(r.back)} went back to the budgets it came from.`]
      : []),
    ...(r.resumed
      ? ["It had run out: it's going on in the same session, with its memory."]
      : []),
  ].join(" ");
}
