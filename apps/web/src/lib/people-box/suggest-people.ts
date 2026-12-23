// Whom a login box suggests, and who a whole login is, for pages/-/read/people.ts and who.ts.
//
// Signed in only (the middleware). Anybody's login may be suggested, as GitHub does. Whether somebody is a
// member comes from the organization's own members list, which answers its members alone: anyone else gets
// the suggestions without a word about who is in it.
//
// An owner's agents (`harbor/` and part of a name) are suggested to whoever may read that owner's list of them:
// names often say what the work is. Anybody else finds one by its whole login, as its page answers them.
//
// Bounds, in subrequests: the organization's Tenant (none without one) and the directory (one batch), and once
// there's a slash, the Tenant of the agents' owner: 3 for suggestions, 2 for who a login is.
import { HttpError } from "@githost/lib/http-error";
import type { Reads } from "@githost/directory/d1";
import {
  accountByLogin,
  agentsByLogins,
  MAX_SUGGESTED,
  suggested,
  type Suggested,
} from "@githost/directory/read";
import * as Tenant from "@githost/repo/tenant";
import type { Listing } from "@githost/repo/tenant";
import type { Picked, Suggestion } from "./login-text";

/** What these reads take of a request's services. */
export interface PeopleReads {
  readonly budget: { spend(what: string): void };
  env(): Promise<Pick<Tenant.DomainAccess, "TenantDomain">>;
  withSeal<T>(call: (seal: string | null) => Promise<T>): Promise<T>;
  directory(): Promise<Reads>;
}

/** `ask` of the organization's Tenant; undefined where it won't answer this viewer. */
async function ofOrg<T>(
  s: PeopleReads,
  what: string,
  ask: (on: Tenant.DomainAccess) => Promise<T>,
): Promise<T | undefined> {
  const { TenantDomain } = await s.env();
  try {
    return await s.withSeal((on) => {
      s.budget.spend(what);
      return ask({ TenantDomain, token: on ?? undefined });
    });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500) return undefined;
    throw e;
  }
}

/**
 * Of `found`, one owner's agents that `typed` finds, those this reader may be told of: all, where the owner's Tenant
 * lets them read its list, whose rows for them are answered too; else only one whose whole login was typed.
 */
export async function tellable<
  A extends Pick<Suggested, "id" | "login" | "ownerId">,
>(
  s: PeopleReads,
  typed: string,
  found: readonly A[],
): Promise<{
  readonly agents: readonly A[];
  readonly rows: readonly Listing.Listed[];
}> {
  const ownerId = found[0]?.ownerId;
  const home =
    ownerId === undefined
      ? undefined
      : await ofOrg(s, "tenant agent rows", (on) =>
          Tenant.listingRows(
            on,
            { tenantId: ownerId },
            found.map((a) => a.id),
            false,
            // One that has retired is answered with its last words, where it was found.
            true,
          ),
        );
  return home === undefined
    ? {
        agents: found.filter((a) => a.login.toLowerCase() === typed),
        rows: [],
      }
    : { agents: found, rows: home.agents };
}

/** Whom to suggest for `typed` (login-text.ts typedLogin), members of `orgId` first. */
export async function suggestPeople(
  s: PeopleReads,
  typed: string,
  orgId: number | undefined,
): Promise<Suggestion[]> {
  const members =
    orgId === undefined
      ? undefined
      : await ofOrg(s, "tenant members", (on) =>
          Tenant.members(
            on,
            { tenantId: orgId },
            // The members list by login, from the first that could start so.
            {
              after: 0,
              limit: MAX_SUGGESTED,
              role: null,
              sort: "login",
              cursor: `0:${typed}`,
            },
          ),
        );
  s.budget.spend("directory suggested");
  const { first, others } = await suggested(
    await s.directory(),
    typed,
    (members?.members ?? []).map((m) => m.accountId),
  );
  const as =
    (here: boolean) =>
    (x: { readonly login: string; readonly type: string }): Suggestion => ({
      login: x.login,
      agent: x.type === "Bot",
      here,
    });
  const { agents } = typed.includes("/")
    ? await tellable(s, typed, others)
    : { agents: others };
  return [...first.map(as(true)), ...agents.map(as(false))];
}

/** Who `login` is, and whether they're a member of `orgId`: asked about that one account. */
export async function whoIs(
  s: PeopleReads,
  login: string,
  orgId: number | undefined,
): Promise<Picked> {
  s.budget.spend("directory account by login");
  const directory = await s.directory();
  const agent = login.includes("/");
  const found = agent
    ? (await agentsByLogins(directory, [login])).get(login)
    : await accountByLogin(directory, login);
  if (found === undefined || ("type" in found && found.type === "Organization"))
    return { login: null, agent };
  const which =
    orgId === undefined
      ? undefined
      : await ofOrg(s, "tenant members which", (on) =>
          Tenant.membersWhich(on, { tenantId: orgId }, { ids: [found.id] }),
        );
  const member =
    which === undefined
      ? undefined
      : which.members.includes(found.id) || which.owners.includes(found.id);
  return {
    login: found.login,
    agent,
    revoked: found.revoked,
    // An old login leads to whoever has the account now: said, so a new name isn't a surprise.
    ...(found.login.toLowerCase() === login ? {} : { was: login }),
    ...(member === undefined ? {} : { member }),
  };
}
