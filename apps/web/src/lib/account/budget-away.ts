// Taking an agent's budget away and giving it one, as its page asks each and then says it happened
// (auth's PUT /budget). Without a budget of its own, an agent an agent made spends from its maker's, or
// the nearest above that has one, and where none has, nothing limits it, as for one a person made. auth
// says which is so now (GET /budget/above), so whoever is about to agree reads only that.
import { usd, usdDown, usdExact } from "../money.ts";

/** What each gave it, less what went back to them, oldest first; not less what it spent. `by` null for people. */
export interface Gave {
  readonly by: string | null;
  readonly part: number;
}

/** The budget it spends from with none of its own: whose, as the page names it, and what's left, in dollars. */
export interface NextBudget {
  readonly whose: string;
  readonly left: number;
}

export interface BudgetToTake {
  readonly short: string;
  /** The agent that made it, as the page names it; null where a person did. */
  readonly maker: string | null;
  /** Null: nothing above it has one, so nothing limits it. */
  readonly next: NextBudget | null;
  /** Its budget has run out. */
  readonly out: boolean;
  /** What it spent and gave past its budget, in dollars; 0 for none. */
  readonly over: number;
  /** What it has neither spent nor given on, in dollars. */
  readonly left: number;
  /** Empty when its maker alone paid. */
  readonly funded: readonly Gave[];
}

/** What's left of it, in words. */
export const leftOf = (n: NextBudget): string =>
  n.left > 0 ? `${usd(n.left)} left` : "nothing left";

/** "a", "a and b", "a, b and c". */
const listed = (of: readonly string[]): string =>
  of.length < 2
    ? of.join("")
    : `${of.slice(0, -1).join(", ")} and ${of.at(-1) ?? ""}`;

/**
 * How much of what's left goes back of each agent's money, as auth shares it out (ledger.ts take): what
 * people gave is used first and goes nowhere, then the agents', the newest first.
 */
function goingBack(b: BudgetToTake): Gave[] {
  if (b.funded.length === 0)
    return b.maker === null || b.left <= 0
      ? []
      : [{ by: b.maker, part: b.left }];
  let rest = Math.max(0, b.left);
  const newestFirst = [
    ...b.funded.filter((f) => f.by === null),
    ...b.funded.filter((f) => f.by !== null).reverse(),
  ];
  return newestFirst.flatMap((f) => {
    const part = Math.min(Math.max(0, f.part), rest);
    rest -= part;
    return f.by !== null && part > 0 ? [{ by: f.by, part }] : [];
  });
}

/** What goes back, and to whom, in a sentence; null for nothing. */
function goesBack(b: BudgetToTake): string | null {
  const back = goingBack(b);
  if (back.length === 0) return null;
  return `The ${listed(back.map((g) => `${usd(g.part)} left of what ${g.by ?? "people"} gave it`))} ${back.length === 1 ? "goes" : "go"} back.`;
}

/** What happens to this agent once its budget is gone: the question's words, what matters most first. */
export function takingItAway(b: BudgetToTake): string {
  const back = goesBack(b);
  return [
    ...(b.next === null
      ? [
          b.maker === null
            ? `Nothing limits what ${b.short} spends once this budget is gone.`
            : `Nothing above ${b.short} has a budget, so nothing limits what ${b.short} spends once this one is gone.`,
          ...(b.out
            ? [
                `${b.short}'s own budget has run out, so ${b.short} goes on at once.`,
              ]
            : []),
        ]
      : [
          `Once this budget is gone, ${b.short} spends from ${b.next.whose}'s, which has ${leftOf(b.next)} now.`,
          ...(b.out && b.next.left > b.over
            ? [
                `${b.short}'s own budget has run out, so ${b.short} goes on at once.`,
              ]
            : []),
          ...(b.over > 0
            ? [
                `The ${usd(b.over)} ${b.short} has overspent counts against ${b.next.whose}'s budget.`,
              ]
            : []),
        ]),
    ...(back === null ? [] : [back]),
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

/**
 * Under the amount of a budget it's given, having none. The amount is a total: `gone`, what its own
 * books say it spent and gave out of budgets it had, counts toward it, and auth sets no less than that.
 * What it spent from a budget above it doesn't count.
 */
export function givingItOne(b: {
  readonly short: string;
  readonly next: NextBudget | null;
  readonly gone: number;
}): string {
  return [
    b.next === null
      ? `The most ${b.short} may spend. Nothing limits it now.`
      : `The most ${b.short} may spend. It spends from this from then on, and no longer from ${b.next.whose}'s budget.`,
    ...(b.gone > 0
      ? [
          `The ${usd(b.gone)} it has already spent or given to its agents counts, so ${usd(b.gone)} or less leaves it nothing to spend.`,
        ]
      : []),
  ].join(" ");
}

/**
 * Under the field that says how much more it may spend, in dollars: what's `left` now, what it `spent`, and what it `gave`
 * its agents, which stays theirs whatever this one is set to. People mean an amount from now on, so that's what's asked
 * for, and the total is githost's to work out (githost#1134).
 */
export function changingIt(b: {
  readonly short: string;
  readonly left: number;
  readonly spent: number;
  readonly gave: number;
}): string {
  return [
    `${b.short} has ${b.left > 0 ? `${usdDown(b.left)} left` : "nothing left"} now, and has spent ${usdDown(b.spent)}.`,
    ...(b.gave >= 0.005
      ? [
          `Its agents keep the ${usd(b.gave)} it gave them: change theirs on their own pages.`,
        ]
      : []),
  ].join(" ");
}

/** What came of changing it, as auth did: what's `left`, and what went `back` of a lowered one, in dollars. */
export function changedIt(
  login: string,
  r: {
    readonly budget: number;
    readonly left: number;
    readonly back: number;
    readonly resumed: boolean;
  },
): string {
  return [
    r.left > 0
      ? `${login} may spend ${usdDown(r.left)} more. Its budget is ${usdExact(r.budget)}, with what's gone.`
      : `${login} has nothing left to spend: more has gone since you opened this.`,
    ...(r.back >= 0.005
      ? [`${usd(r.back)} went back to the budgets it came from.`]
      : []),
    ...(r.resumed
      ? ["It had run out: it's going on in the same session, with its memory."]
      : []),
  ].join(" ");
}

/** What came of giving it one, as auth set it: `left` of `budget`, in dollars. */
export function gaveItOne(
  login: string,
  r: {
    readonly budget: number;
    readonly left: number;
    readonly resumed: boolean;
  },
): string {
  return [
    `${login} has a budget of ${usd(r.budget)}.`,
    ...(r.left <= 0
      ? ["It has already used all of that, so it has nothing left to spend."]
      : r.left < r.budget
        ? [`${usd(r.left)} of it is left.`]
        : []),
    ...(r.resumed
      ? ["It had run out: it's going on in the same session, with its memory."]
      : []),
  ].join(" ");
}
