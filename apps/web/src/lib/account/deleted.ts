// An owner's deleted repositories, as Settings › Repositories (a person's own) and an org's
// Settings › Repositories (its owners') list and restore them. The directory holds them in their
// restore window, newest deletion first; these names are hidden everywhere else, so the pages show
// them only to the owner or an org's owners. Restoring, and deleting for good, are the repository's
// own (RepoClient.restore and purge, with the viewer's seal), which check again who may.
//
// Bounds, in subrequests: deletedOf 1 (the directory); goingWith 2 (the Repo object, the directory); returningWith 3 (the Tenant, the Repo object, the directory); restoreRepository 1 and purgeRepository 1
// (the Repo object).

import {
  deletedRepos,
  namedByIds,
  restorableReposByIds,
  type DeletedCursor,
} from "@githost/directory/read";
import * as ForksClient from "@githost/repo/forks-client";
import { HttpError } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as RepoClient from "@githost/repo/repo-client";
import type * as Repo from "@githost/repo/repo";
import * as Tenant from "@githost/repo/tenant";
import { ROLE_NAME } from "../people.ts";
import type { Services } from "../services/request";

/** Deleted repositories a page lists. */
export const DELETED_PAGE = 50;

/** A page key: the deletion's time and the repository's id, `<at>.<id>`. */
export const deletedKey = (k: string): boolean =>
  /^\d{1,16}\.\d{1,16}$/.test(k);

/** One deleted repository as the list shows it. */
export interface DeletedRow {
  readonly id: number;
  readonly name: string;
  readonly deletedAt: number;
  /** Who deleted it, by login; null with no deleter (a retirement, or before it was kept). */
  readonly deletedBy: string | null;
  /** When it's purged, and can't be restored any more. */
  readonly until: number;
}

const keyOf = (c: DeletedCursor): string => `${c.at}.${c.id}`;
const cursorOf = (k: string): DeletedCursor => {
  const [at, id] = k.split(".");
  return { at: Number(at), id: Number(id) };
};

/** A page of `ownerId`'s deleted repositories after the key `after` (null: the newest). */
export async function deletedOf(
  s: Services,
  ownerId: number,
  after: string | null,
): Promise<{ items: DeletedRow[]; next: string | null }> {
  s.budget.spend("directory deleted repos");
  const page = await deletedRepos(
    await s.directory(),
    ownerId,
    after === null ? undefined : cursorOf(after),
    DELETED_PAGE,
  );
  return {
    items: page.items.map((r) => ({
      id: r.id,
      name: r.name,
      deletedAt: r.deletedAt,
      deletedBy: r.deletedByLogin,
      until: r.deletedAt + RESTORE_WINDOW_MS,
    })),
    next: page.next === undefined ? null : keyOf(page.next),
  };
}

/** The private forks that go for good with a deleted repository. */
export interface Going {
  readonly count: number;
  /** It has more forks than were looked through, so there may be more that go. */
  readonly more: boolean;
  /** The first few, `owner/name`. */
  readonly names: readonly string[];
}

/**
 * The private forks that go for good with the deleted repository `repoId`, for the question before it. Null
 * where there's no such repository, as when it's gone already: the delete itself answers that. Any other
 * refusal is thrown, since a question that left the forks out would read as if none went.
 */
