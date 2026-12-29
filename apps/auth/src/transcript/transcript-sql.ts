// The transcript aspect's DO SQL (migrations/transcript), at an agent's own
// object. Every
// statement reads by a key or an index, or a page.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0004 from "../../migrations/transcript/0004-tables.sql";
import migration0005 from "../../migrations/transcript/0005-tail-on-row.sql";
import migration0006 from "../../migrations/transcript/0006-changes.sql";
import migration0007 from "../../migrations/transcript/0007-last-byte.sql";
import migration0008 from "../../migrations/transcript/0008-gone-with.sql";
import migration0009 from "../../migrations/transcript/0009-last-said.sql";
import migration0010 from "../../migrations/transcript/0010-whole-given.sql";
import migration0011 from "../../migrations/transcript/0011-pictures.sql";
import migration0012 from "../../migrations/transcript/0012-subagents.sql";
import migration0013 from "../../migrations/transcript/0013-answers.sql";
import migration0014 from "../../migrations/transcript/0014-tasks.sql";
import migration0015 from "../../migrations/transcript/0015-kept-back.sql";
import migration0016 from "../../migrations/transcript/0016-last-words.sql";
import migration0017 from "../../migrations/transcript/0017-given.sql";
import migration0018 from "../../migrations/transcript/0018-answer-pictures.sql";
import goes0001 from "../../migrations/transcript-goes/0001-goes-at.sql";
import * as Transcript from "./transcript.ts";
import type { LastSaid } from "./transcript-answers.ts";
import * as AnswersSql from "./transcript-answers-sql.ts";
import * as PicturesSql from "./transcript-pictures-sql.ts";
import * as SubagentsSql from "./transcript-subagents-sql.ts";
import * as TasksSql from "./transcript-tasks-sql.ts";

/** The transcript aspect's migrations, spread into the Domain's list. Append only. */
const transcriptMigrations: readonly Migration[] = [
  { aspect: "transcript", version: 4, name: "tables", sql: migration0004 },
  { aspect: "transcript", version: 5, name: "tail-on-row", sql: migration0005 },
  { aspect: "transcript", version: 6, name: "changes", sql: migration0006 },
  { aspect: "transcript", version: 7, name: "last-byte", sql: migration0007 },
  { aspect: "transcript", version: 8, name: "gone-with", sql: migration0008 },
  { aspect: "transcript", version: 9, name: "last-said", sql: migration0009 },
  {
    aspect: "transcript",
    version: 10,
    name: "whole-given",
    sql: migration0010,
  },
  { aspect: "transcript", version: 11, name: "pictures", sql: migration0011 },
  { aspect: "transcript", version: 12, name: "subagents", sql: migration0012 },
  { aspect: "transcript", version: 13, name: "answers", sql: migration0013 },
  { aspect: "transcript", version: 14, name: "tasks", sql: migration0014 },
  { aspect: "transcript", version: 15, name: "kept-back", sql: migration0015 },
  { aspect: "transcript", version: 16, name: "last-words", sql: migration0016 },
  { aspect: "transcript", version: 17, name: "given", sql: migration0017 },
  {
    aspect: "transcript",
    version: 18,
    name: "answer-pictures",
    sql: migration0018,
  },
  // When one is let go, if ever (githost#765): a column of Transcript, an aspect of its own.
  { aspect: "transcript-goes", version: 1, name: "goes-at", sql: goes0001 },
];

const COLUMNS =
  "accountId, session, bytes, keptFrom, parts, finalAt, keepDays, runFrom, deletedAt";
const PART_COLUMNS = "start, length, objectKey";
/**
 * The parts from the one holding a byte on, given the account (?1), the session (?2) and the byte (?3).
 * Parts follow one another, so the one holding it is the last to start at or before it: found by the
 * key, where its end alone would read every part before it.
 */
const PARTS_FROM =
  " FROM TranscriptPart WHERE accountId = ?1 AND session = ?2 AND start >= coalesce(" +
  "(SELECT max(start) FROM TranscriptPart WHERE accountId = ?1 AND session = ?2 AND start <= ?3), 0) " +
  "AND start + length > ?3 ";

function selectTranscript(
  sql: SqlStorage,
  ref: Transcript.Ref,
): Transcript.Val | undefined {
  return sql
    .exec<Transcript.Val>(
      "SELECT " +
        COLUMNS +
        " FROM Transcript WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.session,
    )
    .toArray()[0];
}

