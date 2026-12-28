// What's addressed to a retired agent. Its own Inbox settles it, so whoever sends (a repository's
// stream, auth, a front) goes on naming the agent: what arrives for it is passed to its nearest
// active ancestor's Inbox, or its person's, marked as meant for it. One directory query finds them
// however long the chain, and one call passes the batch on, before anything is acknowledged: a
// failure is the sender's to retry, and the heir ignores an event it has.
//
// What became of an issue (`stands`) goes another way: every Inbox a line may have passed through must hear
// it, and one that was the heir once may be retired since. So it goes to the agent right above, which
// passes it on the same way when it's retired itself.
//
// The heir hears only what it may: a repository's line settles there by the heir's own role, and a
// message is put to the same question as one sent to it directly.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import { isInt, isObject } from "../../tenant/tenant-parse.ts";
import * as ChainSql from "../chain/chain-sql.ts";
import type * as Ctx from "../inbox-context.ts";
import { addressed } from "../inbox-addressed.ts";
import { deliveryOf } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";
import * as Stream from "../stream/stream.ts";
import * as ThreadsOps from "../threads/threads-ops.ts";

/**
 * What arrives for a retired agent that someone should still hear: what was addressed to it, and a run
 * of its that failed since, a schedule's or the last one it set going, which has nobody else to say so.
 */
const isAddressed = (d: Inbox.Delivery): boolean =>
  // Words edited or deleted follow the lines that went to the heir.
  d.rewrite === true ||
  d.quiet === true ||
  (!d.look &&
    d.reason !== null &&
    (addressed(d.reason) || d.reason === "ci_activity"));

/**
 * Pass on what became of issues to the agent right above this retired one, as the agent's own credential
 * last named it (1 call, or none). Those it couldn't take, for whoever stands in: all of them when the
 * agent never called, or the one above has no Inbox.
 */
async function passUp(
  context: Ctx.Context,
  told: readonly Inbox.Delivery[],
): Promise<readonly Inbox.Delivery[]> {
  if (told.length === 0) return told;
  const chain = ChainSql.select(context.sql);
  const above = chain === undefined ? undefined : ChainSql.linksOf(chain)[0];
  if (above === undefined) return told;
  try {
    await context.ports.heir.deliver(above, { deliveries: told });
    return [];
  } catch (error) {
    if (!isFinal(error)) throw error;
    return told;
  }
}

/** A refusal a retry would meet again: the heir's Inbox is gone, or won't take it. */
const isFinal = (error: unknown): boolean =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

/**
 * Pass what's addressed to this retired agent to whoever stands in for it (2 calls, or none when
 * nothing is), and what became of an issue to the agent above it (1 more: passUp). Dropped when no one does. Throws when a call fails, for the sender to try again.
 */
async function forward(
  context: Ctx.Context,
  deliveries: readonly Inbox.Delivery[],
): Promise<void> {
  const { accountId } = context.entity;
  const left = new Set(
    await passUp(
      context,
      deliveries.filter((d) => d.stands !== undefined),
    ),
  );
  const addressed = deliveries.filter((d) =>
    d.stands === undefined ? isAddressed(d) : left.has(d),
  );
  if (addressed.length === 0) return;
  const heir = await context.ports.heir.of(context.directory, accountId);
  if (heir === null) return;
  const meant = addressed
    // Its own doing: it knows, but what it holds still changes.
    .filter(
      (d) =>
        d.rewrite === true ||
        d.quiet === true ||
        d.stands !== undefined ||
        d.actor?.accountId !== heir.id,
    )
    .map((d): Inbox.Delivery => ({
      ...d,
      involved: null,
      watch: null,
      // The agent's standing, not the heir's.
      admin: false,
      retiredMentionId: d.retiredMentionId ?? accountId,
    }));
  if (meant.length === 0) return;
  try {
    await context.ports.heir.deliver(heir.id, { deliveries: meant });
  } catch (error) {
    if (!isFinal(error)) throw error;
    console.error(
      failureLine(
        `inbox: what was sent to a retired agent ${String(accountId)}`,
        error,
      ),
    );
  }
}

/**
 * A message to this retired agent, from someone who may message it: passed on, and the answer says
 * to whom. 422 to whoever stands in for it, as it would come back to them; 404 when no one does.
 */
