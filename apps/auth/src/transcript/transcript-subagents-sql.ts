// The DO SQL of what a session's subagents did (migrations/transcript/0012-subagents.sql). One let go is put on
// the transcript's own gone list, whose pass deletes it from R2 after a grace.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Session from "../session/session.ts";
import type * as Transcript from "./transcript.ts";

/** One as kept: a type, so DO SQL can read it. */
type Subagent = {
  readonly objectKey: string;
  readonly state: Session.SubagentState;
  readonly bytes: number;
};

function selectSubagent(
  sql: SqlStorage,
  ref: Transcript.Ref,
  callId: string,
): Subagent | undefined {
  return sql
    .exec<Subagent>(
      "SELECT objectKey, state, bytes FROM TranscriptSubagent " +
        "WHERE accountId = ? AND session = ? AND callId = ?",
      ref.accountId,
      ref.session,
      callId,
    )
    .toArray()[0];
}

/** How many a session has: at most MAX_SUBAGENTS. */
function countSubagents(sql: SqlStorage, ref: Transcript.Ref): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM TranscriptSubagent WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.session,
    )
    .one().n;
}

/**
 * One, in place of what was there under its call. Its session's transcript row is made where nothing was
 * said yet, since that's what lets it go with the conversation.
 */
function putSubagent(
  sql: SqlStorage,
  ref: Transcript.Ref,
  callId: string,
  subagent: Subagent,
  now: number,
): void {
  sql
    .exec(
      "INSERT INTO TranscriptSubagent (accountId, session, callId, objectKey, state, bytes, at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (accountId, session, callId) DO UPDATE SET " +
        "objectKey = excluded.objectKey, state = excluded.state, bytes = excluded.bytes, " +
        "at = excluded.at RETURNING callId",
      ref.accountId,
      ref.session,
      callId,
      subagent.objectKey,
      subagent.state,
      subagent.bytes,
      now,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts) VALUES (?, ?, 0, 0, 0) " +
        "ON CONFLICT (accountId, session) DO NOTHING RETURNING session",
      ref.accountId,
      ref.session,
    )
    .toArray();
}

/** Every one of a session's let go, with its conversation. How many. */
function dropSubagents(
  sql: SqlStorage,
  ref: Transcript.Ref,
  after: number,
): number {
  sql
    .exec(
      "INSERT INTO TranscriptGone (accountId, objectKey, after) SELECT accountId, objectKey, ? " +
        "FROM TranscriptSubagent WHERE accountId = ? AND session = ? " +
        "ON CONFLICT (accountId, objectKey) DO NOTHING RETURNING objectKey",
      after,
      ref.accountId,
      ref.session,
    )
    .toArray();
  return sql
    .exec(
      "DELETE FROM TranscriptSubagent WHERE accountId = ? AND session = ? RETURNING callId",
      ref.accountId,
      ref.session,
    )
    .toArray().length;
}

export type { Subagent };
export {
  countSubagents as count,
  dropSubagents as drop,
  putSubagent as put,
  selectSubagent as select,
};
