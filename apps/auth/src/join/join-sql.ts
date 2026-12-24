// The join aspect's SQL, at the account a computer will belong to. Each change is one conditional UPDATE, so
// of two that race only one changes the row.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/join/0001-initial.sql";
import migration0002 from "../../migrations/join/0002-others.sql";
import migration0003 from "../../migrations/join/0003-refused-by.sql";
import migration0004 from "../../migrations/join/0004-added-through.sql";
import migration0005 from "../../migrations/join/0005-given-name.sql";
import type * as Join from "./join.ts";

const migrations: readonly Migration[] = [
  { aspect: "join", version: 1, name: "initial", sql: migration0001 },
  { aspect: "join", version: 2, name: "others", sql: migration0002 },
  { aspect: "join", version: 3, name: "refused-by", sql: migration0003 },
  {
    aspect: "join",
    version: 4,
    name: "added-through",
    sql: migration0004,
  },
  { aspect: "join", version: 5, name: "given-name", sql: migration0005 },
];

const COLUMNS =
  "accountId, id, codeHash, madeBy, madeAt, expiresAt, secretHash, name, system, capacity, ip, place, words, " +
  "answeredAt, allowedAt, addedBy, addedAt, runnerId, refusedAt, refusedBy, others, addedThrough, givenName";

/** Neither refused nor run out. */
const STANDS = "refusedAt IS NULL AND expiresAt > ?";

/** Codes that have run out go, with what came of them. */
function sweep(sql: SqlStorage, accountId: number, now: number): void {
  sql.exec(
    "DELETE FROM ComputerJoin WHERE accountId = ? AND expiresAt <= ?",
    accountId,
    now,
  );
}

/** Codes still of use: not refused, and not yet a computer. */
function countOpen(sql: SqlStorage, accountId: number, now: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM ComputerJoin WHERE accountId = ? AND addedAt IS NULL AND " +
        STANDS,
      accountId,
      now,
    )
    .one().n;
}

function insert(
  sql: SqlStorage,
  row: Pick<
    Join.Row,
    "accountId" | "id" | "codeHash" | "madeBy" | "madeAt" | "expiresAt"
  >,
): void {
  sql.exec(
    "INSERT INTO ComputerJoin (accountId, id, codeHash, madeBy, madeAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?)",
    row.accountId,
    row.id,
    row.codeHash,
    row.madeBy,
    row.madeAt,
    row.expiresAt,
  );
}

/** A join that hasn't run out, refused or not. */
function select(
  sql: SqlStorage,
  ref: { readonly accountId: number; readonly id: string },
  now: number,
): Join.Row | undefined {
  return sql
    .exec<Join.Row>(
      "SELECT " +
        COLUMNS +
        " FROM ComputerJoin WHERE accountId = ? AND id = ? AND expiresAt > ?",
      ref.accountId,
      ref.id,
      now,
    )
    .toArray()[0];
}

/** Give a code to the computer that answers it, if none has: undefined for any other, whatever the reason. */
function answer(
  sql: SqlStorage,
  codeHash: string,
  by: {
    readonly secretHash: string;
    readonly name: string;
    readonly system: string;
    readonly capacity: number;
    readonly ip: string;
    readonly place: string;
    readonly words: string;
    readonly now: number;
  },
): Join.Row | undefined {
  return sql
    .exec<Join.Row>(
      "UPDATE ComputerJoin SET secretHash = ?, name = ?, system = ?, capacity = ?, ip = ?, place = ?, " +
        "words = ?, answeredAt = ? WHERE codeHash = ? AND answeredAt IS NULL AND " +
        STANDS +
        " RETURNING " +
        COLUMNS,
      by.secretHash,
      by.name,
      by.system,
      by.capacity,
      by.ip,
      by.place,
      by.words,
      by.now,
      codeHash,
      by.now,
    )
    .toArray()[0];
}

/** The person at the computer said yes. */
function allow(
  sql: SqlStorage,
  ref: { readonly accountId: number; readonly id: string },
  now: number,
): void {
  sql.exec(
    "UPDATE ComputerJoin SET allowedAt = ? WHERE accountId = ? AND id = ? AND answeredAt IS NOT NULL " +
      "AND allowedAt IS NULL AND " +
      STANDS,
    now,
    ref.accountId,
    ref.id,
    now,
  );
}

/** The page said yes to a computer whose person has: undefined when there's none to say it to. */
function add(
  sql: SqlStorage,
  ref: { readonly accountId: number; readonly id: string },
  by: {
    readonly id: number;
    readonly now: number;
    readonly runnerId: string;
    readonly others: readonly number[];
    /** The name they gave it; null: what it calls itself. */
    readonly name: string | null;
    /** The token it came on; null for a person signed in. */
    readonly through: string | null;
  },
): Join.Row | undefined {
  return sql
    .exec<Join.Row>(
      "UPDATE ComputerJoin SET addedBy = ?, addedAt = ?, runnerId = ?, others = ?, addedThrough = ?, givenName = ? " +
        "WHERE accountId = ? AND id = ? " +
        "AND allowedAt IS NOT NULL AND addedAt IS NULL AND " +
        STANDS +
        " RETURNING " +
        COLUMNS,
      by.id,
      by.now,
      by.runnerId,
      JSON.stringify(by.others),
      by.through,
      by.name,
      ref.accountId,
      ref.id,
      by.now,
    )
    .toArray()[0];
}

/**
 * Either side said no, before the page said yes, and which (null: neither, as for a code that couldn't be
 * kept): undefined when it's too late or there's none.
 */
function refuse(
  sql: SqlStorage,
  ref: { readonly accountId: number; readonly id: string },
  by: Join.RefusedBy | null,
  now: number,
): Join.Row | undefined {
  return sql
    .exec<Join.Row>(
      "UPDATE ComputerJoin SET refusedAt = ?, refusedBy = ? WHERE accountId = ? AND id = ? AND addedAt IS NULL AND " +
        STANDS +
        " RETURNING " +
        COLUMNS,
      now,
      by,
      ref.accountId,
      ref.id,
      now,
    )
    .toArray()[0];
}

/**
 * Refuse the join `addedBy` said yes to that chose computer `runnerId`, said yes to or not: its token ended before the computer
 * was made (githost#549), so the computer's collect finds it refused and makes nothing. Read by the
 * account's key: its joins are few, swept as they run out.
 */
function refuseRunner(
  sql: SqlStorage,
  accountId: number,
  addedBy: number,
  runnerId: string,
  now: number,
): void {
  sql.exec(
    "UPDATE ComputerJoin SET refusedAt = ? WHERE accountId = ? AND runnerId = ? AND addedBy = ? AND " +
      "refusedAt IS NULL",
    now,
    accountId,
    runnerId,
    addedBy,
  );
}

export {
  add,
  allow,
  answer,
  countOpen,
  insert,
  migrations,
  refuse,
  refuseRunner,
  select,
  sweep,
};
