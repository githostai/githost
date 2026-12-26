// Where the money went (githost/githost#388): what the agents the signed-in person answers for spent over a
// period of their days, by agent and by what for. An estimate at list prices, as Home's spend is, and
// the same sums: each owner's Tenant keeps both together. Read as home.ts's totals are, a call an owner.
import { iso } from "@githost/github-shapes/time";
import * as Tenant from "@githost/repo/tenant";
import { invalid } from "./body.ts";
import type { Deps } from "./deps.ts";
import {
  dateOf,
  dayStart,
  eachOwner,
  loginIn,
  onlyOwner,
  ownersOf,
  usd,
  whenOf,
  zoneOf,
} from "./home.ts";
import { MAX_OWNERS } from "./owners.ts";

/** Each function's subrequests at most. */
export const BOUNDS = {
  // The person's organizations (1), each owner's Tenant (MAX_OWNERS), the owners' names (1).
  spent: 2 + MAX_OWNERS,
} as const;

/** The reader's days one read answers, today included: a whole month's; and as many where nobody says. */
const MAX_DAYS = 31;
const DAYS = 7;
/** Agents, and things most was spent on, over every owner. */
const SHOWN = 25;
/** Of those spending now, over every owner. */
const NAMED = 50;
/** Of those with no limit, over every owner. */
const NO_LIMIT_NAMED = 3;

/** What was spent on, as the answer says it. */
export type SpentOn =
  | {
      readonly kind: "issue";
      readonly repository: string;
      readonly number: number;
    }
  /** A goal in words: its first 200 characters on one line. */
  | { readonly kind: "words"; readonly text: string }
  /** The agent had no goal then. */
  | { readonly kind: "none" }
  /** Nobody said what for: it's from before githost kept that, or one of too many goals at once to name. */
  | { readonly kind: "unknown" };

/** A goal's key (Tenant.Spent.On) as the answer says it. */
export function spentOnOf(goal: string): SpentOn {
  if (goal === "") return { kind: "none" };
  if (goal.startsWith('"') && goal.endsWith('"') && goal.length > 2)
    return { kind: "words", text: goal.slice(1, -1) };
  const issue = /^([^/#\s]+\/[^/#\s]+)#(\d+)$/.exec(goal);
  return issue === null
    ? { kind: "unknown" }
    : {
        kind: "issue",
        repository: issue[1] ?? "",
        number: Number(issue[2]),
      };
}

/** `?days=`: how many of the reader's days, today the last. */
export function daysAsked(raw: string | null): number {
  if (raw === null || raw === "") return DAYS;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS)
    throw invalid("days must be 1 to " + String(MAX_DAYS));
  return days;
}

/** `?day=`: one of the days answered, as 2026-12-21; the lists are of all of them without it. */
export function dayAsked(raw: string | null): string | undefined {
  if (raw === null || raw === "") return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw))
    throw invalid("day must be a date, as 2026-12-21");
  return raw;
}

/**
 * What's left of all their budgets as of now, each dollar once: null where none has one. And who has no limit: made by a
 * person, with no budget. Those it made have none either, unless given one; `stopped`, it's those that go on.
 */
function budgetsShape<Agent>(
  told: readonly (Tenant.Listing.Budgets & { readonly owner: number })[],
  named: (
    owner: number,
    agent: { readonly accountId: number; readonly login: string },
  ) => Agent,
) {
  const held = told.flatMap(({ left }) => left ?? []);
  return {
    left_usd: held.length === 0 ? null : usd(held.reduce((n, x) => n + x, 0)),
    no_limit: {
      agents_count: told.reduce((n, { noLimit }) => n + noLimit.agents, 0),
      more: told.some(({ noLimit }) => noLimit.more),
      agents: told
        .flatMap(({ owner, noLimit }) =>
          noLimit.who.map((w) => ({
            ...named(owner, w),
            stopped: w.stopped,
          })),
        )
        .slice(0, NO_LIMIT_NAMED),
    },
  };
}

/** What `spent` answers. */
export type Spent = Awaited<ReturnType<typeof spent>>;

/**
 * `GET /user/spend?time_zone=&days=`: what they spent in each of the reader's last `days` days, today
 * included; the agents that spent most themselves, each with its days and what it spent most on; and
 * what most was spent on over them all. What isn't named is `agents_rest_usd` and `goals_rest_usd`, so
 * each list adds up to `total_usd`. With `day`, one of those days, the total and both lists are of it
 * alone, and `days` still has them all. With `only`, one owner's by its id, past the last included. Calls:
 * the person's organizations (1), each owner's GET /agents/spent (≤ MAX_OWNERS, at once), the owners'
 * names (1).
 */
