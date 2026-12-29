// An agent asks another by a message, a mention or an assignment, ends its turn, and is woken by nothing once the other
// has finished: only whoever set a goal hears that it stopped (githost#1198). So an agent keeps which agents wrote to it by
// name, and as it stops, each that still has a goal of its own to go on with is told, once (asker-told-ops.ts).
import { isAgentId } from "@githost/directory/read";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AskerSql from "./asker-sql.ts";
import type * as GoalActor from "./goal-actor.ts";

/** How long after its turn ends it's looked at: what the turn's end says it waits on comes a moment after. */
const SETTLES_MS = 15_000;

/**
 * Agents wrote to it by name, in what it was just handed, or one started it. Only agents: a person would have a phone
 * ring for it, and sees on its page that it stopped. In a transaction.
 */
function note(
  context: Account.Context,
  wrote: readonly Pick<Inbound.WakeWrote, "by" | "at" | "named">[],
): void {
  const { accountId } = context.entity;
  const newest = new Map<number, number>();
  for (const { by, at, named } of wrote)
    if (named === true && isAgentId(by) && by !== accountId)
      newest.set(by, Math.max(at, newest.get(by) ?? 0));
  if (newest.size === 0) return;
  AskerSql.note(
    context.sql,
    accountId,
    [...newest].map(([by, at]) => ({ by, at })),
  );
  // Handed to it between turns, with a look due: its turn on this may not be heard of yet.
  if (QueueSql.pending(context.sql, "goal/over"))
    mayBeOver(context, Date.now());
}

/** It may have stopped: look, once what its turn's end says is in. In a transaction. */
function mayBeOver(context: Account.Context, now: number): void {
  if (!AskerSql.some(context.sql, context.entity.accountId)) return;
  QueueSql.replace<GoalActor.GoalOver>(
    context.sql,
    { type: "goal/over" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now + SETTLES_MS },
  );
}

export { mayBeOver, note, SETTLES_MS };
