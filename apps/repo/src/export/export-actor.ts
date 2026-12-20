// The export aspect's actor messages: export/expire, scheduled at a start for HOLD_MS on, drops a
// snapshot its client hasn't read for that long, with its triggers, saved rows and pins (and looks
// again when a read held it longer); export/restore-expire, scheduled for KEEP_MS on, a restore's
// staging, and its uploads still open.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ExportOps from "./export-ops.ts";
import * as RestoreOps from "./restore-ops.ts";

interface ExportExpireMessage {
  readonly type: "export/expire";
  readonly id: string;
}

/** A restore's staging, scheduled at its start for KEEP_MS on. */
interface RestoreExpireMessage {
  readonly type: "export/restore-expire";
  readonly id: string;
}

type ExportMessage = ExportExpireMessage | RestoreExpireMessage;

function receiveExportMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ExportMessage,
): Promise<void> {
  if (message.type === "export/restore-expire")
    return RestoreOps.expire(access.context, message.id);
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
  "export/restore-expire": {
    kind: "must-not-be-lost",
    why: "Scheduled: a restore left open keeps its staged rows and its multipart uploads open, and only this drops one nobody committed or ended and aborts its uploads. Its receiver is one SQL transaction and an abort per open upload, and never throws.",
    cost: RestoreOps.MAX_OPEN_UPLOADS,
    // A staging nobody committed is dropped by its tables: 2,800 read, none written, however much it
    // held. A commit left partway is undone a step here, of at most 2,000 rows and what their deletion
    // writes besides, and the rest by the alarm. The step that ends it also makes the tables again: 194,000
    // read, the schema's.
    rows: { read: 250_000, written: 6_000 },
  },
};

export type { ExportMessage as Message };
export { receiveExportMessage as receive, exportPolicies as policies };
