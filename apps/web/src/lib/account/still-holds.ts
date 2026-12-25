// What an agent still has once its goal is called done (githost#908): open issues and pull requests, roles, saved keys
// and the agents under it. Whoever has just pressed Done may never think of it again, so the page says it then and
// leads to the question that retires it. Nothing here is asked before Done counts, and leaving it changes nothing.
//
// Bounds, in subrequests: the agent by its login (1), its account (1), its open issues and its open pull requests (3
// each), its roles (1), its keys (1), how many are under it (1) and what it still asks for (1). Whatever it holds, no more.
import * as PageClient from "@githost/auth/page-client";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import { qualifier } from "../search/issue-filter.ts";
import { issueQuery, searchIssues } from "../search/read";
import type { Services } from "../services/request";
import { namedKeys, readKeysHeld } from "./agent-keys";
import { holdsWords } from "./holds-words.ts";
import { goesWithMachine } from "./left-work.ts";
import type { StillAsked } from "./asked-to-run";
import { partOrNull } from "./page-parts";
import { askedBeside } from "./questions";
import { agentNamed, onAccount } from "./sessions";
import { countUnder } from "./stopped-together";

/** The most roles counted; past that it's "50 or more". */
const ROLES = 50;

export interface StillHeld {
  /** What it has, in words. */
  readonly words: string;
  /** What retiring it deletes for good, in a sentence; null where nothing goes. */
  readonly lost: string | null;
  /** What it still asks to do: Done closes only what was named beside it, which a list of agents doesn't have. */
  readonly asks: readonly StillAsked[];
}

/** A part the viewer may not see is left out, as on the agent's own page. */
const unlessRefused = async <T>(read: Promise<T>): Promise<T | null> => {
  try {
    return await read;
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
};

/**
 * What agent `login` still has, for whoever may retire it. Null where there's nothing to say: the viewer may not retire
 * it, it's retired or revoked, it has another goal, or it has nothing left.
 */
export async function readStillHeld(
  s: Services,
  login: string,
): Promise<StillHeld | null> {
  const agent = await agentNamed(s, login).catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  });
  if (agent === null) return null;
  const open = async (typed: string, kind: "issue" | "pull") =>
    (
      await searchIssues(
        s,
        { ...issueQuery(typed, { filter: "all", kind, state: "open" }), kind },
        null,
        null,
      )
    ).page.total_count;
  const [page, issues, pulls, repos, keys, agents, asks] = await Promise.all([
    onAccount(s, "auth page", (a) =>
      PageClient.getPage(
        a,
        { accountId: agent.id },
        { sessions: 1, ledger: 1, tokens: false, spentSince: null },
      ),
    ),
    open(`is:issue is:open ${qualifier("assignee", login)}`, "issue"),
    open(`is:pr is:open ${qualifier("author", login)}`, "pull"),
    unlessRefused(
      s.withSeal(async (on) => {
        s.budget.spend("tenant agent repos");
        return Tenant.agentRepos(
          {
            TenantDomain: (await s.env()).TenantDomain,
            token: on ?? undefined,
          },
          { tenantId: agent.ownerId },
          { accountId: agent.id, after: null, limit: ROLES },
        );
      }),
    ),
    readKeysHeld(s, agent, null),
    countUnder(s, agent.id),
    askedBeside(s, agent.id),
  ]);
  const account = partOrNull(page.account);
  const tree = partOrNull(page.tree);
  const goal = partOrNull(page.goal);
  if (
    !page.may.retire ||
    account === null ||
    account.revokedAt !== null ||
    tree === null ||
    tree.retired !== null ||
    goal === null ||
    goal.goal !== null
  )
    return null;
  const words = holdsWords({
    issues,
    pulls,
    roles: {
      count: repos?.repos.length ?? 0,
      more: repos !== null && repos.next !== null,
      every: repos !== null && repos.every !== null,
    },
    keys: {
      count: namedKeys({ keys: keys.keys, through: null }).length,
      more: keys.next !== null || keys.moreAccounts,
    },
    agents,
  });
  const last = partOrNull(page.sessions)?.sessions[0];
  const lost =
    last?.place === "githost"
      ? goesWithMachine(agent.name, { opens: true, revoked: false }).lost
      : null;
  return words === "" && lost === null && asks.length === 0
    ? null
    : { words, lost, asks };
}
