// Refs moved by hand, with the row ref_log has for every move (RefsSql.applyRefCommands): reclaim
// reads what changed there, so a ref written without one is a change the product never makes.
import type { SqlStorage } from "@cloudflare/workers-types";
import { ZERO_OID } from "../../src/refs/refs.ts";

/** Point `name` at `to`, creating it if it's new; undefined deletes it. A test's kept tips are its own. */
function moveRef(
  sql: SqlStorage,
  name: string,
  to: string | undefined,
  peeled: string | null = null,
): void {
  const [was] = sql
    .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", name)
    .toArray();
  if (to === undefined) sql.exec("DELETE FROM refs WHERE name = ?", name);
  else
    sql.exec(
      "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid, peeled = excluded.peeled",
      name,
      to,
      peeled,
    );
  sql.exec(
    "INSERT INTO ref_log (ref, old, new, act, at) VALUES (?, ?, ?, 0, 1)",
    name,
    was?.oid ?? ZERO_OID,
    to ?? ZERO_OID,
  );
}

export { moveRef };
