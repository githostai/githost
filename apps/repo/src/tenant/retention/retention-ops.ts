// The Tenant's retention (`retention/prune`): the feed keeps 90 days, as does a
// home's copy of its agents' activity, the review index drops what closed more than 90 days ago,
// and rejected events go with the feed's window.
// Pruning goes in bounded steps, however much a day wrote: one step deletes at most PRUNE_PAGE rows
// of each table in one transaction, with no call. A full page queues the next step at once, and
// one that comes up short leaves the next look a day away while anything prunable remains. The review
// index is walked whole, open entries too, a page a step, and the next step goes on where it stopped.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as FeedSql from "../feed/feed-sql.ts";
import * as IngestSql from "../ingest/ingest-sql.ts";
import * as OutcomesOps from "../outcomes/outcomes-ops.ts";
import * as OutcomesSql from "../outcomes/outcomes-sql.ts";
import * as ReviewsSql from "../reviews/reviews-sql.ts";
import * as ViewsSql from "../views/views-sql.ts";
import * as WaitingOps from "../waiting/waiting-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as RetentionSql from "./retention-sql.ts";

/** What the feed and the review index keep. */
const KEEP_MS = 90 * 24 * 3600_000;
/** How often retention looks while anything is held. */
const PRUNE_EVERY_MS = 24 * 3600_000;
/** The most rows of each table one prune deletes. */
const PRUNE_PAGE = 1000;

/**
 * Queue a prune for `at`, unless one is due by then: the mark is retention_state's due time. `reviews`:
 * where its walk of the review index goes on.
 */
function arm(
  context: Tenant.Context,
  at: number,
  reviews?: ReviewsSql.PruneWalk | null,
): void {
  const due = RetentionSql.selectPruneDue(context.sql);
  if (due !== null && due <= at) return;
  RetentionSql.setPruneDue(context.sql, at);
  QueueSql.enqueue(
    context.sql,
    reviews === undefined
      ? { type: "retention/prune" }
      : { type: "retention/prune", reviews },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** Something prunable was written: a prune within a day, if none is queued. */
function written(context: Tenant.Context, now: number): void {
  if (RetentionSql.selectPruneDue(context.sql) === null)
    arm(context, now + PRUNE_EVERY_MS);
}

/**
 * `retention/prune`, one step: clear the mark, prune a page of each, and queue the next. `walk`: where
 * the review index's walk goes on (absent: it starts; null: it's done this round).
 */
function prune(
  context: Tenant.Context,
  now: number,
  walk?: ReviewsSql.PruneWalk | null,
): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    RetentionSql.setPruneDue(sql, null);
    const cutoff = now - KEEP_MS;
    const reviews =
      walk === null
        ? null
        : ReviewsSql.pruneClosed(sql, cutoff, walk, PRUNE_PAGE).after;
    const full = [
      FeedSql.pruneEvents(sql, cutoff, PRUNE_PAGE),
      IngestSql.pruneRejected(sql, cutoff, PRUNE_PAGE),
      ViewsSql.pruneActed(sql, cutoff, PRUNE_PAGE),
      WaitingOps.prune(context, now, PRUNE_PAGE),
      // Kept 9 days, not KEEP_MS: what a merge got done, for Home (githost#218).
      OutcomesOps.prune(context, now, PRUNE_PAGE),
    ].some((n) => n === PRUNE_PAGE);
    if (full || reviews !== null) arm(context, now, reviews);
    else if (
      FeedSql.anyEvents(sql) ||
      ReviewsSql.anyClosed(sql) ||
      IngestSql.anyRejected(sql) ||
      ViewsSql.anyActed(sql) ||
      OutcomesSql.any(sql)
    )
      arm(context, now + PRUNE_EVERY_MS);
  });
}

export { KEEP_MS, prune, written };
