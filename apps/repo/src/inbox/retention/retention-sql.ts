// The retention aspect's table (retention_state): retention/prune's mark. The rows it expires are
// the threads' and slots' own, deleted through ThreadsSql.prune and SlotsSql.dropAll.
import migration0001 from "../../../migrations/retention/0001-retention.sql";
import migration0002 from "../../../migrations/retention/0002-walk.sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type { MarkSpec } from "../inbox-marks.ts";

const retentionMigrations: readonly Migration[] = [
  { aspect: "retention", version: 1, name: "retention", sql: migration0001 },
  { aspect: "retention", version: 2, name: "walk", sql: migration0002 },
];

/** retention/prune's mark. */
const PRUNE_MARK: MarkSpec = { table: "retention_state", column: "prune_at" };

/** Where the walk of the slots stands, on the mark's row. */
type Walk = {
  /** When it goes on; null: with the next prune. */
  readonly at: number | null;
  /** The last key it read; null before the first. */
  readonly after: string | null;
  /** The oldest update among the slots it kept, or when it began. */
  readonly oldest: number | null;
};

/** Call after takeMark, which made the row. */
function selectWalk(sql: SqlStorage): Walk {
  return sql
    .exec<Walk>(
      "SELECT slots_at AS at, slots_after AS after, slots_oldest AS oldest FROM retention_state WHERE id = 1",
    )
    .one();
}

function writeWalk(sql: SqlStorage, walk: Walk): void {
  sql
    .exec(
      "UPDATE retention_state SET slots_at = ?, slots_after = ?, slots_oldest = ? WHERE id = 1 RETURNING id",
      walk.at,
      walk.after,
      walk.oldest,
    )
    .toArray();
}

export { PRUNE_MARK, retentionMigrations as migrations, selectWalk, writeWalk };
