// The starts aspect keeps no tables: each start reads git. These migrations leave nothing behind, and
// stay as long as a backup made before record-dropped/1 can be restored.
import type { Migration } from "@githost/lib/migrate";
import migration0015 from "../../migrations/record/0015-tables.sql";
import migration0016 from "../../migrations/record/0016-no-close.sql";
import dropped0001 from "../../migrations/record-dropped/0001-dropped.sql";
import retired0001 from "../../migrations/record-retired/0001-retired.sql";

const migrations: readonly Migration[] = [
  { aspect: "record", version: 15, name: "tables", sql: migration0015 },
  { aspect: "record", version: 16, name: "no-close", sql: migration0016 },
  // Each of these two is an aspect of its own, so it runs once on every object, whatever record versions
  // the object holds (each file says why).
  { aspect: "record-retired", version: 1, name: "retired", sql: retired0001 },
  { aspect: "record-dropped", version: 1, name: "dropped", sql: dropped0001 },
];

export { migrations };
