// What an agent hadn't heard when it was retired, handed to whoever stands in for it, so nobody's
// answer or message is lost with it. A slot says what's unheard itself: what differs between what
// the agent last saw and what is now. Each turn hands on one page, oldest first, reads it here, and
// leaves the next to go on after it, so no turn walks again past what an earlier one did.
//
// A line goes as the deliveries it was made of, each change at its own version, and settles at the
// heir by the heir's own role. A message goes by itself, by the way one to a retired agent does: its
// sender may message the heir, or it stays. What stays behind: what only concerned the agent
// (inbox-addressed.ts), what it had muted, and what its heir did themselves.
import { failureLine } from "@githost/lib/failure-line";
import { isOverMessage } from "@githost/lib/inbound";
import type * as Queue from "@githost/lib/queue";
import { PRIORITY_BACKGROUND } from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { parseText, reachOf, repoRefOf, stored } from "../inbox-json.ts";
import { actorOf, isIdList, isReason, subjectOf } from "../inbox-json.ts";
import type * as Ctx from "../inbox-context.ts";
import { addressed } from "../inbox-addressed.ts";
import type * as Inbox from "../inbox.ts";
import * as MutesSql from "../mutes/mutes-sql.ts";
import * as SlotsOps from "../slots/slots-ops.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as Stream from "../stream/stream.ts";
import * as ThreadsOps from "../threads/threads-ops.ts";
import { isFinal, isMessageId } from "./heir-rules.ts";
import * as UntoldOps from "./untold-ops.ts";

/** Subjects one turn reads at most. */
const HANDOFF_PAGE = 20;
const RETRY_MS = 5_000;
const RETRY_CAP_MS = 300_000;
const DAY_MS = 24 * 60 * 60_000;
/** How long what the heir's Inbox refuses is tried again, daily: a mend may be live by then. It's kept after, unheard. */
const REFUSED_FOR_MS = 7.5 * DAY_MS;

interface HandoffMessage {
  readonly type: "heir/handoff";
  /** Turns in a row that failed, for the backoff. */
  readonly failed: number;
  /** The last line handed on; absent at the first turn. */
  readonly after?: SlotsSql.UnheardAfter | undefined;
  /** A walk a day after something was refused: what's been refused for long enough is passed over. */
  readonly again?: true | undefined;
  /** Something was refused on this walk, so another follows it in a day. */
  readonly refused?: true | undefined;
  /** A page was refused, so the rest go one at a time: one the heir's Inbox can't read doesn't keep the others. */
  readonly singly?: true | undefined;
}

const handoffPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "untold",
  why:
    "Whoever wrote to the agent believes it was heard, and nothing else would ever pass it on. Queued " +
    "because it's a page at a time. A failed call is tried again with a backoff, and never thrown; the " +
    "heir ignores what it already has. What the heir's Inbox refuses stays unheard, and is tried again daily for a week; a person whose words they are is told after a day.",
  // Who stands in, who sent a message, and the heir's Inbox.
  cost: 3,
  // A page of HANDOFF_PAGE lines, each its slot and thread read and marked heard (about 15 read and
  // 7 written: measured with one, 33 and 10), and the next turn queued.
  rows: { read: 330, written: 150 },
};

/** Hand on what's unheard, soon. Call inside the transaction that retires the agent. */
function arm(
  context: Ctx.Context,
  walk: Omit<HandoffMessage, "type" | "failed"> = {},
  failed = 0,
): void {
  QueueSql.enqueue<HandoffMessage>(
    context.sql,
    { type: "heir/handoff", failed, ...walk },
    {
      priority: PRIORITY_BACKGROUND,
      scheduled:
        context.ports.now() +
        (failed === 0
          ? 0
          : Math.min(RETRY_MS * 2 ** (failed - 1), RETRY_CAP_MS)),
      failing: failed > 0 ? true : undefined,
    },
  );
}

/** Hand on what's still unheard in a day: one such walk waits at most, whatever was refused meanwhile. In a transaction. */
function armAgain(context: Ctx.Context): void {
  QueueSql.ensure<HandoffMessage>(
    context.sql,
    { type: "heir/handoff", failed: 0, again: true },
    {
      priority: PRIORITY_BACKGROUND,
      scheduled: context.ports.now() + DAY_MS,
    },
  );
}

