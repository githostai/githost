// Who can tell an agent what to do, shown before it's given a saved key: with a key, whoever tells it what to do
// can have it use the key. They're the accounts above it (auth's requireMayRun): signed in, or on one of their
// full-access tokens, since a fine-grained one steers nothing.
//
// Bounds, in subrequests: 3 (the agent by login, its chain, their names) and the tokens of MAX_ASKED of them.
import * as AgentsClient from "@githost/auth/agents-client";
import * as CredentialClient from "@githost/auth/credential-client";
import { agentsByLogins, namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { onAccount } from "./sessions";

/** Most accounts whose tokens one page reads: its person and the nearest above it. The rest link to theirs. */
const MAX_ASKED = 4;
/** Most of an account's tokens shown; its tokens' own page has them all. */
const MAX_SHOWN = 10;

/** A live full-access token of someone above the agent. */
export interface SteeringToken {
  readonly id: string;
  readonly name: string;
  /** Who made it, where that's someone else than whose it is. */
  readonly madeBy: string | null;
  readonly createdAt: number | null;
  readonly lastUsedAt: number | null;
}

/** Someone above the agent. */
export interface Steerer {
  readonly login: string;
  readonly isAgent: boolean;
  readonly isViewer: boolean;
  /** Null when they weren't read, or aren't the viewer's to see. */
  readonly tokens: readonly SteeringToken[] | null;
  /** More than are shown. */
  readonly more: boolean;
}

/** Who can direct an agent, as its ask for a key names them: people first, then agents, nearest first in each. */
export interface Directors {
  /** Everyone above it but the viewer, by login. */
  readonly others: readonly string[];
  /** The viewer is above it too. */
  readonly viewer: boolean;
}

/** The agent `login`'s id (1 call); undefined when there's no such agent. */
export async function agentId(
  s: Services,
  login: string,
): Promise<number | undefined> {
  s.budget.spend("directory agents by login");
  return (await agentsByLogins(await s.directory(), [login])).get(
    login.toLowerCase(),
  )?.id;
}

/**
 * Who's above the agent `id`, without their tokens (2 calls). Null when it can't be read, since what it's for can
 * be said without names.
 */
export async function whoDirects(
  s: Services,
  id: number,
): Promise<Directors | null> {
  try {
    const { chain } = await onAccount(s, "auth tree", (a) =>
      AgentsClient.getTree(a, { accountId: id }),
    );
    s.budget.spend("directory names by id");
    const names = await namedByIds(await s.directory(), [...chain]);
    const rest = chain.filter((x) => x !== s.viewerId);
    return {
      others: [
        ...rest.map((x) => names.accounts.get(x)?.login),
        ...rest.map((x) => names.agents.get(x)?.login),
      ].filter((x) => x !== undefined),
      viewer: rest.length < chain.length,
    };
  } catch (e) {
    if (e instanceof HttpError) return null;
    throw e;
  }
}

/** Everyone above the agent `login`, nearest first; null when there's no such agent. */
export async function whoSteers(
  s: Services,
  login: string,
): Promise<readonly Steerer[] | null> {
  const dir = await s.directory();
  s.budget.spend("directory agents by login");
  const id = (await agentsByLogins(dir, [login])).get(login.toLowerCase())?.id;
  if (id === undefined) return null;
  const { chain } = await onAccount(s, "auth tree", (a) =>
    AgentsClient.getTree(a, { accountId: id }),
  );
  const asked = new Set([...chain.slice(-1), ...chain.slice(0, MAX_ASKED - 1)]);
  const now = Date.now();
  const lists = new Map(
    await Promise.all(
      [...asked].map(async (accountId) => {
        const list = await onAccount(s, "auth tokens", (a) =>
          CredentialClient.listTokens(a, { accountId }),
        ).catch((e: unknown) => {
          // Someone else's: only they, and whoever answers for them, see their tokens.
          if (e instanceof HttpError && e.status < 500) return null;
          throw e;
        });
        const live = list?.tokens.filter(
          (t) =>
            t.full &&
            t.revokedAt === null &&
            (t.expiresAt === null || t.expiresAt > now),
        );
        return [accountId, live] as const;
      }),
    ),
  );
  const makers = [...lists.values()].flatMap((live) =>
    (live ?? [])
      .slice(0, MAX_SHOWN)
      .flatMap((t) => (t.madeBy === null ? [] : [t.madeBy])),
  );
  s.budget.spend("directory names by id");
  const names = await namedByIds(dir, [...new Set([...chain, ...makers])]);
  const named = (x: number): string | undefined =>
    names.agents.get(x)?.login ?? names.accounts.get(x)?.login;
  return chain.map((x) => {
    const live = lists.get(x);
    return {
      login: named(x) ?? "an account that's gone",
      isAgent: names.agents.has(x),
      isViewer: x === s.viewerId,
      tokens:
        live?.slice(0, MAX_SHOWN).map((t) => ({
          id: t.tokenId,
          name: t.name,
          madeBy:
            t.madeBy === null || t.madeBy === x
              ? null
              : (named(t.madeBy) ?? "an account that's gone"),
          createdAt: t.createdAt,
          lastUsedAt: t.lastUsedAt,
        })) ?? null,
      more: (live?.length ?? 0) > MAX_SHOWN,
    };
  });
}
