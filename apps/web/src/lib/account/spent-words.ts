// The words of where the money went (pages/agents/spend.astro): the days it was, and what for.
import type { Spent, SpentOn } from "@githost/rest/spent";
import { issuePath, plural, pullPath } from "../format.ts";
import { usd, usdDown } from "../money.ts";
import { refKey, type RefsNow, type StatusRef } from "../status-refs.ts";

/** Names shown of who spent an amount, or is spending now. */
const BY_SHOWN = 3;

/** A period the page offers: `?days=` names it by `key`, and it's `days` long, today included. */
export interface Period {
  readonly key: "1" | "7" | "30" | "month";
  readonly days: number;
  readonly label: string;
}

/** The periods the page offers on `today`, the reader's date as 2026-12-23. */
export const periodsOn = (
  today: string,
): readonly [Period, Period, ...Period[]] => [
  { key: "1", days: 1, label: "Today" },
  { key: "7", days: 7, label: "7 days" },
  { key: "30", days: 30, label: "30 days" },
  { key: "month", days: Number(today.slice(8)), label: "This month" },
];

/** The period `?days=` names; a week where it names none of them. */
export const periodOf = (raw: string | null, today: string): Period => {
  const periods = periodsOn(today);
  return periods.find((p) => p.key === raw) ?? periods[1];
};

/** When a period was, after its amount: "in the last 7 days, Dec 17 to today", "in December so far". */
export function overWords(period: Period, today: string, from: string): string {
  switch (period.key) {
    case "1":
      return "today so far";
    case "7":
    case "30":
      return `in the last ${String(period.days)} days, ${dateWords(from)} to today`;
    case "month":
      return `in ${monthWords(today)} so far`;
  }
}

/** "December", from 2026-12-17. */
export const monthWords = (date: string): string =>
  new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(
    new Date(date + "T00:00:00Z"),
  );

/** The nearest days something was spent in before and after `day`; undefined where there's none. */
export function besideDay(
  days: readonly { readonly date: string; readonly usd: number }[],
  day: string,
): { readonly before: string | undefined; readonly after: string | undefined } {
  const spent = days.filter((d) => shows(d.usd));
  return {
    before: spent.findLast((d) => d.date < day)?.date,
    after: spent.find((d) => d.date > day)?.date,
  };
}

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
 * The days something was spent in, where they aren't the whole period: "today", "Dec 18", "since Dec 18",
 * "until Dec 19" or "Dec 18 to Dec 20". Null where it was spent from the period's first day on to today, since
 * nobody said here when it began.
 */
export function whenWords(
  dates: readonly string[],
  days: readonly number[],
): string | null {
  const first = days.findIndex((d) => d > 0);
  const last = days.findLastIndex((d) => d > 0);
  if (first < 0) return null;
  const word = (i: number) => dateWords(dates[i] ?? "");
  const toToday = last === dates.length - 1;
  if (first === last) return toToday ? "today" : word(first);
  if (first === 0) return toToday ? null : `until ${word(last)}`;
  return toToday ? `since ${word(first)}` : `${word(first)} to ${word(last)}`;
}

/** The names a line gives before the rest fold: one more isn't worth a press. */
const NAMED_FIRST = 3;

/**
 * Who is spending now, for the line under the amount: "12 agents are spending now", the first few by name, those that
 * open behind "and 9 others", and how many of them nobody names.
 */
export function spendingNow(spent: Pick<Spent, "spending_now">): {
  readonly text: string;
  readonly logins: readonly string[];
  readonly folded: readonly string[];
  readonly unnamed: number;
} {
  const { agents_count: count, more, agents } = spent.spending_now;
  if (count === 0)
    return {
      text: "No agent is spending now",
      logins: [],
      folded: [],
      unnamed: 0,
    };
  const all = agents.flatMap(({ login }) => (login === null ? [] : [login]));
  const first = count <= NAMED_FIRST + 1 ? count : NAMED_FIRST;
  return {
    text: `${more ? "More than " : ""}${plural(count, "agent")} ${count === 1 && !more ? "is" : "are"} spending now`,
    logins: all.slice(0, first),
    folded: all.slice(first),
    unnamed: count - all.length,
  };
}

