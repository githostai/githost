// Where an agent's answers are in its conversations (migrations/transcript/0013-answers.sql), at the agent's own
// object: one row for each delivery with a person's message in it.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Transcript from "./transcript.ts";

/** A line of a transcript, and when it was written. */
interface Place {
  readonly at: number | null;
  readonly start: number;
  readonly length: number;
}

interface Answer {
  readonly delivery: string;
  readonly givenAt: number | null;
  readonly first: Place | null;
  readonly last: Place | null;
  readonly worked: boolean;
  readonly open: boolean;
  /** The conversation began to stay on its computer after it, before another turn was seen to begin. */
  readonly keptBack: boolean;
}

type AnswerRow = {
  readonly delivery: string;
  readonly givenAt: number | null;
  readonly firstAt: number | null;
  readonly firstStart: number | null;
  readonly firstLength: number | null;
  readonly lastAt: number | null;
  readonly lastStart: number | null;
  readonly lastLength: number | null;
  readonly worked: number;
  readonly open: number;
  readonly keptBack: number;
};

const COLUMNS =
  "delivery, givenAt, firstAt, firstStart, firstLength, lastAt, lastStart, lastLength, worked, open, keptBack";

const placeOf = (
  at: number | null,
  start: number | null,
  length: number | null,
): Place | null =>
  start === null || length === null ? null : { at, start, length };

const answerOf = (r: AnswerRow): Answer => ({
  delivery: r.delivery,
  givenAt: r.givenAt,
  first: placeOf(r.firstAt, r.firstStart, r.firstLength),
  last: placeOf(r.lastAt, r.lastStart, r.lastLength),
  worked: r.worked === 1,
  open: r.open === 1,
  keptBack: r.keptBack === 1,
});

/** What the turn that's last in the conversation was given: the few an append may add to. */
function selectOpen(sql: SqlStorage, ref: Transcript.Ref): readonly Answer[] {
  return sql
    .exec<AnswerRow>(
      "SELECT " +
        COLUMNS +
        " FROM TranscriptAnswer INDEXED BY TranscriptAnswerOpen " +
        "WHERE accountId = ? AND session = ? AND open = 1",
      ref.accountId,
      ref.session,
    )
    .toArray()
    .map(answerOf);
}

function selectAnswer(
  sql: SqlStorage,
  ref: Transcript.Ref,
  delivery: string,
): Answer | undefined {
  return sql
    .exec<AnswerRow>(
      "SELECT " +
        COLUMNS +
        " FROM TranscriptAnswer WHERE accountId = ? AND session = ? AND delivery = ?",
      ref.accountId,
      ref.session,
      delivery,
    )
    .toArray()
    .map(answerOf)[0];
}

/** One as it stands now. Given again, as after its conversation lost it, it's what's answered from then on. */
function putAnswer(sql: SqlStorage, ref: Transcript.Ref, a: Answer): void {
  sql
    .exec(
      "INSERT INTO TranscriptAnswer (accountId, session, " +
        COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId, session, delivery) DO UPDATE SET givenAt = excluded.givenAt, " +
        "firstAt = excluded.firstAt, firstStart = excluded.firstStart, firstLength = excluded.firstLength, " +
        "lastAt = excluded.lastAt, lastStart = excluded.lastStart, lastLength = excluded.lastLength, " +
        "worked = excluded.worked, open = excluded.open, keptBack = excluded.keptBack RETURNING delivery",
      ref.accountId,
      ref.session,
      a.delivery,
      a.givenAt,
      a.first?.at ?? null,
      a.first?.start ?? null,
      a.first?.length ?? null,
      a.last?.at ?? null,
      a.last?.start ?? null,
      a.last?.length ?? null,
      a.worked ? 1 : 0,
      a.open ? 1 : 0,
      a.keptBack ? 1 : 0,
    )
    .toArray();
}

/** Every one of a session's, gone with its conversation. */
function dropAnswers(sql: SqlStorage, ref: Transcript.Ref): void {
  sql
    .exec(
      "DELETE FROM TranscriptAnswer WHERE accountId = ? AND session = ? RETURNING delivery",
      ref.accountId,
      ref.session,
    )
    .toArray();
}

export type { Answer, Place };
export {
  dropAnswers as drop,
  putAnswer as put,
  selectAnswer as select,
  selectOpen,
};
