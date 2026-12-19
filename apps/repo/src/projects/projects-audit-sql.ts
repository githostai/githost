// How the Project's audit copies are being sent (projects-audit.ts): the failed sends in a row, one row.
import type { SqlStorage } from "@cloudflare/workers-types";

/** Failed sends of the copies in a row. */
function selectSendFailed(sql: SqlStorage): number {
  return (
    sql
      .exec<{ readonly failed: number }>(
        "SELECT failed FROM audit_send WHERE id = 1",
      )
      .toArray()[0]?.failed ?? 0
  );
}

function putSendFailed(sql: SqlStorage, failed: number): void {
  sql.exec(
    "INSERT INTO audit_send (id, failed) VALUES (1, ?) " +
      "ON CONFLICT (id) DO UPDATE SET failed = excluded.failed",
    failed,
  );
}

export { putSendFailed, selectSendFailed };
