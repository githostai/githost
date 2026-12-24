// The question aspect's DO SQL (migrations/question), at an agent's own object: a few open at once, and at most
// twice Question.KEPT that ended, with none of their words but for the newest that can still be answered (late-ops.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/question/0001-tables.sql";
import migration0002 from "../../migrations/question/0002-first-asked.sql";
import migration0003 from "../../migrations/question/0003-late.sql";
import migration0004 from "../../migrations/question/0004-step.sql";
import migration0005 from "../../migrations/question/0005-result.sql";
import * as Question from "./question.ts";

/** The question aspect's migrations, spread into the Domain's list. Append only. */
const questionMigrations: readonly Migration[] = [
  { aspect: "question", version: 1, name: "tables", sql: migration0001 },
  { aspect: "question", version: 2, name: "first-asked", sql: migration0002 },
  { aspect: "question", version: 3, name: "late", sql: migration0003 },
  { aspect: "question", version: 4, name: "step", sql: migration0004 },
  { aspect: "question", version: 5, name: "result", sql: migration0005 },
];

type QuestionRow = {
  readonly [K in keyof Question.Val]: K extends "through"
    ? string | null
    : Question.Val[K];
};

const COLUMNS =
  "id, session, live, step, tool, input, digest, hidden, reason, folder, helper, askedAt, answer, words, " +
  "answeredBy, through, answeredAt, takenAt, missedAt, ended, endedAt, firstAskedAt, whose, lateAt, same, runner, result";

const valOf = (row: QuestionRow): Question.Val => ({
  ...row,
  through:
    row.through === null ? null : (JSON.parse(row.through) as Question.Through),
});

/** Those still open, the oldest first. */
function selectOpen(sql: SqlStorage): readonly Question.Val[] {
  return sql
    .exec<QuestionRow>(
      "SELECT " +
        COLUMNS +
        " FROM Question INDEXED BY QuestionOpen WHERE endedAt IS NULL ORDER BY askedAt",
    )
    .toArray()
    .map(valOf);
}

function select(sql: SqlStorage, id: string): Question.Val | undefined {
  return sql
    .exec<QuestionRow>("SELECT " + COLUMNS + " FROM Question WHERE id = ?", id)
    .toArray()
    .map(valOf)[0];
}

function selectStep(
  sql: SqlStorage,
  session: string,
  step: string,
): Question.Val | undefined {
  return sql
    .exec<QuestionRow>(
      "SELECT " + COLUMNS + " FROM Question WHERE session = ? AND step = ?",
      session,
      step,
    )
    .toArray()
    .map(valOf)[0];
}

