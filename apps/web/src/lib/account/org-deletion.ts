// Deleting an organization, and restoring it (githost/githost#362; the wiki's "Deleting an
// organization"). The mark is the organization's Account's (auth's deletion aspect); the directory's
// copy makes its login resolve to nothing, so a deleted organization's page is found here, by its
// own lookup, for its members alone.
//
// Calls: deletionFacts 2 (its Tenant's counts, its computers), and 1 where the host takes payments (its plan), deleteOrg 1, restoreOrg 1, stopOrgAgents 1,
// deletedOrg 3 (the directory's primary, auth's mark as the viewer may read it, who deleted it).
import * as DeletionClient from "@githost/auth/deletion-client";
import { deletedOrgByLogin, accountsByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import { planEndsWords } from "../billing";
import type { Services } from "../services/request";
import { billingOf, switches } from "./billing";
import { listRunners } from "./runners";

/** What the confirmation says deleting stops: every number exact (its Tenant's own counts). */
export interface DeletionFacts extends Tenant.Usage.DeletionFacts {
  /** Its computers, by name: the organization's own runners. */
  readonly computers: readonly string[];
  /** What becomes of the plan it pays for; null where it pays for none. */
  readonly plan: string | null;
}

/** What an owner is told before deleting `org`: its Tenant's counts, its computers (2) and its plan (1). */
export async function deletionFacts(
  s: Services,
  org: { readonly id: number; readonly login: string },
): Promise<DeletionFacts> {
  const e = await s.env();
  const { billing } = await switches(s);
  const [facts, runners, paid] = await Promise.all([
    s.withSeal((on) => {
      s.budget.spend("tenant deletion facts");
      return Tenant.deletionFacts(
        { TenantDomain: e.TenantDomain, token: on ?? undefined },
        { tenantId: org.id },
      );
    }),
    listRunners(s, org),
    billing ? billingOf(s, org.id) : null,
  ]);
  return {
    ...facts,
    computers: runners.map((r) => r.name),
    plan: planEndsWords(paid),
  };
}

/** An owner, signed in, deletes `org` (1). */
export async function deleteOrg(
  s: Services,
  org: { readonly id: number },
): Promise<DeletionClient.Deletion.View> {
  const e = await s.env();
  return await s.withSeal((on) => {
    s.budget.spend("auth delete organization");
    return DeletionClient.deleteOrg(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      { accountId: org.id },
    );
  });
}

/** An owner, signed in, stops `org`'s working agents, their work pushed (1). */
export async function stopOrgAgents(
  s: Services,
  org: { readonly id: number },
): Promise<void> {
  const e = await s.env();
  await s.withSeal((on) => {
    s.budget.spend("auth stop organization agents");
    return DeletionClient.stopAgents(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      { accountId: org.id },
    );
  });
}

/** An owner, signed in, restores `org` within its window (1). */
export async function restoreOrg(
  s: Services,
  org: { readonly id: number },
): Promise<void> {
  const e = await s.env();
  await s.withSeal((on) => {
    s.budget.spend("auth restore organization");
    return DeletionClient.restoreOrg(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      { accountId: org.id },
    );
  });
}

/** Whether `login` names a deleted organization, for a signed-in viewer (1): its page is asked then. */
export async function isDeletedOrg(
  s: Services,
  login: string,
): Promise<boolean> {
  if (s.viewerId === null) return false;
  s.budget.spend("directory deleted organization");
  return (await deletedOrgByLogin(await s.directory(), login)) !== undefined;
}

/** A deleted organization as its members see it. */
export interface DeletedOrg {
  readonly id: number;
  readonly login: string;
  readonly deletedAt: number;
  /** Who deleted it: their login, and their id, so the viewer reads "you" for themself. */
  readonly deletedBy: { readonly id: number; readonly login: string };
  readonly restorableUntil: number;
  /** An owner signed in themselves: Restore is theirs. */
  readonly mayRestore: boolean;
}

/**
 * `login`, where it names a deleted organization the viewer is a member of (3: the directory's primary,
 * its Account's mark as the viewer may read it, and who deleted it); undefined for anyone else, as for
 * a name that's nothing.
 */
export async function deletedOrg(
  s: Services,
  login: string,
): Promise<DeletedOrg | undefined> {
  if (s.viewerId === null) return undefined;
  s.budget.spend("directory deleted organization");
  const found = await deletedOrgByLogin(await s.directory(), login);
  if (found === undefined) return undefined;
  const e = await s.env();
  const view = await s
    .withSeal((on) => {
      s.budget.spend("auth deletion");
      return DeletionClient.getDeletion(
        { AccountDomain: e.AccountDomain, token: on ?? undefined },
        { accountId: found.id },
      );
    })
    .catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    });
  if (view === null || view.deletion === null) return undefined;
  const by = view.deletion.byId;
  s.budget.spend("directory who deleted it");
  const named = await accountsByIds(await s.directory(), [by]);
  return {
    id: found.id,
    login: found.login,
    deletedAt: view.deletion.at,
    deletedBy: { id: by, login: named.get(by)?.login ?? view.deletion.byLogin },
    restorableUntil: view.deletion.until,
    mayRestore: view.mayRestore,
  };
}
