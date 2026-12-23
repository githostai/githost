// The words of where the money went (pages/agents/spend.astro): the days it was, and what for.
import type { Spent, SpentOn } from "@githost/rest/spent";
import { issuePath } from "../format.ts";
import { refKey, type RefsNow, type StatusRef } from "../status-refs.ts";

/** The periods the page offers, in days, today included. */
export const PERIODS = [
  { days: 1, label: "Today" },
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
] as const;

/** The period `?days=` names; a week where it names none of them. */
export const periodOf = (raw: string | null): (typeof PERIODS)[number] =>
  PERIODS.find((p) => String(p.days) === raw) ?? PERIODS[1];

/** An amount that would read $0.00 isn't worth a row or a bar. */
export const shows = (usd: number): boolean => usd >= 0.005;

/** "Dec 17", from 2026-12-17. */
export const dateWords = (date: string): string =>
  new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(date + "T00:00:00Z"));

/**
 * The days something was spent in, from the first to the last: "today", "Dec 17", "since Dec 17" where
 * it's still going today, or "Dec 17 to Dec 20"; null where nothing was.
 */
export function whenWords(
  dates: readonly string[],
  days: readonly number[],
): string | null {
  const first = days.findIndex((d) => d > 0);
  const last = days.findLastIndex((d) => d > 0);
  if (first < 0) return null;
  const word = (i: number) => dateWords(dates[i] ?? "");
  if (last === dates.length - 1)
    return first === last ? "today" : `since ${word(first)}`;
  return first === last ? word(first) : `${word(first)} to ${word(last)}`;
}

/** How much of the whole, as "42%"; "<1%" for less. */
export function shareWords(usd: number, total: number): string {
  const share = total > 0 ? (usd / total) * 100 : 0;
  return share < 1 ? "<1%" : `${Math.round(share)}%`;
}

/** What it was spent on, to show: an issue with its title where the viewer may see it. */
export interface OnWords {
  readonly text: string;
  readonly href?: string | undefined;
  /** `owner/name#12`, beside a title. */
  readonly short?: string | undefined;
  /** Whether what it paid for is done. */
  readonly state?: "open" | "closed" | "merged" | undefined;
  /** A goal's own words, quoted. */
  readonly quoted?: boolean | undefined;
}

export function onWords(on: SpentOn, links: RefsNow): OnWords {
  switch (on.kind) {
    case "none":
      return { text: "No goal set" };
    case "unknown":
      return { text: "Goal not recorded" };
    case "words":
      return { text: on.text, quoted: true };
    case "issue": {
      const ref = { repo: on.repository, number: on.number };
      const now = links.get(refKey(ref));
      const short = `${on.repository}#${String(on.number)}`;
      // Nothing the viewer can see there: a name that leads nowhere stays words.
      if (now === null) return { text: short };
      const href = issuePath(now?.repo ?? on.repository, on.number);
      return now === undefined
        ? { text: short, href }
        : { text: now.title, href, short, state: now.state };
    }
  }
}

/** Names shown of who spent an amount. */
const BY_SHOWN = 3;

/**
 * Who spent what went to `goal`, the most first, as far as the agents' own rows say; `more` where
 * others spent some of it too.
 */
export function spentBy(
  goal: Spent["goals"][number],
  agents: Spent["agents"],
): { readonly logins: readonly string[]; readonly more: boolean } {
  const key = JSON.stringify(goal.on);
  const by = agents
    .flatMap((a) =>
      a.goals.flatMap((g) =>
        a.agent.login !== null && JSON.stringify(g.on) === key
          ? [{ login: a.agent.login, usd: g.usd }]
          : [],
      ),
    )
    .toSorted((a, b) => b.usd - a.usd)
    .slice(0, BY_SHOWN);
  return {
    logins: by.map((b) => b.login),
    more: goal.usd - by.reduce((n, b) => n + b.usd, 0) >= 0.005,
  };
}

/** The issues an answer names, the most spent on first. */
export function refsIn(
  spent: Pick<Spent, "agents" | "goals">,
): readonly StatusRef[] {
  const all = [...spent.goals, ...spent.agents.flatMap((a) => a.goals)];
  return all
    .toSorted((a, b) => b.usd - a.usd)
    .flatMap(({ on }) =>
      on.kind === "issue" ? [{ repo: on.repository, number: on.number }] : [],
    );
}
