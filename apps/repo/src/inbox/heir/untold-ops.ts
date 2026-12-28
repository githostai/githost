// A person wrote to an agent that's retired, was told it arrived, and whoever stands in for the agent wasn't given it:
// their Inbox refused it. Once that's lasted a day (handoff-ops.ts) the person is told, while it may still matter (githost#1174).
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../inbox-context.ts";
import type * as Inbox from "../inbox.ts";
import * as SlotsOps from "../slots/slots-ops.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import { isFinal } from "./heir-rules.ts";

const RETRY_MS = 60_000;
const RETRY_CAP_MS = 60 * 60_000;

interface UntoldMessage {
  readonly type: "heir/untold";
  /** Who wrote it. */
  readonly to: number;
  /** The line it was, as it's handed on: the same one again tells them nothing new. */
  readonly event: string;
  readonly url: string;
  /** Where the line is kept: handed on since, there's nothing to tell. */
  readonly key: string;
  readonly failed: number;
}

/** A line that's still refused, and where it's kept. */
interface Stuck {
  readonly key: string;
  readonly line: Inbox.Delivery;
}

const untoldPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "untold",
  why: "It's how a person learns that what they wrote reached nobody. A failed call is tried again with a backoff, and never thrown.",
  // The agent's name, who stands in, and the person's Inbox.
  cost: 3,
  rows: { read: 10, written: 10 },
};

function enqueue(context: Ctx.Context, message: UntoldMessage): void {
  const { failed } = message;
  QueueSql.enqueue<UntoldMessage>(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled:
      context.ports.now() +
      (failed === 0 ? 0 : Math.min(RETRY_MS * 2 ** (failed - 1), RETRY_CAP_MS)),
    failing: failed > 0 ? true : undefined,
  });
}

/** Tell the person who wrote it, where one did, that it has reached nobody. In a transaction. */
function untold(context: Ctx.Context, { key, line: d }: Stuck): void {
  if (d.actor?.kind !== "User") return;
  enqueue(context, {
    type: "heir/untold",
    to: d.actor.accountId,
    event: d.event,
    url: d.subject.url,
    key,
    failed: 0,
  });
}

/** A message's id made of the line it's about, so however often they're told, they're told once. */
async function idOf(event: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode("untold|" + event),
  );
  return [...new Uint8Array(digest, 0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** heir/untold: into the writer's own Inbox, from the agent they wrote to (3). */
async function tellWriter(
  { context }: Queue.ReceiveAccess<Ctx.Context>,
  message: UntoldMessage,
): Promise<void> {
  const { accountId } = context.entity;
  const { to, event, url, key } = message;
  // Told late, after a call that failed or a release that didn't know how: it may have been handed on meanwhile.
  const row = SlotsSql.select(context.sql, key);
  if (
    row === undefined ||
    SlotsOps.differing(SlotsSql.heldOf(row.seen), SlotsSql.heldOf(row.now))
      .length === 0
  )
    return;
  try {
    const agent = await context.ports.heir.sender(context.directory, accountId);
    const heir = await context.ports.heir.of(context.directory, accountId);
    // Deleted since, there's nobody to name.
    if (agent === null) return;
    const text =
      "What you wrote to " +
      agent.login +
      " hasn't reached anybody. " +
      agent.login +
      " is retired, and githost couldn't pass your words on" +
      (heir === null
        ? "."
        : " to " +
          heir.login +
          ", who stands in for it. If they still matter, write to " +
          heir.login +
          ".");
    const id = await idOf(event);
    const at = context.ports.now();
    await context.ports.heir.deliver(to, {
      deliveries: [
        {
          event: "untold:" + id,
          repo: null,
          subject: {
            type: "Message",
            id,
            title: text,
            url,
          },
          reason: "message",
          involved: null,
          actor: { accountId, kind: "Bot", ownerId: agent.owner },
          retiredMentionId: null,
          watch: null,
          state: { v: at, now: { message: text }, was: { message: "" } },
          look: false,
          admin: false,
          at,
        },
      ],
    });
  } catch (error) {
    // Their own Inbox won't have it: they've gone.
    if (isFinal(error)) {
      console.warn(
        failureLine(
          `inbox: a writer couldn't be told ${String(accountId)}`,
          error,
        ),
      );
      return;
    }
    enqueue(context, { ...message, failed: message.failed + 1 });
  }
}

export type { Stuck, UntoldMessage as Message };
export { tellWriter, untold, untoldPolicy as policy };
