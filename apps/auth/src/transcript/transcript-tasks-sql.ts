// The subagents at work in a session (migrations/transcript/0014-tasks.sql), at the agent's own object.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Transcript from "./transcript.ts";

type Task = {
  readonly callId: string;
  /** What it's on, in the agent's words. */
  readonly words: string;
  readonly at: number;
  /** What Claude Code calls it in the background; null while the agent waits for it. */
  readonly task: string | null;
};

/** Every one at work, the longest first: transcript-tasks.ts keeps no more than MAX_TASKS. */
function selectTasks(sql: SqlStorage, ref: Transcript.Ref): readonly Task[] {
  return sql
    .exec<Task>(
      "SELECT callId, words, at, task FROM TranscriptTask WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.session,
    )
    .toArray()
    .sort((a, b) => a.at - b.at);
}

function putTask(sql: SqlStorage, ref: Transcript.Ref, t: Task): void {
  sql
    .exec(
      "INSERT INTO TranscriptTask (accountId, session, callId, words, at, task) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId, session, callId) DO UPDATE SET task = excluded.task RETURNING callId",
      ref.accountId,
      ref.session,
      t.callId,
      t.words,
      t.at,
      t.task,
    )
    .toArray();
}

/** One that ended. */
function dropTask(sql: SqlStorage, ref: Transcript.Ref, callId: string): void {
  sql
    .exec(
      "DELETE FROM TranscriptTask WHERE accountId = ? AND session = ? AND callId = ? RETURNING callId",
      ref.accountId,
      ref.session,
      callId,
    )
    .toArray();
}

/** All of a session's: none is at work any more. How many there were. */
function dropTasks(sql: SqlStorage, ref: Transcript.Ref): number {
  return sql
    .exec(
      "DELETE FROM TranscriptTask WHERE accountId = ? AND session = ? RETURNING callId",
      ref.accountId,
      ref.session,
    )
    .toArray().length;
}

export type { Task };
export {
  dropTask as drop,
  dropTasks as dropAll,
  putTask as put,
  selectTasks as selectAll,
};
