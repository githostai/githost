// The transcript aspect's queued work, on the Account's actor queue: retention, scheduled (gone
// parts' keys are deleted from R2 a grace after they go, transcripts their days after their session
// ends), one message at a time under its wake mark (transcript-ops.ts scheduleAfterChange); and
// merging small parts, one merge a message under its own mark (transcript-ops.ts mergeParts); and
// assembling a whole transcript, a window a message under its own mark (transcript-ops.ts stepWholes).
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as Transcript from "./transcript.ts";
import * as TranscriptLeaks from "./transcript-leaks.ts";
import * as TranscriptOps from "./transcript-ops.ts";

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

type TranscriptMessage =
  | TranscriptRetentionMessage
  | TranscriptMergeMessage
  | TranscriptWholeMessage
  | TranscriptLeaks.LeakedMessage;

const transcriptPolicies: Queue.Policies<TranscriptMessage> = {
  "transcript/retention": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "Scheduled for when transcripts or their parts fall due. Its mark stays until its work is done, so one that was dropped would hold off every later pass, and R2 would keep the bytes of a transcript somebody deleted for good. A failed delete in R2 only sets its next pass, so it throws only when the object's own storage fails.",
    cost: 1,
    // Its items are the keys it moves to the gone list and the keys it deletes. Past those it reads the
    // transcripts that go now, by the index of when each does (EXPIRE_PER_PASS at most), and none of
    // those that stay, however many an agent has.
    // Pictures: the agent's MAX_PICTURES (200) at most, moved to the gone list with their transcripts,
    // for 603 written (transcript-pictures.test.ts). What a session's subagents did are items too, all of a
    // session's at once, each three rows written: its own, and its key's on the gone list with that list's index
    // (transcript-subagents.test.ts).
    rows: {
      read: 600,
      written: 900,
      each: {
        read: 7,
        written: 3,
        most:
          Transcript.MOVE_PER_PASS +
          Transcript.MAX_SUBAGENTS +
          Transcript.GONE_PER_PASS,
      },
    },
  },
  "transcript/merge": {
    kind: "may-be-dropped",
    why: "Queued so merging runs in the alarm, one merge at a time, never under a request or beside retention's deletes. It clears its mark first and works from the transcripts marked due, so a dropped message's merges wait for the next append that finds a run due (or a check at MAX_PARTS), which queues another; the parts stay readable meanwhile.",
    cost: Transcript.MERGE_COST,
    // Up to MERGE_AT looks past large parts, each a run of MERGE_AT rows read and a row written; then
    // one merge's MERGE_PARTS parts, read again, deleted, and their keys put on the gone list.
    rows: { read: 400, written: 60 },
  },
  "transcript/leaked": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Another account's credentials found in an append, past the append's MAX_REVOKE_NOW calls (transcript-leaks.ts): they're redacted already, and this ends them at their account. Nothing else would. It throws to be retried while that account doesn't answer.",
    cost: 1,
    // The message itself: the credentials are ended at their own account.
    rows: { read: 4, written: 4 },
  },
  "transcript/whole": {
    kind: "may-be-dropped",
    why: "Queued so assembling a whole transcript runs in the alarm, a window a message, never under a request. It clears its mark first and works from the assemblies still due, so a dropped message's steps wait for the next ask, which queues another; nothing is lost, the parts stay where they are.",
    cost: Transcript.WHOLE_COST,
    // The parts under one window (WHOLE_GETS at most), the assembly's own row, and its next step queued.
    rows: { read: 60, written: 8 },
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
    default:
      return Queue.unknownMessage(message);
  }
}

export type {
  TranscriptMessage as Message,
  TranscriptRetentionMessage as RetentionMessage,
  TranscriptMergeMessage as MergeMessage,
  TranscriptWholeMessage as WholeMessage,
};
export { transcriptPolicies as policies, receiveTranscriptMessage as receive };
