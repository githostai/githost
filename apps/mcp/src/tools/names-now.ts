// Names for repositories kept by id, in a token or a grant: whoever asks may have lost one since it was
// chosen, and its name may be a later one. So each is named only as they read it now.
import { MAX_READABLE, readable } from "@githost/repo/reads";
import type { ToolContext } from "./tool.ts";

/** What a tool that calls namesNow lists among its purposes. */
const NAMES_NOW_PURPOSE = "reads";

interface NamesNow {
  /** `owner/name` of each the caller reads, by id. */
  readonly names: ReadonlyMap<number, string>;
  /** Those whose owner didn't answer: not named, and maybe still the caller's to read. */
  readonly unread: ReadonlySet<number>;
}

/**
 * The repositories the caller reads now, of the first MAX_READABLE. One gone, that they can't open, or
 * past the first isn't named. 1 call; none for none.
 */
async function namesNow(
  ctx: ToolContext,
  repoIds: readonly number[],
): Promise<NamesNow> {
  const ids = [...new Set(repoIds)].slice(0, MAX_READABLE);
  if (ids.length === 0) return { names: new Map(), unread: new Set() };
  const { found, unread } = await ctx.call(
    "repo",
    (token) =>
      readable(
        { RepoService: ctx.bindings.RepoService, token },
        { names: [], ids },
      ),
    NAMES_NOW_PURPOSE,
  );
  return {
    names: new Map(
      found.map(({ repo }) => [repo.repoId, repo.ownerLogin + "/" + repo.name]),
    ),
    unread: new Set(unread.ids),
  };
}

export type { NamesNow };
export { NAMES_NOW_PURPOSE, namesNow };
