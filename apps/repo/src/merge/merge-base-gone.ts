// A deleted branch's open pull requests (docs/api/pulls.md "When its base is deleted"), a page a step of
// the walk its deletion woke (merge-walk.ts). Where the branch was itself the head of a merged pull request, and
// still at what merged, they move to that one's base, as GitHub moves them. Otherwise they close: moved, they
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
import * as MergeSql from "./merge-sql.ts";

/** Pull requests one step moves or closes: about 120 rows read and 35 written for each (its timeline, versions, whom it tells). */
const GONE_PAGE = 5;
/** Merged and deleted branches followed, at most, to one that's still here. */
const MAX_FOLLOWED = 20;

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

/** One step: the next GONE_PAGE open pull requests into `baseRef`, which was deleted, as whoever deleted it. */
function baseGone(
  access: Repo.ContextAccess,
  baseRef: string,
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  context.storage.transactionSync(() => {
    const move = deletionOf(sql, baseRef);
    const by =
      move === undefined
        ? null
        : pusherOf(access, { act: ActsSql.select(sql, move.act) });
    const onward = onwardFrom(access, baseRef);
    const numbers = MergeSql.selectOpenPage(sql, baseRef, 0, GONE_PAGE + 1);
    for (const n of numbers.slice(0, GONE_PAGE)) {
      const to = PullsOps.baseDeleted(access, by, n, onward, now);
      // Auto-merge and the queue follow, and it leaves this base's list, so the next step starts past it.
      MergeQueueOps.pullEdited(
        access,
        MergeQueuePath.domainPath,
        n,
        to === null
          ? { state: "closed" }
          : { baseBy: by?.actor.accountId ?? null },
        to ?? baseRef,
        now,
      );
    }
    if (numbers.length <= GONE_PAGE) {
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