/** How much of the whole, as "42%"; "<1%" for less. */
export function shareWords(usd: number, total: number): string {
  const share = total > 0 ? (usd / total) * 100 : 0;
  return share < 1 ? "<1%" : `${Math.round(share)}%`;
}

/** Agents named, at most, as those a day's spend is mostly of. */
const MOST_OF = 3;
/** One agent stands out with this much of it, and this many times what the next one spent. */
const MUCH = 0.25;
const TIMES_NEXT = 2;

/**
 * Who most of it is, to say beside an amount that's high: one agent where it stands out, since two smaller names beside
 * it would hide that, else the few that make up half. Undefined where it's spread over many, or one of them is gone.
 */
export function mostOf(
  spent: Pick<Spent, "agents" | "total_usd">,
): { readonly logins: readonly string[]; readonly share: string } | undefined {
  const { agents, total_usd: total } = spent;
  if (!shows(total)) return undefined;
  const top = agents.slice(0, MOST_OF);
  const of = (n: number): number =>
    top.slice(0, n).reduce((sum, a) => sum + a.usd, 0) / total;
  const alone =
    of(1) >= MUCH && (top[0]?.usd ?? 0) >= TIMES_NEXT * (top[1]?.usd ?? 0);
  const n = alone ? 1 : top.findIndex((_, i) => of(i + 1) >= 0.5) + 1;
  const logins = top
    .slice(0, n)
    .flatMap(({ agent }) => (agent.login === null ? [] : [agent.login]));
  return n === 0 || logins.length < n
    ? undefined
    : { logins, share: shareWords(of(n) * total, total) };
}

/** Dollars left, no more exact than an estimate is: rounded down to a whole one from $10. */
const aboutLeft = (n: number): string =>
  n >= 10 ? usd(Math.floor(n)).replace(/\.00$/, "") : usdDown(n);

/**
 * How their spending ends (githost#1134): what's left of all their budgets, and who has none. Undefined where there's
 * neither to say. What's left is said of them all, so it isn't where some weren't read (`all` false), or where there may
 * be somebody with no limit whom nobody counted.
 */
