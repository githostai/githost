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

/** A picture a tool gave the agent, by the SHA-256 it's kept under, and its size where its line said one. */
interface Picture {
  readonly id: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

/** The pictures its tools gave it: how many, and the last few of them, oldest first. */
interface Pictures {
  readonly count: number;
  readonly newest: readonly Picture[];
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
  /** Those it was given after the message, in the same turn; null for none known of. */
  readonly pictures: Pictures | null;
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
  readonly pictures: string | null;
};

const COLUMNS =
  "delivery, givenAt, firstAt, firstStart, firstLength, lastAt, lastStart, lastLength, worked, open, keptBack, pictures";

const placeOf = (
  at: number | null,
  start: number | null,
  length: number | null,
): Place | null =>
  start === null || length === null ? null : { at, start, length };

/** The pictures as the column has them (0018-answer-pictures.sql), with the words they stand beside. */
type PicturesKept = Pictures & { readonly words: number | null };

/** None where the last words have moved on without them, as under a release that didn't know of pictures. */
function picturesOf(r: AnswerRow): Pictures | null {
  if (r.pictures === null) return null;
  const { words, count, newest } = JSON.parse(r.pictures) as PicturesKept;
  return words === r.lastStart ? { count, newest } : null;
}

function picturesKept(a: Answer): string | null {
  if (a.pictures === null) return null;
  const kept: PicturesKept = {
    words: a.last?.start ?? null,
    ...a.pictures,
  };
  return JSON.stringify(kept);
}

const answerOf = (r: AnswerRow): Answer => ({
  delivery: r.delivery,
  givenAt: r.givenAt,
  first: placeOf(r.firstAt, r.firstStart, r.firstLength),
  last: placeOf(r.lastAt, r.lastStart, r.lastLength),
  worked: r.worked === 1,
  open: r.open === 1,
  keptBack: r.keptBack === 1,
  pictures: picturesOf(r),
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
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId, session, delivery) DO UPDATE SET givenAt = excluded.givenAt, " +
        "firstAt = excluded.firstAt, firstStart = excluded.firstStart, firstLength = excluded.firstLength, " +
        "lastAt = excluded.lastAt, lastStart = excluded.lastStart, lastLength = excluded.lastLength, " +
        "worked = excluded.worked, open = excluded.open, keptBack = excluded.keptBack, " +
        "pictures = excluded.pictures RETURNING delivery",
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
      picturesKept(a),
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

export type { Answer, Picture, Pictures, Place };
export {
  dropAnswers as drop,
  putAnswer as put,
  selectAnswer as select,
  selectOpen,
};
