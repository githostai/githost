// A deleted branch's open pull requests (docs/api/pulls.md "When its base is deleted"), a page a step of
// the walk its deletion woke (merge-walk.ts). Where the branch was itself the head of a merged pull request, and
// still at what merged, they move to that one's base, as GitHub moves them, and keep their approvals and auto-merge
// where merging them there is the same change (merge-same-change.ts). Otherwise they close: moved, they
// would bring along commits the branch got since. A branch that comes back reopens
// nothing, and one back before its step came keeps whoever is still open into it.
import * as ActsSql from "../acts/acts-sql.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { pusherOf } from "../repo/acting.ts";
import type * as Repo from "../repo/repo.ts";
import * as SameChange from "./merge-same-change.ts";
import * as MergeSql from "./merge-sql.ts";

/** Pull requests one step moves or closes: about 120 rows read and 35 written for each (its timeline, versions, whom it tells). */
const GONE_PAGE = 5;
/** Merged and deleted branches followed, at most, to one that's still here. */
const MAX_FOLLOWED = 20;
/** The wait before a page the engine couldn't compare goes again, doubling. */
const AGAIN_MS = 5_000;

/** `branch`'s last move, if that deleted it. */
const deletionOf = (
  sql: SqlStorage,
  branch: string,
): RefsSql.LastMove | undefined =>
  RefsSql.selectLastMove(sql, "refs/heads/" + branch, ZERO_OID);

/** Where pull requests into the deleted `branch` go, following branches merged and deleted one after another. */
function onwardFrom(
  access: Repo.ContextAccess,
  branch: string,
): PullsOps.Onward | null {
  const { sql, entity } = access.context;
  let from = branch;
  let pull: number | undefined;
  for (let i = 0; i < MAX_FOLLOWED; i += 1) {
    const deletion = deletionOf(sql, from);
    if (deletion === undefined) return null;
    const merged = PullsSql.selectMergedFrom(
      sql,
      entity.repoId,
      from,
      deletion.old,
    );
    if (merged === undefined) return null;
    // The one that merged the deleted branch itself is the one the timeline names.
    pull ??= merged.number;
    const oid = RefsSql.select(sql, "refs/heads/" + merged.baseRef)?.oid;
    if (oid !== undefined)
      return {
        base: { ref: merged.baseRef, oid, repoId: entity.repoId },
        pull,
      };
    from = merged.baseRef;
  }
  return null;
}

/** Why auto-merge goes off as a pull request moves, whoever deleted the branch, as merging it often does by itself; null when it stays on. */
const autoOff = (same: PullsOps.SameChange): string | null =>
  same === "same"
    ? null
    : same === "different"
      ? "merging it into its new base changes something it didn't before"
      : "githost couldn't tell whether merging it into its new base changes only what it did before";

/**
 * One step: the next GONE_PAGE open pull requests into `baseRef`, which was deleted, as whoever deleted it, with
 * at most one engine call (merge-same-change.ts). While the engine can't be reached they wait, `tries` times so far.
 */
async function baseGone(
  access: Repo.ContextAccess,
  baseRef: string,
  now: number,
  tries: number,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const page = MergeSql.selectOpenPage(sql, baseRef, 0, GONE_PAGE);
  const asked = onwardFrom(access, baseRef);
  const compared =
    asked === null
      ? new Map<number, SameChange.Compared>()
      : await SameChange.compare(access, baseRef, asked.base.oid, page, tries);
  if (compared === "later") {
    QueueSql.enqueue(
      sql,
      { type: "merge/base", baseRef, tries: tries + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now + AGAIN_MS * 2 ** tries,
        failing: true,
      },
    );
    return;
  }
  context.storage.transactionSync(() => {
    // Back while the engine answered, or merged somewhere else by then: this step again, as things are now.
    const onward = onwardFrom(access, baseRef);
    const back =
      RefsSql.select(sql, "refs/heads/" + baseRef) !== undefined ||
      onward?.base.ref !== asked?.base.ref;
    const move = deletionOf(sql, baseRef);
    const by =
      move === undefined
        ? null
        : pusherOf(access, { act: ActsSql.select(sql, move.act) });
    const moves = SameChange.movesOf(access, baseRef);
    for (const n of back ? [] : page) {
      const was = compared.get(n);
      const ask = SameChange.askOf(access, baseRef, n, moves);
      // Closed, or given another base by hand.
      if (ask === undefined) continue;
      // Pushed to, approved or set to merge while the engine answered: its next step compares it as it is.
      if (onward !== null && !SameChange.covers(was, ask)) continue;
      const same = was?.same ?? "unknown";
      const to = PullsOps.baseDeleted(access, by, n, onward, same, now);
      // Auto-merge and the queue follow, and it leaves this base's list, so the next step starts past it.
      MergeQueueOps.pullEdited(
        access,
        MergeQueuePath.domainPath,
        n,
        to === null
          ? { state: "closed" }
          : {
              baseBy: by?.actor.accountId ?? null,
              autoOff: autoOff(same),
            },
        to ?? baseRef,
        now,
      );
    }
    if (MergeSql.selectOpenPage(sql, baseRef, 0, 1).length === 0) {
      MergeSql.deleteWalk(sql, baseRef);
      return;
    }
    QueueSql.ensure(
      sql,
      { type: "merge/base", baseRef },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  });
}

export { GONE_PAGE, baseGone };
