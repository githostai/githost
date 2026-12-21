// The export aspect's actor message: export/expire, scheduled at a start for HOLD_MS on, drops a
// snapshot its client hasn't read for that long, with its triggers, saved rows and pins (and looks
// again when a read held it longer).
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ExportOps from "./export-ops.ts";

interface ExportMessage {
  readonly type: "export/expire";
  readonly id: string;
}

function receiveExportMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ExportMessage,
): Promise<void> {
  ExportOps.expire(access.context, message.id);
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
};

export type { ExportMessage as Message };
export { receiveExportMessage as receive, exportPolicies as policies };
