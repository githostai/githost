// Taking an agent's budget away and giving it one, as its page asks each and then says it happened
// (auth's PUT /budget). Without a budget of its own, an agent an agent made spends from its maker's, or
// the nearest above that has one, and where none has, nothing limits it, as for one a person made. auth
// says which is so now (GET /budget/above), so whoever is about to agree reads only that.
import { usd, usdBudget, usdDown } from "../money.ts";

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

/** What the agents under one have left of budgets of their own, in dollars, as its owner's list has it. */
export interface UnspentUnder {
  readonly unspent: number;
  /** How many have one, and how many of those have run out. */
  readonly budgets: number;
  readonly out: number;
  /** There are more agents than were read, so there may be more of each. */
  readonly more: boolean;
}

/** `UnspentUnder` of the agents read: what each has neither spent nor handed on. */
export function unspentOf(
  agents: readonly {
    readonly budget: number | null;
    readonly spent: number;
    readonly allotted: number;
    readonly exhaustedAt: number | null;
  }[],
  more: boolean,
): UnspentUnder {
  const own = agents.flatMap((a) =>
    a.budget === null ? [] : [{ ...a, budget: a.budget }],
  );
  return {
    unspent: own.reduce(
      (sum, a) => sum + Math.max(0, a.budget - a.spent - a.allotted),
      0,
    ),
    budgets: own.length,
    out: own.filter((a) => a.exhaustedAt !== null).length,
    more,
  };
}

/** What one number for an agent and everyone under it comes to, before somebody agrees to it (githost#1139). */
export function takingBack(short: string, u: UnspentUnder): string[] {
  const some = (n: number): string =>
    `${u.more ? "At least " : ""}${String(n)}`;
  return [
    `Its agents have ${u.more ? "at least " : ""}${usd(u.unspent)} that they haven't spent. That's taken back, and everyone under ${short} spends from this one budget.`,
    "They can spend this much more in all, and then they stop. What's running at that moment still finishes, so it can come to more.",
    ...(u.out > 0
      ? [
          `${some(u.out)} ${u.out === 1 ? "agent" : "agents"} that had run out ${u.out === 1 ? "goes" : "go"} on.`,
        ]
      : []),
    "What a person gave one of them directly ends too, and doesn't come back.",
  ];
}

/**
 * Beside what's left of one whose agents hold nothing it gave them, as once one number was set for all of them: whoever
 * goes away counts on its being for everyone.
 */
export const sharedBy = (short: string): string =>
  `Everyone under ${short} spends from this, until a person gives one of them a budget of its own.`;

/** While it's under way: how far it has got, what they'll have, and what holds until then. */
export function gatheringSaid(
  short: string,
  g: {
    readonly more: number;
    readonly agents: number;
    readonly waiting: number;
    readonly kept: number;
    readonly silent: readonly string[];
  },
): { readonly now: string; readonly rest: string } {
  const done = Math.max(0, g.agents - g.waiting);
  return {
    now:
      g.agents === 0
        ? "Asking its agents."
        : `${String(done)} of ${String(g.agents)} ${g.agents === 1 ? "agent" : "agents"} ${done === 1 ? "has" : "have"} given back what ${done === 1 ? "it" : "they"} had.`,
    rest: [
      `Until all have, each can spend what it could before. Then everyone under ${short} can spend ${usdDown(g.more)} more in all.`,
      "You can close this page: it goes on without you.",
      ...(g.silent.length > 0
        ? [
            `It still waits for ${listed(g.silent)}, and keeps trying by itself.`,
          ]
        : []),
      ...(g.kept > 0
        ? [
            `${String(g.kept)} ${g.kept === 1 ? "keeps a budget" : "keep budgets"} of ${g.kept === 1 ? "its" : "their"} own, on top of that.`,
          ]
        : []),
    ].join(" "),
  };
}

/** Once the number is set, where some of the team's money couldn't be taken back: it may come on top. */
export function setWithout(
  short: string,
  w: {
    readonly usd: number;
    readonly agents: number;
    readonly login: string | null;
  },
): { readonly now: string; readonly rest: string } {
  const whose =
    w.agents === 1
      ? (w.login ?? "one of its agents")
      : `${String(w.agents)} of its agents`;
  return {
    now: `Up to ${usd(w.usd)} may be spent on top of this budget.`,
    rest: `It was handed to ${whose}, and githost couldn't take it back. To have everyone under ${short} spend that much less, press Change it… and say a lower number.`,
  };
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
      ? `${login} may spend ${usdDown(r.left)} more. Its budget is ${usdBudget(r.budget)}, counting what it has spent or given its agents.`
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
