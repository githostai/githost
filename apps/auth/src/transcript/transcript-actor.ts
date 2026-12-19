// The transcript aspect's queued work, on the Account's actor queue: retention, scheduled (gone
// parts' keys are deleted from R2 a grace after they go, transcripts their days after their session
// ends), one message at a time under its wake mark (transcript-ops.ts scheduleAfterChange); and
// merging small parts, one merge a message under its own mark (transcript-ops.ts mergeParts); and
// assembling a whole transcript, a window a message under its own mark (transcript-ops.ts stepWholes);
// and a rescan of what's stored for githost credentials, a part a message (transcript-rescan-ops.ts).
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as Transcript from "./transcript.ts";
import * as TranscriptLeaks from "./transcript-leaks.ts";
import * as TranscriptOps from "./transcript-ops.ts";
import * as TranscriptRescanOps from "./transcript-rescan-ops.ts";

/** Let go of what's due, if the mark's generation is still this one's. */
interface TranscriptRetentionMessage {
  readonly type: "transcript/retention";
  readonly generation: number;
}

/** Merge one due transcript's small parts, and queue the next if another is due. */
interface TranscriptMergeMessage {
  readonly type: "transcript/merge";
}

/** One step of assembling a session's whole transcript, and queue the next while one is due. */
interface TranscriptWholeMessage {
  readonly type: "transcript/whole";
}

/** One step of the rescan of stored transcripts: a part, and queue the next while one is left. */
interface TranscriptRescanMessage {
  readonly type: "transcript/rescan";
}

type TranscriptMessage =
  | TranscriptRetentionMessage
  | TranscriptMergeMessage
  | TranscriptWholeMessage
  | TranscriptLeaks.LeakedMessage
  | TranscriptRescanMessage;

const transcriptPolicies: Queue.Policies<TranscriptMessage> = {
  "transcript/retention": {
    kind: "may-be-dropped",
    why: "Scheduled for when transcripts or their parts fall due. It clears its mark first, so a dropped message's work waits for the next append that drops a part, session end or prune, which sets the mark again; R2 keeps the bytes meanwhile.",
    cost: 1,
  },
  "transcript/merge": {
    kind: "may-be-dropped",
    why: "Queued so merging runs in the alarm, one merge at a time, never under a request or beside retention's deletes. It clears its mark first and works from the transcripts marked due, so a dropped message's merges wait for the next append that finds a run due (or a check at MAX_PARTS), which queues another; the parts stay readable meanwhile.",
    cost: Transcript.MERGE_COST,
  },
  "transcript/leaked": {
    kind: "must-not-be-lost",
    why: "Another account's credentials found in an append, past the append's MAX_REVOKE_NOW calls (transcript-leaks.ts): they're redacted already, and this ends them at their account. Nothing else would. It throws to be retried while that account doesn't answer.",
    cost: 1,
  },
  "transcript/whole": {
    kind: "may-be-dropped",
    why: "Queued so assembling a whole transcript runs in the alarm, a window a message, never under a request. It clears its mark first and works from the assemblies still due, so a dropped message's steps wait for the next ask, which queues another; nothing is lost, the parts stay where they are.",
    cost: Transcript.WHOLE_COST,
  },
  "transcript/rescan": {
    kind: "may-be-dropped",
    why: "Queued so a rescan of the stored transcripts runs in the alarm, a part a message, never beside a merge, an assembly or retention, which rewrite or let go of the same parts. Its row's cursor says where it is and moves only with a step's work, so a dropped message loses nothing: the next start (POST /transcripts/rescan, which scripts/rescan-transcripts.ts sends again) queues it again while the row isn't done, and the step goes on from the cursor. Its cost is fixed: the part's R2 get and its redacted put, MAX_REVOKE_NOW other accounts' ends, and the agent's narrowed grant delivered once.",
    cost: TranscriptRescanOps.RESCAN_COST,
    // The row and the part found (3), the agent's chain (4), each own credential's revoke, the swap
    // with its gone keys, whole and tail, retention's mark, the queued ends and the next step; and
    // HOLDERS_PAGE (64) holder pairs recorded, or (a step of its own) let go of.
    rows: { read: 190, written: 95 },
  },
};

async function receiveTranscriptMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: TranscriptMessage,
): Promise<void> {
  switch (message.type) {
    case "transcript/retention":
      return await TranscriptOps.retain(
        access.context,
        message.generation,
        Date.now(),
      );
    case "transcript/merge":
      return await TranscriptOps.mergeParts(access.context);
    case "transcript/leaked":
      return await TranscriptLeaks.receiveLeaked(access.context, message);
    case "transcript/whole":
      return await TranscriptOps.stepWholes(access.context, Date.now());
    case "transcript/rescan":
      return await TranscriptRescanOps.stepRescan(
        access.context,
        crypto.randomUUID(),
        Date.now(),
      );
    default:
      return Queue.unknownMessage(message);
  }
}

export type {
  TranscriptMessage as Message,
  TranscriptRetentionMessage as RetentionMessage,
  TranscriptMergeMessage as MergeMessage,
  TranscriptWholeMessage as WholeMessage,
  TranscriptRescanMessage as RescanMessage,
};
export { transcriptPolicies as policies, receiveTranscriptMessage as receive };
