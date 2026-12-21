// Who may use codespaces on an organization's private repositories (githost/program#474), as its owners
// read and change it, on the org's Tenant with the viewer's seal: the Tenant decides who may, and refuses
// to choose somebody who has nothing to do with the organization.
//
// Bounds, in subrequests: codespacesAccess 2 (the setting with a page of the people chosen, then their
// names; 1 when there are none); setVisibility 1; choose 2 (the directory's id for a login, then the
// Tenant); unchoose 1.
import { accountsByIds } from "@githost/directory/read";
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
