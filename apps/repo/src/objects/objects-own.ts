// What a caller may point this repository at by id: its own objects. Its packs can hold commits that
// aren't (a fork lists its parent's; history a force push dropped, until reclaim), so a commit counts
// only when a ref, a kept tip, a pull request or a made object is at it or reaches it. One that's
// merely stored is answered exactly as one that isn't there, so nobody who can write here learns
// what another repository of the network has.
import type { CodeActions, MakeObject } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import { codeGrant } from "../code/code-ops.ts";
import { isOwn } from "../packs/readable-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_TIPS } from "./objects.ts";
import * as ObjectsSql from "./objects-sql.ts";

/** The default branch's tip, which reaches nearly every commit anyone names: none while it's unborn. */
function mainTip(context: Repo.Context): Repo.Oid[] {
  const main = RefsSql.select(
    context.sql,
    "refs/heads/" + context.entity.defaultBranch,
  );
  return main === undefined ? [] : [main.peeled ?? main.oid];
}

/** Every tip a commit is looked for from, the default branch's first: asked only when that doesn't reach it. */
function tipsOf(context: Repo.Context): Repo.Oid[] {
  const { sql } = context;
  countItems(MAX_TIPS);
  const tips = new Set(mainTip(context));
  for (const more of [
    (n: number) => RefsSql.selectTips(sql, n),
    (n: number) => ObjectsSql.selectCommits(sql, n),
    (n: number) => RefsSql.selectKeptOids(sql, n),
    (n: number) => PullsSql.selectHeads(sql, n),
  ])
    for (const oid of more(MAX_TIPS - tips.size)) tips.add(oid);
  return [...tips];
}

/**
 * `oid`'s kind, and whether moving a ref there from `old` only adds commits (null when it isn't
 * asked); undefined when it isn't this repository's, or is too far back to find in time. 422 when
 * `old` and it are too far apart to compare. One engine call, and one more for a commit the default
 * branch doesn't reach. It's walked for, never looked up in the last scan's set as a read by id is
 * (readableFor): that set goes on naming what a removal has let go of until the next scan, and a ref
 * here would keep it.
 */
async function reachOf(
  context: Repo.Context,
  forId: Repo.AccountId | null,
  oid: Repo.Oid,
  old?: Repo.Oid,
): Promise<
  | { readonly kind: MakeObject["kind"]; readonly forward: boolean | null }
  | undefined
> {
  const own = isOwn(context, oid);
  const reach = async (
    tips: readonly Repo.Oid[],
  ): Promise<CodeActions["reach"]["answer"]> => {
    const r = await context.ports.engine.code<CodeActions["reach"]["answer"]>(
      await codeGrant(context, forId),
      "reach",
      { oid, tips, ...(old === undefined ? {} : { old }) },
    );
    if (!r.ok)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: r.message,
      });
    return r.value;
  };
  let found = await reach(own ? [oid] : mainTip(context));
  if (!own && !found.known && found.kind === "commit")
    found = await reach(tipsOf(context));
  const { kind, known, forward } = found;
  return kind === null || !(own || known) ? undefined : { kind, forward };
}

export { isOwn, mainTip, reachOf, tipsOf };