/** A key to delete from R2 once `after` passes, and any others that go `also`, in its one row. */
function markGone(
  sql: SqlStorage,
  accountId: number,
  objectKey: string,
  after: number,
  also: readonly string[] = [],
): void {
  sql
    .exec(
      "INSERT INTO TranscriptGone (accountId, objectKey, after, also) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (accountId, objectKey) DO NOTHING RETURNING objectKey",
      accountId,
      objectKey,
      after,
      also.length === 0 ? null : JSON.stringify(also),
    )
    .toArray();
}

/** When the newest line here was written; undefined where that isn't known, or none is left to read. */
function selectLastSaid(
  sql: SqlStorage,
  ref: Transcript.Ref,
): number | undefined {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT lastSaidAt AS at FROM Transcript WHERE accountId = ? AND session = ? AND deletedAt IS NULL",
        ref.accountId,
        ref.session,
      )
      .toArray()[0]?.at ?? undefined
  );
}

/** Where the last thing its agent said is; undefined where nothing here says. */
function selectLastWords(sql: SqlStorage, ref: Transcript.Ref): LastSaid {
  const row = sql
    .exec<{
      at: number | null;
      start: number | null;
      length: number | null;
      remindedAt: number | null;
      inReminder: number;
      givenAt: number | null;
    }>(
      "SELECT wordsAt AS at, wordsStart AS start, wordsLength AS length, remindedAt, inReminder, givenAt FROM Transcript " +
        "WHERE accountId = ? AND session = ? AND deletedAt IS NULL",
      ref.accountId,
      ref.session,
    )
    .toArray()[0];
  if (row === undefined) return NOTHING_SAID;
  return {
    words:
      row.at === null || row.start === null || row.length === null
        ? undefined
        : { at: row.at, start: row.start, length: row.length },
    remindedAt: row.remindedAt ?? undefined,
    inReminder: REMINDERS[row.inReminder],
    givenAt: row.givenAt ?? undefined,
  };
}

/** What `inReminder` says, by its number. */
const REMINDERS: readonly LastSaid["inReminder"][] = [
  undefined,
  "status",
  "goal",
];

const NOTHING_SAID: LastSaid = {
  words: undefined,
  remindedAt: undefined,
  inReminder: undefined,
  givenAt: undefined,
};

/** What stayed on the session's computer: from when, and until; `to` null while it stays still. */
interface KeptBack {
  readonly from: number;
  readonly to: number | null;
}

/** What of it stayed on its computer, undefined for none that it said; and when its newest line here was written. */
function selectKeptBack(
  sql: SqlStorage,
  ref: Transcript.Ref,
): {
  readonly keptBack: KeptBack | undefined;
  readonly lastSaidAt: number | undefined;
} {
  const row = sql
    .exec<{ at: number | null; since: number | null; until: number | null }>(
      "SELECT lastSaidAt AS at, keptBackFrom AS since, keptBackTo AS until FROM Transcript " +
        "WHERE accountId = ? AND session = ? AND deletedAt IS NULL",
      ref.accountId,
      ref.session,
    )
    .toArray()[0];
  const from = row?.since ?? undefined;
  return {
    keptBack: from === undefined ? undefined : { from, to: row?.until ?? null },
    lastSaidAt: row?.at ?? undefined,
  };
}

function setKeptBack(
  sql: SqlStorage,
  ref: Transcript.Ref,
  { from, to }: KeptBack,
): void {
  sql
    .exec(
      "UPDATE Transcript SET keptBackFrom = ?, keptBackTo = ? WHERE accountId = ? AND session = ? RETURNING session",
      from,
      to,
      ref.accountId,
      ref.session,
    )
    .toArray();
}

/**
 * Record an append whose bytes are in R2 (none for an empty closing one), checked first by the
 * caller in this transaction. Past MAX_BYTES kept, the oldest parts go (DROP_PER_APPEND at most):
 * how many did.
 */
