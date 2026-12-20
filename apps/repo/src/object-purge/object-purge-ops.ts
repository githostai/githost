// The object-purge aspect (githost/githost#495): a purged repository's R2 objects outside its packs
// deleted, a page a step, for repo/delete's purge (repo-actor.ts). The packs' purge (packs-actor.ts)
// reaches only the packs' own prefix; these are the other aspects' layouts in the same bucket.
//
// Its progress is its own aspect's row, not a column on the repo aspect's deletion job, so it waits
// on no other aspect's migration number.
import { storageKey } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import * as ObjectPurgeSql from "./object-purge-sql.ts";

/**
 * The repository's R2 prefixes outside its packs: images.ts imageKey, releases.ts assetKey, and
 * every key the ci aspect writes (logs and their parts, the logs' ZIP, artifacts, summaries,
 * caches), all under ci/r<id>/.
 */
const PREFIXES = (repoId: number): readonly string[] => [
  "images/" + String(repoId) + "/",
  "releases/" + String(repoId) + "/",
  "ci/" + storageKey(repoId) + "/",
];

/** The most keys a step lists and deletes: R2's most for either. */
const PAGE = 1000;

/**
 * One step of emptying PREFIXES, in order: a page of the first not yet empty listed (1) and
 * deleted (1), or that prefix found empty and counted done (1). True, with no call, once every
 * prefix is.
 */
async function purgeStep(context: Repo.Context): Promise<boolean> {
  const done = ObjectPurgeSql.selectDone(context.sql);
  const prefix = PREFIXES(context.entity.repoId)[done];
  if (prefix === undefined) return true;
  const page = await context.env.packs.list({ prefix, limit: PAGE });
  if (page.objects.length > 0)
    await context.env.packs.delete(page.objects.map((o) => o.key));
  else ObjectPurgeSql.setDone(context.sql, done + 1);
  return false;
}

export { purgeStep };
