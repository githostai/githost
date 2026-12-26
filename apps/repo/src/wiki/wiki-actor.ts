// The wiki aspect's queued work: `wiki/sync`, a parent's changed row told to its wiki (wiki-ops.ts),
// `wiki/index`, a step of a wiki's index, and `wiki/share`, its changed pages handed to its repository
// (wiki-index-ops.ts).
import * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import type { IndexMessage, ShareMessage } from "./wiki-index-note.ts";
import * as WikiIndexOps from "./wiki-index-ops.ts";
import * as WikiOps from "./wiki-ops.ts";
import { STEP_MERGE_ROWS, STEP_PAGE_ROWS } from "./wiki-routes.ts";

type WikiMessage = WikiOps.SyncMessage | IndexMessage | ShareMessage;

async function receiveWikiMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: WikiMessage,
): Promise<void> {
  switch (message.type) {
    case "wiki/sync":
      return WikiOps.syncStep(access.context);
    case "wiki/index":
      return WikiIndexOps.receive(access.context);
    case "wiki/share":
      return WikiIndexOps.share(access.context);
    default:
      return Queue.unknownMessage(message);
  }
}

const wikiPolicies: Queue.Policies<WikiMessage> = {
  "wiki/sync": {
    kind: "may-be-dropped",
    why: "A wiki asks its repository what it is before it answers anything (wiki-ops.ts follow), so one that missed this is right again at its next request. It's told so that one nobody asks does its own queued work for the payer it has now. Queued because it follows a commit, and a failed call is tried again. One call to the wiki, with the row as it is when it runs, so a later change's carries every earlier one.",
    cost: 1,
    // The repository's row, and the message's own: 2 read and 1 written past the floor
    // (rows-from-units, comment 1374 on #220).
    rows: { read: 20, written: 4 },
  },
  "wiki/index": {
    kind: "may-be-dropped",
    why: "A step of the index of a wiki's pages, after a change to its branch or while pages are left to read. The work is the difference between the branch's files and the index's rows, so one that's lost leaves it whole for the next change, or the next search, which takes a step itself. Two engine calls: the files, and at most 100 pages. A failure is logged, never thrown. Rows: each page that changed is at most 5 read and 22 written, FTS5's own and its mark to share included, at most 100 a step, and FTS5's merge of its segments, about one step in eight, at most 36 written. Besides, a step reads a row for each page of the wiki, at most MAX_WIKI_FILES and nothing of its history (400 pages, two changed: 417 read, 25 written), and the ceiling allows for a small wiki's. Not cut: a row read costs a thousandth of one written, and asking the engine what changed instead would cost more than the rows. A search of the same wiki may take the step first, and then the message finds nothing to do (5 read, 1 written).",
    cost: 2,
    rows: { read: 40, written: 6 + STEP_MERGE_ROWS, each: STEP_PAGE_ROWS },
  },
  "wiki/share": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "A wiki hands its repository the pages that changed or went since it last did, for the repository's stream to its Tenant, where searches across wikis find them (program#442). The pages to send are rows of their own (wiki_share_out), marked in the transaction that changed the index, so a message is only the nudge: it never throws, and a failed call leaves the marks and queues itself a minute on. One call to the repository, at most MAX_SHARED pages. Rows: the marks and their pages read, at most 5 each, and a mark cleared a page sent.",
    cost: 1,
    rows: { read: 40, written: 20 },
  },
};

export type { WikiMessage as Message };
export { receiveWikiMessage as receive, wikiPolicies as policies };
