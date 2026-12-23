// Whom a login box suggests, and who a whole login is, for pages/-/read/people.ts and who.ts.
//
// Signed in only (the middleware). Anybody's login may be suggested, as GitHub does. Whether somebody is a
// member comes from the organization's own members list, which answers its members alone: anyone else gets
// the suggestions without a word about who is in it.
//
// Bounds, in subrequests: 2 each, the organization's Tenant (none without one) and the directory (one batch).
import { HttpError } from "@githost/lib/http-error";
import type { Reads } from "@githost/directory/d1";
import {
  accountByLogin,
  agentsByLogins,
  MAX_SUGGESTED,
  suggested,
} from "@githost/directory/read";
import * as Tenant from "@githost/repo/tenant";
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
  return [...first.map(as(true)), ...others.map(as(false))];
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
