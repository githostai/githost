// The asked-for aspect's ops (githost#1126): the owner's agents found by the words of what each was asked for, and the
// index kept as their goals, their chains and their issues' titles change.
//
// A goal's words are for whoever answers for the agent (listing-ops.ts listedOf's `held`), and an issue's title for
// whoever reads its repository as well. So each match is judged for this reader before anything is counted, cut or
// put in order, and before it's decided that no goal has every word: what they're answered is what they'd be
// answered if the goals they may not read weren't there. FTS5's own rank counts words over the whole index, theirs or
// not, so it isn't used.
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ListingOps from "../listing/listing-ops.ts";
import * as Listing from "../listing/listing.ts";
import * as StatusOps from "../status/status-ops.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import type * as AskedFor from "./asked-for.ts";
import { chainWord, matchOf, wordsOf } from "./asked-for-query.ts";
import * as AskedForSql from "./asked-for-sql.ts";

/** The most matches one search puts in order and judges, the newest agents'. A member's are among their own alone. */
const JUDGED = 500;
/** The longest `q` read. */
const MAX_QUERY = 256;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** GET /agents/asked-for's question. */
function queryOf(params: URLSearchParams): AskedFor.Query {
  const q = params.get("q") ?? "";
  if (q.trim() === "" || q.length > MAX_QUERY)
    throw invalid("q: 1 to " + String(MAX_QUERY) + " characters");
  const limit = Number(params.get("limit") ?? "30");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > Listing.MAX_PAGE)
    throw invalid("limit: 1 to " + String(Listing.MAX_PAGE));
  return { q, limit };
}

/** Whether the reader may read the repository `id`, each asked of the rows once. */
function readsRepo(access: Tenant.ContextAccess): (id: number) => boolean {
  const reader = TenantAuth.readerOf(access);
  const known = new Map<number, boolean>();
  return (id) => {
    const held = known.get(id);
    if (held !== undefined) return held;
    const reads =
      reader.kind === "account" &&
      DirectoryOps.standing(access.context, reader, [id]).get(id)?.reads ===
        true;
    known.set(id, reads);
    return reads;
  };
}

/**
 * The first `most` agents whose goal has the words, of those whose goal the reader may read: every word, or (`any`) those
 * with the most of them first, and then whoever was asked last. All that match are put in order before they're judged, so
 * the best isn't cut off, and each one's place rests on its own goal alone.
 */
function readable(
  access: Tenant.ContextAccess,
  words: readonly string[],
  any: boolean,
  above: number | undefined,
  most: number,
  repo: (id: number) => boolean,
): number[] {
  const { sql } = access.context;
  const matched = AskedForSql.matching(sql, matchOf(words, any, above), JUDGED);
  const has = new Map(matched.map((m) => [m.accountId, 0]));
  if (any && matched.length > 0)
    for (const word of words)
      for (const id of AskedForSql.matchingOf(
        sql,
        matchOf([word], false, above),
        [...has.keys()],
      ))
        has.set(id, (has.get(id) ?? 0) + 1);
  const found: number[] = [];
  const inOrder = matched.toSorted((a, b) => {
    const more = (has.get(b.accountId) ?? 0) - (has.get(a.accountId) ?? 0);
    if (more !== 0) return more;
    return a.at === b.at ? b.accountId - a.accountId : b.at - a.at;
  });
  for (const m of inOrder) {
    if (
      !ListingOps.readsStatus(access, m.accountId) ||
      (m.repoId !== null && !repo(m.repoId))
    )
      continue;
    found.push(m.accountId);
    if (found.length === most) break;
  }
  return found;
}

/**
 * GET /agents/asked-for: the owner's agents whose goal has the words typed, or some of them where none has all. For
 * whoever reads the Tenant's people, each agent as every list has it; a reader whose token doesn't read an agent's
 * words finds none.
 */
async function find(
  access: Tenant.ContextAccess,
  { q, limit }: AskedFor.Query,
): Promise<AskedFor.Found> {
  TenantAuth.requireInside(access);
  const words = wordsOf(q);
  if (words.length === 0 || StatusOps.lacksForWords(access).length > 0)
    return { agents: [], more: false };
  const p = TenantAuth.principalOf(access);
  const above = TenantAuth.isOwner(access, p) ? undefined : p.id;
  const repo = readsRepo(access);
  const all = readable(access, words, false, above, limit + 1, repo);
  const some =
    all.length > 0 || words.length === 1
      ? []
      : readable(access, words, true, above, limit + 1, repo);
  const found = all.length > 0 ? all : some;
  if (found.length === 0) return { agents: [], more: false };
  // In the order asked for.
  const { agents } = await ListingOps.rows(
    access,
    found.slice(0, limit),
    false,
    false,
  );
  return {
    agents,
    more: found.length > limit,
    ...(some.length > 0 ? { some: true } : {}),
  };
}

/** The issue a goal is, where it's an issue's name and nothing else, as a page shows its title for it. */
function namedIn(goal: string): AskedFor.Named | undefined {
  const [, owner, name, number] =
    /^([\w.-]+)\/([\w.-]+)#(\d{1,15})$/.exec(goal.trim()) ?? [];
  return owner === undefined || name === undefined || number === undefined
    ? undefined
    : { owner: owner.toLowerCase(), name, number: Number(number) };
}

/**
 * What an agent was asked for changed, or who is above it, or its row went: its entry follows, written only where it
 * says something else. In the transaction of the change.
 */
function follow(context: Tenant.Context, accountId: number): void {
  const { sql, entity } = context;
  const goal = AskedForSql.selectGoal(sql, accountId);
  const held = AskedForSql.selectEntry(sql, accountId);
  const was = AskedForSql.selectOnIssue(sql, accountId);
  const named = goal === undefined ? undefined : namedIn(goal);
  const on =
    goal === undefined || named === undefined
      ? undefined
      : was?.named === goal
        ? was
        : AskedForSql.selectNamed(sql, entity.tenantId, goal, named);
  if (goal === undefined || (named !== undefined && on === undefined)) {
    if (held !== undefined || was !== undefined)
      AskedForSql.remove(sql, accountId);
    return;
  }
  const entry = {
    asked: on?.title ?? goal,
    chain: [accountId, ...(DirectorySql.selectChain(sql, accountId) ?? [])]
      .map(chainWord)
      .join(" "),
  };
  if (
    held?.asked !== entry.asked ||
    held.chain !== entry.chain ||
    was?.named !== on?.named
  )
    AskedForSql.put(sql, accountId, entry, on);
}

/** Its row went, as it retired or was deleted: nobody finds it by its goal any more. */
const gone = ({ sql }: Tenant.Context, accountId: number): void => {
  AskedForSql.remove(sql, accountId);
};

export { find, follow, gone, queryOf };
