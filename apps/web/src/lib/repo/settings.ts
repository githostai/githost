// A repository's General settings on its Repo object with the viewer's seal: the branches its
// default-branch picker offers, and the admin's edits (description and default branch, visibility)
// and delete. The Repo object decides who may (members:admin); the page only hides what the
// viewer's permission rules out.
//
// Bounds, in subrequests: settingsBranches 1; editAbout 1, or 2 when the default branch changes
// (the branch's tip first); setVisibility 1; renameRepository 1;
// deleteRepository 1; transferRepository 2 (the new owner by login, then the move).

import { accountByLogin, isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as RefsClient from "@githost/repo/refs-client";
import * as RepoClient from "@githost/repo/repo-client";
import * as CodespacesRepo from "@githost/repo/codespaces-repo-client";
import * as KeysClient from "@githost/repo/keys-repo-client";
import type * as Repo from "@githost/repo/repo";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";
import { REFS_LISTED } from "./read";

type Access = Parameters<typeof RepoClient.get>[0];

/** `f` on the repository's object with the viewer's seal, counted as `what`. */
async function onRepo<T>(
  s: Services,
  what: string,
  f: (access: Access) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return f({ RepoDomain: e.RepoDomain, token: on ?? undefined });
  });
}

/** REFS_LISTED branch names, short, the default and the latest pushed first, for the default-branch picker. */
export async function settingsBranches(
  s: Services,
  repoId: number,
): Promise<string[]> {
  const page = await onRepo(s, "repo branches", (a) =>
    RefsClient.recent(a, repoId, {
      prefix: "refs/heads/",
      limit: REFS_LISTED,
    }),
  );
  return page.items.map((r) => r.name.slice("refs/heads/".length));
}

/** A repository's topics at most, as GitHub's (repo-messages.ts holds it too). */
export const MAX_TOPICS = 20;

/** A topic as a repository takes it: lowercase letters, digits and hyphens, from a letter or digit, 50 at most. */
export function isTopic(t: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,49}$/.test(t);
}

/** The topics a person typed: split at spaces and commas, lowercased, each once, in order. */
export function topicsOf(typed: string): string[] {
  return [
    ...new Set(
      typed
        .toLowerCase()
        .split(/[\s,]+/)
        .filter((t) => t !== ""),
    ),
  ];
}

/**
 * Sets the description and the website (null clears either), the topics (the whole list) and, when given and different, the default branch. The
 * Repo object takes any name, so a branch that doesn't exist is refused here first: a 422 naming
 * it.
 */
export async function editAbout(
  s: Services,
  repo: { repoId: number; defaultBranch: string },
  about: {
    description?: string | null;
    homepage?: string | null;
    topics?: readonly string[];
    defaultBranch?: string;
  },
): Promise<void> {
  const branch =
    about.defaultBranch !== undefined &&
    about.defaultBranch !== repo.defaultBranch
      ? about.defaultBranch
      : undefined;
  if (branch !== undefined) {
    const tip = await onRepo(s, "repo branch tip", (a) =>
      RefsClient.branchTip(a, repo.repoId, branch),
    );
    if (tip === undefined)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "default_branch: no such branch",
      });
  }
  const edit: Repo.Edit = {
    ...(about.description === undefined
      ? {}
      : { description: about.description }),
    ...(about.homepage === undefined ? {} : { homepage: about.homepage }),
    ...(about.topics === undefined ? {} : { topics: about.topics }),
    ...(branch === undefined ? {} : { defaultBranch: branch }),
  };
  await onRepo(s, "repo edit", (a) => RepoClient.edit(a, repo.repoId, edit));
}

/**
 * Why `name` can't be a repository's, in words, or null when it can: the Repo object's own rule
 * (repo-ops.ts validName), said before it refuses.
 */
export function nameRefused(name: string): string | null {
  if (name === "") return "Give it a name. Nothing was changed.";
  if (name.length > 100)
    return "A name is at most 100 characters. Nothing was changed.";
  if (name.startsWith("."))
    return "A name can't start with a dot. Nothing was changed.";
  if (!/^[A-Za-z0-9._-]+$/.test(name))
    return "A name is letters, digits, “.”, “-” and “_” only. Nothing was changed.";
  if (/\.(git|wiki)$/i.test(name))
    return "A name can't end in .git or .wiki. Nothing was changed.";
  return null;
}

