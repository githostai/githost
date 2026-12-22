// The gone aspect's ops: an issue deleted, brought back, or deleted for good, as its repository tells
// every Inbox it has written to (githost#551).
//
// A deleted issue leaves nothing here that anybody reads: its lines, what waits on them, the pushes on
// their way, its title in the search and in a mute's name. What was here is kept apart, and comes back
// with the issue; deleted for good, it goes. Only what another issue's words said on its lines isn't
// kept: those can change while it's away, and nothing could tell this copy.
//
// Two things can arrive out of order, since a retired agent's lines come by its own Inbox: what the
// repository says of the issue, and news of it from before. The newest word stands, by the repository's
// clock, and news no later than a delete is let go. Time, not a version, because a repository brought
// back to an earlier time numbers its events again.
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import type * as Queue from "@githost/lib/queue";
import { PRIORITY_IDLE } from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import { isObject } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import type * as Inbox from "../inbox.ts";
import * as InvolvedSql from "../involved/involved-sql.ts";
import * as MutesSql from "../mutes/mutes-sql.ts";
import * as PushSql from "../push/push-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import { parseText } from "../inbox-json.ts";
import * as Handed from "../slots/handed.ts";
import * as SlotsOps from "../slots/slots-ops.ts";
import * as WakeOps from "../wake/wake-ops.ts";
import * as GoneSql from "./gone-sql.ts";

/** What was heard of an issue is kept a week past the last day it could come back. */
const KEPT_MS = RESTORE_WINDOW_MS + 7 * 86_400_000;
/** Issues one prune lets go of at most. */
const PRUNE_PAGE = 50;
/** What one of these moves, in deliveries (inbox-routes.ts): a line's rows out, and as many kept. */
const MOVES = 6;

interface PruneMessage {
  readonly type: "gone/prune";
}

const prunePolicy: Queue.TypePolicy = {
  kind: "may-be-dropped",
  why:
    "What it lets go of can no longer come back, and nothing reads it. It can throw only on a bug; " +
    "dropped, the next issue deleted queues it again.",
  cost: 0,
  rows: { read: 2_000, written: 2_000 },
};

/** Takes the words of issues deleted for good out of the search index's older segments. */
interface MergeMessage {
  readonly type: "gone/merge";
  /** The first step takes in every segment as it stands; the ones after go on with those. */
  readonly start: boolean;
}

const mergePolicy: Queue.TypePolicy = {
  kind: "may-be-dropped",
  why:
    "No query reaches the words it drops. Dropped, they go with the next merge, or as FTS5 merges by " +
    "itself. Rows only, no calls.",
  cost: 0,
  rows: { read: 1_000, written: 1_000 },
};

const queueMerge = (context: Ctx.Context, start: boolean): void =>
  QueueSql.enqueue<MergeMessage>(
    context.sql,
    { type: "gone/merge", start },
    { priority: PRIORITY_IDLE },
  );

const queuePrune = (context: Ctx.Context, at: number): void =>
  QueueSql.ensure<PruneMessage>(
    context.sql,
    { type: "gone/prune" },
    { priority: PRIORITY_IDLE, scheduled: at },
  );

/** The issue a delivery is about; undefined for any other subject. */
const issueOf = (d: Inbox.Delivery): GoneSql.IssueRef | undefined =>
  d.repo !== null &&
  d.subject.type === "Issue" &&
  d.subject.number !== undefined
    ? { repoId: d.repo.repoId, number: d.subject.number }
    : undefined;

/** Whether a delivery is news of a deleted issue from before it was deleted (1 row read). */
function isLate(context: Ctx.Context, d: Inbox.Delivery): boolean {
  const issue = issueOf(d);
  if (issue === undefined) return false;
  const mark = GoneSql.selectMark(context.sql, issue);
  return mark !== undefined && mark.state !== "restored" && d.at <= mark.at;
}

/**
 * What the repository says of the issue now. The same word again, by way of a retired agent, is done
 * again: a line may have come by that way since. Call inside a transaction.
 */
function apply(
  context: Ctx.Context,
  d: Inbox.Delivery,
  stands: Inbox.Stands,
  t: number,
): void {
  const { sql } = context;
  const issue = issueOf(d);
  if (issue === undefined) return;
  const mark = GoneSql.selectMark(sql, issue);
  if (mark !== undefined && mark.at > d.at) return;
  // Never heard to be gone, it has nothing to come back.
  if (mark === undefined && stands === "restored") return;
  countItems(MOVES);
  if (stands === "restored") putBack(context, issue, t);
  else {
    setAside(context, issue, t);
    if (
      stands === "purged" &&
      GoneSql.takeKept(sql, issue).some((r) => r.source === "involved")
    )
      queueMerge(context, true);
  }
  GoneSql.writeMark(sql, issue, { state: stands, at: d.at });
  queuePrune(context, d.at + KEPT_MS);
}

