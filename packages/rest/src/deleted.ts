// Deleted repositories and Projects (the 90 days each can be restored in). First, an owner's
// repositories deleted within the window and not yet purged, newest deletion first, to restore or to
// delete for good. GitHub lists these only on its settings page; api serves the list as
// `GET /user/deleted-repos` (the caller's own) and `GET /orgs/:org/deleted-repos` (an org's, for its
// owners). Restoring and deleting for good are the Repo's to decide: its owner, or whoever deleted it
// while they could still delete it, restores; only an owner signed in deletes for good. Both go by id,
// from the list. Restoring goes by name too, which the repository keeps while it's deleted: whoever
// deleted one that isn't theirs has no list of it, and knows the name.
//
// These names are hidden everywhere else, so only the owner, or an organization's owner, sees them;
// anyone else gets the 404 a missing page gets, which says nothing of what was deleted.
//
// An owner's deleted Projects are listed the same way (githost#885); restoring one and deleting it for good are
// the Project's own to decide (api's deleted-projects-ops.ts).

import {
  accountsByIds,
  deletedRepos,
  restorableRepoByName,
  isAgentId,
  type DeletedCursor,
  type DeletedRepo,
  type DirectoryAccount,
} from "@githost/directory/read";
import { deletedProjects } from "@githost/directory/project-reads";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as RepoClient from "@githost/repo/repo-client";
import { membersWhich } from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { accountNamed, notFound, signedIn } from "./names.ts";
import { cursorOf, keyOf, spanOf, type Page, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  deletedRepos: 3,
  viewerDeletedRepos: 2,
  restoreDeletedRepo: 2,
  restoreRepoNamed: 3,
  purgeDeletedRepo: 1,
  deletedProjects: 3,
  viewerDeletedProjects: 2,
} as const;

/** A deleted repository as api answers it (ours: GitHub has no such list in its API). */
export interface DeletedRepoShape {
  readonly id: number;
  readonly name: string;
  readonly full_name: string;
  readonly created_at: string | null;
  readonly deleted_at: string | null;
  /** When the window closes and the repository is purged; until then it can be restored. */
  readonly restorable_until: string | null;
}

const shape = (owner: string, r: DeletedRepo): DeletedRepoShape => ({
  id: r.id,
  name: r.name,
  full_name: owner + "/" + r.name,
  created_at: iso(r.createdAt),
  deleted_at: iso(r.deletedAt),
  restorable_until: iso(r.deletedAt + RESTORE_WINDOW_MS),
});

const badCursor = (): HttpError =>
  new HttpError({
    status: 422,
    type: "validation",
    message: "cursor isn't one this list gave",
  });

/** A deleted Project as api answers it (ours: GitHub has none of this; githost#885). */
export interface DeletedProjectShape {
  readonly id: number;
  readonly number: number;
  readonly title: string;
  readonly owner: string;
  readonly created_at: string | null;
  readonly deleted_at: string | null;
  /** Who deleted it, by login; null once nobody has that account. */
  readonly deleted_by: string | null;
  /** When it's gone for good; until then it can be restored. */
  readonly restorable_until: string | null;
}

/** A deleted list's cursor: the last deletion's time and id (the directory's keyset). */
function deletedKeyOf(q: PageQuery): { at: number; id: number } | undefined {
  const key = keyOf(q, "deleted");
  if (key === undefined) return undefined;
  const [at, id, ...rest] = key.split(".").map(Number);
  if (
    rest.length > 0 ||
    !Number.isSafeInteger(at) ||
    !Number.isSafeInteger(id) ||
    at === undefined ||
    id === undefined
  )
    throw badCursor();
  return { at, id };
}

/**
 * The deleted repositories of the account `login` names, for its owner: the person themselves,
 * or an owner of the organization (its Tenant's membersWhich). 401 for an anonymous caller, 404
 * for anyone else and for a missing account. Calls: directory accountByLogin, the
 * org's Tenant membersWhich (an organization only), directory deletedRepos (3).
 */
export async function listDeletedRepos(
  deps: Deps,
  login: string,
  q: PageQuery,
): Promise<Page<DeletedRepoShape>> {
  return await pageOf(deps, await ownedBy(deps, login), q);
}

/**
 * The account `login` names, for its owner: the person themselves, or an owner of the organization. 2, and
 * 1 for a person.
 */
async function ownedBy(
  deps: Deps,
  login: string,
): Promise<Pick<DirectoryAccount, "id" | "login">> {
  const viewer = signedIn(deps);
  const owner = await accountNamed(deps, login);
  if (owner.type === "Organization") {
    const which = await membersWhich(
      deps.tenant,
      { tenantId: owner.id },
      { ids: [viewer.accountId] },
    );
    if (!which.owners.includes(viewer.accountId)) throw notFound();
  } else if (owner.id !== viewer.accountId) throw notFound();
  return owner;
}