function appendPart(
  sql: SqlStorage,
  ref: Transcript.Ref,
  part: Transcript.Part,
  final: boolean,
  now: number,
  /** Its last bytes as stored, for the next append's scan; undefined for an append with no bytes. */
  tail: Uint8Array | undefined,
  /** When its newest line was written; undefined where none in it says. */
  lastSaidAt: number | undefined,
  /** What the agent said last once this is in it. */
  { words, remindedAt, inReminder, givenAt }: LastSaid,
): number {
  if (part.length > 0)
    sql
      .exec(
        "INSERT INTO TranscriptPart (accountId, session, " +
          PART_COLUMNS +
          ") VALUES (?, ?, ?, ?, ?) RETURNING start",
        ref.accountId,
        ref.session,
        part.start,
        part.length,
        part.objectKey,
      )
      .toArray();
  const t = sql
    .exec<Transcript.Val>(
      "INSERT INTO Transcript (" +
        COLUMNS +
        ", tail, tailAt, lastSaidAt, wordsAt, wordsStart, wordsLength, remindedAt, inReminder, givenAt) " +
        "VALUES (?, ?, ?, 0, ?, ?, NULL, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId, session) DO UPDATE SET " +
        "bytes = bytes + excluded.bytes, parts = parts + excluded.parts, finalAt = coalesce(finalAt, excluded.finalAt), " +
        "tail = CASE WHEN excluded.tailAt IS NULL THEN tail ELSE excluded.tail END, " +
        "tailAt = coalesce(excluded.tailAt, tailAt), lastSaidAt = coalesce(excluded.lastSaidAt, lastSaidAt), " +
        "wordsAt = excluded.wordsAt, wordsStart = excluded.wordsStart, wordsLength = excluded.wordsLength, " +
        "remindedAt = excluded.remindedAt, inReminder = excluded.inReminder, " +
        "givenAt = excluded.givenAt " +
        "RETURNING " +
        COLUMNS,
      ref.accountId,
      ref.session,
      part.length,
      part.length > 0 ? 1 : 0,
      final ? now : null,
      tail ?? null,
      tail === undefined ? null : part.start + part.length,
      lastSaidAt ?? null,
      words?.at ?? null,
      words?.start ?? null,
      words?.length ?? null,
      remindedAt ?? null,
      REMINDERS.indexOf(inReminder),
      givenAt ?? null,
    )
    .one();
  // Keep the newest MAX_BYTES: the oldest parts go, their keys to the gone list.
  const end = t.bytes;
  let keptFrom = t.keptFrom;
  let dropped = 0;
  for (const p of sql
    .exec<Transcript.Part>(
      "SELECT " +
        PART_COLUMNS +
        " FROM TranscriptPart WHERE accountId = ? AND session = ? ORDER BY start LIMIT ?",
      ref.accountId,
      ref.session,
      Transcript.DROP_PER_APPEND,
    )
    .toArray()) {
    if (end - keptFrom <= Transcript.MAX_BYTES) break;
    markGone(sql, ref.accountId, p.objectKey, now + Transcript.GONE_GRACE_MS);
    sql
      .exec(
        "DELETE FROM TranscriptPart WHERE accountId = ? AND session = ? AND start = ? RETURNING start",
        ref.accountId,
        ref.session,
        p.start,
      )
      .toArray();
    keptFrom = p.start + p.length;
    dropped++;
  }
  if (dropped > 0)
    sql
      .exec(
        "UPDATE Transcript SET keptFrom = ?, parts = parts - ? WHERE accountId = ? AND session = ? " +
          "RETURNING session",
        keptFrom,
        dropped,
        ref.accountId,
        ref.session,
      )
      .toArray();
  return dropped;
}

/** The part holding byte `from`, or the first after it; undefined past the end. */
function selectPartAt(
  sql: SqlStorage,
  ref: Transcript.Ref,
  from: number,
): Transcript.Part | undefined {
  return sql
    .exec<Transcript.Part>(
      "SELECT " + PART_COLUMNS + PARTS_FROM + "ORDER BY start LIMIT 1",
      ref.accountId,
      ref.session,
      from,
    )
    .toArray()[0];
}

/**
 * A transcript let go, a page at a time: its first `limit` parts' keys to the gone list and their
 * rows deleted (its keptFrom moved past them), and once no part is left, its row too, unless it's
 * to be `kept` (deleted for good while its session is kept: its row refuses what comes later), when
 * its whole goes and the row stays, holding nothing. What its subagents did goes with the last of its
 * parts. How many keys moved: at most `limit` and MAX_SUBAGENTS, so one pass's transaction stays small
 * however many parts it has.
 */
