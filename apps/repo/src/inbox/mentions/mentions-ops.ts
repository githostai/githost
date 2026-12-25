// The Inbox's mentions aspect (program#379): when an agent heard each comment that mentioned it, and each
// assignment and review request to it, and each answer (githost#756, #1028), told to the repository it happened in, which keeps it (issues'
// mention_heard) for whoever wrote or assigned it to see. A mention's line keeps its comment's event (pend) until the agent's session
// acknowledges the delivery that carried the line, or the agent reads the
// subject itself, over the API or MCP (hear, githost#1065); then mentions/send tells the repository,
// one repository a turn, as the timeline aspect tells an agent's home it heard a note.
//
// Bounds: a line keeps the events that mentioned the agent or handed it something since its last
// acknowledgment; mentions/send makes one call a turn (POST /mentions/heard, at most
// MAX_MENTIONS_HEARD), and queues its successor while rows are left.
import { failureLine } from "@githost/lib/failure-line";
import { countItems } from "@githost/lib/row-meter-part";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Queue from "@githost/lib/queue";
import { MAX_MENTIONS_HEARD } from "../../issues/issues-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import { SUCCESSOR, armMark, takeMark } from "../inbox-marks.ts";
import type * as Inbox from "../inbox.ts";
import * as MentionsSql from "./mentions-sql.ts";

/** mentions/send: tell one repository what the agent heard. Must not be lost; 1 subrequest. */
interface SendMessage {
  readonly type: "mentions/send";
  /** The delay class that enqueued it (inbox-marks.ts). */
  readonly bit: number;
}

const sendMessage = (bit: number): SendMessage => ({
  type: "mentions/send",
  bit,
});

/** The class an acknowledgment arms under. */
const HEARD_BIT = 1;
/** What drops a repository's rows: it's gone (404, 410), or they won't fit (413, 422). */
const DROPPED: readonly number[] = [404, 410, 413, 422];
/** How long a repository that didn't answer waits before it's asked again. */
const RETRY_MS = 60_000;

const sendPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "untold",
  why:
    "Whether an agent heard a comment that mentioned it is kept only by this: lost, its author " +
    "reads it as never heard. A repository that doesn't answer is asked again after RETRY_MS; one " +
    "that's gone (404, 410), or refuses them (413, 422), has its rows dropped. Never thrown.",
  cost: 1,
  // One repository's MAX_MENTIONS_HEARD rows read and deleted (a row and its index each), the mark
  // taken, and the next queued while rows are left.
  rows: { read: 220, written: 220 },
};

/** A repository's comment event, from a delivery's event id (`r<repoId>.<seq>`, notify-record.ts). */
function eventOf(
  event: string,
): { readonly repoId: number; readonly seq: number } | undefined {
  const m = /^r(\d+)\.(\d+)$/.exec(event);
  if (m === null) return undefined;
  const repoId = Number(m[1]);
  const seq = Number(m[2]);
  return Number.isSafeInteger(repoId) && Number.isSafeInteger(seq)
    ? { repoId, seq }
    : undefined;
}

/**
 * A line delivered to slot `key`: when it mentions this agent, hands it something or answers it, its event waits
 * for the slot's next acknowledgment. Taking that back comes with the same reason, and the repository
 * keeps nothing for it. Call inside the delivery's transaction.
 */
function pend(context: Ctx.Context, key: string, d: Inbox.Delivery): void {
  if (
    (d.reason !== "mention" &&
      d.reason !== "assign" &&
      d.reason !== "review_requested" &&
      // A review of its pull request, or an answer to what it asked (githost#1028).
      d.reason !== "answered_you") ||
    !isAgentId(context.entity.accountId) ||
    context.entity.retiredAt !== null
  )
    return;
  const e = eventOf(d.event);
  if (e === undefined || e.repoId !== d.repo?.repoId) return;
  MentionsSql.pend(context.sql, key, e.repoId, e.seq);
}

/**
 * The agent's session took slot `key`'s delivery in at `at`: the mentions waiting on it up to event
 * `upTo`, the newest the delivery said, are heard and told to their repositories. Call inside the
 * acknowledgment's transaction.
 */
function hear(
  context: Ctx.Context,
  key: string,
  at: number,
  session: string | null,
  upTo: number,
): void {
  const taken = MentionsSql.takePending(context.sql, key, upTo);
  // Each mention heard is the acknowledgment's item: telling its repository is its own cost.
  countItems(taken.length);
  for (const m of taken)
    MentionsSql.insertOut(context.sql, m.repoId, {
      seq: m.seq,
      accountId: context.entity.accountId,
      at,
      session,
    });
  if (taken.length > 0)
    armMark(
      context.sql,
      MentionsSql.SEND_MARK,
      at,
      HEARD_BIT,
      sendMessage(HEARD_BIT),
    );
}

/** mentions/send: the oldest waiting repository's rows, one call; the rest wait for the successor. */
async function send(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: SendMessage,
): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const now = context.ports.now();
  const batch = storage.transactionSync(() =>
    takeMark(sql, MentionsSql.SEND_MARK, message.bit, now, message) === "run"
      ? MentionsSql.selectBatch(sql, MAX_MENTIONS_HEARD)
      : null,
  );
  if (batch === null) return;
  let next = now;
  let failing: true | undefined;
  const heard = batch.rows.flatMap((r) =>
    r.heard === undefined ? [] : [r.heard],
  );
  const done = (): void =>
    storage.transactionSync(() =>
      MentionsSql.deleteOut(
        sql,
        batch.rows.map((r) => r.seq),
      ),
    );
  try {
    if (heard.length > 0)
      await context.ports.repo.mentionsHeard(batch.repoId, heard);
    done();
  } catch (error) {
    if (error instanceof HttpError && DROPPED.includes(error.status)) {
      console.warn(
        failureLine("inbox mentions: a repository refused them", error),
      );
      done();
    } else {
      console.warn(
        failureLine("inbox mentions: a repository didn't answer", error),
      );
      next = now + RETRY_MS;
      failing = true;
    }
  }
  storage.transactionSync(() => {
    if (MentionsSql.anyOut(sql))
      armMark(
        sql,
        MentionsSql.SEND_MARK,
        next,
        SUCCESSOR,
        sendMessage(SUCCESSOR),
        failing,
      );
  });
}

export type { SendMessage };
export { hear, pend, send, sendPolicy };
