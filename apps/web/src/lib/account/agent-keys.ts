// What an agent may use, as its page shows it to the people it answers to: the saved keys it was given, across
// the repositories, the people and the organizations that gave them (its home keeps which: Tenant.agentKeyUses), and whether it holds the
// viewer's own Claude login now, for Remote Control (auth's GET /claude-login at the viewer). Each key's own page, in the
// settings of whoever keeps it, is where it's taken away. Never a key's value: none is ever read here.
//
// Who sees it: the agent's home answers the agent, its chain and the home's owners, on a full credential, and 404
// to anyone else. The login is a person's, whoever the agent belongs to, so only that person is told of it. A refusal leaves that part out
// (`keys: null`, `claudeLogin: null`), so the rest of the page stands.
//
// Bounds, in subrequests: readAgentKeys 2, at once (the agent's home, which asks at most KEY_REPOS repositories'
// and KEY_ACCOUNTS accounts' keys objects and the directory itself; the viewer's Account, which asks their keys object). A page past KEY_REPOS repositories is `next`.

import type * as Claude from "@githost/auth/claude";
import * as ClaudeClient from "@githost/auth/claude-client";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import {
  orgSettingsPath,
  plural,
  repoSettingsPath,
  settingsPath,
} from "../format.ts";
import type { Services } from "../services/request";