export async function spent(
  deps: Deps,
  {
    timeZone,
    days,
    day,
    only,
  }: {
    readonly timeZone: string | null;
    readonly days: number;
    readonly day?: string | undefined;
    readonly only?: number | undefined;
  },
) {
  const zone = zoneOf(timeZone);
  const now = Date.now();
  const bounds = Array.from({ length: days + 1 }, (_, i) =>
    dayStart(zone, now, days - 1 - i),
  );
  const dates = bounds.slice(0, -1).map((b) => dateOf(zone, b));
  const of = day === undefined ? undefined : dates.indexOf(day);
  if (of === -1) throw invalid("day must be one of the days asked for");
  const all = await ownersOf(deps);
  const r = await eachOwner(
    deps,
    "spent",
    only === undefined ? all : onlyOwner(all, only),
    (tenantId) => Tenant.spent(deps.tenant, { tenantId }, bounds, of),
  );
  const login = loginIn(r);
  const total = r.read.reduce(
    (n, { a }) =>
      n + (of === undefined ? a.team.microUsd : (a.team.days[of] ?? 0)),
    0,
  );
  const agents = r.read
    .flatMap(({ owner, a }) => a.agents.map((agent) => ({ owner, agent })))
    .toSorted((x, y) => y.agent.microUsd - x.agent.microUsd)
    .slice(0, SHOWN);
  // One issue may be what agents of several owners were on.
  const goals = new Map<string, number[]>();
  for (const { a } of r.read)
    for (const g of a.goals) {
      const held = goals.get(g.goal);
      goals.set(
        g.goal,
        g.days.map((n, i) => n + (held?.[i] ?? 0)),
      );
    }
  const mostOn = [...goals]
    .map(([goal, on]) => ({
      goal,
      days: on,
      microUsd: on.reduce((n, d) => n + d, 0),
    }))
    .toSorted((x, y) => y.microUsd - x.microUsd)
    .slice(0, SHOWN);
  const since = r.read.reduce<number | null>(
    (latest, { a }) =>
      a.since === null || latest === null
        ? (latest ?? a.since)
        : Math.max(latest, a.since),
    null,
  );
  /** Who it is, as each list names it: null once it's deleted. */
  const agentShape = (
    owner: number,
    agent: { readonly accountId: number; readonly login: string | null },
  ) => {
    const name = agent.login === null ? null : login(owner) + "/" + agent.login;
    return {
      login: name,
      id: agent.accountId,
      type: "Bot" as const,
      html_url: name === null ? null : deps.origin + "/" + name,
    };
  };
  const goalShape = (g: Tenant.Spent.Goal) => ({
    on: spentOnOf(g.goal),
    usd: usd(g.microUsd),
    days: g.days.map(usd),
  });
  // Null for a few minutes after a deploy, while somebody's Tenant can't say yet: never read as nobody without a limit.
  const told = r.read.flatMap(({ owner, a }) =>
    a.budgets === undefined ? [] : [{ owner, ...a.budgets }],
  );
  const budgets = told.length < r.read.length ? null : told;
  const placed = new Map(agents.map((x, i) => [x.agent.accountId, i]));
  /** Where it is in `agents`; after them all where it isn't. */
  const place = (id: number) => placed.get(id) ?? SHOWN;
  const rest = (named: readonly { readonly microUsd: number }[]) =>
    usd(Math.max(0, total - named.reduce((n, x) => n + x.microUsd, 0)));
  return {
    as_of: whenOf(now),
    time_zone: zone,
    // When counting began: spend before it isn't here. Null before anything was heard.
    since: iso(since),
    basis: "estimate" as const,
    // The day the total and the lists are of; null where that's every day.
    day: day ?? null,
    total_usd: usd(total),
    days: dates.map((date, i) => ({
      date,
      usd: usd(r.read.reduce((n, { a }) => n + (a.team.days[i] ?? 0), 0)),
    })),
    agents: agents.map(({ owner, agent }) => ({
      agent: agentShape(owner, agent),
      retired: agent.retired,
      usd: usd(agent.microUsd),
      // What the agents it started spent in the same days, all the way down: not in its own `usd`.
      below_usd: usd(agent.below),
      days: agent.days.map(usd),
      // When it was last heard to have spent anything itself, whichever days these are.
      last_spent_at: iso(agent.lastAt),
      spending_now: agent.now,
      goals: agent.on.map(goalShape),
    })),
    // How many agents are spending now, those not in `agents` included, whether there may be more, and who (≤ NAMED).
    spending_now: {
      agents_count: r.read.reduce((n, { a }) => n + a.spendingNow.agents, 0),
      more: r.read.some(({ a }) => a.spendingNow.more),
      agents: r.read
        .flatMap(({ owner, a }) =>
          a.spendingNow.who.map((w) => agentShape(owner, w)),
        )
        .toSorted((x, y) => place(x.id) - place(y.id))
        .slice(0, NAMED),
    },
    budgets: budgets === null ? null : budgetsShape(budgets, agentShape),
    // How many agents spent something, those not named included; null where that isn't counted.
    agents_count: r.read.reduce<number | null>(
      (n, { a }) =>
        n === null || a.agentsCount === null ? null : n + a.agentsCount,
      0,
    ),
    agents_rest_usd: rest(agents.map((a) => a.agent)),
    goals: mostOn.map(goalShape),
    goals_rest_usd: rest(mostOn),
    left_out: r.leftOut,
  };
}
