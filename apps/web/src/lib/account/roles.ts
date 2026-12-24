// The roles the start form offers (lib/roles.ts), read from their repository as the viewer: a
// repository they can't read answers as one that isn't there, so a form never says a private one
// exists, nor what its roles are.
//
// Bounds, in subrequests: rolesIn 2 (which the viewer reads, then the repository); firstWithRoles 1
// and one for each repository asked, at most ROLE_REPOS.

import { HttpError } from "@githost/lib/http-error";
import * as ReadsClient from "@githost/repo/reads";
import * as StartsClient from "@githost/repo/starts-client";
import { rolesUnread, type RolesHere } from "../roles";
import type { Services } from "../services/request";

/** How many of an agent's repositories the form looks for roles in, before it's given a goal. */
export const ROLE_REPOS = 2;

/** A repository the viewer reads, by its name now. */
export interface ReadableRepo {
  readonly id: number;
  readonly name: string;
}

/** The repositories among `names` the viewer reads, by their names now, in the order asked. */
async function readable(
  s: Services,
  names: readonly string[],
): Promise<ReadableRepo[]> {
  const asked = names.flatMap((n) => {
    const slash = n.indexOf("/");
    return slash < 0
      ? []
      : [{ owner: n.slice(0, slash), name: n.slice(slash + 1) }];
  });
  if (asked.length === 0) return [];
  const { found } = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, { names: asked });
  });
  return names.flatMap((n) => {
    const f = found.find((x) => x.asked.toLowerCase() === n.toLowerCase());
    return f === undefined
      ? []
      : [{ id: f.repo.repoId, name: `${f.repo.ownerLogin}/${f.repo.name}` }];
  });
}

/**
 * One repository's roles; null where the viewer may not read its code. A config that doesn't parse, or
 * a repository that doesn't answer, is `wrong`.
 */
export async function rolesOf(
  s: Services,
  repo: ReadableRepo,
): Promise<RolesHere | null> {
  try {
    const r = await s.withSeal(async (on) => {
      s.budget.spend("repo roles");
      return StartsClient.listRoles(
        { RepoDomain: (await s.env()).RepoDomain, token: on ?? undefined },
        repo.id,
      );
    });
    return {
      repo: repo.name,
      folder: r.folder,
      roles: r.roles.map(({ role, model, effort, wrong }) => ({
        role,
        model,
        effort,
        wrong,
      })),
      more: r.more,
      wrong: null,
    };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (e.status === 403 || e.status === 404) return null;
    if (e.status < 500 && e.status !== 422) throw e;
    return rolesUnread(
      repo.name,
      e.status === 422
        ? `${repo.name}'s roles can't be read: ${e.message.replace(/\.$/, "")}.`
        : `${repo.name}'s roles couldn't be read just now. Try again in a moment.`,
    );
  }
}

/** `repo` as the viewer reads it; undefined for one hidden from them, as for one that isn't there. */
export const readableRepo = async (
  s: Services,
  repo: string,
): Promise<ReadableRepo | undefined> => (await readable(s, [repo]))[0];

/** `repo`'s roles, or null when there's no such repository the viewer reads. */
export async function rolesIn(
  s: Services,
  repo: string,
): Promise<RolesHere | null> {
  const [found] = await readable(s, [repo]);
  return found === undefined ? null : rolesOf(s, found);
}

/**
 * The first of `repos` that has roles; null for none, so somebody who doesn't use them is shown
 * nothing about them, a repository that didn't answer included.
 */
export async function firstWithRoles(
  s: Services,
  repos: readonly string[],
): Promise<RolesHere | null> {
  const found = await readable(s, repos.slice(0, ROLE_REPOS));
  const all = await Promise.all(found.map((r) => rolesOf(s, r)));
  return all.find((r) => r !== null && r.roles.length > 0) ?? null;
}