/** One key an agent was given, for a row on its page. */
export interface AgentKey {
  /** Who keeps the key: a repository, or the person or organization that gave it to the agent by name. */
  readonly at: { readonly repoId: number } | { readonly accountId: number };
  /** The key's own page, where it's changed or taken away: `/rhea/ledger/settings/keys/7`. Null for a repository
   * the directory doesn't have now, such as one being deleted, and for an account's keys the viewer can't open. */
  readonly href: string | null;
  readonly name: string;
  readonly number: number;
  /** `rhea/ledger`; null for one the directory doesn't have now, and for an account's key. */
  readonly repository: string | null;
  /** The person or organization whose key it is; undefined for a repository's, null for one that's gone. */
  readonly account?: string | null | undefined;
  /** Whether the viewer may take it away: a hint whoever keeps it settles. Null: not known. */
  readonly mayTakeAway: boolean | null;
  /** True where it's a repository's and the agent has no role there now, so can't use it until it's given one. */
  readonly noRole: boolean;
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

/** A key the agent has only while it works in the repositories its organization gave it to. */
export interface KeyThrough {
  readonly name: string;
  /** Its page in the organization's settings; null where the viewer can't open it. */
  readonly href: string | null;
  readonly at: readonly {
    readonly fullName: string;
    readonly until: number | null;
  }[];
}

export interface AgentKeys {
  /** Those it has through repositories, and whether there may be others; null where nobody said. */
  readonly through: {
    readonly keys: readonly KeyThrough[];
    readonly more: boolean;
  } | null;
  /** Its keys: those it has wherever it works, then each repository's, by name; null when the viewer may not see them. */
  readonly keys: readonly AgentKey[] | null;
  /** The `after` of the next page of repositories; null: that's all. */
  readonly next: number | null;
  /** Whether more people or organizations may have given it a key than those asked. */
  readonly moreAccounts: boolean;
  /** Null when the viewer keeps no login, or isn't a person signed in. */
  readonly claudeLogin: AgentLoginLease | null;
}

/** A key by name, and the repositories it's for; null where the agent has it wherever it works. */
export interface KeyNamed {
  readonly name: string;
  readonly in: readonly string[] | null;
}

/** Every key it's known to have and can use, by any way: those it was given, then those it has through repositories. */
export const namedKeys = (
  uses: Pick<AgentKeys, "keys" | "through">,
): readonly KeyNamed[] => [
  ...(uses.keys ?? [])
    .filter((k) => !k.noRole)
    .map((k) => ({
      name: k.name,
      in:
        k.account === undefined
          ? [k.repository ?? "a repository that's gone"]
          : null,
    })),
  ...(uses.through?.keys ?? []).map((k) => ({
    name: k.name,
    in: k.at.map((x) => x.fullName),
  })),
];

/** "MAPS_KEY in harbor/web"; the name alone for one it has in several repositories, or everywhere. */
export const keyWords = (k: KeyNamed): string =>
  k.in?.length === 1 ? `${k.name} in ${k.in[0] ?? ""}` : k.name;

/** Keys a sentence names; the rest are counted. */
const NAMED = 3;
const listed = (keys: readonly string[]): string =>
  new Intl.ListFormat("en-US").format([
    ...keys.slice(0, NAMED),
    ...(keys.length > NAMED ? [plural(keys.length - NAMED, "other key")] : []),
  ]);

/**
 * What happens to an agent's keys when its role goes in the repositories `goes` says (githost#902): "It loses
 * TIDE_TABLES_KEY, which it had only there. It keeps CLOUDFLARE_API_TOKEN." A repository's key can't be used without a
 * role in it, and nor can one its organization gave the repository. "" where the viewer may not see its keys, or it has
 * none.
 */
export function keysAfter(
  uses: Pick<AgentKeys, "keys" | "through" | "next" | "moreAccounts">,
  goes: (repo: string) => boolean,
  /** Whether an organization has the agent: a person's keys go to no repository. */
  inOrg: boolean,
  /** Those repositories, as the sentence before calls them. */
  there = "there",
): string {
  if (uses.keys === null) return "";
  const all = namedKeys(uses);
  const lost = (k: KeyNamed) => k.in !== null && k.in.every(goes);
  const loses = all.filter(lost).map((k) => k.name);
  const keeps = all.filter((k) => !lost(k)).map(keyWords);
  // Where not every key could be named, one of those may be of this repository.
  const unsure =
    uses.next !== null ||
    (inOrg && (uses.through === null || uses.through.more));
  return [
    ...(loses.length > 0
      ? [`It loses ${listed(loses)}, which it had only ${there}.`]
      : []),
    ...(unsure
      ? [
          `Any ${loses.length > 0 ? "other " : ""}key it has only ${there} goes too.`,
        ]
      : []),
    ...(keeps.length > 0 ? [`It keeps ${listed(keeps)}.`] : []),
  ].join(" ");
}

/**
 * The keys an agent was given earlier in `repos` and can use once it has a role there: nobody gives them again, so the
 * page that adds the repository says so (githost#902). `added` says whether it has the role by now. "" where there are none.
 */
export function keysBack(
  uses: Pick<AgentKeys, "keys">,
  repos: readonly string[],
  added: boolean,
): string {
  const at = new Set(repos.map((r) => r.toLowerCase()));
  const back = (uses.keys ?? []).flatMap((k) =>
    k.repository !== null &&
    at.has(k.repository.toLowerCase()) &&
    k.noRole !== added
      ? [keyWords({ name: k.name, in: [k.repository] })]
      : [],
  );
  if (back.length === 0) return "";
  return `${added ? "It" : "Added there, it"} can use ${listed(back)}, given to it earlier.`;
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

type Given = Tenant.Reach.AgentKeyUses["repos"][number]["keys"][number];
const rowsOf = (
  keys: readonly Given[],
  of: Pick<
    AgentKey,
    "at" | "repository" | "account" | "mayTakeAway" | "noRole"
  >,
  /** The keys' list there; null where there's none to open. */
  list: string | null,
): AgentKey[] =>
  [...keys]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((k) => ({
      ...of,
      href: list === null ? null : `${list}/${String(k.number)}`,
      name: k.name,
      number: k.number,
      givenBy: k.givenByLogin,
      givenAt: k.givenAt,
      until: k.until,
      lastUsedAt: k.lastUsedAt,
    }));

/** Those it has wherever it works first, then each repository's. */
const keysOf = (uses: Tenant.Reach.AgentKeyUses): AgentKey[] => [
  ...uses.accounts.flatMap((a) =>
    rowsOf(
      a.keys,
      {
        at: { accountId: a.accountId },
        repository: null,
        account: a.login,
        mayTakeAway: a.mayTakeAway,
        noRole: false,
      },
      !a.mayTakeAway
        ? null
        : a.type === "User"
          ? settingsPath("keys")
          : a.login === null
            ? null
            : `${orgSettingsPath(a.login)}/keys`,
    ),
  ),
  ...uses.repos.flatMap((repo) =>
    rowsOf(
      repo.keys,
      {
        at: { repoId: repo.repoId },
        repository: repo.fullName,
        mayTakeAway: repo.mayTakeAway,
        noRole: repo.hasRole === false,
      },
      repo.fullName === null ? null : repoSettingsPath(repo.fullName, "keys"),
    ),
  ),
];

/** Those it has through repositories, by name, each linked where the viewer may open the organization's keys. */
const throughOf = (
  through: Tenant.Reach.AgentKeysThrough | null,
): AgentKeys["through"] =>
  through === null
    ? null
    : {
        more: through.more,
        keys: [...through.keys]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(({ name, number, at }) => {
            const org = at[0]?.fullName.split("/")[0];
            return {
              name,
              at,
              href:
                through.mayTakeAway && org !== undefined
                  ? `${orgSettingsPath(org)}/keys/${String(number)}`
                  : null,
            };
          }),
      };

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
): Promise<Pick<AgentKeys, "keys" | "next" | "moreAccounts">> {
  const uses = await readUses(s, agent, after);
  return uses === null
    ? { keys: null, next: null, moreAccounts: false }
    : {
        keys: keysOf(uses),
        next: uses.next,
        moreAccounts: uses.moreAccounts,
      };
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
    through: uses === null ? null : throughOf(uses.through),
    keys: uses === null ? null : keysOf(uses),
    next: uses === null ? null : uses.next,
    moreAccounts: uses !== null && uses.moreAccounts,
    claudeLogin:
      login === null || !login.kept
        ? null
        : { holds: held !== null, until: held === null ? null : held.until },
  };
}