function dropTranscript(
  sql: SqlStorage,
  ref: Transcript.Ref,
  after: number,
  limit: number,
  kept = false,
): number {
  const page = sql
    .exec<{ n: number; last: number | null; end: number | null }>(
      "SELECT count(*) AS n, max(start) AS last, max(start + length) AS end FROM " +
        "(SELECT start, length FROM TranscriptPart WHERE accountId = ? AND session = ? " +
        "ORDER BY start LIMIT ?)",
      ref.accountId,
      ref.session,
      limit,
    )
    .one();
  if (page.last !== null && page.end !== null) {
    sql
      .exec(
        "INSERT INTO TranscriptGone (accountId, objectKey, after) SELECT accountId, objectKey, ? " +
          "FROM TranscriptPart WHERE accountId = ? AND session = ? AND start <= ? " +
          "ON CONFLICT (accountId, objectKey) DO NOTHING RETURNING objectKey",
        after,
        ref.accountId,
        ref.session,
        page.last,
      )
      .toArray();
    sql
      .exec(
        "DELETE FROM TranscriptPart WHERE accountId = ? AND session = ? AND start <= ? RETURNING start",
        ref.accountId,
        ref.session,
        page.last,
      )
      .toArray();
  }
  const left =
    sql
      .exec(
        "SELECT start FROM TranscriptPart WHERE accountId = ? AND session = ? LIMIT 1",
        ref.accountId,
        ref.session,
      )
      .toArray().length > 0;
  if (left || kept)
    sql
      .exec(
        "UPDATE Transcript SET keptFrom = max(keptFrom, ?), parts = parts - ? " +
          "WHERE accountId = ? AND session = ? RETURNING session",
        page.end ?? 0,
        page.n,
        ref.accountId,
        ref.session,
      )
      .toArray();
  if (left) return page.n;
  const subagents = SubagentsSql.drop(sql, ref, after);
  AnswersSql.drop(sql, ref);
  TasksSql.dropAll(sql, ref);
  if (kept) {
    sql
      .exec(
        "UPDATE Transcript SET tail = NULL, tailAt = NULL, goesAt = NULL " +
          "WHERE accountId = ? AND session = ? RETURNING session",
        ref.accountId,
        ref.session,
      )
      .toArray();
    dropWhole(sql, ref, after);
    PicturesSql.drop(sql, ref, after);
  } else {
    sql
      .exec(
        "DELETE FROM Transcript WHERE accountId = ? AND session = ? RETURNING session",
        ref.accountId,
        ref.session,
      )
      .toArray();
    // Its whole object goes with it, a grace later like its parts.
    dropWhole(sql, ref, after);
    PicturesSql.drop(sql, ref, after);
  }
  return page.n + subagents;
}

/**
 * Deleted for good by `by`: its row marked (made, holding nothing, where nothing came yet, so what
 * comes later is still refused), its merge no longer due, and its whole and pictures let go after `after`.
 * Its parts and what its subagents did, if it has any, are due to go now. False when it already was.
 */
function markDeleted(
  sql: SqlStorage,
  ref: Transcript.Ref,
  by: number,
  now: number,
  after: number,
): boolean {
  const marked =
    sql
      .exec(
        "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts, finalAt, keepDays, " +
          "runFrom, mergeDue, deletedAt, deletedBy) VALUES (?, ?, 0, 0, 0, NULL, NULL, 0, 0, ?, ?) " +
          "ON CONFLICT (accountId, session) DO UPDATE SET deletedAt = excluded.deletedAt, " +
          "deletedBy = excluded.deletedBy, mergeDue = 0, tail = NULL, tailAt = NULL, " +
          "changes = NULL, changesAt = NULL, " +
          "goesAt = CASE WHEN parts > 0 OR EXISTS (SELECT 1 FROM TranscriptSubagent s " +
          "WHERE s.accountId = excluded.accountId AND s.session = excluded.session) " +
          "THEN excluded.deletedAt END " +
          "WHERE deletedAt IS NULL RETURNING session",
        ref.accountId,
        ref.session,
        now,
        by,
      )
      .toArray().length > 0;
  if (marked) {
    dropWhole(sql, ref, after);
    PicturesSql.drop(sql, ref, after);
  }
  return marked;
}

/**
 * What its agent had changed and not pushed, replaced whole: its row, made where nothing was sent yet.
 * Never on one deleted for good.
 */
function putChanges(
  sql: SqlStorage,
  ref: Transcript.Ref,
  changes: string,
  now: number,
): void {
  sql
    .exec(
      "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts, finalAt, keepDays, " +
        "runFrom, mergeDue, changes, changesAt) VALUES (?, ?, 0, 0, 0, NULL, NULL, 0, 0, ?, ?) " +
        "ON CONFLICT (accountId, session) DO UPDATE SET changes = excluded.changes, " +
        "changesAt = excluded.changesAt WHERE deletedAt IS NULL RETURNING session",
      ref.accountId,
      ref.session,
      changes,
      now,
    )
    .toArray();
}

/** What was last put, and when; undefined where nothing was. */
function selectChanges(
  sql: SqlStorage,
  ref: Transcript.Ref,
): { readonly changes: string; readonly at: number } | undefined {
  return sql
    .exec<{ changes: string; at: number }>(
      "SELECT changes, changesAt AS at FROM Transcript " +
        "WHERE accountId = ? AND session = ? AND changes IS NOT NULL",
      ref.accountId,
      ref.session,
    )
    .toArray()[0];
}

