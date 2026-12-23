// When the lfs aspect's clean-ups run (lfs-actor.ts): each queued for when its first row is due.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as LfsSql from "./lfs-sql.ts";
import { EXPECTED_MS } from "./lfs.ts";

/** Queue the clean-up for when the file longest expected has been waited for long enough. */
function ensureExpire(context: Repo.Context, now: number): void {
  const oldest = LfsSql.selectOldest(context.sql);
  if (oldest === undefined) return;
  QueueSql.ensure(
    context.sql,
    { type: "lfs/expire" },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Math.max(now, oldest + EXPECTED_MS),
    },
  );
}

/** Queue the next sweep for when the first key may be deleted. */
function ensureSweep(context: Repo.Context, now: number): void {
  const next = LfsSql.selectGone(context.sql, 1)[0];
  if (next === undefined) return;
  QueueSql.ensure(
    context.sql,
    { type: "lfs/sweep" },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Math.max(now, next.after),
    },
  );
}

export { ensureExpire, ensureSweep };
