// The permission aspect's DO SQL (migrations/permission), at an agent's own object: at most Permission.MAX_OPEN open,
// and at most twice Question.KEPT that ended, with none of their words.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/permission/0001-tables.sql";
import migration0002 from "../../migrations/permission/0002-line.sql";
import migration0003 from "../../migrations/permission/0003-computer.sql";
import migration0004 from "../../migrations/permission/0004-held.sql";
import migration0005 from "../../migrations/permission/0005-result.sql";
import type * as Permission from "./permission.ts";
import * as Question from "./question.ts";

/** The permission aspect's migrations, spread into the Domain's list. Append only. */
const permissionMigrations: readonly Migration[] = [
  { aspect: "permission", version: 1, name: "tables", sql: migration0001 },
  { aspect: "permission", version: 2, name: "line", sql: migration0002 },
  { aspect: "permission", version: 3, name: "computer", sql: migration0003 },
  { aspect: "permission", version: 4, name: "held", sql: migration0004 },
  { aspect: "permission", version: 5, name: "result", sql: migration0005 },
];

type PermissionRow = {
  readonly [K in keyof Permission.Val]: K extends "through"
    ? string | null
    : Permission.Val[K];
};

const COLUMNS =
  "id, session, helper, tool, input, digest, same, reason, rule, folder, askedAt, answer, answeredBy, through, " +
  "openedWith, answeredAt, usedStep, usedAt, ended, endedAt, runner, whose, result";

const valOf = (row: PermissionRow): Permission.Val => ({
  ...row,
  through:
    row.through === null ? null : (JSON.parse(row.through) as Question.Through),
});

/** Those nobody has answered, and the yeses that still stand, the oldest first. */
function selectOpen(sql: SqlStorage): readonly Permission.Val[] {
  return sql
    .exec<PermissionRow>(
      "SELECT " +
        COLUMNS +
        " FROM Permission INDEXED BY PermissionOpen WHERE endedAt IS NULL ORDER BY askedAt",
    )
    .toArray()
    .map(valOf);
}

/** Whether a step it was refused waits for somebody's answer. */
function someUnanswered(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM Permission INDEXED BY PermissionOpen WHERE endedAt IS NULL AND answer IS NULL LIMIT 1",
      )
      .toArray().length > 0
  );
}

function select(sql: SqlStorage, id: string): Permission.Val | undefined {
  return sql
    .exec<PermissionRow>(
      "SELECT " + COLUMNS + " FROM Permission WHERE id = ?",
      id,
    )
    .toArray()
    .map(valOf)[0];
}

/** Those still open for the step `same` stands for: one not used yet at most for a computer, and any used whose end nobody has said. */
function selectSame(sql: SqlStorage, same: string): readonly Permission.Val[] {
  return sql
    .exec<PermissionRow>(
      "SELECT " +
        COLUMNS +
        " FROM Permission INDEXED BY PermissionSame WHERE same = ? AND endedAt IS NULL",
      same,
    )
    .toArray()
    .map(valOf);
}

/** Who last said no to the step `same` stands for, and when. */
function selectNo(
  sql: SqlStorage,
  same: string,
): { readonly by: number; readonly at: number } | undefined {
  return sql
    .exec<{ by: number; at: number }>(
      'SELECT answeredBy AS "by", answeredAt AS at FROM Permission INDEXED BY PermissionSame ' +
        "WHERE same = ? AND endedAt IS NOT NULL ORDER BY endedAt DESC LIMIT 1",
      same,
    )
    .toArray()[0];
}

