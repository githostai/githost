// The export aspect's actor messages:
// - export/expire, scheduled at a start for HOLD_MS on, drops a snapshot its client hasn't read for
//   that long, with its triggers, saved rows and pins (and looks again when a read held it longer).
//   One left preparing is dropped the same way: it's an open export like any other.
// - export/prepare takes the next step of counting an export's rows, and whom they name, from where
//   the last left off (githost#662), and queues the next until its manifest is whole.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ExportOps from "./export-ops.ts";
import { PREPARE_ROWS } from "./export.ts";

type ExportMessage =
  | { readonly type: "export/expire"; readonly id: string }
  | { readonly type: "export/prepare"; readonly id: string };

function receiveExportMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ExportMessage,
): Promise<void> {
  switch (message.type) {
    case "export/expire":
      ExportOps.expire(access.context, message.id);
      break;
    case "export/prepare":
      ExportOps.prepare(access.context, message.id);
      break;
  }
  return Promise.resolve();
}

const exportPolicies: Queue.Policies<ExportMessage> = {
  "export/expire": {
    kind: "must-not-be-lost",
    why: "Scheduled: a snapshot left open keeps its triggers on every exported table and its packs from collection, and only this drops one nobody ended. Its receiver is one SQL transaction and never throws.",
    cost: 0,
    // The reads are the schema's, whatever the repository holds: SQLite reads all of it for each
    // trigger and table dropped, some hundreds of them, 146,000 in all. The writes are 3 for each pack
    // pinned that's garbage by now and 1 for each other and each person named, rows its start wrote.
    // It runs only for an export its client left: one that ends says so, and this finds it gone.
    rows: { read: 200_000, written: 5_000 },
  },
  "export/prepare": {
    kind: "must-not-be-lost",
    why: "Its export's client waits for its manifest until every step has run, and each step queues the next. Its receiver is one SQL transaction and never throws: an export gone or prepared meanwhile is left.",
    cost: 0,
    // A step reads about PREPARE_ROWS of the moment's rows, with a seek or two for each into the
    // saved rows and the key log, and adds at most as many people (ExportSql.prepareStep): never
    // more, whatever the repository holds. Measured in export.test.ts.
    rows: { read: 4 * PREPARE_ROWS, written: PREPARE_ROWS + 10 },
  },
};

export type { ExportMessage as Message };
export { receiveExportMessage as receive, exportPolicies as policies };
