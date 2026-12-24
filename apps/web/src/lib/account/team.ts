// Who started whom (/agents/tree): the agents an owner's agents make, in tree order, each with its
// state, its newest words and its spend.
import * as AgentsClient from "@githost/auth/agents-client";
import { HttpError } from "@githost/lib/http-error";
import { dayStart, zoneOf } from "@githost/rest/home";
import * as Tenant from "@githost/repo/tenant";
import { currentZone } from "../format";
import type { Services } from "../services/request";
import { onTenant } from "./on-tenant";
import type { AgentsOwner } from "./agents";
import { goalsRead } from "./tree";
import { namedByIds } from "@githost/directory/read";
import { readableRepos } from "../home/read";
import { askedHref } from "./asked-in";
import { onOf, overOn, type On } from "./ask-words.ts";
import { askedThere } from "./asked-there.ts";
import { heldAsk, machineOf } from "./spoke-words";
import { conditionOf, type Condition } from "./condition.ts";

/** Agents the page reads of the tree: auth's most. */
export const TEAM_READ = 100;
/** The questions to the viewer that their Inbox is asked about: its most in one read. */
const ASKED_READ = 50;
/** An agent's newest words, and the issue they name. */
export interface Said {
  readonly text: string;
  readonly at: number;
  /** `owner/name#12`. */
  readonly issue: { readonly repo: string; readonly number: number } | null;
}

/**
 * Whom it waits on, as its rest said (githost#684): "Waiting for an answer from you", "Waiting for
 * hooks-lead on harbor/host#142". `on` names where, only in a repository the viewer reads.
 */
export interface TeamWait {
  /** Their login; null where it can't be named. */
  readonly who: string | null;
  /** It waits on the viewer. */
  readonly you: boolean;
  /** A start held on a codespace or computer, in every page's words; null where it waits for an answer. */
  readonly held: string | null;
  /** A message to them, not something in a repository. */
  readonly message: boolean;
  /** Where: `owner/name#12` and its page; null for a message or a repository the viewer can't read. */
  readonly on: { readonly text: string; readonly href: string } | null;
  readonly since: number;
}

export interface TeamAgent {
  readonly id: number;
  readonly login: string;
  readonly depth: number;
  /** How many agents it started. */
  readonly started: number;
  readonly condition: Condition;
  /** How it is, as every page says it (lib's standing.ts). */
  readonly stands: Tenant.Standing.Stands<number>;
  readonly said: Said | null;
  /** The viewer may not read its newest status, so `said` null says nothing. */
  readonly wordsWithheld: boolean;
  /** The viewer doesn't answer for it, so `spent` and `budget` null say nothing. */
  readonly withheld: boolean;
  /** Whom it waits on; null where it doesn't, or the viewer isn't told. */
  readonly waits: TeamWait | null;
  /** Notional dollars spent, all told; null before it has a budget or spends. */
  readonly spent: number | null;
  /** Dollars it spent itself in the days the page's total is of; null where the page has no total. */
  readonly recent: number | null;
  /** Its budget in dollars; null for none. */
  readonly budget: number | null;
  readonly revoked: boolean;
}

/** An agent and those it started, nested: the tree as a list inside a list. */
export interface TeamNode {
  readonly agent: TeamAgent;
  readonly below: readonly TeamNode[];
}

/** A page in tree order (depth first) nested: each under the nearest before it that's shallower. */
export function nestTeam(agents: readonly TeamAgent[]): TeamNode[] {
  const roots: TeamNode[] = [];
  const open: { agent: TeamAgent; below: TeamNode[] }[] = [];
  for (const agent of agents) {
    while (open.length > 0 && open.at(-1)!.agent.depth >= agent.depth)
      open.pop();
    const node = { agent, below: [] as TeamNode[] };
    (open.at(-1)?.below ?? roots).push(node);
    open.push(node);
  }
  return roots;
}

const micro = (n: number): number => Math.max(0, n) / 1_000_000;

/**
 * Which count an agent falls in, for the lede and the tree's header: one of each. "stopped" is a stop
 * nobody chose; one someone stopped is "chosen". One not getting messages is running and wants
 * attention; one out of budget wants funding. Neither is stopped.
 */
