// The notice aspect's queued work: a notice's delivery into its people's Inboxes (notice/page), the
// person's own, or an organization's owners a page at a time (notice-ops.ts deliverPage); and settling
// what was said of a month's machine time or CI minutes once the month is over (notice/over).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as NoticeOps from "./notice-ops.ts";

/** Deliver notice `key` to the owners after account id `after` (0: from the first; a person: itself). */
interface NoticePageMessage {
  readonly type: "notice/page";
  readonly key: string;
  readonly after: number;
}

/** `period` is over, and what was said of its `metric` with it. */
interface NoticeOverMessage {
  readonly type: "notice/over";
  readonly metric: "machine" | "ci";
  readonly period: string;
}

type NoticeMessage = NoticePageMessage | NoticeOverMessage;

const noticePolicies: Queue.Policies<NoticeMessage> = {
  "notice/page": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A failed payment or a lapsed plan reaches the people who pay only through this: nothing else sends it to their Inboxes. Queued because an organization's owners are delivered a page at a time, each page its own message, and an Inbox or Tenant that's away is tried again with backoff. Each delivery is idempotent by the notice's event, so a retried page repeats nothing.",
    cost: NoticeOps.PAGE_COST,
    // 5 s doubling to an hour, about six and a half hours in all: a notice is worth a long wait.
    retry: { attempts: 16, baseMs: 5_000, capMs: 3600_000 },
    // Measured in auth's own tests (rows-from-units.ts): at most 3 read and 2 written. The page's
    // deliveries are calls to Inboxes, not rows here.
    rows: { read: 20, written: 5 },
  },
  "notice/over": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A month's limit starts again when the month turns, with nobody asking and nothing used yet to say so: lost, its people go on being told that they're at it. Queued for the moment the month turns, when the notice is recorded.",
    cost: 0,
    // As POST /notices/usage: what was said last, the notice, and its page queued.
    rows: { read: 20, written: 9 },
  },
};

async function receiveNoticeMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: NoticeMessage,
): Promise<void> {
  const { context } = access;
  if (message.type === "notice/over") {
    NoticeOps.monthOver(context, message.metric, message.period, Date.now());
    return;
  }
  await NoticeOps.deliverPage(context, message.key, message.after);
}

export type { NoticeMessage as Message };
export { noticePolicies as policies, receiveNoticeMessage as receive };
