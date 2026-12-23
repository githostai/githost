// The walk when a base moves (docs/contributing/pull-requests.md#when-a-base-moves): which of its open pull requests
// can have a new answer, and so are computed again. Every other one keeps its stored check, with
// nothing written: MergeOps.checkNow reads it as made at the tip the walk reached.
//
// One wrong answer is known and left: a branch that edits a file and then undoes it goes on saying it
// rebases cleanly after the base changes that file, since a rebase replays each commit and its row holds what
// it changes in all. The rebase is then refused; the engine makes every merge against the real tip.
//
// Code owners are looked up when an answer is worked out, so one kept names the teams of that time. A team
// deleted and made again under its old name holds the merge until the pull request is pushed to; it
// never lets one through.
//
// The message only wakes it. Where it is lives in merge_walks, so pushes during a walk share the next
// one, and one walk of a base runs at a time.
import type { CodeActions } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import * as OverlapsSql from "../overlaps/overlaps-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { baseGone } from "./merge-base-gone.ts";
import * as MergeOps from "./merge-ops.ts";
import * as MergeSql from "./merge-sql.ts";
import type * as Merge from "./merge.ts";

/** Open pull requests one step looks at: one engine call (overlap.rs MOVED_HEADS). */
const WALK_PAGE = 100;
/** Changed files one walk compares; past it every pull request is checked again. */
const MAX_CHANGED = 5_000;

type Moved = CodeActions["base-moved"]["answer"];

/** A pull request that keeps its check if the base's move leaves it alone. */
interface Candidate {
  readonly number: number;
  readonly check: Merge.Check;
  /** Every path it changes, from its overlaps row. */
  readonly paths: readonly string[];
}

/**
 * Pull `number`, if its stored answer can outlive a move of its base that doesn't touch it: the check
 * stood until now, and its overlaps row holds everything it changes at the same head and base. Not one whose
 * rebase conflicts where its merge is clean: what it conflicts on needn't be among its files, so they
 * wouldn't show that it cleared. Nor one with a code owner nobody was found for, who may exist by now.
 */
function candidateOf(
  access: Repo.ContextAccess,
  baseRef: string,
  walk: Merge.Walk,
  number: number,
): Candidate | undefined {
  const { sql } = access.context;
  const check = MergeSql.selectCheck(sql, number);
  if (check?.base == null || !MergeOps.stoodAt(check, walk)) return undefined;
  const { merge, rebase } = check.methods;
  if (
    merge.state === "unavailable" ||
    (rebase.state === "conflict" && merge.state !== "conflict")
  )
    return undefined;
  const { owners } = check;
  if (
    owners !== null &&
    (owners.error !== null || owners.sets.some((s) => s.unresolved.length > 0))
  )
    return undefined;
  const row = OverlapsSql.selectByPull(sql, number);
  return row === undefined ||
    row.headOid !== check.head ||
    row.baseRef !== baseRef ||
    row.wide !== null ||
    row.paths.length === 0
    ? undefined
    : { number, check, paths: row.paths };
}

/** The folders above `path`, nearest last. */
function foldersOf(path: string): string[] {
  const out: string[] = [];
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1))
    out.push(path.slice(0, i));
  return out;
}

/** Whether any of a pull request's paths is a changed file, a folder above one, or inside one. */
function touches(
  changed: readonly string[],
): (paths: readonly string[]) => boolean {
  const files = new Set(changed);
  const folders = new Set(changed.flatMap(foldersOf));
  return (paths) =>
    paths.some(
      (p) =>
        files.has(p) ||
        folders.has(p) ||
        foldersOf(p).some((folder) => files.has(folder)),
    );
}

/** A file that changes every pull request's answer: who owns the code, and how files merge. */
function governs(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name === "CODEOWNERS" || name === ".gitattributes";
}

/** The pull requests of `asked` the move leaves alone; none when it was a rewrite, or too much to tell. */
function leftAlone(
  asked: readonly Candidate[],
  moved: Moved | null,
): ReadonlyMap<number, Merge.Check> {
  if (
    moved === null ||
    !moved.forward ||
    moved.truncated ||
    moved.paths.some(governs)
  )
    return new Map();
  const touched = touches(moved.paths);
  return new Map(
    asked
      // `bases` is null for one a rename could change, whose own files don't say it all.
      .filter((c, i) => moved.bases[i] === c.check.base && !touched(c.paths))
      .map((c) => [c.number, c.check]),
  );
}

/**
 * One step: the next WALK_PAGE open pull requests into `baseRef`, at most one engine call. One the move
 * can have changed loses its check and is computed again (merge/compute). So is one with auto-merge on or
 * in a merge queue, since what waits on it goes again when it's computed.
 */
async function walkStep(
  access: Repo.ContextAccess,
  baseRef: string,
  now: number,
  tries = 0,
): Promise<void> {
  const { context } = access;
  const { sql, ports } = context;
  const walk = MergeSql.selectWalk(sql, baseRef);
  if (walk === undefined) return;
  const current = MergeOps.baseTip(sql, baseRef);
  if (current === undefined) {
    return baseGone(access, baseRef, now, tries);
  }
  const tip = walk.tip ?? current;
  const began = walk.tipBegan ?? now;
  const numbers = MergeSql.selectOpenPage(
    sql,
    baseRef,
    walk.after,
    WALK_PAGE + 1,
  );
  const page = numbers.slice(0, WALK_PAGE);
  const waited = new Set(
    MergeQueueSql.selectBase(sql, baseRef).map((e) => e.number),
  );
  const asked =
    walk.covered === null
      ? []
      : page.flatMap((n) =>
          waited.has(n) ? [] : (candidateOf(access, baseRef, walk, n) ?? []),
        );
  let moved: Moved | null = null;
  if (walk.covered !== null && asked.length > 0) {
    const answer = await ports.engine.code<Moved>(
      await codeGrant(context, null),
      "base-moved",
      {
        from: walk.covered,
        to: tip,
        heads: asked.map((c) => c.check.head),
        paths: MAX_CHANGED,
      },
    );
    // Refused (an object that's gone): nothing is known, so everyone is checked.
    moved = answer.ok ? answer.value : null;
  }
  const kept = leftAlone(asked, moved);
  context.storage.transactionSync(() => {
    // Gone while the engine answered: the base moved with no pull request left open into it.
    if (MergeSql.selectWalk(sql, baseRef) === undefined) return;
    const latest = MergeOps.baseTip(sql, baseRef);
    for (const n of page) {
      const check = MergeSql.selectCheck(sql, n);
      // Made where the walk is going, or past it.
      if (check !== undefined && (check.tip === tip || check.tip === latest))
        continue;
      const was = kept.get(n);
      if (
        was !== undefined &&
        check?.head === was.head &&
        check.tip === was.tip &&
        check.at === was.at &&
        MergeSql.selectAutoMerge(sql, n) === null
      )
        continue;
      MergeSql.deleteCheck(sql, n);
      MergeOps.requestCompute(access, n, now);
    }
    const last = numbers.length > WALK_PAGE ? page.at(-1) : undefined;
    MergeSql.putWalk(
      sql,
      baseRef,
      last === undefined
        ? { covered: tip, began, tip: null, tipBegan: null, after: 0 }
        : { ...walk, tip, tipBegan: began, after: last },
    );
    if (last !== undefined || latest !== tip)
      QueueSql.ensure(
        sql,
        { type: "merge/base", baseRef },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

export { WALK_PAGE, walkStep };
