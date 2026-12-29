// unheard (migrations/unheard): messages from people this Inbox's owner blocks, without their words.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/unheard/0001-unheard.sql";
import { isIdList, parseText } from "../inbox-json.ts";

const unheardMigrations: readonly Migration[] = [
  { aspect: "unheard", version: 1, name: "unheard", sql: migration0001 },
];

interface Unheard {
  readonly id: string;
  readonly senderId: number;
  readonly above: readonly number[];
  readonly at: number;
  readonly digest: string;
}

function select(sql: SqlStorage, id: string): Unheard | undefined {
  const row = sql
    .exec<{ senderId: number; above: string; at: number; digest: string }>(
      "SELECT sender_id AS senderId, above, at, digest FROM unheard WHERE id = ?",
      id,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const above = parseText(row.above);
  return { ...row, id, above: isIdList(above) ? above : [] };
}

/** Keep one, and let go the two oldest from before `before`, so the table never outgrows what's still kept. */
function insert(sql: SqlStorage, m: Unheard, before: number): void {
  sql.exec(
    "INSERT INTO unheard (id, sender_id, above, at, digest) VALUES (?, ?, ?, ?, ?)",
    m.id,
    m.senderId,
    JSON.stringify(m.above),
    m.at,
    m.digest,
  );
  sql.exec(
    "DELETE FROM unheard WHERE id IN (SELECT id FROM unheard WHERE at < ? ORDER BY at LIMIT 2)",
    before,
  );
}

export type { Unheard };
export { insert, unheardMigrations as migrations, select };
