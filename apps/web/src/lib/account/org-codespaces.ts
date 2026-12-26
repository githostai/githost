// Who may use codespaces on an organization's private repositories (githost/program#474), as its owners
// read and change it, on the org's Tenant with the viewer's seal: the Tenant decides who may, and refuses
// to choose somebody who has nothing to do with the organization.
//
// Bounds, in subrequests: codespacesAccess 2 (the setting with a page of the people chosen, then their
// names; 1 when there are none); setVisibility 1; chooseFirst and choose 2 (the directory's id for a login, then the
// Tenant); unchoose 1. orgCodespaces 2 (the Tenant's page, then its people's and repositories' names
// together; 1 when there are none); stopCodespace 2 (the Tenant, which checks the owner and signs for that one alone,
// then its person's Account, which takes that and nothing else).
import * as CodespaceClient from "@githost/auth/codespace-client";
import { accountsByIds, namedByIdsWithRepos } from "@githost/directory/read";
import type { AgentSize } from "@githost/lib/agent-size";
import type { MachineState } from "@githost/lib/machine-state";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";
import { accountIdOf } from "./org-settings";
import type { OrgRef } from "./orgs";

export type Visibility = Tenant.OrgCodespaces.Visibility;

/** People a page lists, as many as the directory names at once here. */
export const CHOSEN_PAGE = 50;

/** Who may, and the people chosen by name, whether or not the setting counts them now. */
export interface CodespacesAccess {
  readonly visibility: Visibility;
  /** `login` is null for an account that's gone. */
  readonly chosen: readonly {
    readonly id: number;
    readonly login: string | null;
  }[];
  readonly total: number;
  readonly next: string | null;
}

/** The Tenant's call `f`, on the viewer's seal, counted as `what`. */
function onTenant<T>(
  s: Services,
  what: string,
  f: (access: Tenant.DomainAccess) => Promise<T>,
): Promise<T> {
  return s.withSeal(async (on) => {
    s.budget.spend(what);
    return f({
      TenantDomain: (await s.env()).TenantDomain,
      token: on ?? undefined,
    });
  });
}

export async function codespacesAccess(
  s: Services,
  org: OrgRef,
  after: string | null,
): Promise<CodespacesAccess> {
  const page = await onTenant(s, "tenant codespaces access", (t) =>
    Tenant.codespacesAccess(
      t,
      { tenantId: org.id },
      { after: after === null ? 0 : Number(after), limit: CHOSEN_PAGE },
    ),
  );
  if (page.chosen.length > 0) s.budget.spend("directory accounts by id");
  const names =
    page.chosen.length === 0
      ? undefined
      : await accountsByIds(await s.directory(), page.chosen);
  return {
    visibility: page.visibility,
    chosen: page.chosen.map((id) => ({
      id,
      login: names?.get(id)?.login ?? null,
    })),
    total: page.total,
    next: page.next === null ? null : String(page.next),
  };
}

/** Whoever was chosen stays chosen, for when an owner goes back to choosing people. */
export const setVisibility = (
  s: Services,
  org: OrgRef,
  visibility: Visibility,
): Promise<void> =>
  onTenant(s, "tenant codespaces access set", (t) =>
    Tenant.setCodespacesAccess(t, { tenantId: org.id }, { visibility }),
  );

/** Keeps them to people chosen, the one who goes by `login` among them: one change, so nobody's shut out in between. */
export async function chooseFirst(
  s: Services,
  org: OrgRef,
  login: string,
): Promise<void> {
  const id = await accountIdOf(s, login);
  await onTenant(s, "tenant codespaces access set", (t) =>
    Tenant.setCodespacesAccess(
      t,
      { tenantId: org.id },
      { visibility: "selected_members", also: [id] },
    ),
  );
}

/** Chooses the person who goes by `login` too. */
export async function choose(
  s: Services,
  org: OrgRef,
  login: string,
): Promise<void> {
  const id = await accountIdOf(s, login);
  await onTenant(s, "tenant codespaces access choose", (t) =>
    Tenant.changeCodespacesUsers(t, { tenantId: org.id }, "add", [id]),
  );
}

export const unchoose = (s: Services, org: OrgRef, id: number): Promise<void> =>
  onTenant(s, "tenant codespaces access unchoose", (t) =>
    Tenant.changeCodespacesUsers(t, { tenantId: org.id }, "remove", [id]),
  );

/** Codespaces a page of the owners' list shows. */
export const ORG_CODESPACES_PAGE = 30;

/** Where a page of it starts: a codespace's last start and its number (the Tenant's cursor). */
export const spaceKey = (k: string): boolean => /^\d{1,16}\.\d{1,15}$/.test(k);

/** One on the organization's repositories, as its owners see it: whose, where and how it stands, never what's in it. */
export interface OrgCodespace {
  readonly id: number;
  readonly accountId: number;
  /** Null for an account that's gone. */
  readonly login: string | null;
  /** `owner/name`; null for a repository that's gone. */
  readonly repo: string | null;
  readonly size: AgentSize;
  readonly state: MachineState;
  /** Since when it has been in that state. */
  readonly stateAt: number;
  /** When it last came up: what tells an owner which are in use. */
  readonly usedAt: number;
  readonly git: Tenant.OrgCodespacesList.Entry["git"];
  readonly secrets: readonly string[];
  /** Whether its person may still use codespaces on that repository. */
  readonly access: boolean;
  /** Since when they may not, as their Account last said; null while they may, or before it has said. */
  readonly accessEndedAt: number | null;
}

/** A page of them, last started first. */
export async function orgCodespaces(
  s: Services,
  org: OrgRef,
  cursor: string | null,
): Promise<{
  readonly rows: readonly OrgCodespace[];
  readonly total: number;
  readonly next: string | null;
}> {
  const page = await onTenant(s, "tenant codespaces list", (t) =>
    Tenant.codespacesList(
      t,
      { tenantId: org.id },
      { accountId: null, cursor, limit: ORG_CODESPACES_PAGE },
    ),
  );
  const of = page.codespaces;
  if (of.length === 0) return { rows: [], total: page.total, next: null };
  s.budget.spend("directory names and repositories by id");
  const named = await namedByIdsWithRepos(
    await s.directory(),
    of.map((c) => c.accountId),
    of.map((c) => c.repoId),
  );
  return {
    rows: of.map((c) => {
      const repo = named.repos.get(c.repoId);
      return {
        id: c.id,
        accountId: c.accountId,
        login: named.accounts.get(c.accountId)?.login ?? null,
        repo: repo === undefined ? null : `${repo.owner}/${repo.name}`,
        size: c.size,
        state: c.state,
        stateAt: c.stateAt,
        usedAt: c.usedAt,
        git: c.git,
        secrets: c.secrets,
        access: c.access,
        accessEndedAt: c.accessEndedAt,
      };
    }),
    total: page.total,
    next: page.next,
  };
}

/** Stops one, as its person's own Stop does. */
export async function stopCodespace(
  s: Services,
  org: OrgRef,
  one: { readonly id: number; readonly accountId: number },
): Promise<void> {
  const stop = await onTenant(s, "tenant codespace stop", (t) =>
    Tenant.codespaceStop(t, { tenantId: org.id }, one.id, one.accountId),
  );
  s.budget.spend("auth codespace owner stop");
  await CodespaceClient.ownerStop(
    { AccountDomain: (await s.env()).AccountDomain, token: stop.claim },
    { accountId: stop.accountId },
  );
}