/** An acknowledgment as it's kept: what its line had been seen to say, without other issues' words. */
function withoutQuotes(ack: GoneSql.Row): GoneSql.Row {
  const before = parseText(String(ack["before"]));
  if (!isObject(before) || typeof before["seen"] !== "string") return ack;
  const seen = parseText(before["seen"]);
  if (!isObject(seen)) return ack;
  const left = Object.entries(seen).filter(([k]) => !SlotsOps.isQuote(k));
  return {
    ...ack,
    before: JSON.stringify({
      ...before,
      seen: JSON.stringify(Object.fromEntries(left)),
    }),
  };
}

/** Everything here of the issue goes from where it's read, and is kept apart. */
function setAside(
  context: Ctx.Context,
  issue: GoneSql.IssueRef,
  t: number,
): void {
  const { sql } = context;
  const keys = GoneSql.keysOf(sql, issue);
  for (const key of keys) {
    SlotsOps.dropQuotes(context, key, t);
    PushSql.dropKey(sql, key);
    for (const mute of MutesSql.nameless(sql, key, "#" + String(issue.number)))
      GoneSql.keep(sql, issue, "mutes", mute.kind + "\t" + mute.key, mute);
  }
  for (const source of GoneSql.SOURCES)
    for (const row of GoneSql.takeRows(sql, source, keys))
      GoneSql.keep(
        sql,
        issue,
        source.table,
        GoneSql.idOf(source, row),
        source.table === "session_acks" ? withoutQuotes(row) : row,
      );
  const found = InvolvedSql.takeIssue(sql, issue.repoId, issue.number);
  if (found !== undefined)
    GoneSql.keep(sql, issue, "involved", String(issue.number), found);
  // A session that holds one of its lines has nothing left to acknowledge.
  if (Handed.drop(context, new Set(keys))) WakeOps.heardAgain(context, t);
}

/** What was kept goes back where it was. A line made since, under the same key, stands instead. */
function putBack(
  context: Ctx.Context,
  issue: GoneSql.IssueRef,
  t: number,
): void {
  const { sql, entity } = context;
  const kept = GoneSql.takeKept(sql, issue);
  const sources = GoneSql.SOURCES.map((source) => ({
    source,
    rows: kept.filter((k) => k.source === source.table).map((k) => k.row),
  }));
  const live = GoneSql.liveOf(
    sql,
    sources.flatMap(({ source, rows }) =>
      rows.map((row) => String(row[source.key])),
    ),
  );
  let oldest = Infinity;
  for (const { source, rows } of sources)
    for (const row of rows) {
      if (live.has(String(row[source.key]))) continue;
      GoneSql.putRow(sql, source.table, row);
      if (typeof row["updated_at"] === "number")
        oldest = Math.min(oldest, row["updated_at"]);
    }
  for (const { source, row } of kept)
    if (source === "involved") InvolvedSql.putIssue(sql, row);
    else if (source === "mutes")
      MutesSql.named(sql, row, "#" + String(issue.number));
  if (oldest === Infinity) return;
  // What was due is due, what was old goes when it would have, and what waited for the agent waits again.
  RetentionOps.arm(context, oldest);
  SlotsOps.settleAt(sql, t);
  if (entity.retiredAt === null)
    WakeOps.settled(
      context,
      t,
      context.state
        .getWebSockets()
        .some((s) => s.readyState === WebSocket.OPEN),
    );
}

/** gone/prune: a page of the issues that can't come back any more, then the next when it's due. */
function prune(
  access: Queue.ReceiveAccess<Ctx.Context>,
  _message: PruneMessage,
): Promise<void> {
  const { context } = access;
  const now = context.ports.now();
  context.storage.transactionSync(() => {
    GoneSql.prune(context.sql, now - KEPT_MS, PRUNE_PAGE);
    const oldest = GoneSql.oldest(context.sql);
    if (oldest !== undefined)
      queuePrune(context, Math.max(now, oldest + KEPT_MS + 1));
  });
  return Promise.resolve();
}

/** gone/merge: one step of it, then the next. */
function merge(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: MergeMessage,
): Promise<void> {
  const { context } = access;
  context.storage.transactionSync(() => {
    if (InvolvedSql.mergeWords(context.sql, message.start))
      queueMerge(context, false);
  });
  return Promise.resolve();
}

export type { MergeMessage, PruneMessage };
export { KEPT_MS, apply, isLate, merge, mergePolicy, prune, prunePolicy };
