// The sends aspect's table: one row for each send that carried an id, found by its author and the id.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/sends/0001-sends.sql";
import type * as Sends from "./sends.ts";

const migrations: readonly Migration[] = [
  { aspect: "sends", version: 1, name: "sends", sql: migration0001 },
];

/** A send as it's kept; one withdrawn has 0 for its numbers and no words. */
type SentRow = {
  readonly kind: Sends.SentKind | "withdrawn";
  readonly number: number;
  readonly made: number;
  readonly said: string;
  readonly at: number;
};

function selectSent(
  sql: SqlStorage,
  authorId: number,
  id: string,
): SentRow | undefined {
  return sql
    .exec<SentRow>(
      "SELECT kind, number, made, said, at FROM sends WHERE author_id = ? AND id = ?",
      authorId,
      id,
    )
    .toArray()[0];
}

function insertSent(
  sql: SqlStorage,
  authorId: number,
  id: string,
  sent: SentRow,
): void {
  sql.exec(
    "INSERT INTO sends (author_id, id, kind, number, made, said, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    authorId,
    id,
    sent.kind,
    sent.number,
    sent.made,
    sent.said,
    sent.at,
  );
}

export type { SentRow as Row };
export { insertSent as insert, migrations, selectSent as select };