export async function goingWith(
  s: Services,
  repoId: number,
): Promise<Going | null> {
  const e = await s.env();
  try {
    const { count, more, first } = await s.withSeal((on) => {
      s.budget.spend("repo forks going");
      return ForksClient.going(
        { RepoDomain: e.RepoDomain, token: on ?? undefined },
        repoId,
      );
    });
    if (first.length === 0) return { count, more, names: [] };
    s.budget.spend("directory forks going");
    const repos = await restorableReposByIds(await s.directory(), first);
    return {
      count,
      more,
      names: first.flatMap((id) => {
        const r = repos.get(id);
        return r === undefined ? [] : [`${r.owner}/${r.name}`];
      }),
    };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}

/** What the question says of them: "2 private forks go with it for good: ines/harbor and omar/harbor." */
export function goingWords({ count, more, names }: Going): string {
  if (count === 0) return "";
  const forks =
    count === 1 && !more
      ? "1 private fork goes"
      : `${more ? "At least " : ""}${String(count)} private fork${count === 1 ? "" : "s"} go`;
  const rest = count - names.length;
  const listed = [
    ...names,
    ...(rest > 0 && names.length > 0 ? [`${String(rest)} more`] : []),
  ];
  const which =
    listed.length === 0
      ? ""
      : `: ${new Intl.ListFormat("en-US").format(listed)}`;
  return `${forks} with it for good${which}.`;
}

/** What follows it: who's told, and the forks of those forks, which the repository doesn't know of. */
export function goingAlso({ count, more }: Going): string {
  return count === 1 && !more
    ? "Its owner is told. Any private forks of it go too."
    : "Their owners are told. Any private forks of those go too.";
}

/** Who gets access back with a repository, as the question before a restore says it: a line for each kind. */
export interface Returning {
  readonly lead: string;
  readonly names: string;
}

/** A deleted repository's visibility, from its own object; null where that won't say. */
async function visibilityOf(
  s: Services,
  repoId: number,
): Promise<Repo.Visibility | null> {
  try {
    const { RepoDomain } = await s.env();
    const { visibility } = await s.withSeal((on) => {
      s.budget.spend("repo deleted visibility");
      return ForksClient.going({ RepoDomain, token: on ?? undefined }, repoId);
    });
    return visibility;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return null;
    throw error;
  }
}

/** Names one role's line says before it counts the rest. */
const NAMED = 5;

/**
 * Who gets access back when `repoId` is restored: whoever its visibility lets in, then by role, highest first, then
 * whoever is still invited; empty where nobody but its owners does.
 * Null where the Tenant won't say, as when it's restored already: the page then says only that access comes back.
 */
export async function returningWith(
  s: Services,
  owner: { readonly id: number; readonly login: string },
  repoId: number,
): Promise<Returning[] | null> {
  let answer: Tenant.Reach.ReturningAnswer;
  try {
    answer = await s.withSeal(async (on) => {
      s.budget.spend("tenant returning");
      return Tenant.returning(
        { TenantDomain: (await s.env()).TenantDomain, token: on ?? undefined },
        { tenantId: owner.id },
        repoId,
      );
    });
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return null;
    throw error;
  }
  const { accounts, teams, base, all, invited, more } = answer;
  const visibility = await visibilityOf(s, repoId);
  if (accounts.length > 0) s.budget.spend("directory names by id");
  const named = await namedByIds(
    await s.directory(),
    accounts.map((a) => a.accountId),
  );
  // A retired agent reaches nothing again.
  const back = accounts.filter(
    (a) => named.agents.get(a.accountId)?.retiredAt === undefined,
  );
  const loginOf = (id: number): string | undefined =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login;
  const out: Returning[] = [];
  if (visibility === "public")
    out.push({ lead: "Everyone", names: "it's public, so anyone can read it" });
  else if (visibility === "internal")
    out.push({
      lead: "Every member",
      names: `it's internal, so everyone in ${owner.login} can read it`,
    });
  else if (visibility !== "private")
    out.push({
      lead: "Everyone",
      names: "if it was public, anyone can read it again",
    });
  for (const role of [
    "admin",
    "maintain",
    "write",
    "triage",
    "read",
  ] as const) {
    const held = back.filter((a) => a.role === role);
    const known = held.flatMap((a) => loginOf(a.accountId) ?? []);
    // Whoever the directory doesn't name yet is counted, never passed over.
    const unnamed = held.length - known.length;
    const names = [
      ...known,
      ...teams.flatMap((t) => (t.role === role ? `the ${t.name} team` : [])),
    ];
    if (names.length + unnamed === 0) continue;
    // One more than fits is named too, rather than counted alone.
    const shown = names.length === NAMED + 1 ? names : names.slice(0, NAMED);
    const rest = names.length - shown.length + unnamed;
    out.push({
      lead: ROLE_NAME[role],
      names: new Intl.ListFormat("en-US").format([
        ...shown,
        ...(rest === 0
          ? []
          : [
              shown.length > 0
                ? `${String(rest)} more`
                : rest === 1
                  ? "one account"
                  : `${String(rest)} accounts`,
            ]),
      ]),
    });
  }
  if (more)
    out.push({
      lead: "More",
      names: "its People page has everyone once it's restored",
    });
  if (base !== null)
    out.push({
      lead: ROLE_NAME[base],
      names: `every member of ${owner.login}`,
    });
  if (all > 0)
    out.push({
      lead: "Agents",
      names: `${all === 1 ? "the one" : `the ${more ? "many" : String(all)}`} with a role on all of ${owner.login}'s repositories`,
    });
  if (invited > 0)
    out.push({
      lead: "Invited",
      names:
        invited === 1
          ? "one person or agent, whose invitation can be accepted again"
          : `${String(invited)} people or agents, whose invitations can be accepted again`,
    });
  return out;
}

/**
 * Restores the deleted repository `repoId`, answering its name. The Repo object decides who may
 * (an admin of it) and answers 404 once it's purged, 409 while its delete is still settling, and 403
 * when the payer's plan has no room.
 */
export async function restoreRepository(
  s: Services,
  repoId: number,
): Promise<string> {
  const e = await s.env();
  const val = await s.withSeal((on) => {
    s.budget.spend("repo restore");
    return RepoClient.restore(
      { RepoDomain: e.RepoDomain, token: on ?? undefined },
      repoId,
    );
  });
  return val.name;
}

/**
 * Deletes the deleted repository `repoId` for good. The Repo object decides who may: its owner, or
 * an owner of its organization, as themselves (403 `sign-in-required` for an agent or a fine-grained token,
 * `forbidden` for an administrator who isn't an owner), 409 once it's been restored, 404 once it's gone.
 */
export async function purgeRepository(
  s: Services,
  repoId: number,
  /** The name confirmed: the Repo object refuses it (409) when `repoId` is named otherwise. */
  name: string,
): Promise<void> {
  const e = await s.env();
  await s.withSeal((on) => {
    s.budget.spend("repo purge");
    return RepoClient.purge(
      { RepoDomain: e.RepoDomain, token: on ?? undefined },
      repoId,
      name,
    );
  });
}

/** Why a delete for good was refused, in words. */
function purgeRefused(e: HttpError, owner: string): string {
  // The Repo object answers 404 both for one that's gone and for a caller it gives no reach.
  if (e.status === 404)
    return "githost couldn't find it to delete: it may be gone for good already. If it's still listed, nothing was deleted.";
  if (e.status === 409)
    return "It wasn't deleted: it was restored meanwhile, or this page was out of date. Look at the list again.";
  if (e.status === 403 && e.type === "sign-in-required")
    return "Only a person can delete a repository for good, not an agent.";
  if (e.status === 403)
    return `Only ${owner}'s owners can delete its repositories for good.`;
  return `That didn't work: ${e.message}.`;
}

/**
 * A Restore… post on `here` (a deleted list): where to send the browser. Restored, the list again,
 * its flash linking to the repository (`restored`, its `owner/name`); refused, the reason in words.
 */
export async function restorePost(
  s: Services,
  owner: string,
  here: string,
  form: FormData,
): Promise<string> {
  const id = Number(form.get("id") ?? "");
  const to = (q: Record<string, string>): string =>
    `${here}?${new URLSearchParams(q)}`;
  if (!Number.isSafeInteger(id) || id <= 0) return here;
  if (form.get("action") === "purge") {
    const field = (key: string): string => {
      const v = form.get(key);
      return typeof v === "string" ? v : "";
    };
    const name = field("name");
    const full = `${owner}/${name}`;
    // As a delete is: the name typed, for what nothing brings back.
    const typed = field("verify").trim();
    // Kept in the address, so the field shows what was typed beside what's wrong with it. It's a
    // repository's name, mistyped, and only this owner reaches the page.
    if (name === "" || typed !== full)
      return `${to({ confirm: "purge", id: String(id), typed: typed.slice(0, 200) })}#purge`;
    try {
      await purgeRepository(s, id, name);
      return to({ purged: full });
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      return to({ failed: purgeRefused(e, owner) });
    }
  }
  if (form.get("action") !== "restore") return here;
  try {
    const name = await restoreRepository(s, id);
    return to({ restored: `${owner}/${name}` });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    // Still settling is an expected state, not a failure: the page says it as attention. The
    // Directory lists a repository once it's marked, before its Repo has drained, so the list
    // can't tell a settling one apart.
    if (e.status === 409 && e.type !== "parent-deleted")
      return to({ settling: "1" });
    const why =
      e.status === 404
        ? "githost couldn't find it to restore: its 90 days may be over. If it's still listed, nothing changed."
        : e.type === "parent-deleted"
          ? "It's a private fork, and the repository it was forked from is deleted. It can be restored once that one is, and comes back by itself if they were deleted together."
          : `That didn't work: ${e.message}.`;
    return to({ failed: why });
  }
}