/**
 * Keep what was sent to this agent once it was retired, and its heir's Inbox refused (HeirOps.forward): unheard here, as
 * what it hadn't heard by then is, so an edit or a deletion still reaches the words. What only changes a line already
 * told has nothing to keep.
 */
function keep(context: Ctx.Context, refused: readonly Inbox.Delivery[]): void {
  const lines = refused.filter(
    (d) => d.rewrite !== true && d.quiet !== true && d.stands === undefined,
  );
  if (lines.length === 0) return;
  const t = context.ports.now();
  context.storage.transactionSync(() => {
    for (const d of lines) ThreadsOps.deliverIn(context, d, t, { kept: true });
    armAgain(context);
  });
}

const idsOf = (v: unknown): readonly number[] | undefined =>
  isIdList(v) ? v : undefined;

/** The deliveries a slot's unheard changes make: one for each reason and version among them. */
function deliveriesOf(
  context: Ctx.Context,
  row: SlotsSql.UnheardRow,
  heirId: number,
  t: number,
): readonly Inbox.Delivery[] {
  const { accountId } = context.entity;
  const subject = subjectOf(parseText(row.subject));
  const by = stored(row.by, idsOf) ?? [];
  if (
    subject === undefined ||
    // githost's word that the person closed the retired agent's own question: whoever stands in never asked it.
    subject.closed === true ||
    // Nor asked the agent this says has stopped.
    isOverMessage(subject.id) ||
    // The heir's own doing, all of it: they know.
    (by.length > 0 && by.every((id) => id === heirId)) ||
    MutesSql.isMuted(context.sql, row.key, row.repoId, t)
  )
    return [];
  const actor = stored(row.actor, actorOf) ?? null;
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  const parts = new Map<
    string,
    {
      readonly reason: Inbox.Reason;
      readonly v: number;
      readonly now: Record<string, string>;
      readonly was: Record<string, string>;
    }
  >();
  for (const k of SlotsOps.differing(seen, now)) {
    const held = now[k];
    if (held === undefined) continue;
    const [value, v, reason] = held;
    if (!isReason(reason)) continue;
    // A run that failed once an agent was retired goes on, as HeirOps.forward sends it: nobody else would say so.
    const since = reason === "ci_activity" && row.retiredMentionId !== null;
    if (!addressed(reason) && !since) continue;
    const id = String(v) + "|" + reason;
    const part = parts.get(id) ?? { reason, v, now: {}, was: {} };
    part.now[k] = value;
    part.was[k] = seen[k]?.[0] ?? "";
    parts.set(id, part);
  }
  return [...parts].map(([id, part]) => ({
    event: "handoff:" + String(accountId) + "|" + row.key + "|" + id,
    repo: stored(row.repo, repoRefOf) ?? null,
    subject,
    reason: part.reason,
    involved: null,
    // The heir was the last of several: the line doesn't say it was their own.
    actor: actor?.accountId === heirId ? null : actor,
    retiredMentionId: row.retiredMentionId ?? accountId,
    // And says when it was written, which may be days ago (githost#741).
    retiredMentionAt: row.retiredMentionAt ?? row.at,
    watch: null,
    state: { v: part.v, now: part.now, was: part.was },
    look: false,
    admin: false,
    reach: reachOf(row.reach) ?? null,
    // Arriving now: a reader asking only what's new since its last look still finds it.
    at: t,
  }));
}

/** A message, sent on as its sender's, under the id it has. Nothing when its sender is gone. */
async function passMessage(
  context: Ctx.Context,
  d: Inbox.Delivery,
  heirId: number,
): Promise<void> {
  const text = d.state?.now.message;
  const id = d.subject.id;
  if (d.actor === null || text === undefined || id === undefined) return;
  const sender = await context.ports.heir.sender(
    context.directory,
    d.actor.accountId,
  );
  if (sender === null) return;
  await context.ports.heir.message(heirId, {
    sender,
    message: { text, repoId: null },
    meantFor: d.retiredMentionId ?? context.entity.accountId,
    id,
    ...(d.retiredMentionAt === undefined
      ? {}
      : { written: d.retiredMentionAt }),
  });
}

