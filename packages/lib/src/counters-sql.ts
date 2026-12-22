// The numbers an object gives out (its AUTOINCREMENT tables, which SQLite counts in sqlite_sequence), and
// moving them on after a point-in-time recovery: the counters went back with the storage, while whoever was
// given a number since still has it.
import type { SqlStorage } from "@cloudflare/workers-types";

/** How far each table's numbers have got, by its name. */
type Counters = Readonly<Record<string, number>>;

/** Every counter here that has given a number. */
function selectCounters(sql: SqlStorage): Counters {
  return Object.fromEntries(
    sql
      .exec<{ name: string; seq: number }>(
        "SELECT name, seq FROM sqlite_sequence WHERE seq IS NOT NULL",
      )
      .toArray()
      .map((r) => [r.name, r.seq]),
  );
}

/** The tables here that number their rows this way, whether or not they've given one yet. */
function selectCounted(sql: SqlStorage): string[] {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND sql LIKE '%AUTOINCREMENT%'",
    )
    .toArray()
    .map((r) => r.name);
}

/** `table`'s next number is above `past`, and above every one it has given. In the caller's transaction. */
function numberPast(sql: SqlStorage, table: string, past: number): void {
  // As an integer: a number is bound as a real. And a table whose first INSERT added no row has a null.
  const raised = sql
    .exec(
      "UPDATE sqlite_sequence SET seq = max(coalesce(seq, 0), CAST(? AS INTEGER)) WHERE name = ? RETURNING seq",
      past,
      table,
    )
    .toArray();
  // A table that never held a row has none here yet.
  if (raised.length === 0)
    sql.exec(
      "INSERT INTO sqlite_sequence (name, seq) VALUES (?, CAST(? AS INTEGER))",
      table,
      past,
    );
}

export type { Counters };
export { numberPast, selectCounted as counted, selectCounters as select };
