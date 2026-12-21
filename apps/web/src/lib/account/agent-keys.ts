// What an agent may use, as its page shows it to the people it answers to: the saved keys it was given, across
// the repositories that gave them (its home keeps which: Tenant.agentKeyUses), and whether it holds the
// viewer's own Claude login now, for Remote Control (auth's GET /claude-login at the viewer). Each key's "Change" is its own page in its
// repository's settings (keyPage), where taking it away already lives. Never a key's value: none is ever read here.
//
// Who sees it: the agent's home answers the agent, its chain and the home's owners, on a full credential, and 404
// to anyone else. The login is a person's, whoever the agent belongs to, so only that person is told of it. A refusal leaves that part out
// (`keys: null`, `claudeLogin: null`), so the rest of the page stands.
//
// Bounds, in subrequests: readAgentKeys 2, at once (the agent's home, which asks at most KEY_REPOS repositories'
// keys objects and the directory itself; the viewer's Account, which asks their keys object). A page past KEY_REPOS repositories is `next`.

import type * as Claude from "@githost/auth/claude";
import * as ClaudeClient from "@githost/auth/claude-client";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";

/** One key an agent was given, for a row on its page. */
export interface AgentKey {
  readonly repoId: number;
  /** The key's own page, where it's changed or taken away: `/rhea/ledger/settings/keys/7`. Null for a repository
   * the directory doesn't have now, such as one being deleted. */
  readonly href: string | null;
  readonly name: string;
  readonly number: number;
  /** `rhea/ledger`; null as for `href`. */
  readonly repository: string | null;
  /** Whether the viewer's role there lets them take it away: a hint the repository settles. Null: not known. */
  readonly mayTakeAway: boolean | null;
  /** A person's login or an agent's `owner/name`; null for one the directory doesn't have now. */
  readonly givenBy: string | null;
  readonly givenAt: number;
  /** When it stops being the agent's; null: until it's taken away. */
  readonly until: number | null;
  /** When the agent last sent a request with it; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
}

/** The viewer's own Claude login, as the agent's page shows it. */
export interface AgentLoginLease {
  /** Whether this agent holds its lease now: Claude Code in its container runs on the viewer's login. */
  readonly holds: boolean;
  /** Until when its lease runs (renewed each minute while it's there); null when it doesn't hold it. */
  readonly until: number | null;
}

export interface AgentKeys {
  /** Its keys, by repository then name; null when the viewer may not see them. */
  readonly keys: readonly AgentKey[] | null;
  /** The `after` of the next page of repositories; null: that's all. */
  readonly next: number | null;
  /** Null when the viewer keeps no login, or isn't a person signed in. */
  readonly claudeLogin: AgentLoginLease | null;
}

/** The agent: its id and its owner's, as the directory has them. */
export interface AgentRef {
  readonly id: number;
  readonly ownerId: number;
}

/** A refusal that means "not yours to see", which leaves that part out; anything else is the page's failure. */
const refused = (error: unknown): boolean =>
  error instanceof HttpError &&
  (error.status === 401 || error.status === 403 || error.status === 404);

const keysOf = (uses: Tenant.Reach.AgentKeyUses): AgentKey[] =>
  uses.repos.flatMap((repo) =>
    [...repo.keys]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((k) => ({
        repoId: repo.repoId,
        href:
          repo.fullName === null
            ? null
            : "/" + repo.fullName + "/settings/keys/" + String(k.number),
        name: k.name,
        number: k.number,
        repository: repo.fullName,
        mayTakeAway: repo.mayTakeAway,
        givenBy: k.givenByLogin,
        givenAt: k.givenAt,
        until: k.until,
        lastUsedAt: k.lastUsedAt,
      })),
  );

/** The agent's keys as its home says, a page of repositories from `after`; null when the viewer may not see them. */
async function readUses(
  s: Services,
  agent: AgentRef,
  after: number | null,
): Promise<Tenant.Reach.AgentKeyUses | null> {
  const env = await s.env();
  return s
    .withSeal(async (on) => {
      s.budget.spend("tenant agent keys");
      return Tenant.agentKeyUses(
        { TenantDomain: env.TenantDomain, token: on ?? undefined },
        { tenantId: agent.ownerId },
        agent.id,
        after,
      );
    })
    .catch((error: unknown) => {
      if (refused(error)) return null;
      throw error;
    });
}

/** The agent's keys alone, a page of them: what a start brings back (pages/agents/[...name]/again.astro). 1 call. */
export async function readKeysHeld(
  s: Services,
  agent: AgentRef,
  after: number | null,
): Promise<Pick<AgentKeys, "keys" | "next">> {
  const uses = await readUses(s, agent, after);
  return uses === null
    ? { keys: null, next: null }
    : { keys: keysOf(uses), next: uses.next };
}

/**
 * The agent's keys (a page of repositories from `after`) and whether it holds the viewer's login, read at once.
 * `after` is a previous answer's `next`.
 */
export async function readAgentKeys(
  s: Services,
  agent: AgentRef,
  after: number | null = null,
): Promise<AgentKeys> {
  const env = await s.env();
  const { viewerId } = s;
  const [uses, login] = await Promise.all([
    readUses(s, agent, after),
    viewerId === null
      ? null
      : s
          .withSeal(async (on) => {
            s.budget.spend("auth claude login");
            return ClaudeClient.loginHolding(
              { AccountDomain: env.AccountDomain, token: on ?? undefined },
              { accountId: viewerId },
            );
          })
          .catch((error: unknown) => {
            if (refused(error)) return null;
            throw error;
          }),
  ]);
  return shownOf(uses, login, agent.id);
}

/**
 * What the page shows, from the two answers (null: refused, so that part is left out). The sign-in is shown only
 * where it's kept, and held by this agent or nobody it may name: another agent holding it is "doesn't hold it".
 */
export function shownOf(
  uses: Tenant.Reach.AgentKeyUses | null,
  login: Claude.LoginHolding | null,
  agentId: number,
): AgentKeys {
  const held = login?.holder?.agentId === agentId ? login.holder : null;
  return {
    keys: uses === null ? null : keysOf(uses),
    next: uses === null ? null : uses.next,
    claudeLogin:
      login === null || !login.kept
        ? null
        : { holds: held !== null, until: held === null ? null : held.until },
  };
}