/** listDeletedRepos for Projects: an owner's deleted ones, for that owner. Calls: ownedBy, directory deletedProjects (3). */
export async function listDeletedProjects(
  deps: Deps,
  login: string,
  q: PageQuery,
): Promise<Page<DeletedProjectShape>> {
  return await projectsPageOf(deps, await ownedBy(deps, login), q);
}

/**
 * The caller's own deleted repositories; none for an agent, which owns none. 401 for an anonymous
 * caller. Calls: directory accountsByIds, deletedRepos (2).
 */
export async function viewerDeletedRepos(
  deps: Deps,
  q: PageQuery,
): Promise<Page<DeletedRepoShape>> {
  const me = await viewerOwner(deps);
  return me === undefined
    ? { items: [], next: null }
    : await pageOf(deps, me, q);
}

/** The caller's own deleted Projects; none for an agent, which owns none. Calls: directory accountsByIds, deletedProjects (2). */
export async function viewerDeletedProjects(
  deps: Deps,
  q: PageQuery,
): Promise<Page<DeletedProjectShape>> {
  const me = await viewerOwner(deps);
  return me === undefined
    ? { items: [], next: null }
    : await projectsPageOf(deps, me, q);
}

/** The caller as an owner; undefined for an agent. One directory query. */
async function viewerOwner(
  deps: Deps,
): Promise<Pick<DirectoryAccount, "id" | "login"> | undefined> {
  const { accountId } = signedIn(deps);
  // An agent's id is never an account's, so looking it up would answer 404.
  if (isAgentId(accountId)) return undefined;
  const me = (await accountsByIds(deps.directory, [accountId])).get(accountId);
  if (me === undefined) throw notFound();
  return me;
}

/** One directory query. */
async function projectsPageOf(
  deps: Deps,
  owner: Pick<DirectoryAccount, "id" | "login">,
  q: PageQuery,
): Promise<Page<DeletedProjectShape>> {
  const { limit, skip } = spanOf(q);
  const page = await deletedProjects(
    deps.directory,
    owner.id,
    deletedKeyOf(q),
    limit,
    skip,
  );
  return {
    items: page.items.map((p) => ({
      id: p.id,
      number: p.number,
      title: p.title,
      owner: owner.login,
      created_at: iso(p.createdAt),
      deleted_at: iso(p.deletedAt),
      deleted_by: p.deletedByLogin,
      restorable_until: iso(p.deletedAt + RESTORE_WINDOW_MS),
    })),
    next: nextOf(page.next),
  };
}

const nextOf = (next: DeletedCursor | undefined): string | null =>
  next === undefined
    ? null
    : cursorOf("deleted", String(next.at) + "." + String(next.id));

/** One directory query. */
async function pageOf(
  deps: Deps,
  owner: Pick<DirectoryAccount, "id" | "login">,
  q: PageQuery,
): Promise<Page<DeletedRepoShape>> {
  const { limit, skip } = spanOf(q);
  const page = await deletedRepos(
    deps.directory,
    owner.id,
    deletedKeyOf(q),
    limit,
    skip,
  );
  return {
    items: page.items.map((r) => shape(owner.login, r)),
    next: nextOf(page.next),
  };
}

/**
 * A deleted repository live again, by its id: the Repo decides on the caller's seal,
 * and refuses with 404 once it's gone for good, 409 while its delete is still settling and 403 when
 * the payer has no room. Calls: the Repo's POST /restore, directory accountsByIds (2).
 */
export async function restoreDeletedRepo(
  deps: Deps,
  id: number,
): Promise<{
  readonly id: number;
  readonly name: string;
  readonly full_name: string;
}> {
  signedIn(deps);
  const repo = await RepoClient.restore(deps.collab, id);
  const owner = (await accountsByIds(deps.directory, [repo.ownerId])).get(
    repo.ownerId,
  );
  if (owner === undefined) throw notFound();
  return {
    id: repo.repoId,
    name: repo.name,
    full_name: owner.login + "/" + repo.name,
  };
}

/**
 * restoreDeletedRepo by the name it was deleted under. Only a deleted repository is asked: a live one
 * answers the 404 a name nothing has does, as the Repo would answer anyone who can't see it, so
 * nobody learns from here that a name they can't see is taken. Calls: the directory's
 * restorableRepoByName, then restoreDeletedRepo's (3).
 */
export async function restoreRepoNamed(
  deps: Deps,
  owner: string,
  name: string,
): ReturnType<typeof restoreDeletedRepo> {
  signedIn(deps);
  const found = await restorableRepoByName(deps.directory, owner, name);
  if (found === undefined || !found.deleted) throw notFound();
  return await restoreDeletedRepo(deps, found.repo.id);
}

/**
 * A deleted repository gone for good, by its id, and its storage and name freed soon after: the Repo
 * takes it only from an owner signed in (403 `sign-in-required` for an agent or a token). 409 for one
 * that isn't deleted. One call.
 */
export async function purgeDeletedRepo(deps: Deps, id: number): Promise<void> {
  signedIn(deps);
  await RepoClient.purge(deps.collab, id);
}
