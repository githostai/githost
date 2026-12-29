// What this Inbox does with anything from somebody its owner blocks (githost/githost#1176). While a person or an
// organization blocks somebody, nothing that one does, nor an agent of theirs, puts a line in front of them or of their
// agents. Every line comes through one of this Inbox's doors, wherever it was made, so it's decided here, once, before
// the line is taken in, and no sender has to know of the block or to ask.
//
// Whom they block is the directory's copy (packages/directory/src/blocks.ts). A read that fails takes nothing in: every
// sender tries again, so a line may come late, and never gets past a block for that. Any replica may answer it, so one
// sent within moments of a block can still arrive, as one sent just before it does. The one read is spared for a line from this
// Inbox's own account, its owner, or another agent known to have the same owner. It isn't spared for everybody in an
// agent's chain: an organization's agent has whoever made it there, who may have left since and been blocked.
//
// A watch's answer arrives whoever did what was waited for. Its owner asked for it by name, it says only where the thing
// stands, and the repository dropped the watch as it answered, so an agent asleep on it would never be woken.
//
// Whoever sent it is told nothing: a message from them answers as any message nobody has read yet.
import { blockedAmong } from "@githost/directory/blocks";
import { isAgentId, isBuiltinBot } from "@githost/directory/read";
import * as ChainSql from "../chain/chain-sql.ts";
import type * as Ctx from "../inbox-context.ts";
import type * as Inbox from "../inbox.ts";
import { KEEP_MS } from "../retention/retention-ops.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as SlotsOps from "../slots/slots-ops.ts";
import * as ThreadsOps from "../threads/threads-ops.ts";
import * as TimelineOps from "../timeline/timeline-ops.ts";
import * as UnheardSql from "./unheard-sql.ts";

/** Whose Inbox this is: the person themselves, or an agent's owner; undefined before the agent has ever called here. */
const ownerOf = (context: Ctx.Context): number | undefined => {
  const self = context.entity.accountId;
  return isAgentId(self) ? ChainSql.select(context.sql)?.owner : self;
};

/** Of `deliveries`, those from somebody this Inbox's owner blocks. The directory, once, unless nobody could be (≤1). */
async function among(
  context: Ctx.Context,
  deliveries: readonly Inbox.Delivery[],
): Promise<ReadonlySet<Inbox.Delivery>> {
  const self = context.entity.accountId;
  const owner = ownerOf(context);
  const from = new Map<Inbox.Delivery, number>();
  for (const d of deliveries) {
    const { actor } = d;
    if (
      actor === null ||
      SlotsOps.isAnswer(d.reason) ||
      actor.accountId === self ||
      actor.accountId === owner ||
      (actor.ownerId !== null && actor.ownerId === owner) ||
      isBuiltinBot(actor.accountId)
    )
      continue;
    from.set(d, actor.accountId);
  }
  const blocked = await blockedAmong(context.directory, self, [
    ...from.values(),
  ]);
  return new Set([...from].filter(([, id]) => blocked.has(id)).map(([d]) => d));
}

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/**
 * A message from somebody blocked. Its id and time are kept and its words aren't, so its sender hears what anybody would:
 * that it's sent, and later that nobody has read it. Their own agent's page still has what the agent wrote.
 */
async function message(
  context: Ctx.Context,
  sender: Inbox.Sender,
  m: Inbox.MessageBody,
  home: number,
  given: string | null,
): Promise<Inbox.MessageAnswer> {
  const { sql } = context;
  const id = given ?? ThreadsOps.newMessageId();
  const digest = hex(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(m.text)),
  );
  const answer: Inbox.MessageAnswer = {
    messageId: id,
    // As anybody outside its tree is told of an agent (SlotsOps.mayWait).
    ...(isAgentId(context.entity.accountId) ? { uncertain: true } : {}),
  };
  // Sent before, while they were blocked or before that.
  const unheard = UnheardSql.select(sql, id);
  if (unheard !== undefined)
    return { ...answer, sentBefore: { same: unheard.digest === digest } };
  const heard = SlotsSql.select(sql, SlotsOps.messageKey(id));
  if (heard !== undefined)
    return {
      ...answer,
      sentBefore: {
        same: SlotsSql.heldOf(heard.now)["message"]?.[0] === m.text,
      },
    };
  const at = context.ports.now();
  context.storage.transactionSync(() => {
    UnheardSql.insert(
      sql,
      {
        id,
        senderId: sender.id,
        above: sender.kind === "agent" ? sender.chain : [],
        at,
        digest,
      },
      at - KEEP_MS,
    );
    TimelineOps.keepSent(context, {
      id,
      at,
      from: {
        id: sender.id,
        kind: sender.kind,
        home: sender.owner ?? sender.id,
      },
      to: { id: context.entity.accountId, home },
      text: m.text,
      session: sender.session,
      steering: false,
      asks: m.asks,
    });
  });
  return answer;
}

/** SlotsOps.messageState for one of these: its sender's, and whoever's answers for them. Nobody has read it. */
function messageState(
  context: Ctx.Context,
  askerId: number,
  messageId: string,
): Inbox.MessageState | undefined {
  const m = UnheardSql.select(context.sql, messageId);
  if (m === undefined) return undefined;
  if (askerId !== m.senderId && !m.above.includes(askerId)) return undefined;
  return {
    messageId,
    sentAt: m.at,
    ...(isAgentId(context.entity.accountId) ? { readAt: null } : {}),
  };
}

export { among, message, messageState };
