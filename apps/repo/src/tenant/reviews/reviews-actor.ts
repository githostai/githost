// The reviews aspect's queued work: taking a removed issue's words out of the search index
// (reviews_words). FTS5's DELETE takes the row's text at once, and leaves its words and their
// positions in the index's older segments, where no query reaches them, until those segments merge
// (githost#551). Merging the index into one segment drops them, those of earlier edits too. It's
// done a few pages a step: `secure-delete`, FTS5's setting for the same, rewrites every page a changed
// entry's words are on with each comment on it, which for an old issue is the whole index.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Tenant from "../tenant.ts";
import * as ReviewsSql from "./reviews-sql.ts";

interface MergeMessage {
  readonly type: "reviews/merge";
  /** The first step takes in every segment as it stands; the ones after go on with those. */
  readonly start: boolean;
}

const reviewsPolicies: Queue.Policies<MergeMessage> = {
  "reviews/merge": {
    kind: "may-be-dropped",
    why: "Takes a removed issue's words out of the search index's old segments, which no query reads. Dropped, they go with the next removal's merge, or as FTS5 merges by itself. Rows only, no calls.",
    cost: 0,
    rows: { read: 1_000, written: 1_000 },
  },
};

const queueMerge = (sql: SqlStorage, start: boolean): void =>
  QueueSql.enqueue<MergeMessage>(
    sql,
    { type: "reviews/merge", start },
    { priority: Queue.PRIORITY_IDLE },
  );

/** An issue or a repository left the index, in the caller's transaction. One waiting serves them all. */
function removed(sql: SqlStorage): void {
  queueMerge(sql, true);
}

function receiveReviewsMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: MergeMessage,
): void {
  const { sql } = access.context;
  if (ReviewsSql.mergeWords(sql, message.start)) queueMerge(sql, false);
}

export type { MergeMessage as Message };
export {
  reviewsPolicies as policies,
  receiveReviewsMessage as receive,
  removed,
};
