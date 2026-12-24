// limit_lifted (migrations/limit-lifted): what's been done about a Claude limit that may have lifted before its reset.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/limit-lifted/0001-tables.sql";

const limitLiftedMigrations: readonly Migration[] = [
  { aspect: "limit-lifted", version: 1, name: "tables", sql: migration0001 },
];

/** A limit: whose sign-in it's on, as the listing has it, and the reset its agents wait for, ms. */
interface LimitRef {
  readonly about: string;
  readonly until: number;
}

interface LimitLifted extends LimitRef {
  readonly answeredAt: number;
  readonly triedId: number | null;
  readonly triedAt: number | null;
  readonly toldAt: number | null;
}

const COLUMNS =
  "about, until, answered_at AS answeredAt, tried_id AS triedId, tried_at AS triedAt, told_at AS toldAt";

type Row = { [K in keyof LimitLifted]: LimitLifted[K] };

function select(sql: SqlStorage, ref: LimitRef): LimitLifted | undefined {
  return sql
    .exec<Row>(
      "SELECT " + COLUMNS + " FROM limit_lifted WHERE about = ? AND until = ?",
      ref.about,
      ref.until,
    )
    .toArray()[0];
}

/** Claude answered on this sign-in at `at`: the row as it is with that kept, the newest of them. */
function answered(sql: SqlStorage, ref: LimitRef, at: number): LimitLifted {
  return sql
    .exec<Row>(
      "INSERT INTO limit_lifted (about, until, answered_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (about, until) DO UPDATE SET answered_at = max(answered_at, excluded.answered_at) " +
        "RETURNING " +
        COLUMNS,
      ref.about,
      ref.until,
      at,
    )
    .one();
}

/** Which agent was asked to find out, and when; both null: none that counts. */
function setTried(
  sql: SqlStorage,
  ref: LimitRef,
  tried: { readonly id: number; readonly at: number } | null,
): void {
  sql
    .exec(
      "UPDATE limit_lifted SET tried_id = ?, tried_at = ? WHERE about = ? AND until = ? RETURNING about",
      tried?.id ?? null,
      tried?.at ?? null,
      ref.about,
      ref.until,
    )
    .toArray();
}

function setTold(sql: SqlStorage, ref: LimitRef, at: number): void {
  sql
    .exec(
      "UPDATE limit_lifted SET told_at = ? WHERE about = ? AND until = ? RETURNING about",
      at,
      ref.about,
      ref.until,
    )
    .toArray();
}

/** Those whose reset has passed go: nobody waits for them. The table holds live resets alone, so it's read whole. */
function removePast(sql: SqlStorage, now: number): void {
  sql
    .exec("DELETE FROM limit_lifted WHERE until <= ? RETURNING about", now)
    .toArray();
}

export type { LimitLifted as Val, LimitRef as Ref };
export {
  answered,
  limitLiftedMigrations as migrations,
  removePast,
  select,
  setTold,
  setTried,
};
