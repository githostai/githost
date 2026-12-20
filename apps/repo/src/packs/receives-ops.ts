// Receives past their expiry (packs-actor.ts packs/receive-expire): a push queues nothing ahead for
// its own lapse. Each start, and the clean-up's scan, queues the expiry of a page of those already
// past it, found by its id, which begins with it (packs-sql.ts receiveId).
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as PacksActor from "./packs-actor.ts";
import * as PacksSql from "./packs-sql.ts";

/** The most expired receives one sweep queues: a start's cost stays fixed, whatever was left. */
const RECEIVES_SWEPT = 10;

/**
 * Queue packs/receive-expire for receives past their expiry, at most RECEIVES_SWEPT, in the caller's
 * transaction. Run at each receive's start and by the clean-up's scan, so a push queues nothing ahead
 * for its own lapse: an abandoned push is ended by the next one, or by the next scan. One queued
 * already is joined (same payload), and a receive committed first is gone.
 */
function sweepReceives(sql: SqlStorage, now: number): void {
  for (const id of PacksSql.selectExpiredReceives(sql, now, RECEIVES_SWEPT))
    QueueSql.enqueue<PacksActor.ReceiveExpireMessage>(
      sql,
      { type: "packs/receive-expire", id },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

export { RECEIVES_SWEPT, sweepReceives };