/** Renames the repository; its old name redirects. 422 when its owner already has one by that name. */
export async function renameRepository(
  s: Services,
  repoId: number,
  name: string,
): Promise<void> {
  await onRepo(s, "repo edit", (a) => RepoClient.edit(a, repoId, { name }));
}

/** Makes the repository public or private. */
export async function setVisibility(
  s: Services,
  repoId: number,
  visibility: "public" | "private",
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { visibility }),
  );
}

/** How its pull requests merge: GitHub's merge settings (PATCH /repos' allow_*_merge,
 *  delete_branch_on_merge). At least one method stays allowed, as on GitHub: 422 otherwise. */
export type MergeSettings = Pick<
  Repo.Settings,
  | "allowMergeCommit"
  | "allowSquashMerge"
  | "allowRebaseMerge"
  | "allowAutoMerge"
  | "deleteBranchOnMerge"
  | "allowUpdateBranch"
>;

export async function setMergeSettings(
  s: Services,
  repoId: number,
  now: MergeSettings,
  changed: Partial<MergeSettings>,
): Promise<void> {
  const after = { ...now, ...changed };
  if (
    !after.allowMergeCommit &&
    !after.allowSquashMerge &&
    !after.allowRebaseMerge
  )
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "at least one merge method must be allowed",
    });
  if (Object.keys(changed).length === 0) return;
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { settings: changed }),
  );
}

/** Turns the repository's wiki on or off (GitHub's `has_wiki`). Off hides it; its pages are kept. */
export async function setWiki(
  s: Services,
  repoId: number,
  hasWiki: boolean,
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { settings: { hasWiki } }),
  );
}

/** Makes the repository a template, which anyone who can read it can start one of their own with, or no longer. */
export async function setTemplate(
  s: Services,
  repoId: number,
  isTemplate: boolean,
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { settings: { isTemplate } }),
  );
}

/**
 * Shows what agents say about the repository to everyone who can read it, or only to people with a
 * role in it. Any change of who can read the repository turns it off, and a private one refuses it.
 */
export async function setPublicStatuses(
  s: Services,
  repoId: number,
  publicStatuses: boolean,
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { settings: { publicStatuses } }),
  );
}

/** Archives the repository (read-only for everyone, GitHub's `archived`), or unarchives it. */
export async function setArchived(
  s: Services,
  repoId: number,
  archived: boolean,
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, { settings: { archived } }),
  );
}

/**
 * Push protection for githost tokens: GitHub's `security_and_analysis.secret_scanning_push_protection`. Off, a
 * push holding one lands, and the token is still revoked.
 */
export async function setPushProtection(
  s: Services,
  repoId: number,
  on: boolean,
): Promise<void> {
  await onRepo(s, "repo edit", (a) =>
    RepoClient.edit(a, repoId, {
      settings: { secretScanningPushProtection: on },
    }),
  );
}

/** Deletes the repository: restorable by its owner for 90 days, its name held meanwhile. */
export async function deleteRepository(
  s: Services,
  repoId: number,
): Promise<void> {
  await onRepo(s, "repo delete", (a) => RepoClient.remove(a, repoId));
}

/**
 * Moves the repository to the person or organization `login` names. The Repo judges both ends on
 * the viewer's seal: they administer it, and may create repositories at the new owner. The new
 * owner's login as the directory has it, for the address it moved to. 422 for a login nobody has.
 */
/** What a person's move would leave behind, counted for its confirmation. */
export interface StaysBehind {
  /** People and agents given it directly, and its teams; `more` when there are more than a page of grants. */
  readonly people: number;
  readonly agents: number;
  readonly more: boolean;
  readonly teams: number;
  readonly hooks: number;
  readonly secrets: number;
  readonly variables: number;
  readonly keys: number;
  readonly codespacesSecrets: number;
  readonly bypassRules: number;
}

