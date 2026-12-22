// RepoService's calls by a repository's name (git's, and the code reads), told apart from a name nothing has
// by nothing but what the caller may know, however long its RepoDomain takes to answer.
import {
  hiddenToStrangers,
  namedRepo,
  type NamedRepo,
} from "@githost/directory/read";
import { reads, type Reads } from "@githost/directory/d1";
import { QUIET_MS, unlessHidden } from "@githost/lib/answer-within";
import type { Acting } from "@githost/lib/claims";
import type { Env } from "../cloudflare.ts";
import type { RepoName } from "../packs/packs.ts";
import * as TenantClient from "../tenant/tenant-client.ts";

/** The repository, if `name` names a ready one (redirects followed): 1 subrequest. */
const resolve = (
  directory: Reads,
  name: RepoName,
): Promise<NamedRepo | undefined> =>
  namedRepo(directory, name.owner, name.name);

/**
 * RepoDomain's answer about `repo` (`ask`), or undefined, which is a missing repository's, as soon
 * as somebody else says the caller may not know of it: one that's quiet would otherwise be told from a name
 * nothing has by the wait. The facts say so to somebody signed out, and to a job at a repository that isn't
 * its own, for a name nothing has too; to anybody else its owner's Tenant, once it's been quiet. 1 subrequest
 * beside `ask`'s.
 */
async function unlessUnseen(
  env: Env,
  caller: Acting,
  repo: NamedRepo | undefined,
  ask: (repo: NamedRepo) => Promise<Response>,
): Promise<Response | undefined> {
  if (caller.kind === "for") return repo === undefined ? undefined : ask(repo);
  if (caller.kind === "anonymous" || caller.claims.kind === "job") {
    const hidden = () => hiddenToStrangers(reads(env.facts), repo);
    if (repo === undefined) {
      await hidden().catch(() => undefined);
      return undefined;
    }
    if (
      caller.kind === "on" &&
      caller.claims.kind === "job" &&
      caller.claims.repoId === repo.id
    )
      return await ask(repo);
    return await unlessHidden(ask(repo), 0, hidden, () => undefined);
  }
  if (repo === undefined) return undefined;
  const tenant = { TenantDomain: env.TenantDomain, token: caller.seal };
  return await unlessHidden(
    ask(repo),
    QUIET_MS,
    async () =>
      !(
        await TenantClient.standingWith(tenant, { tenantId: repo.ownerId }, [
          repo.shownAs,
        ])
      ).readable.includes(repo.shownAs),
    () => undefined,
  );
}

export { resolve, unlessUnseen };
