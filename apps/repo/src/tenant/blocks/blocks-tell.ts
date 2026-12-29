// The directory's copy of this account's or organization's blocks (githost/githost#1176), told from here whenever one
// changes. The table's own triggers mark what changed (blocks/0002), so no way of blocking or unblocking can leave the
// copy behind. It's told from the queue because the change is made here first, and the telling has to be tried again
// until the directory has it. A person's own Inbox hears after it, to put away what already waits there from somebody they
// just blocked.
import { setBlocks } from "@githost/directory/blocks";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import * as InboxClient from "../../inbox/inbox-client.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import { within } from "../reach/within.ts";
import type * as Tenant from "../tenant.ts";
import * as BlocksSql from "./blocks-sql.ts";

/** The directory isn't told of a block, or of its end. */
interface BlocksTellMessage {
  readonly type: "blocks/tell";
}

/** Marks one message tells. */
const PAGE = 100;

const blocksPolicies: Queue.Policies<BlocksTellMessage> = {
  "blocks/tell": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued in the transaction that blocks or unblocks: until it runs, what somebody just blocked does still reaches whoever blocked them. A failed write throws, and the drain tries it again; the object queues it again when it wakes with something untold.",
    cost: 2,
    // Its items are the marks it tells.
    rows: { read: 8, written: 4, each: { read: 4, written: 1, most: PAGE } },
  },
};

/** Queue telling the directory, when it hasn't been told of something: in the change's transaction, or on waking. */
function queueUntold(context: Tenant.Kept): void {
  if (!BlocksSql.anyUntold(context.sql)) return;
  QueueSql.ensure<BlocksTellMessage>(
    context.sql,
    { type: "blocks/tell" },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

/** What's marked, as it is now (the directory 1; a person's Inbox 1, where somebody was blocked). What changes meanwhile keeps its mark, and is told after. */
async function receiveBlocksTellMessage({
  context,
}: Queue.ReceiveAccess<Tenant.Context>): Promise<void> {
  const { sql, directory, entity } = context;
  const marks = BlocksSql.selectUntold(sql, PAGE);
  if (marks.length === 0) return;
  countItems(marks.length);
  await setBlocks(
    { reads: directory, expected: DIRECTORY_MIGRATIONS },
    entity.tenantId,
    {
      blocked: marks.filter((m) => m.blocked === 1).map((m) => m.accountId),
      unblocked: marks.filter((m) => m.blocked === 0).map((m) => m.accountId),
    },
  );
  if (entity.kind === "User" && marks.some((m) => m.blocked === 1))
    await tellInbox(context);
  context.storage.transactionSync(() => {
    for (const mark of marks) BlocksSql.setTold(sql, mark);
    queueUntold(context);
  });
}

/**
 * The person's Inbox. It throws for any refusal, a 404 with the rest, and the marks stay to be told again: while a release
 * goes up, an Inbox on the code before it answers 404. One never made answers as one with nothing waiting.
 */
async function tellInbox({ env, entity }: Tenant.Context): Promise<void> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "deliver", anonymous: true },
    rid: crypto.randomUUID(),
  });
  await within(
    InboxClient.blocked(
      { InboxDomain: env.InboxDomain, token },
      { accountId: entity.tenantId },
    ),
  );
}

export type { BlocksTellMessage as Message };
export {
  PAGE,
  blocksPolicies as policies,
  queueUntold,
  receiveBlocksTellMessage as receive,
};