export type Tally =
  | "working"
  | "asleep"
  | "unheard"
  | "budget"
  | "stopped"
  | "chosen"
  | "idle";
export function tallyOf(a: TeamAgent): Tally {
  const s = a.condition;
  if (s.state === "running" || s.state === "starting") return "working";
  if (s.state === "asleep" || s.state === "away") return "asleep";
  if (s.state === "unheard") return "unheard";
  if (s.state === "exhausted") return "budget";
  if (s.chosen) return "chosen";
  if (s.state === "stopped" || s.why !== null) return "stopped";
  return "idle";
}

/** Where the tree reads from: below one agent, after a cursor (null: from the top). */
export interface TreeAt {
  readonly under: number | null;
  readonly after: string | null;
}

/** A page of the team: its agents in tree order, the next cursor, or null where auth refuses the viewer. */
export interface Members {
  readonly agents: readonly TeamAgent[];
  readonly next: string | null;
  /**
   * Dollars that part of the team spent in the reader's last SPENT_DAYS days, as the Spend page counts them: those
   * who have retired too, whom no row is of. Null where the reader doesn't answer for them all. `since`: when
   * counting began, where that's later than those days.
   */
  readonly spent: {
    readonly usd: number;
    readonly since: number | null;
  } | null;
}

/** The days the tree says a total for: the longest the Spend page does. */
export const SPENT_DAYS = 30;
/** When those days began, for the reader: an agent's page asks for the same ones, so the two agree. */
export const spentFrom = (): number =>
  dayStart(zoneOf(currentZone() ?? null), Date.now(), SPENT_DAYS - 1);
/** When counting began, where that's later than those days; else null. */
export const countedFrom = (
  since: number | null,
  from: number,
): number | null => (since !== null && since > from ? since : null);

/**
 * Whether `owner` has any agent the viewer may see: one read of a one-agent page. A person whose
 * team is all in an organization opens /agents on it, never on an empty "Yours".
 */
export async function hasAgents(
  s: Services,
  owner: AgentsOwner,
): Promise<boolean> {
  const page = await s
    .withSeal(async (on) => {
      s.budget.spend("auth agents tree");
      return AgentsClient.agentTree(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: owner.id },
        { under: null, depth: 1, after: null, limit: 1 },
      );
    })
    .catch((e: unknown) => {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return null;
      throw e;
    });
  return page !== null && page.agents.length > 0;
}

/**
 * A page of `owner`'s team in tree order, each agent with its state, its newest words and its spend:
 * the Tenant's listing (1) and which of the repositories their issues are in the viewer reads (1, when
 * any names one). Null where the listing isn't the viewer's to read.
 */