/** The newest `most` that ended, the latest first. */
function selectEnded(sql: SqlStorage, most: number): readonly Permission.Val[] {
  const of = (answered: 0 | 1): readonly Permission.Val[] =>
    sql
      .exec<PermissionRow>(
        "SELECT " +
          COLUMNS +
          " FROM Permission INDEXED BY PermissionEnded WHERE endedAt IS NOT NULL AND (answeredBy IS NOT NULL) = ? " +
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
  Permission.Val,
  | "id"
  | "session"
  | "helper"
  | "tool"
  | "input"
  | "digest"
  | "same"
  | "reason"
  | "rule"
  | "folder"
  | "askedAt"
  | "runner"
  | "whose"
>;

function insert(sql: SqlStorage, q: Asked): void {
  sql.exec(
    "INSERT INTO Permission (id, session, helper, tool, input, digest, same, reason, rule, folder, askedAt, runner, whose) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    q.id,
    q.session,
    q.helper,
    q.tool,
    q.input,
    q.digest,
    q.same,
    q.reason,
    q.rule,
    q.folder,
    q.askedAt,
    q.runner,
    q.whose,
  );
}

function setAnswer(
  sql: SqlStorage,
  id: string,
  a: {
    readonly answer: "yes" | "no";
    readonly by: number;
    readonly through: Question.Through;
    readonly openedWith: string | null;
    readonly at: number;
  },
): void {
  sql.exec(
    "UPDATE Permission SET answer = ?, answeredBy = ?, through = ?, openedWith = ?, answeredAt = ? " +
      "WHERE id = ? AND answer IS NULL AND endedAt IS NULL",
    a.answer,
    a.by,
    JSON.stringify(a.through),
    a.openedWith,
    a.at,
    id,
  );
}

/** Its yes is used, by one step for good. */
function setUsed(sql: SqlStorage, id: string, step: string, at: number): void {
  sql.exec(
    "UPDATE Permission SET usedStep = ?, usedAt = ? WHERE id = ? AND answer = 'yes' AND usedStep IS NULL AND endedAt IS NULL",
    step,
    at,
    id,
  );
}

/**
 * It's over: how, and everything that was asked goes. What it's the same as stays after a no alone. Then only the
 * newest of those that ended are kept, answered or not each by their own count, as QuestionSql.end's.
 */
const end = (
  sql: SqlStorage,
  id: string,
  ended: Question.Ended,
  at: number,
): void => endAll(sql, [id], ended, at);

/** Several at once, as `end` ends one: what's kept is looked at once for them all. */
function endAll(
  sql: SqlStorage,
  ids: readonly string[],
  ended: Question.Ended,
  at: number,
): void {
  sql.exec(
    "UPDATE Permission SET ended = ?, endedAt = ?, input = NULL, reason = NULL, rule = NULL, folder = NULL, " +
      "helper = NULL, openedWith = NULL, same = iif(answer = 'no', same, NULL) " +
      "WHERE id IN (SELECT value FROM json_each(?)) AND endedAt IS NULL",
    ended,
    at,
    JSON.stringify(ids),
  );
  for (const answered of [0, 1])
    sql.exec(
      "DELETE FROM Permission WHERE id IN (SELECT id FROM Permission INDEXED BY PermissionEnded " +
        "WHERE endedAt IS NOT NULL AND (answeredBy IS NOT NULL) = ? ORDER BY endedAt DESC LIMIT -1 OFFSET ?)",
      answered,
      Question.KEPT,
    );
}

/** How its step went, once it was allowed here and ran: the first word stands. Whether anything changed. */
function setResult(
  sql: SqlStorage,
  id: string,
  result: Question.Result,
): boolean {
  return (
    sql.exec(
      "UPDATE Permission SET result = ? WHERE id = ? AND ended = 'allowed' AND result IS NULL",
      result,
      id,
    ).rowsWritten > 0
  );
}

/** The plugin says after all how one ended that githost gave up on. */
function setEnded(sql: SqlStorage, id: string, ended: Question.Said): void {
  sql.exec(
    "UPDATE Permission SET ended = ? WHERE id = ? AND ended = 'unknown'",
    ended,
    id,
  );
}

type LineRow = {
  readonly [K in keyof Permission.Line]: Permission.Line[K] extends boolean
    ? number
    : Permission.Line[K];
};

/** Everybody whose Inbox has the line, or is to hear that it's over: one person, and one before them where the agent changed hands. */
function selectLines(sql: SqlStorage): readonly Permission.Line[] {
  return sql
    .exec<LineRow>(
      "SELECT person, at, ask, digest, waits, rung, sent FROM PermissionLine",
    )
    .toArray()
    .map((l) => ({ ...l, sent: l.sent === 1 }));
}

function setLine(sql: SqlStorage, l: Permission.Line): void {
  sql.exec(
    "INSERT OR REPLACE INTO PermissionLine (person, at, ask, digest, waits, rung, sent) VALUES (?, ?, ?, ?, ?, ?, ?)",
    l.person,
    l.at,
    l.ask,
    l.digest,
    l.waits,
    l.rung,
    l.sent ? 1 : 0,
  );
}

function deleteLine(sql: SqlStorage, person: number): void {
  sql.exec("DELETE FROM PermissionLine WHERE person = ?", person);
}

export {
  deleteLine,
  end,
  endAll,
  insert,
  permissionMigrations as migrations,
  select,
  selectEnded,
  selectLines,
  selectNo,
  selectOpen,
  selectSame,
  setAnswer,
  setEnded,
  setResult,
  setLine,
  setUsed,
  someUnanswered,
};
