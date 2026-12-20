// The starts aspect keeps no tables: each start reads git. What's here is the record aspect's
// migrations, which made the tables the record pass kept and then dropped them (githost/githost#417):
// an object made before that runs the drop, and a new one makes and drops them on its first open.
import type { Migration } from "@githost/lib/migrate";
import migration0015 from "../../migrations/record/0015-tables.sql";
import migration0016 from "../../migrations/record/0016-no-close.sql";
import migration0017 from "../../migrations/record/0017-dropped.sql";
import retired0001 from "../../migrations/record-retired/0001-retired.sql";

const migrations: readonly Migration[] = [
  { aspect: "record", version: 15, name: "tables", sql: migration0015 },
  { aspect: "record", version: 16, name: "no-close", sql: migration0016 },
  // Its own aspect for the same reason: the queued messages issue files left, which nothing receives.
  { aspect: "record-retired", version: 1, name: "retired", sql: retired0001 },
  { aspect: "record", version: 17, name: "dropped", sql: migration0017 },
];

export { migrations };
