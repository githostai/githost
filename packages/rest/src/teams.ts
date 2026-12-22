// An organization's teams by id, for whatever names them: a pull request's reviewers, an environment's.
import type { DirectoryRepo } from "@githost/directory/read";
import type { Team } from "@githost/github-shapes/orgs";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";

/** The most team ids one read names: the Tenant's MAX_WHICH. Teams past it on a page go unnamed. */
const MAX_TEAMS_NAMED = 100;

/**
 * The org's teams among `ids`, named by its Tenant on the caller's own seal, so the caller sees the
 * teams the Tenant shows them (an org's teams read only inside it). None to ask, a repository a
 * person owns, an anonymous caller or the Tenant's refusal: none named, and no call for the first
 * three. At most 1 call.
 */
export async function teamsSeen(
  deps: Deps,
  d: DirectoryRepo,
  ids: readonly number[],
): Promise<ReadonlyMap<number, Team>> {
  const asked = [...new Set(ids)].slice(0, MAX_TEAMS_NAMED);
  if (
    asked.length === 0 ||
    d.ownerType !== "Organization" ||
    deps.viewer === undefined
  )
    return new Map();
  try {
    const { teams } = await TenantClient.teamsWhich(
      deps.tenant,
      { tenantId: d.ownerId },
      { ids: asked },
    );
    return new Map(
      teams.map((t) => [
        t.teamId,
        { id: t.teamId, slug: t.slug, name: t.name, members: null },
      ]),
    );
  } catch (e) {
    if (e instanceof HttpError && [401, 403, 404].includes(e.status))
      return new Map();
    throw e;
  }
}