export async function readMembers(
  s: Services,
  owner: AgentsOwner,
  at: TreeAt,
  viewer: string | null,
): Promise<Members | null> {
  const from = spentFrom();
  const page = await onTenant(s, "tenant agents listing", (a) =>
    Tenant.listing(
      a,
      { tenantId: owner.id },
      {
        sort: "tree",
        incident: null,
        below: at.under,
        spentSince: from,
        ready: false,
        withMe: false,
        creator: null,
        repo: null,
        // A place in the tree is a path of hex digits (creator-path.ts): anything else reads from the top.
        after:
          at.after !== null && /^[0-9a-f]+$/.test(at.after) ? at.after : null,
        limit: TEAM_READ,
      },
    ),
  );
  if (page === null) return null;
  // The issue a status names shows only where the viewer reads its repository: one read, or none.
  const reads = await goalsRead(
    s,
    page.agents.flatMap((a) =>
      a.status === null || a.status.issue === null
        ? []
        : [{ goal: `${a.status.issue.repo}#1` }],
    ),
  );
  // Who each waits on, and where, named: a read of each, or none where nobody on the page waits.
  const asks = page.agents.flatMap((a) =>
    a.revokedAt === null && a.asks !== null ? [a.asks] : [],
  );
  const accountIds = [...new Set(asks.map((x) => x.account))];
  const repoIds = [
    ...new Set(asks.flatMap((x) => (x.repoId === null ? [] : [x.repoId]))),
  ];
  // Where they asked the viewer in a comment: their Inbox knows whether they've answered before the agent has read it.
  const askedYou = asks.flatMap((x): On[] =>
    x.account === s.viewerId ? [onOf(x.repoId, x.thing) ?? []].flat() : [],
  );
  const [people, places, there] = await Promise.all([
    accountIds.length === 0
      ? new Map<number, string>()
      : (async () => {
          s.budget.spend("directory accounts by id");
          // Whom it waits on can be an agent (its lead, asked with send): never an account, so both named.
          const found = await namedByIds(await s.directory(), accountIds);
          return new Map(
            [...found.accounts, ...found.agents].map(
              ([id, x]) => [id, x.login] as const,
            ),
          );
        })().catch(() => new Map<number, string>()),
    readableRepos(s, repoIds)
      .then((r) => r.names)
      .catch(() => new Map<number, string>()),
    askedThere(s, askedYou.slice(0, ASKED_READ)).catch(() => []),
  ]);
  /** The viewer has answered what it asked them, or put it away: it waits on nobody there (githost#388). */
  const over = (
    x: NonNullable<(typeof page.agents)[number]["asks"]>,
  ): boolean => {
    const on = x.account === s.viewerId ? onOf(x.repoId, x.thing) : null;
    return on !== null && overOn(there, on, x.at) !== null;
  };
  const waitOf = (
    x: NonNullable<(typeof page.agents)[number]["asks"]>,
    asleep: boolean,
  ): TeamWait => {
    const repo = x.repoId === null ? undefined : places.get(x.repoId);
    const href = repo === undefined ? null : askedHref(repo, x.thing);
    const who = people.get(x.account) ?? null;
    return {
      who,
      held:
        heldAsk(
          {
            asks: {
              id: x.account,
              since: x.at,
              on: x.on,
              repoId: x.repoId,
              thing: x.thing,
              machine: machineOf(x),
            },
            asleep,
          },
          s.viewerId,
          who,
        )?.line ?? null,
      you: s.viewerId !== null && x.account === s.viewerId,
      message: x.on === null || x.on === "message",
      on:
        href === null || repo === undefined
          ? null
          : { text: `${repo}#${(x.thing ?? "").split("/")[1] ?? ""}`, href },
      since: x.at,
    };
  };
  const now = Date.now();
  const agents = page.agents
    .map((a, i) => ({ a, own: page.spent?.own[i] }))
    .filter(({ a }) => a.revokedAt === null)
    .map(({ a, own }): TeamAgent => {
      const st = a.status;
      const condition = conditionOf(a, viewer);
      return {
        id: a.accountId,
        login: `${owner.login}/${a.login}`,
        depth: a.depth,
        started: a.created,
        condition,
        // The row still says it asks until the agent reads the answer: the viewer's own Inbox knows sooner.
        stands: Tenant.Standing.ofRow(
          a.asks !== null && over(a.asks) ? { ...a, asks: null } : a,
          now,
        ),
        said:
          st === null || st.text === ""
            ? null
            : {
                text: st.text,
                at: st.at,
                issue:
                  st.issue === null || !reads.has(st.issue.repo.toLowerCase())
                    ? null
                    : { repo: st.issue.repo, number: st.issue.number },
              },
        wordsWithheld: a.statusWithheld,
        withheld: a.spendWithheld,
        waits:
          a.asks === null || over(a.asks)
            ? null
            : waitOf(a.asks, condition.state === "asleep"),
        spent: a.spend === null ? null : micro(a.spend.spent),
        recent: own === undefined ? null : micro(own),
        budget:
          a.spend === null || a.spend.budget === null
            ? null
            : micro(a.spend.budget),
        revoked: false,
      };
    });
  return {
    agents,
    next: page.next,
    spent:
      page.spent === undefined
        ? null
        : {
            usd: micro(page.spent.microUsd),
            since: countedFrom(page.spent.since, from),
          },
  };
}
