// The facts aspect's queued work: writing the Tenant's search facts to its fact store
// (facts-ops.ts), a page a message, queued by ingest's marks and by the backfill.
import * as WikiPages from "@githost/directory/wiki-pages";
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as FactsOps from "./facts-ops.ts";

interface FactsWriteMessage {
  readonly type: "facts/write";
}

type FactsMessage = FactsWriteMessage;

const factsPolicies: Queue.Policies<FactsMessage> = {
  "facts/write": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "The only way a repository's search facts reach its fact store: a lost one leaves the marks waiting for the next change. A failed write throws, and the drain tries it again; the marks stay until a write clears them.",
    cost: 2,
    // Its items are the repositories a backfill's step marks, and those it sends or a step's wiki pages.
    // The first records the store and reads its state again: 16 read with nothing to send. A repository a
    // backfill marks writes 3 when its wiki is public: its mark, its wiki's row, and that row in the index of walks.
    rows: {
      read: 20,
      written: 5,
      each: {
        read: 6,
        written: 3,
        most:
          FactsOps.BACKFILL_PAGE +
          Math.max(FactsOps.FACTS_PAGE, WikiPages.WIKI_PAGES_SENT),
      },
    },
  },
};

async function receiveFactsMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  _message: FactsMessage,
): Promise<void> {
  // Its one message, facts/write, carries nothing: the marks are the work.
  await FactsOps.write(access.context);
}

export type { FactsMessage as Message };
export { factsPolicies as policies, receiveFactsMessage as receive };
