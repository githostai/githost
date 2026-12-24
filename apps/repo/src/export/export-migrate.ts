// An object's migrations, run under an open export snapshot where they can be (export-sql.ts). A
// repository and a Project both take them this way (Schema's `apply`).
import { failureLine } from "@githost/lib/failure-line";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import {
  applyAspectMigrations,
  MigrationNameError,
  type Migration,
} from "@githost/lib/migrate";
import * as ExportSql from "./export-sql.ts";

/**
 * The Domain's migrations, run under an open export snapshot where they can be: its triggers name
 * the columns they copy, so a migration that adds a column (nearly all of them) leaves it whole,
 * and a backup reading it through a deploy goes on. It's dropped only where it has to be: if a
 * migration fails under it (a column its trigger names dropped), and then the migrations run
 * again without it, unless the failure is a recorded name the code doesn't have (MigrationNameError),
 * which the snapshot has nothing to do with; or after them if they left it short
 * (ExportSql.keepAfterMigrating). An
 * upgrade never leaves a snapshot's triggers failing the object's writes or its migrations.
 * `onDrop`, in a transaction, when one was dropped: what else the object does as a snapshot ends.
 */
function migrateUnderExport(
  storage: DurableObjectStorage,
  list: readonly Migration[],
  onDrop: () => void = () => {},
): void {
  let dropped = false;
  try {
    applyAspectMigrations(storage, list);
  } catch (error) {
    // A name this object recorded differently fails the same way without the snapshot: dropping a
    // person's export in progress would put nothing right.
    if (error instanceof MigrationNameError) throw error;
    // Each migration is its own transaction, so the one that failed left nothing behind.
    if (!storage.transactionSync(() => ExportSql.hasSnapshot(storage.sql)))
      throw error;
    console.warn(
      failureLine(
        "export: a migration failed under a snapshot; dropping it and migrating again",
        error,
      ),
    );
    storage.transactionSync(() => {
      ExportSql.drop(storage.sql);
    });
    dropped = true;
    applyAspectMigrations(storage, list);
  }
  const after = storage.transactionSync(() =>
    ExportSql.keepAfterMigrating(storage.sql, list),
  );
  if (after === "kept")
    console.log("export: a snapshot was kept through an upgrade");
  if (!dropped && after !== "dropped") return;
  storage.transactionSync(onDrop);
  console.warn("export: a snapshot an upgrade outlived was dropped");
}

export { migrateUnderExport };