async function forwardMessage(
  context: Ctx.Context,
  sender: Inbox.Sender,
  message: Inbox.MessageBody,
  /** The agent it was sent to first, and its id, when it was passed on to this one. */
  from: {
    readonly meantFor: number | null;
    readonly id: string | null;
    readonly written?: number | undefined;
  },
): Promise<Inbox.MessageAnswer> {
  const { accountId } = context.entity;
  const heir = await context.ports.heir.of(context.directory, accountId);
  if (heir === null)
    return ThreadsOps.noOne(
      "That agent has retired, and nobody stands in for it",
    );
  if (heir.id === sender.id)
    throw new HttpError({
      status: 422,
      type: "retired",
      message: "That agent is retired, and what's sent to it comes to you",
    });
  const sent = await context.ports.heir.message(heir.id, {
    sender,
    message,
    meantFor: from.meantFor ?? accountId,
    id: from.id,
    ...(from.written === undefined ? {} : { written: from.written }),
  });
  return {
    messageId: sent.messageId,
    to: heir,
    ...(sent.uncertain === true ? { uncertain: true } : {}),
    ...(sent.sentBefore === undefined ? {} : { sentBefore: sent.sentBefore }),
  };
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** `POST /forwarded/deliveries`'s body: a stream's batch at most. */
function deliveriesOf(
  body: Readonly<Record<string, unknown>>,
): readonly Inbox.Delivery[] {
  const list = body.deliveries;
  if (!Array.isArray(list) || list.length > Stream.MAX_EVENTS)
    return contract(
      "deliveries must be a list of at most " + String(Stream.MAX_EVENTS),
    );
  return list.map((d: unknown) => {
    const read = isObject(d) ? deliveryOf(d) : "each is a Delivery";
    return typeof read === "string" ? contract(read) : read;
  });
}

/** A message's id, as ThreadsOps.message makes it. */
const MESSAGE_ID = /^[0-9a-f]{1,64}$/;

/**
 * Whether it's the id of a message somebody sent. What githost says itself, of a goal (`goal-…`) or a question that was
 * closed (`closed-…`), has another kind, and is a line like any other.
 */
const isMessageId = (id: unknown): id is string =>
  typeof id === "string" && MESSAGE_ID.test(id);

/** `POST /forwarded/message`'s body. */
function messageOf(
  body: Readonly<Record<string, unknown>>,
): Inbox.ForwardedMessage {
  const { sender, message, meantFor, id, written } = body;
  // Each says which it was: the log of the Inbox that sent it is all anybody sees of a refusal.
  if (
    !isObject(sender) ||
    (sender.kind !== "user" && sender.kind !== "agent") ||
    !isInt(sender.id) ||
    typeof sender.login !== "string" ||
    (sender.owner !== null && !isInt(sender.owner)) ||
    !Array.isArray(sender.chain)
  )
    return contract(
      "a forwarded message's sender is {kind, id, login, owner, chain}",
    );
  if (!isObject(message))
    return contract("a forwarded message's message is its body");
  if (!isInt(meantFor))
    return contract("a forwarded message's meantFor is an account's id");
  if (written !== undefined && !isInt(written))
    return contract("a forwarded message's written is a time");
  if (id !== null && !isMessageId(id))
    return contract("a forwarded message's id is a message's, in hex, or null");
  return {
    sender: {
      kind: sender.kind,
      id: sender.id,
      login: sender.login,
      owner: sender.owner,
      chain: sender.chain.filter((id) => isInt(id)),
      session: typeof sender.session === "string" ? sender.session : null,
      ...(typeof sender.via === "string" && sender.via !== ""
        ? { via: sender.via }
        : {}),
    },
    message: ThreadsOps.messageOf(message),
    meantFor,
    id,
    ...(written === undefined ? {} : { written }),
  };
}

/** `POST /forwarded/deliveries`, at the heir: in one transaction. */
function take(
  context: Ctx.Context,
  deliveries: readonly Inbox.Delivery[],
): void {
  const now = context.ports.now();
  context.storage.transactionSync(() => {
    for (const d of deliveries) ThreadsOps.deliverIn(context, d, now);
  });
}

export {
  deliveriesOf,
  forward,
  forwardMessage,
  isFinal,
  isMessageId,
  messageOf,
  take,
};
