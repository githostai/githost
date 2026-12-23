// The open pull requests that come from a deleted branch, here or in a fork (docs/api/pulls.md "When its
// branch is deleted"): they close as whoever deleted it, a page a step, as GitHub closes them. A branch that's
// back before its step came closes nothing (a step runs in about a second, so that's one that ran late): its
// push has moved them. Those open when githost began to do this stay open, since only a deletion wakes it.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type * as Issues from "../issues/issues.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { pusherOf, recorded } from "../repo/acting.ts";
import type * as Repo from "../repo/repo.ts";

/** Pull requests one step closes: as many rows each as one whose base was deleted (merge-base-gone.ts). */
const HEAD_GONE_PAGE = 5;

interface MergeHeadGoneMessage {
  readonly type: "merge/head-gone";
  /** The repository the branch was in: this one, or a fork. */
  readonly head: number;
  /** The branch, under refs/heads/. */
  readonly ref: string;
  /** Who deleted it (acts). */
  readonly act: Acts.Id;
}

/** Branch `ref` of repository `head` was deleted, by `act`: the open pull requests here that come from it close, in steps. */
function headDeleted(
  sql: Repo.Context["sql"],
  head: number,
  ref: string,
  act: Acts.Def,
): void {
  if (PullsSql.selectOpenPullsWithHead(sql, head, ref, 1).length === 0) return;
  QueueSql.enqueue<MergeHeadGoneMessage>(
    sql,
    { type: "merge/head-gone", head, ref, act: ActsSql.put(sql, act) },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** Whoever deleted it, as this repository counts them: in a fork, by no role here. */
function deleterOf(
  access: Repo.ContextAccess,
  m: MergeHeadGoneMessage,
): Issues.Acting | null {
  const act = ActsSql.select(access.context.sql, m.act);
  if (m.head === access.context.entity.repoId) return pusherOf(access, { act });
  const actor = Acts.actorOf(act);
  return actor === null
    ? null
    : recorded({
        actor,
        act: { ...act, role: null, roleFrom: null },
        role: null,
        relation: "contributor",
      });
}

/** Whether the branch is still gone: a fork says so of its own (1 call). A deleted fork's pull requests are its head-gone's. */
async function stillGone(
  context: Repo.Context,
  m: MergeHeadGoneMessage,
): Promise<boolean> {
  if (m.head === context.entity.repoId)
    return RefsSql.select(context.sql, "refs/heads/" + m.ref) === undefined;
  const answer = await context.ports.forks.readers(m.head, [], m.ref);
  return answer !== "gone" && answer.tip === null;
}

/** One step: the next HEAD_GONE_PAGE open pull requests from the branch close, and the rest wait for the next. */
async function headGone(
  access: Repo.ContextAccess,
  m: MergeHeadGoneMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  if (!(await stillGone(context, m))) return;
  context.storage.transactionSync(() => {
    const by = deleterOf(access, m);
    const numbers = PullsSql.selectOpenPullsWithHead(
      sql,
      m.head,
      m.ref,
      HEAD_GONE_PAGE + 1,
    );
    for (const n of numbers.slice(0, HEAD_GONE_PAGE)) {
      const { baseRef } = PullsOps.branchDeleted(access, by, n, now);
      // Auto-merge and the queue follow.
      MergeQueueOps.pullEdited(
        access,
        MergeQueuePath.domainPath,
        n,
        { state: "closed" },
        baseRef,
        now,
      );
    }
    if (numbers.length > HEAD_GONE_PAGE)
      QueueSql.enqueue(sql, m, { priority: Queue.PRIORITY_BACKGROUND });
  });
}

export type { MergeHeadGoneMessage as Message };
export { HEAD_GONE_PAGE, headDeleted, headGone };
