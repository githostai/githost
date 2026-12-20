// The object-purge aspect's one row (backend-sql): how many of a purged repository's R2 prefixes
// outside its packs are emptied.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/object-purge/0001-tables.sql";

const objectPurgeMigrations: readonly Migration[] = [
  { aspect: "object-purge", version: 1, name: "tables", sql: migration0001 },
];

/** How many prefixes are emptied: none before the purge's first step. */
function selectDone(sql: SqlStorage): number {
  const row = sql
    .exec<{ done: number }>("SELECT done FROM object_purge WHERE id = 1")
    .toArray()[0];
  return row?.done ?? 0;
}

function setDone(sql: SqlStorage, done: number): void {
  sql.exec(
    "INSERT INTO object_purge (id, done) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET done = excluded.done",
    done,
  );
}

export { objectPurgeMigrations as migrations, selectDone, setDone };
