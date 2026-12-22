// What became of an issue, told to every Inbox this repository has written to (githost#551): deleted,
// back, or deleted for good. Each sets aside what it holds of the issue, puts it back, or lets it go
// (inbox/gone/gone-ops.ts). A page of them a turn, so how many there are never grows the delete.
//
// All of them, not only who the issue subscribed: a mentioned team's members, and whoever's watch it
// answered, hold its words too, and no row of the issue's says so. One that holds nothing keeps the word
// itself, and lets go of news from before it that comes later.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Inbox from "../inbox/inbox.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as Notify from "./notify.ts";
import * as ToldSql from "./told-sql.ts";

/** Accounts one turn tells. */
const STANDS_PAGE = 100;

interface StandsPageMessage {
  readonly type: "notify/stands-page";
  readonly number: number;
  readonly stands: Inbox.Stands;
  /** When it became so. */
  readonly at: number;
  /** Past this account. */
  readonly after: number;
}

const standsPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "stored",
  why:
    "A page of the Inboxes that may hold a deleted issue's words. Lost, those past the pages told so far " +
    "keep them, or never have them back. It reads DO SQL only and calls nothing, so it has nothing to retry.",
  cost: 0,
  // A page of accounts read, and again as they're put (told-sql.ts add), then one log row for them all
  // and the next page queued.
  rows: { read: 260, written: 10 },
};

/** Issue `number` stands so from `at`. Call inside the write's transaction. */
function enqueue(
  sql: SqlStorage,
  told: Omit<StandsPageMessage, "type" | "after">,
  after = 0,
): void {
  const message: StandsPageMessage = {
    type: "notify/stands-page",
    number: told.number,
    stands: told.stands,
    at: told.at,
    after,
  };
  QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_FOREGROUND });
}

/** notify/stands-page: tell one page, and queue the next. */
function receive(context: Repo.Context, message: StandsPageMessage): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const repo = RepoSql.select(sql);
    if (repo === undefined) return;
    const { number, stands, at } = message;
    const page = ToldSql.page(sql, message.after, STANDS_PAGE);
    const last = page.at(-1);
    if (page.length === STANDS_PAGE && last !== undefined)
      enqueue(sql, message, last);
    const id = String(repo.repoId);
    const delivery: Inbox.Delivery = {
      event: ["r" + id, stands, String(number), String(at)].join("."),
      repo: {
        repoId: repo.repoId,
        tenantId: repo.tenantId,
        visibility: repo.visibility,
      },
      subject: {
        type: "Issue",
        number,
        title: "",
        url: "/repos/" + id + "/issues/" + String(number),
      },
      reason: null,
      involved: null,
      actor: null,
      retiredMentionId: null,
      watch: null,
      state: null,
      look: false,
      stands,
      admin: false,
      at,
    };
    ReplicationOps.batched(context, Date.now(), (outbox) => {
      for (const account of page)
        outbox.put(Notify.inboxDest(account), {
          type: "inbox/delivery",
          at,
          delivery,
        });
    });
  });
}

export type { StandsPageMessage };
export { STANDS_PAGE, enqueue, receive, standsPolicy };