/** When it was deleted for good, and by whom; undefined where it wasn't. */
function selectDeletion(
  sql: SqlStorage,
  ref: Transcript.Ref,
): { at: number; by: number } | undefined {
  return sql
    .exec<{ at: number; by: number }>(
      "SELECT deletedAt AS at, deletedBy AS by FROM Transcript " +
        "WHERE accountId = ? AND session = ? AND deletedAt IS NOT NULL",
      ref.accountId,
      ref.session,
    )
    .toArray()[0];
}

/** The transcript's last byte as stored, if it ends at `at`; empty otherwise. */
function selectTail(
  sql: SqlStorage,
  ref: Transcript.Ref,
  at: number,
): Uint8Array {
  const row = sql
    .exec<{ tail: ArrayBuffer }>(
      "SELECT tail FROM Transcript WHERE accountId = ? AND session = ? AND tailAt = ? " +
        "AND tail IS NOT NULL",
      ref.accountId,
      ref.session,
      at,
    )
    .toArray()[0];
  return row === undefined ? new Uint8Array(0) : new Uint8Array(row.tail);
}

// ---- The whole transcript (program#390)

const WHOLE_COLUMNS =
  "accountId, session, keptFrom, upTo, objectKey, uploadId, done, etags, askedAt, readyAt, givenAt, failed";

function selectWhole(
  sql: SqlStorage,
  ref: Transcript.Ref,
): Transcript.Whole | undefined {
  return sql
    .exec<Transcript.Whole>(
      "SELECT " +
        WHOLE_COLUMNS +
        " FROM TranscriptWhole WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.session,
    )
    .toArray()[0];
}

/** One whole being assembled, the oldest asked; undefined when none is. */
function selectWholeDue(
  sql: SqlStorage,
  accountId: number,
): Transcript.Whole | undefined {
  return sql
    .exec<Transcript.Whole>(
      "SELECT " +
        WHOLE_COLUMNS +
        " FROM TranscriptWhole WHERE accountId = ? AND readyAt IS NULL AND failed IS NULL " +
        "ORDER BY askedAt LIMIT 1",
      accountId,
    )
    .toArray()[0];
}

/** Let go of the session's whole, if it has one: its object to the gone list after `after`. */
function dropWhole(sql: SqlStorage, ref: Transcript.Ref, after: number): void {
  sql
    .exec(
      "INSERT INTO TranscriptGone (accountId, objectKey, after) SELECT accountId, objectKey, ? " +
        "FROM TranscriptWhole WHERE accountId = ? AND session = ? " +
        "ON CONFLICT (accountId, objectKey) DO NOTHING RETURNING objectKey",
      after,
      ref.accountId,
      ref.session,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM TranscriptWhole WHERE accountId = ? AND session = ? RETURNING session",
      ref.accountId,
      ref.session,
    )
    .toArray();
}

/** A new assembly of the session's whole, in place of any it had (let go after `after`). */
function startWhole(
  sql: SqlStorage,
  whole: Pick<
    Transcript.Whole,
    "accountId" | "session" | "keptFrom" | "upTo" | "objectKey" | "askedAt"
  >,
  after: number,
): void {
  dropWhole(sql, whole, after);
  sql.exec(
    "INSERT INTO TranscriptWhole (accountId, session, keptFrom, upTo, objectKey, askedAt) " +
      "VALUES (?, ?, ?, ?, ?, ?)",
    whole.accountId,
    whole.session,
    whole.keptFrom,
    whole.upTo,
    whole.objectKey,
    whole.askedAt,
  );
}

/** A step put: how far it's done, its upload and etags, and when it was complete (or null). */
function stepWhole(
  sql: SqlStorage,
  w: Pick<Transcript.Whole, "accountId" | "session" | "objectKey">,
  step: {
    readonly done: number;
    readonly uploadId: string | null;
    readonly etags: string;
    readonly readyAt: number | null;
  },
): boolean {
  return (
    sql
      .exec(
        "UPDATE TranscriptWhole SET done = ?, uploadId = ?, etags = ?, readyAt = ? " +
          "WHERE accountId = ? AND session = ? AND objectKey = ? RETURNING session",
        step.done,
        step.uploadId,
        step.etags,
        step.readyAt,
        w.accountId,
        w.session,
        w.objectKey,
      )
      .toArray().length > 0
  );
}

/** It's given to its first reader. */
function giveWhole(sql: SqlStorage, ref: Transcript.Ref, now: number): void {
  sql.exec(
    "UPDATE TranscriptWhole SET givenAt = ? WHERE accountId = ? AND session = ?",
    now,
    ref.accountId,
    ref.session,
  );
}

