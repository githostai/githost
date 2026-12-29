// What agents spent on a repository's issues (program #389, githost/githost#606), counting only agents whose
// budget the reader may read. The issue's page, `GET /repos/{owner}/{repo}/issues/{n}/spend` and MCP's `issue`
// all read it here. The Repo keeps each agent's totals per issue, unfiltered, with the agent's owner (GET
// /spend). Each owner's Account then answers once for all of its agents: which ones the reader may read (auth
// GET /budget/readers, requireBudgetReader for each, githost#51). A row is counted only when its own owner
// said yes. A row from an owner that wasn't asked, from an agent that owner doesn't hold, or with no owner is
// never counted, and `withheld` says something was left out.
import { repoByName } from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { simpleUser } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Spend from "@githost/repo/spend";
import type { Deps } from "./deps.ts";
import { usd } from "./home.ts";
import { namesOf, notFound, signedIn } from "./names.ts";

/** The rows read: enough for a board's cards and what's off it, largest first. */
const ROWS = 200;

/** The most owners asked: a repository's own organization, and one more. */
export const MAX_OWNERS = 2;
/** The most agents asked of one owner: auth's bound (Budget.MAX_READERS). */
export const MAX_PER_OWNER = 100;

/** One agent's share of what was spent on one issue, whichever budgets it came out of. */
export interface Share {
  readonly agentId: number;
  readonly microUsd: number;
  readonly lastAt: number;
}

/** What the viewer may see spent on one issue, its shares largest first. */
export interface IssueSpent {
  readonly issue: Spend.Issue;
  /** Its title, as the Repo answers it; null where it has none. */
  readonly title: string | null;
  readonly microUsd: number;
  readonly shares: readonly Share[];
}

/** What the viewer may see of what was spent on issues here. */
export interface SpentHere {
  /** Every issue with something shown spent on it, largest first. */
  readonly issues: readonly IssueSpent[];
  /** What's shown in all. */
  readonly total: number;
  /** Whether something spent here was left out: an agent not readable or not asked, or rows past those read. */
  readonly withheld: boolean;
}

/** An issue's key, as the Repo keeps it: "#12". */
export const keyOf = (issue: Spend.Issue): string => "#" + String(issue.number);

/**
 * Which rows may be counted, from the rows and each asked owner's answer: a row counts only when its
 * own owner was asked and named its agent.
 */
export function shownOf(
  rows: readonly Spend.Row[],
  more: boolean,
  readers: ReadonlyMap<number, ReadonlySet<number>>,
): SpentHere {
  const shown = rows.filter(
    (r) => readers.get(r.ownerId)?.has(r.agentId) === true,
  );
  const perIssue = new Map<
    string,
    { issue: Spend.Issue; title: string | null; shares: Map<number, Share> }
  >();
  for (const r of shown) {
    const key = keyOf(r.issue);
    const at = perIssue.get(key) ?? {
      issue: r.issue,
      title: r.title,
      shares: new Map<number, Share>(),
    };
    const was = at.shares.get(r.agentId);
    at.shares.set(r.agentId, {
      agentId: r.agentId,
      microUsd: (was?.microUsd ?? 0) + r.microUsd,
      lastAt: Math.max(was?.lastAt ?? 0, r.at),
    });
    perIssue.set(key, at);
  }
  const sum = (shares: readonly { readonly microUsd: number }[]): number =>
    shares.reduce((n, x) => n + x.microUsd, 0);
  const issues = [...perIssue.values()]
    .map((x) => {
      const shares = [...x.shares.values()];
      return {
        issue: x.issue,
        title: x.title,
        microUsd: sum(shares),
        shares: shares.sort((a, b) => b.microUsd - a.microUsd),
      };
    })
    .sort((x, y) => y.microUsd - x.microUsd);
  return {
    issues,
    total: sum(shown),
    withheld: more || shown.length < rows.length,
  };
}

/** Larger amounts first, then the lower id, so the order never depends on the rows' order. */
const largestFirst = (a: number, b: number, idA: number, idB: number): number =>
  b !== a ? b - a : idA - idB;

/**
 * The owners to ask and, for each, its agents: the owners with the most spent here first, at most
 * MAX_OWNERS, and at most MAX_PER_OWNER agents each, the largest spenders first. A row with no
 * owner (0) is never asked about.
 */
