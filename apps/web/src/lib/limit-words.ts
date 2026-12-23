// What a person reads when an account's cloud machines have reached a limit for the month (githost#739), once for
// every page: a codespace asleep that can't start, one still running, and an agent that waits. Nothing broke, so
// nothing here says it did. The words name whose limit it is, when it lifts in the reader's own time, and either
// the way to raise it or who can.
//
// "minutes" and "cost" differ where work could be lost: at the plan's minutes what's running goes on, and at the
// monthly cost limit it saves its files and sleeps within about 20 minutes: githost can take ten to see that it's
// reached, and gives it ten more (#243, #739).
import { dayAndTime, timeOfDay } from "./format.ts";

export interface LimitSeen {
  readonly kind: "minutes" | "cost";
  /** The account whose limit it is. */
  readonly account: string;
  /** It's the reader's own account. */
  readonly mine: boolean;
  /** Who set it: "site" is one only whoever runs this githost can raise. */
  readonly setBy: "plan" | "account" | "site";
  /** When the month turns and it lifts, ms; null: only raising it does, as at $0, which is still reached then. */
  readonly until: number | null;
  /** Whether this reader may raise it. */
  readonly mayRaise: boolean;
  /** Where they raise it; null where they can't. */
  readonly page: string | null;
}

/** What the limit holds up. */
export type Limited =
  /** `again`: they pressed Start after it had said so once, so it says the press was heard. */
  | { readonly as: "asleep"; readonly name: string; readonly again?: true }
  /** `sleepsAt`: when a cost limit puts it to sleep. */
  | { readonly as: "running"; readonly sleepsAt: number | null }
  | { readonly as: "agent" }
  /** An agent's start, held in a sleeping codespace that needs something else of its person too once it's up. */
  | { readonly as: "held"; readonly name: string }
  /** Every codespace of theirs, on the page that lists them. */
  | { readonly as: "all" }
  /** One about to be made. */
  | { readonly as: "new" };

export interface LimitWords {
  readonly line: string;
  /** The words in `line` that say when it lifts, for a page to mark up as a time; null: `line` names no time. */
  readonly lift: string | null;
  /** For whoever may raise it. */
  readonly link: { readonly text: string; readonly href: string } | null;
  /** For whoever may not: who can. */
  readonly who: string | null;
}

/** The month that ran out: by UTC, as usage is counted, so it's the one that ends at `until`. */
const monthOf = (until: number | null): string =>
  until === null
    ? "this month"
    : new Intl.DateTimeFormat("en-US", {
        month: "long",
        timeZone: "UTC",
      }).format(until - 1);

/** What lifts it before the month turns: more minutes, or a higher limit. "You can create one then, or …" */
export const sooner = (l: LimitSeen): string =>
  l.kind === "minutes"
    ? "as soon as there are more minutes"
    : "as soon as the limit is raised";

export function limitWords(l: LimitSeen, on: Limited): LimitWords {
  const spent =
    l.kind === "minutes"
      ? `${l.mine ? "You've" : `${l.account} has`} used ${monthOf(l.until)}'s machine minutes`
      : `${l.mine ? "Your" : `${l.account}'s`} cloud machines have reached ${l.until === null ? "their" : "this month's"} limit`;
  // With the time: the month turns at midnight UTC, which for many readers is during the day before.
  const lift = l.until === null ? null : dayAndTime(l.until);
  return {
    line: lineOf(l, on, spent, lift),
    lift,
    link:
      l.mayRaise && l.page !== null
        ? {
            text: l.kind === "minutes" ? "Get more minutes" : "Raise the limit",
            href: l.page,
          }
        : null,
    who:
      l.mayRaise && l.page !== null
        ? null
        : l.setBy === "site" || l.mine
          ? "Whoever runs this githost can raise it."
          : `An owner of ${l.account} can raise it.`,
  };
}

/**
 * The same on a page of one's own codespace that was open as the cost limit was reached, at `at`: it hears when, and
 * not who set it, so its link is to where that's said and changed.
 */
export const reachedWhileOpen = (at: number, on: Limited): LimitWords => {
  const month = new Date(at);
  return {
    ...limitWords(
      {
        kind: "cost",
        account: "",
        mine: true,
        setBy: "account",
        until: Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1),
        mayRaise: false,
        page: null,
      },
      on,
    ),
    link: { text: "See the limit", href: "/settings/billing" },
    who: null,
  };
};

function lineOf(
  l: LimitSeen,
  on: Limited,
  spent: string,
  lift: string | null,
): string {
  const until =
    lift ??
    (l.kind === "minutes" ? "there are more minutes" : "the limit is raised");
  const when = lift === null ? sooner(l) : `on ${lift}, or ${sooner(l)}`;
  switch (on.as) {
    case "asleep":
      if (on.again === true)
        return `${on.name} still can't start. ${spent}. It can start ${when}. Its files are safe.`;
      return `${on.name} is asleep. ${spent}, so it can't start until ${until}. Its files are safe.`;
    case "agent":
      return `${spent}. It carries on by itself ${when}.`;
    case "held":
      return `${on.name} can't start. ${spent}. It can start ${when}.`;
    case "all":
      return `${spent}, so a codespace that's asleep can't start until ${until}. Your files are safe. ${l.kind === "minutes" ? "One that's running keeps running while you use it, so push anything you'll need before it sleeps." : "One that's running saves its files and goes to sleep within about 20 minutes, so push anything you'll need while it's asleep."}`;
    case "new":
      return `${spent}, so a new codespace can't start until ${until}.`;
    case "running":
      return l.kind === "minutes"
        ? `${spent}. This keeps running while you use it. Once it sleeps it can't start again until ${until}, so push anything you'll need.`
        : `${spent}. This codespace saves its files and goes to sleep ${on.sleepsAt === null ? "within about 20 minutes" : `at about ${timeOfDay(on.sleepsAt)}`}, so push anything you'll need. It can't start again until ${until}.`;
  }
}
