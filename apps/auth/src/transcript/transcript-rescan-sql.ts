// The transcript-rescan aspect's DO SQL (migrations/transcript-rescan/), at an agent's own object:
// the one rescan of its stored transcripts, its cursor and what it found (transcript-rescan-ops.ts),
// and the holders it found outside the agent's chain. Every statement reads or writes the one row by
// its key, or the holders' rows by their key, a bounded number of them.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/transcript-rescan/0001-initial.sql";
import migration0002 from "../../migrations/transcript-rescan/0002-holders.sql";
import type * as Transcript from "./transcript.ts";

/** The transcript-rescan aspect's migrations, spread into the Domain's list. Append only. */
const rescanMigrations: readonly Migration[] = [
  {
    aspect: "transcript-rescan",
    version: 1,
    name: "initial",
    sql: migration0001,
  },
  {
    aspect: "transcript-rescan",
    version: 2,
    name: "holders",
    sql: migration0002,
  },
];

const COLUMNS =
  "accountId, session, at, tail, startedAt, doneAt, redacted, ended, holdersPast, holdersClear";

/** The row as DO SQL reads it: its tail an ArrayBuffer. */
type RescanRow = Omit<Transcript.Rescan, "tail"> & { tail: ArrayBuffer };

function fromRow(row: RescanRow): Transcript.Rescan {
  return { ...row, tail: new Uint8Array(row.tail) };
}

function selectRescan(
  sql: SqlStorage,
  accountId: number,
): Transcript.Rescan | undefined {
  const row = sql
    .exec<RescanRow>(
      "SELECT " + COLUMNS + " FROM TranscriptRescan WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** A fresh rescan, from before the first session, in place of any before it, its last one's holders let go
 * by its steps (clearHolders) before it records any. */
function startRescan(
  sql: SqlStorage,
  accountId: number,
  now: number,
): Transcript.Rescan {
  return fromRow(
    sql
      .exec<RescanRow>(
        "INSERT INTO TranscriptRescan (" +
          COLUMNS +
          ") VALUES (?, '', 0, ?, ?, NULL, 0, 0, 0, 1) ON CONFLICT (accountId) DO UPDATE SET " +
          "session = excluded.session, at = excluded.at, tail = excluded.tail, " +
          "startedAt = excluded.startedAt, doneAt = NULL, redacted = 0, ended = 0, " +
          "holdersPast = 0, holdersClear = 1 RETURNING " +
          COLUMNS,
        accountId,
        new Uint8Array(0),
        now,
      )
      .one(),
  );
}

/** One part scanned: the cursor moves to `session`'s `at`, with its tail, and the counts add up. */
function advanceRescan(
  sql: SqlStorage,
  accountId: number,
  step: {
    readonly session: string;
    readonly at: number;
    readonly tail: Uint8Array;
    readonly redacted: number;
    readonly ended: number;
    readonly holdersPast?: number | undefined;
  },
): void {
  sql
    .exec(
      "UPDATE TranscriptRescan SET session = ?, at = ?, tail = ?, redacted = redacted + ?, " +
        "ended = ended + ?, holdersPast = holdersPast + ? WHERE accountId = ? AND doneAt IS NULL " +
        "RETURNING accountId",
      step.session,
      step.at,
      step.tail,
      step.redacted,
      step.ended,
      step.holdersPast ?? 0,
      accountId,
    )
    .toArray();
}

/** Record each (holder, kind) pair, once: a row each, the caller bounding how many. */
function insertHolders(
  sql: SqlStorage,
  accountId: number,
  holders: readonly Transcript.RescanHolder[],
): void {
  for (const h of holders)
    sql
      .exec(
        "INSERT INTO TranscriptRescanHolder (accountId, holder, kind) VALUES (?, ?, ?) " +
          "ON CONFLICT DO NOTHING RETURNING holder",
        accountId,
        h.id,
        h.kind,
      )
      .toArray();
}

/**
 * Let go of a page of the last rescan's holders, and once fewer than a page were left, mark them
 * gone. Whether they're all gone.
 */
function clearHolders(
  sql: SqlStorage,
  accountId: number,
  page: number,
): boolean {
  const gone = sql
    .exec(
      "DELETE FROM TranscriptRescanHolder WHERE accountId = ? AND (holder, kind) IN " +
        "(SELECT holder, kind FROM TranscriptRescanHolder WHERE accountId = ? " +
        "ORDER BY holder, kind LIMIT ?) RETURNING holder",
      accountId,
      accountId,
      page,
    )
    .toArray().length;
  if (gone >= page) return false;
  sql
    .exec(
      "UPDATE TranscriptRescan SET holdersClear = 0 WHERE accountId = ? RETURNING accountId",
      accountId,
    )
    .toArray();
  return true;
}

/** The first `limit` holders, by account and kind, and whether there are more. */
function selectHolders(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): { readonly holders: Transcript.RescanHolder[]; readonly more: boolean } {
  const rows = sql
    .exec<{ id: number; kind: string }>(
      "SELECT holder AS id, kind FROM TranscriptRescanHolder WHERE accountId = ? " +
        "ORDER BY holder, kind LIMIT ?",
      accountId,
      limit + 1,
    )
    .toArray();
  return {
    holders: rows.slice(0, limit).map((r) => ({ id: r.id, kind: r.kind })),
    more: rows.length > limit,
  };
}

/** No session is left to scan. */
function finishRescan(sql: SqlStorage, accountId: number, now: number): void {
  sql
    .exec(
      "UPDATE TranscriptRescan SET doneAt = ? WHERE accountId = ? AND doneAt IS NULL " +
        "RETURNING accountId",
      now,
      accountId,
    )
    .toArray();
}

export {
  advanceRescan as advance,
  clearHolders,
  finishRescan as finish,
  insertHolders,
  rescanMigrations as migrations,
  selectHolders,
  selectRescan as select,
  startRescan as start,
};