/** It can't be assembled: `why`. */
function failWhole(
  sql: SqlStorage,
  w: Pick<Transcript.Whole, "accountId" | "session" | "objectKey">,
  why: string,
): void {
  sql
    .exec(
      "UPDATE TranscriptWhole SET failed = ? WHERE accountId = ? AND session = ? AND objectKey = ? " +
        "RETURNING session",
      why,
      w.accountId,
      w.session,
      w.objectKey,
    )
    .toArray();
}

/** The parts holding bytes `from` to `to`, in order, `limit` at most. */
function selectPartsIn(
  sql: SqlStorage,
  ref: Transcript.Ref,
  from: number,
  to: number,
  limit: number,
): Transcript.Part[] {
  return sql
    .exec<Transcript.Part>(
      "SELECT " +
        PART_COLUMNS +
        PARTS_FROM +
        "AND start < ?4 ORDER BY start LIMIT ?5",
      ref.accountId,
      ref.session,
      from,
      to,
      limit,
    )
    .toArray();
}

/** The last `limit` parts with bytes from `from` up to `to`, newest first. */
function selectPartsBack(
  sql: SqlStorage,
  ref: Transcript.Ref,
  from: number,
  to: number,
  limit: number,
): Transcript.Part[] {
  return sql
    .exec<Transcript.Part>(
      "SELECT " +
        PART_COLUMNS +
        PARTS_FROM +
        "AND start < ?4 ORDER BY start DESC LIMIT ?5",
      ref.accountId,
      ref.session,
      from,
      to,
      limit,
    )
    .toArray();
}

/** Set the assembly's mark; true when it wasn't set, so the caller queues the one message. */
function markWhole(sql: SqlStorage, accountId: number, now: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO TranscriptWholeMark (accountId, markedAt) VALUES (?, ?) " +
          "ON CONFLICT (accountId) DO NOTHING RETURNING accountId",
        accountId,
        now,
      )
      .toArray().length > 0
  );
}

function clearWholeMark(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM TranscriptWholeMark WHERE accountId = ? RETURNING accountId",
      accountId,
    )
    .toArray();
}

// ---- Merging

/** The first `limit` parts of the transcript's run (from `runFrom`), small or not, in order. */
function selectRun(
  sql: SqlStorage,
  ref: Transcript.Ref,
  runFrom: number,
  limit: number,
): Transcript.Part[] {
  return sql
    .exec<Transcript.Part>(
      "SELECT " +
        PART_COLUMNS +
        " FROM TranscriptPart WHERE accountId = ? AND session = ? AND start >= ? " +
        "ORDER BY start LIMIT ?",
      ref.accountId,
      ref.session,
      runFrom,
      limit,
    )
    .toArray();
}

/** Whether the transcript is due for a merge. */
function setMergeDue(sql: SqlStorage, ref: Transcript.Ref, due: boolean): void {
  sql
    .exec(
      "UPDATE Transcript SET mergeDue = ?3 WHERE accountId = ?1 AND session = ?2 " +
        "AND mergeDue <> ?3 RETURNING session",
      ref.accountId,
      ref.session,
      due ? 1 : 0,
    )
    .toArray();
}

/** A transcript due for a merge; undefined when none is. */
function selectMergeDue(
  sql: SqlStorage,
  accountId: number,
): string | undefined {
  return sql
    .exec<{ session: string }>(
      "SELECT session FROM Transcript WHERE accountId = ? AND mergeDue = 1 LIMIT 1",
      accountId,
    )
    .toArray()[0]?.session;
}

/** The run begins at `from` at the earliest: what's before it is settled. */
function settleRun(sql: SqlStorage, ref: Transcript.Ref, from: number): void {
  sql
    .exec(
      "UPDATE Transcript SET runFrom = max(runFrom, ?) WHERE accountId = ? AND session = ? " +
        "RETURNING session",
      from,
      ref.accountId,
      ref.session,
    )
    .toArray();
}

/**
 * The merge's object is in R2: if its parts are still the transcript's as planned, their rows become
 * the merged one's (the same bytes at the same offsets), their keys go to the gone list, and the
 * merged key comes off it. The run then begins past the merged part if it isn't small, and past
 * the plan's `settle` if it has one, and it's still due only if what's left of it is long enough. False when the transcript
 * changed under it (its parts dropped or let go meanwhile): nothing changes, and the merged key
 * stays on the gone list. Call it in a transaction.
 */
