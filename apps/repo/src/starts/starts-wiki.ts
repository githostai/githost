// What a start is told of a repository's wiki, asked of the wiki itself (githost/program#477): whether it has
// pages, and what a clone of it takes, so an agent's first words can say what's beside its code before the clone
// that githostd makes after the session is running. Answered from the wiki's own rows, with no call to the engine:
// a start waits on this, and a cold engine takes seconds.
import { HttpError } from "@githost/lib/http-error";
import * as PacksSql from "../packs/packs-sql.ts";
import { canNow } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { headOf } from "../wiki/wiki-files.ts";
import * as WikiIndexSql from "../wiki/wiki-index-sql.ts";
import type * as Starts from "./starts.ts";

/**
 * GET /starts/wiki, in a wiki: its size for the agent that starts, as it may read it now with its owner and its
 * chain; null for one with no pages. Whether pages are left is its index's to say, once that has read the branch as
 * it stands: until then a wiki with a commit has pages.
 */
async function wikiFor(
  access: Repo.ContextAccess,
  agent: Repo.Actor,
  chain: readonly number[],
): Promise<Starts.WikiThere | null> {
  const { sql, entity } = access.context;
  if (entity.wikiOf === null)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "this repository isn't a wiki",
    });
  await canNow(access, agent, "contents:read", {}, chain);
  const { tip } = headOf(access.context);
  if (tip === undefined) return null;
  const indexed = WikiIndexSql.selectIndexed(sql);
  if (indexed?.tip === tip && !indexed.truncated && !WikiIndexSql.hasPages(sql))
    return null;
  return {
    bytes: PacksSql.select(sql).reduce((sum, p) => sum + p.bytes, 0),
  };
}

export { wikiFor };