/** The newest `most` that ended, the latest first. */
function selectEnded(sql: SqlStorage, most: number): readonly Question.Val[] {
  const of = (answered: 0 | 1): readonly Question.Val[] =>
    sql
      .exec<QuestionRow>(
        "SELECT " +
          COLUMNS +
          " FROM Question INDEXED BY QuestionEnded WHERE endedAt IS NOT NULL AND (answeredBy IS NOT NULL) = ? " +
          "ORDER BY endedAt DESC LIMIT ?",
        answered,
        most,
      )
      .toArray()
      .map(valOf);
  return [...of(0), ...of(1)]
    .toSorted((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    .slice(0, most);
}

type Asked = Pick<
  Question.Val,
  | "id"
  | "session"
  | "live"
  | "step"
  | "tool"
  | "input"
  | "digest"
  | "hidden"
  | "reason"
  | "folder"
  | "helper"
  | "askedAt"
  | "firstAskedAt"
  | "whose"
  | "same"
  | "runner"
>;

function insert(sql: SqlStorage, q: Asked): void {
  sql.exec(
    "INSERT INTO Question (id, session, live, step, tool, input, digest, hidden, reason, folder, helper, askedAt, firstAskedAt, whose, same, runner) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    q.id,
    q.session,
    q.live,
    q.step,
    q.tool,
    q.input,
    q.digest,
    q.hidden,
    q.reason,
    q.folder,
    q.helper,
    q.askedAt,
    q.firstAskedAt,
    q.whose,
    q.same,
    q.runner,
  );
}

const LATE = "endedAt IS NOT NULL AND (input IS NOT NULL OR words IS NOT NULL)";

/** Those that ended and keep something: the ones that can still be answered, and the answers of those that were. */
function selectLate(sql: SqlStorage): readonly Question.Val[] {
  return sql
    .exec<QuestionRow>(
      "SELECT " +
        COLUMNS +
        " FROM Question INDEXED BY QuestionLate WHERE " +
        LATE +
        " ORDER BY askedAt",
    )
    .toArray()
    .map(valOf);
}

/** Its session is over for it, and it can still be answered: what was asked stays, and an answer nobody took doesn't. */
function endLate(
  sql: SqlStorage,
  id: string,
  ended: "left" | "expired",
  at: number,
): void {
  sql.exec(
    "UPDATE Question SET ended = ?, endedAt = ?, missedAt = coalesce(answeredAt, missedAt), answer = NULL, words = NULL, " +
      "answeredBy = NULL, through = NULL, answeredAt = NULL WHERE id = ? AND endedAt IS NULL AND takenAt IS NULL",
    ended,
    at,
    id,
  );
}

/** One that ran out while its session was up: that has gone too now. */
function setLeft(sql: SqlStorage, id: string): void {
  sql.exec(
    "UPDATE Question SET ended = 'left' WHERE id = ? AND ended = 'expired' AND input IS NOT NULL",
    id,
  );
}

/** Answered late: what was asked goes, and the answer stays for the step, should it be asked again there. */
function setLateAnswer(
  sql: SqlStorage,
  id: string,
  a: {
    readonly ended: "told" | "refused";
    readonly answer: "reply" | "no";
    readonly words: string | null;
    readonly by: number;
    readonly through: Question.Through;
    readonly at: number;
  },
): void {
  sql.exec(
    "UPDATE Question SET ended = ?, input = NULL, reason = NULL, folder = NULL, helper = NULL, answer = ?, words = ?, " +
      "answeredBy = ?, through = ?, answeredAt = ?, missedAt = NULL, lateAt = ?, endedAt = ? " +
      "WHERE id = ? AND endedAt IS NOT NULL AND input IS NOT NULL",
    a.ended,
    a.answer,
    a.words,
    a.by,
    JSON.stringify(a.through),
    a.at,
    a.at,
    a.at,
    id,
  );
}

/**
 * One answered late, whose step was asked again and whose window then didn't take the answer: over as it was, with the
 * answer there for the next time its step is asked. Its person has answered, and the agent has the message.
 */
function setToldAgain(sql: SqlStorage, id: string): void {
  sql.exec(
    "UPDATE Question SET ended = iif(words IS NULL, 'refused', 'told'), endedAt = lateAt, answeredAt = lateAt, " +
      "input = NULL, live = NULL WHERE id = ? AND lateAt IS NOT NULL AND takenAt IS NULL AND endedAt IS NULL",
    id,
  );
}

/** What's kept of one that ended goes: nobody answers it now, and no step comes back for its answer. */
function forget(sql: SqlStorage, id: string): void {
  sql.exec(
    "UPDATE Question SET input = NULL, words = NULL, reason = NULL, folder = NULL, helper = NULL " +
      "WHERE id = ? AND endedAt IS NOT NULL",
    id,
  );
}

/** One its session fell asleep on has ended where it was asked, as `ended`: what's kept of it goes. */
function endThere(
  sql: SqlStorage,
  id: string,
  ended: Question.Said,
  at: number,
): void {
  sql.exec(
    "UPDATE Question SET ended = ?, endedAt = ?, input = NULL, words = NULL, reason = NULL, folder = NULL, helper = NULL " +
      "WHERE id = ? AND endedAt IS NOT NULL",
    ended,
    at,
    id,
  );
}

/**
 * Its step is asked again after all, from the window's generation `live`: it stands again under its own id, from `now`,
 * with the answer it was given meanwhile, if any, there to take.
 */
function revive(
  sql: SqlStorage,
  id: string,
  q: { readonly input: string; readonly live: number | null },
  now: number,
): void {
  sql.exec(
    "UPDATE Question SET ended = NULL, endedAt = NULL, input = ?, live = ?, firstAskedAt = coalesce(firstAskedAt, askedAt), " +
      "askedAt = ?, answeredAt = iif(answer IS NULL, NULL, ?) WHERE id = ? AND endedAt IS NOT NULL AND takenAt IS NULL",
    q.input,
    q.live,
    now,
    now,
    id,
  );
}

function remove(sql: SqlStorage, id: string): void {
  sql.exec("DELETE FROM Question WHERE id = ?", id);
}

function setAnswer(
  sql: SqlStorage,
  id: string,
  a: {
    readonly answer: Question.Answer;
    readonly words: string | null;
    readonly by: number;
    readonly through: Question.Through;
    readonly at: number;
  },
): void {
  sql.exec(
    "UPDATE Question SET answer = ?, words = ?, answeredBy = ?, through = ?, answeredAt = ?, missedAt = NULL " +
      "WHERE id = ? AND takenAt IS NULL AND endedAt IS NULL",
    a.answer,
    a.words,
    a.by,
    JSON.stringify(a.through),
    a.at,
    id,
  );
}

/** The answer given at `answeredAt` wasn't taken: it's gone, its words with it. Never one that was taken. */
function withdraw(sql: SqlStorage, id: string, answeredAt: number): void {
  sql.exec(
    "UPDATE Question SET answer = NULL, words = NULL, answeredBy = NULL, through = NULL, answeredAt = NULL, " +
      "missedAt = answeredAt WHERE id = ? AND answeredAt = ? AND takenAt IS NULL AND endedAt IS NULL",
    id,
    answeredAt,
  );
}

function setTaken(sql: SqlStorage, id: string, at: number): void {
  sql.exec(
    "UPDATE Question SET takenAt = ? WHERE id = ? AND takenAt IS NULL",
    at,
    id,
  );
}

/**
 * It's over: how, and everything that was asked and said goes. An answer nobody took wasn't one. Then, of those
 * that ended, answered or not each by their own count, only the newest are kept: an agent opens questions
 * itself, and must not push out who allowed what.
 */
function end(
  sql: SqlStorage,
  id: string,
  ended: Question.Ended,
  at: number,
): void {
  sql.exec(
    "UPDATE Question SET ended = ?, endedAt = ?, input = NULL, words = NULL, reason = NULL, folder = NULL, helper = NULL, " +
      "answer = iif(takenAt IS NULL, NULL, answer), through = iif(takenAt IS NULL, NULL, through), " +
      "answeredAt = iif(takenAt IS NULL, NULL, answeredAt), answeredBy = iif(takenAt IS NULL, NULL, answeredBy) " +
      "WHERE id = ? AND endedAt IS NULL",
    ended,
    at,
    id,
  );
  for (const answered of [0, 1])
    sql.exec(
      "DELETE FROM Question WHERE id IN (SELECT id FROM Question INDEXED BY QuestionEnded " +
        "WHERE endedAt IS NOT NULL AND (answeredBy IS NOT NULL) = ? ORDER BY endedAt DESC LIMIT -1 OFFSET ?)",
      answered,
      Question.KEPT,
    );
}

/** The plugin says after all how one ended that githost gave up on. */
/** How its step went, once it was allowed here and ran: the first word stands. Whether anything changed. */
function setResult(
  sql: SqlStorage,
  id: string,
  result: Question.Result,
): boolean {
  return (
    sql.exec(
      "UPDATE Question SET result = ? WHERE id = ? AND ended = 'allowed' AND result IS NULL",
      result,
      id,
    ).rowsWritten > 0
  );
}

function setEnded(sql: SqlStorage, id: string, ended: Question.Said): void {
  sql.exec(
    "UPDATE Question SET ended = ? WHERE id = ? AND ended = 'unknown'",
    ended,
    id,
  );
}

type NoticeRow = {
  readonly [K in keyof Question.Notice]: Question.Notice[K] extends boolean
    ? number
    : Question.Notice[K];
};

/** Everybody told, or to be: one person, and one before them where the agent changed hands. */
function selectNotices(sql: SqlStorage): readonly Question.Notice[] {
  return sql
    .exec<NoticeRow>("SELECT person, at, title, sent, over FROM QuestionNotice")
    .toArray()
    .map((n) => ({ ...n, sent: n.sent === 1, over: n.over === 1 }));
}

function setNotice(sql: SqlStorage, n: Question.Notice): void {
  sql.exec(
    "INSERT OR REPLACE INTO QuestionNotice (person, at, title, sent, over) VALUES (?, ?, ?, ?, ?)",
    n.person,
    n.at,
    n.title,
    n.sent ? 1 : 0,
    n.over ? 1 : 0,
  );
}

function deleteNotice(sql: SqlStorage, person: number): void {
  sql.exec("DELETE FROM QuestionNotice WHERE person = ?", person);
}

export {
  deleteNotice,
  end,
  endLate,
  endThere,
  forget,
  insert,
  questionMigrations as migrations,
  remove,
  revive,
  select,
  selectEnded,
  selectLate,
  selectNotices,
  selectOpen,
  selectStep,
  setAnswer,
  setEnded,
  setResult,
  setLateAnswer,
  setLeft,
  setNotice,
  setTaken,
  setToldAgain,
  withdraw,
};