function swapMerged(
  sql: SqlStorage,
  plan: Transcript.MergePlan,
  after: number,
): boolean {
  const { ref, parts, merged } = plan;
  const first = parts[0];
  const last = parts.at(-1);
  if (first === undefined || last === undefined) return false;
  const now = sql
    .exec<Transcript.Part>(
      "SELECT " +
        PART_COLUMNS +
        " FROM TranscriptPart WHERE accountId = ? AND session = ? AND start >= ? AND start <= ? " +
        "ORDER BY start",
      ref.accountId,
      ref.session,
      first.start,
      last.start,
    )
    .toArray();
  const keyOf = (p: Transcript.Part): string =>
    String(p.start) + ":" + String(p.length) + ":" + p.objectKey;
  if (now.map(keyOf).join("/") !== parts.map(keyOf).join("/")) return false;
  const [gone = first, ...also] = parts;
  markGone(
    sql,
    ref.accountId,
    gone.objectKey,
    after,
    also.map((p) => p.objectKey),
  );
  sql
    .exec(
      "DELETE FROM TranscriptPart WHERE accountId = ? AND session = ? AND start >= ? AND start <= ? " +
        "RETURNING start",
      ref.accountId,
      ref.session,
      first.start,
      last.start,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO TranscriptPart (accountId, session, " +
        PART_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?) RETURNING start",
      ref.accountId,
      ref.session,
      merged.start,
      merged.length,
      merged.objectKey,
    )
    .toArray();
  const settle = Math.max(
    merged.length >= Transcript.SMALL ? merged.start + merged.length : 0,
    plan.settle ?? 0,
  );
  const left = selectRun(
    sql,
    ref,
    Math.max(first.start, settle),
    Transcript.MERGE_AT,
  );
  sql
    .exec(
      "UPDATE Transcript SET parts = parts - ?, runFrom = max(runFrom, ?), mergeDue = ? " +
        "WHERE accountId = ? AND session = ? RETURNING session",
      parts.length - 1,
      settle,
      left.length >= Transcript.MERGE_AT ? 1 : 0,
      ref.accountId,
      ref.session,
    )
    .toArray();
  deleteGone(sql, ref.accountId, [merged.objectKey]);
  return true;
}

/**
 * Set the merge's wake mark. True when it was unset, so the caller enqueues the one
 * transcript/merge message.
 */
function markMerge(sql: SqlStorage, accountId: number, now: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO TranscriptMerge (accountId, markedAt) VALUES (?, ?) " +
          "ON CONFLICT (accountId) DO NOTHING RETURNING accountId",
        accountId,
        now,
      )
      .toArray().length > 0
  );
}

/** A new session's days, before its first append: 0 for none (nothing is taken), null never kept as a row. */
function insertKept(
  sql: SqlStorage,
  ref: Transcript.Ref,
  keepDays: number,
): void {
  sql.exec(
    "INSERT INTO Transcript (" +
      COLUMNS +
      ") VALUES (?, ?, 0, 0, 0, NULL, ?, 0, NULL)",
    ref.accountId,
    ref.session,
    keepDays,
  );
}

/** The transcript/merge message runs: its mark clears first. */
function clearMerge(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM TranscriptMerge WHERE accountId = ? RETURNING accountId",
      accountId,
    )
    .toArray();
}

/**
 * The session ended (null: it goes on again), so its transcript goes its days after, where its program
 * set a number of them. One with none stays; one that keeps nothing (0) stays too, since its row is what
 * refuses a late append. True when that changed.
 */
function setEnded(
  sql: SqlStorage,
  ref: Transcript.Ref,
  endedAt: number | null,
): boolean {
  return (
    sql
      .exec(
        "UPDATE Transcript SET goesAt = ? + keepDays * ? " +
          "WHERE accountId = ? AND session = ? AND keepDays > 0 AND deletedAt IS NULL RETURNING session",
        endedAt,
        Transcript.DAY_MS,
        ref.accountId,
        ref.session,
      )
      .toArray().length > 0
  );
}

/**
 * Transcripts to let go now: their days passed, or they were deleted for good, when what they held goes
 * and the row stays (`kept`, dropTranscript), so a read of it still says so. A page.
 */
function selectDue(
  sql: SqlStorage,
  accountId: number,
  now: number,
  limit: number,
): { readonly session: string; readonly kept: boolean }[] {
  return sql
    .exec<{ session: string; kept: number }>(
      "SELECT session, deletedAt IS NOT NULL AS kept FROM Transcript " +
        "WHERE accountId = ? AND goesAt IS NOT NULL AND goesAt <= ? ORDER BY goesAt LIMIT ?",
      accountId,
      now,
      limit,
    )
    .toArray()
    .map((r) => ({ session: r.session, kept: r.kept === 1 }));
}