/** A page of direct grants: past it, the confirmation says "more than". */
const GRANTS_COUNTED = 100;

/**
 * Counts what stays behind for the move's confirmation, and only there: a call each to the
 * repository, its keys, its Codespaces secrets and its Tenant (grants and teams).
 */
export async function staysBehind(
  s: Services,
  repo: { readonly repoId: number; readonly tenantId: number },
): Promise<StaysBehind> {
  const e = await s.env();
  const ref: Tenant.Ref = { tenantId: repo.tenantId };
  const [left, keys, codespaces, [people, teams]] = await Promise.all([
    onRepo(s, "repo left behind", (a) => RepoClient.leftBehind(a, repo.repoId)),
    onRepo(s, "repo keys", (a) => KeysClient.list(a, repo.repoId)),
    onRepo(s, "repo codespaces secrets", (a) =>
      CodespacesRepo.list(a, repo.repoId, 1, 0),
    ),
    s.withSeal((on) => {
      s.budget.spend("tenant people");
      s.budget.spend("tenant repository teams");
      const t = { TenantDomain: e.TenantDomain, token: on ?? undefined };
      return Promise.all([
        Tenant.people(t, ref, {
          repoId: repo.repoId,
          affiliation: "direct",
          after: null,
          limit: GRANTS_COUNTED,
        }),
        // A person's Tenant has no teams, and refuses.
        Tenant.repoTeams(t, ref, repo.repoId).catch((x: unknown) => {
          if (x instanceof HttpError && x.status < 500) return { teams: [] };
          throw x;
        }),
      ]);
    }),
  ]);
  const direct = people.people.filter((p) =>
    p.sources.some((x) => x.kind === "direct"),
  );
  const agents = direct.filter((p) => isAgentId(p.accountId)).length;
  return {
    people: direct.length - agents,
    agents,
    more: people.next !== null,
    teams: teams.teams.length,
    hooks: left.hooks,
    secrets: left.secrets,
    variables: left.variables,
    keys: keys.keys.length,
    codespacesSecrets: codespaces.totalCount,
    bypassRules: left.bypassRules,
  };
}

/** Who a repository is open to at an owner, from the moment it's there. */
export interface ReachedAt {
  readonly org: boolean;
  /** What every member of an organization may do in each of its repositories; null for nothing. */
  readonly base: Tenant.Reach.Role | null;
  /** Its agents with a role on every repository; undefined where the owner's object doesn't say. */
  readonly agents: number | undefined;
}

/** Who would reach a repository once it's `login`'s, for a move's confirmation: three calls. */
export async function reachedAt(
  s: Services,
  login: string,
): Promise<ReachedAt | undefined> {
  s.budget.spend("directory account by login");
  const to = await accountByLogin(await s.directory(), login);
  if (to === undefined) return undefined;
  const e = await s.env();
  return s.withSeal(async (on) => {
    s.budget.spend("tenant get");
    s.budget.spend("tenant everywhere");
    const t = { TenantDomain: e.TenantDomain, token: on ?? undefined };
    const ref: Tenant.Ref = { tenantId: to.id };
    const [tenant, everywhere] = await Promise.all([
      Tenant.get(t, ref),
      // An object of the release before 60 has no such list.
      Tenant.getEverywhere(t, ref, { after: null, limit: 1 }).catch(
        (x: unknown) => {
          if (x instanceof HttpError && x.status === 404) return undefined;
          throw x;
        },
      ),
    ]);
    return {
      org: to.type === "Organization",
      base: tenant.base,
      agents: everywhere?.total,
    };
  });
}

export async function transferRepository(
  s: Services,
  repo: { readonly repoId: number; readonly ownerId: number },
  login: string,
): Promise<string> {
  const dir = await s.directory();
  s.budget.spend("directory account by login");
  const to = await accountByLogin(dir, login);
  if (to === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `nobody is named ${login}`,
    });
  await onRepo(s, "repo transfer", (a) =>
    RepoClient.transfer(a, repo.repoId, {
      from: repo.ownerId,
      to: to.id,
      toTenant: to.id,
      reason: "user",
    }),
  );
  return to.login;
}