/** heir/handoff: one page, as many lines as one call carries or one message, then the next. */
async function handoff(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: HandoffMessage,
): Promise<void> {
  const context = access.context;
  const { sql, storage, entity } = context;
  if (entity.retiredAt === null) return;
  const t = context.ports.now();
  const rows = SlotsSql.unheard(sql, message.after, HANDOFF_PAGE);
  const { again, singly } = message;
  if (rows.length === 0) {
    if (message.refused === true)
      storage.transactionSync(() => {
        armAgain(context);
      });
    return;
  }
  let done: string[] = [];
  let { after, refused } = message;
  let one = singly;
  let stuck: UntoldOps.Stuck | undefined;
  try {
    const heir = await context.ports.heir.of(
      context.directory,
      entity.accountId,
    );
    // No one does: as with what's sent to it later, no one hears it.
    if (heir === null) return;
    const lines: Inbox.Delivery[] = [];
    let letter: Inbox.Delivery | undefined;
    for (const row of rows) {
      // Since when nobody has had it.
      const waited = t - Math.max(row.at, entity.retiredAt);
      if (again === true && waited > REFUSED_FOR_MS) {
        if (lines.length > 0) break;
        // Said once, by the first of the daily walks to pass it: nothing tries it again, so somebody should look.
        if (waited <= REFUSED_FOR_MS + DAY_MS)
          console.error(
            `inbox: what a retired agent hadn't heard was refused for a week, and isn't tried again ${String(entity.accountId)} ${row.key}`,
          );
        after = { at: row.at, key: row.key };
        continue;
      }
      const made = deliveriesOf(context, row, heir.id, t);
      const first = made[0];
      // What githost says itself goes as a line, as it does once the agent is retired (HeirOps.forward).
      if (first?.reason === "message" && isMessageId(first.subject.id)) {
        // In its turn, after the lines before it.
        if (lines.length > 0) break;
        letter = first;
        done.push(row.key);
        after = { at: row.at, key: row.key };
        break;
      }
      if (lines.length + made.length > Stream.MAX_EVENTS) break;
      lines.push(...made);
      done.push(row.key);
      after = { at: row.at, key: row.key };
      if (singly === true && lines.length > 0) break;
    }
    try {
      if (letter !== undefined) await passMessage(context, letter, heir.id);
      else if (lines.length > 0)
        await context.ports.heir.deliver(heir.id, { deliveries: lines });
    } catch (error) {
      if (!isFinal(error)) throw error;
      // Not marked read: it stays the retired agent's to hand on, and the walk goes past it (githost#1174).
      console.warn(
        failureLine(
          `inbox: what a retired agent hadn't heard was refused, and is kept ${String(entity.accountId)} ${done.join(" ")}`,
          error,
        ),
      );
      if (singly !== true && done.length > 1) {
        // Again from where it began, each by itself.
        after = message.after;
        one = true;
        done = [];
      } else {
        refused = true;
        // A day on, whoever wrote it may still do something about it.
        const line = letter ?? lines[0];
        const key = done.at(-1);
        if (
          line !== undefined &&
          key !== undefined &&
          t - Math.max(line.retiredMentionAt ?? 0, entity.retiredAt) >= DAY_MS
        )
          stuck = { key, line };
        // The last is the one refused: those before it had nothing to hand on.
        done = done.slice(0, -1);
      }
    }
  } catch (error) {
    console.warn(
      failureLine(
        `inbox: handing on failed ${String(entity.accountId)}`,
        error,
      ),
    );
    arm(
      context,
      { after: message.after, again, refused: message.refused, singly },
      message.failed + 1,
    );
    return;
  }
  storage.transactionSync(() => {
    ThreadsOps.readKeys(context, done, t);
    if (stuck !== undefined) UntoldOps.untold(context, stuck);
    arm(context, { after, again, refused, singly: one });
  });
}

export type { HandoffMessage as Message };
export { arm, handoff, keep, handoffPolicy as policy };