/** Have up to `limit` transcripts not due yet go at `now`: how many. Never one deleted for good, which holds nothing. */
function makeDue(
  sql: SqlStorage,
  accountId: number,
  now: number,
  limit: number,
): number {
  return sql
    .exec(
      "UPDATE Transcript SET goesAt = ?2 WHERE accountId = ?1 AND session IN (SELECT session FROM Transcript " +
        "WHERE accountId = ?1 AND deletedAt IS NULL AND (goesAt IS NULL OR goesAt > ?2) LIMIT ?3) RETURNING session",
      accountId,
      now,
      limit,
    )
    .toArray().length;
}

/** When the next transcript falls due to go; null when none will. */
function nextExpiry(sql: SqlStorage, accountId: number): number | null {
  return (
    sql
      .exec<{ goesAt: number }>(
        "SELECT goesAt FROM Transcript WHERE accountId = ? AND goesAt IS NOT NULL ORDER BY goesAt LIMIT 1",
        accountId,
      )
      .toArray()[0]?.goesAt ?? null
  );
}

/** Gone rows past their grace, up to `limit` keys in all. */
function selectGoneDue(
  sql: SqlStorage,
  accountId: number,
  now: number,
  limit: number,
): Transcript.Gone[] {
  const due: Transcript.Gone[] = [];
  let keys = 0;
  for (const row of sql.exec<{ objectKey: string; also: string }>(
    "SELECT objectKey, coalesce(also, '[]') AS also FROM TranscriptGone " +
      "WHERE accountId = ? AND after <= ? ORDER BY after LIMIT ?",
    accountId,
    now,
    limit,
  )) {
    const also = JSON.parse(row.also) as readonly string[];
    keys += 1 + also.length;
    // The rest is still due, so the next pass is due at once.
    if (keys > limit) break;
    due.push({ objectKey: row.objectKey, also });
  }
  return due;
}

/** Gone rows by their own keys, deleted from R2 (or kept after all): off the list. */
function deleteGone(
  sql: SqlStorage,
  accountId: number,
  keys: readonly string[],
): void {
  if (keys.length === 0) return;
  sql
    .exec(
      "DELETE FROM TranscriptGone WHERE accountId = ? AND objectKey IN (SELECT value FROM json_each(?)) " +
        "RETURNING objectKey",
      accountId,
      JSON.stringify(keys),
    )
    .toArray();
}

/** When the next gone key's grace ends; null when there are none. */
function nextGone(sql: SqlStorage, accountId: number): number | null {
  return sql
    .exec<{ at: number | null }>(
      "SELECT min(after) AS at FROM TranscriptGone WHERE accountId = ?",
      accountId,
    )
    .one().at;
}

function selectRetention(
  sql: SqlStorage,
  accountId: number,
): Transcript.Retention | undefined {
  return sql
    .exec<Transcript.Retention>(
      "SELECT accountId, dueAt, generation FROM TranscriptRetention WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

function upsertRetention(sql: SqlStorage, mark: Transcript.Retention): void {
  sql
    .exec(
      "INSERT INTO TranscriptRetention (accountId, dueAt, generation) VALUES (?, ?, ?) " +
        "ON CONFLICT (accountId) DO UPDATE SET dueAt = excluded.dueAt, generation = excluded.generation " +
        "RETURNING accountId",
      mark.accountId,
      mark.dueAt,
      mark.generation,
    )
    .toArray();
}

function deleteRetention(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM TranscriptRetention WHERE accountId = ? RETURNING accountId",
      accountId,
    )
    .toArray();
}

export type { KeptBack };
export {
  makeDue,
  selectKeptBack,
  setKeptBack,
  selectTail,
  clearWholeMark,
  markDeleted,
  dropWhole,
  failWhole,
  giveWhole,
  markWhole,
  selectPartsIn,
  selectWhole,
  selectWholeDue,
  startWhole,
  stepWhole,
  transcriptMigrations as migrations,
  appendPart,
  insertKept,
  clearMerge,
  markMerge,
  selectMergeDue,
  selectRun,
  setMergeDue,
  settleRun,
  swapMerged,
  deleteGone,
  deleteRetention,
  dropTranscript,
  putChanges,
  selectChanges,
  markGone,
  nextExpiry,
  nextGone,
  selectDeletion,
  selectDue,
  setEnded,
  selectGoneDue,
  selectPartAt,
  selectPartsBack,
  selectRetention,
  selectLastSaid,
  selectLastWords,
  selectTranscript as select,
  upsertRetention,
};