export function askOf(
  rows: readonly {
    readonly agentId: number;
    readonly ownerId: number;
    readonly microUsd: number;
  }[],
): ReadonlyMap<number, readonly number[]> {
  const byOwner = new Map<
    number,
    { total: number; agents: Map<number, number> }
  >();
  for (const r of rows) {
    if (r.ownerId <= 0) continue;
    const at = byOwner.get(r.ownerId) ?? { total: 0, agents: new Map() };
    at.total += r.microUsd;
    at.agents.set(r.agentId, (at.agents.get(r.agentId) ?? 0) + r.microUsd);
    byOwner.set(r.ownerId, at);
  }
  return new Map(
    [...byOwner.entries()]
      .sort((x, y) => largestFirst(x[1].total, y[1].total, x[0], y[0]))
      .slice(0, MAX_OWNERS)
      .map(([ownerId, { agents }]) => [
        ownerId,
        [...agents.entries()]
          .sort((x, y) => largestFirst(x[1], y[1], x[0], y[0]))
          .slice(0, MAX_PER_OWNER)
          .map(([agentId]) => agentId),
      ]),
  );
}

/** The two reads it makes, each front with its own seal. */
export interface Reads {
  /** The Repo's rows (1 call). */
  readonly rows: (
    repoId: number,
    q: {
      readonly limit: number;
      readonly issue?: Spend.Issue | undefined;
    },
  ) => Promise<Spend.Rows>;
  /** Which of `ids` the reader may read the budget of, asked of their owner (1 call). */
  readonly readers: (
    ownerId: number,
    ids: readonly number[],
  ) => Promise<{ readonly readers: readonly number[] }>;
}

/**
 * What the reader may see spent on issues in a repository, or on one issue there. Calls: the Repo's rows
 * (1), then one ask per owner, the owners with the most spent here first, at most MAX_OWNERS. An owner that
 * refuses vouches for nobody.
 */
export async function spentHere(
  reads: Reads,
  repoId: number,
  issue?: Spend.Issue,
): Promise<SpentHere> {
  const read = await reads.rows(repoId, { limit: ROWS, issue });
  const answers = await Promise.all(
    [...askOf(read.rows).entries()].map(async ([ownerId, ids]) => {
      const answer = await reads.readers(ownerId, ids).catch((e: unknown) => {
        if (e instanceof HttpError && (e.status === 403 || e.status === 404))
          return { readers: [] };
        throw e;
      });
      // Only what was asked: an owner can't vouch for an agent it wasn't asked about.
      const asked = new Set(ids);
      return [
        ownerId,
        new Set(answer.readers.filter((id) => asked.has(id))),
      ] as const;
    }),
  );
  return shownOf(read.rows, read.more, new Map(answers));
}

/** Its subrequests at most: the repository by name, the rows, the owners, and the agents' names. */
export const BOUNDS = { issueSpend: 1 + 1 + MAX_OWNERS + 1 } as const;

/** What `issueSpend` answers. */
export type IssueSpend = Awaited<ReturnType<typeof issueSpend>>;

/**
 * `GET /repos/:owner/:repo/issues/:number/spend`: what each agent spent on it, largest first, of what the
 * caller may see. An estimate at list prices, as every amount of model use is. With nothing spent the issue
 * itself is read in place of the owners, so one that isn't there is 404 rather than free.
 */
export async function issueSpend(
  deps: Deps,
  reads: Reads,
  owner: string,
  name: string,
  number: number,
) {
  signedIn(deps);
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const spent = await spentHere(reads, repo.id, { number });
  const shares = spent.issues[0]?.shares ?? [];
  if (shares.length === 0 && !spent.withheld)
    await IssuesClient.get(deps.collab, repo.id, number);
  const { accounts } = await namesOf(
    deps,
    [],
    shares.map((x) => x.agentId),
  );
  return {
    basis: "estimate" as const,
    total_usd: usd(spent.total),
    agents: shares.map((x) => {
      const who = accounts.get(x.agentId);
      return {
        agent: who === undefined ? null : simpleUser(deps.origin, who),
        usd: usd(x.microUsd),
        last_spent_at: iso(x.lastAt),
      };
    }),
    withheld: spent.withheld,
  };
}