export function endsOf(
  budgets: Spent["budgets"],
  all: boolean,
):
  | {
      /** Whom nothing limits, to name. */
      readonly logins: readonly string[];
      /** How many more there are: "2 others"; undefined for none. */
      readonly others: string | undefined;
      /** One alone, named, and whether it's stopped while those it made go on. */
      readonly one: "up" | "stopped" | undefined;
      /** What's left, as a sentence; undefined where nobody has a budget. */
      readonly left: string | undefined;
    }
  | undefined {
  if (budgets === null) return undefined;
  const none = budgets.no_limit;
  const left =
    all && (none.agents_count > 0 || !none.more) ? budgets.left_usd : null;
  const logins = none.agents.flatMap((a) => a.login ?? []);
  const more = none.agents_count - logins.length;
  const free = none.agents_count > 0;
  if (!free && left === null) return undefined;
  const others =
    more <= 0
      ? undefined
      : `${none.more ? "at least " : ""}${plural(more, logins.length === 0 ? "agent" : "other")}`;
  return {
    logins,
    others,
    one:
      none.agents_count !== 1 || logins.length !== 1
        ? undefined
        : none.agents[0]?.stopped === true
          ? "stopped"
          : "up",
    left:
      left === null
        ? undefined
        : left < 0.01
          ? free
            ? "The other budgets are all spent."
            : "Their budgets are all spent, so they can't spend more."
          : free
            ? `The others can spend about ${aboutLeft(left)} more before their budgets stop them.`
            : `They can spend about ${aboutLeft(left)} more before their budgets stop them.`,
  };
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

/**
 * What the money gave, in its author's own words: the title of the pull request that closed the issue, or else of the
 * first merged for it in the days asked. An issue's title says what somebody wanted, and three new readers looked for
 * what they'd got (githost#1133). `others`: how many more merged for it, "and 2 more". Undefined where none did, and
 * where the viewer may not read pull requests.
 */
export function mergedFor(
  on: SpentOn,
  links: RefsNow,
):
  | { readonly title: string; readonly href: string; readonly others: string }
  | undefined {
  if (on.kind !== "issue") return undefined;
  const now = links.get(refKey({ repo: on.repository, number: on.number }));
  const pull = now?.landed?.pull;
  if (now?.landed === undefined || pull === undefined) return undefined;
  const { pulls, more } = now.landed;
  return {
    title: pull.title,
    href: pullPath(now.repo, pull.number),
    others:
      pulls > 1
        ? ` and ${more ? "at least " : ""}${String(pulls - 1)} more`
        : "",
  };
}

/**
 * With nothing merged to name, what an agent last said it was doing for the issue in the days asked, on one line, and who:
 * undefined where it isn't among `agents`, those the page names.
 */
export function lastSaidOf(
  on: SpentOn,
  links: RefsNow,
  agents: Spent["agents"],
):
  | {
      readonly at: number;
      readonly text: string;
      readonly login: string | undefined;
    }
  | undefined {
  if (on.kind !== "issue") return undefined;
  const said = links.get(refKey({ repo: on.repository, number: on.number }))
    ?.landed?.said;
  return said === undefined
    ? undefined
    : {
        at: said.at,
        text: said.text.replace(/\s+/g, " ").trim(),
        login:
          agents.find(({ agent }) => agent.id === said.by)?.agent.login ??
          undefined,
      };
}

/**
 * What landed for an issue in the days asked, to judge the amount beside it by: "3 pull requests merged, 12 commits on
 * the default branch", without the pull requests where mergedFor names one. Where nothing did it says so, as a costly goal with nothing to show is what somebody most needs to
 * see. In those words, since work in another repository, or that never named the issue, isn't counted: it's no verdict
 * on research. Undefined where githost didn't ask, or looked at only some.
 */
export function landedWords(on: SpentOn, links: RefsNow): string | undefined {
  if (on.kind !== "issue") return undefined;
  const now = links.get(refKey({ repo: on.repository, number: on.number }));
  if (now?.landed === undefined) return undefined;
  const { pulls, commits, more, pull } = now.landed;
  if (pull !== undefined && commits === 0) return undefined;
  const parts = [
    pulls > 0 && pull === undefined
      ? `${plural(pulls, "pull request")} merged`
      : undefined,
    commits > 0
      ? `${plural(commits, "commit")} on the default branch`
      : undefined,
  ].filter((p) => p !== undefined);
  return parts.length === 0
    ? more
      ? undefined
      : `Nothing merged in ${now.repo.slice(now.repo.indexOf("/") + 1)} mentions it`
    : (more ? "At least " : "") + parts.join(", ");
}

/**
 * Who spent what went to `goal`, the most first, as far as the agents' own rows say. `more`: where others spent
 * some of it too, whether that's "some" or "most" of it.
 */
export function spentBy(
  goal: Spent["goals"][number],
  agents: Spent["agents"],
): {
  readonly logins: readonly string[];
  readonly more: "none" | "some" | "most";
} {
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
  const rest = goal.usd - by.reduce((n, b) => n + b.usd, 0);
  return {
    logins: by.map((b) => b.login),
    more: !shows(rest) ? "none" : rest > goal.usd / 2 ? "most" : "some",
  };
}

/** The one owner every agent named belongs to, whose name then goes without saying; undefined where there are several. */
export function ownerOf(agents: Spent["agents"]): string | undefined {
  const owners = new Set(
    agents.flatMap(({ agent }) =>
      agent.login === null ? [] : [agent.login.split("/")[0]],
    ),
  );
  const [one] = owners;
  return owners.size === 1 ? one : undefined;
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
