// The port aspect's SQL, at a person's object: its codes and its passes.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/port/0001-initial.sql";
import migration0002 from "../../migrations/port/0002-machine.sql";
import * as Port from "./port.ts";

const migrations: readonly Migration[] = [
  { aspect: "port", version: 1, name: "initial", sql: migration0001 },
  { aspect: "port", version: 2, name: "machine", sql: migration0002 },
];

type CodeRow = {
  readonly tokenId: string;
  /** As the address writes it (lib's app-address.ts formatAppMachine). */
  readonly machine: string;
  readonly port: number;
  readonly state: string;
  readonly path: string;
  readonly expiresAt: number;
};
type PassRow = Pick<CodeRow, "tokenId" | "machine" | "port" | "expiresAt">;

/**
 * Ended rows cleared by each one kept: more than one, so they never pile up, and few, so a day's worth ending
 * together isn't one request's to delete.
 */
const CLEARED = 4;

/** Keep a code, unless MAX_CODES still count. Whether there was room. */
function insertCode(
  sql: SqlStorage,
  hash: string,
  row: CodeRow,
  now: number,
): boolean {
  sql.exec(
    "DELETE FROM PortCode WHERE hash IN " +
      "(SELECT hash FROM PortCode WHERE expiresAt <= ? LIMIT ?)",
    now,
    CLEARED,
  );
  const { n } = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM PortCode WHERE expiresAt > ?",
      now,
    )
    .one();
  if (n >= Port.MAX_CODES) return false;
  sql.exec(
    "INSERT INTO PortCode (hash, tokenId, machine, port, state, path, expiresAt) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)",
    hash,
    row.tokenId,
    row.machine,
    row.port,
    row.state,
    row.path,
    row.expiresAt,
  );
  return true;
}

/** Use a code up, in one statement: whoever comes second finds nothing. */
function takeCode(sql: SqlStorage, hash: string): CodeRow | undefined {
  return sql
    .exec<CodeRow>(
      "DELETE FROM PortCode WHERE hash = ? " +
        "RETURNING tokenId, machine, port, state, path, expiresAt",
      hash,
    )
    .toArray()[0];
}

/** Keep a pass. The ones past MAX_PASSES go, nearest their end first, so ended ones before any that counts. */
function insertPass(
  sql: SqlStorage,
  hash: string,
  row: PassRow,
  now: number,
): void {
  sql.exec(
    "DELETE FROM PortPass WHERE hash IN " +
      "(SELECT hash FROM PortPass WHERE expiresAt <= ? ORDER BY expiresAt LIMIT ?)",
    now,
    CLEARED,
  );
  sql.exec(
    "DELETE FROM PortPass WHERE hash IN " +
      "(SELECT hash FROM PortPass ORDER BY expiresAt DESC LIMIT -1 OFFSET ?)",
    Port.MAX_PASSES - 1,
  );
  sql.exec(
    "INSERT INTO PortPass (hash, tokenId, machine, port, expiresAt) VALUES (?, ?, ?, ?, ?)",
    hash,
    row.tokenId,
    row.machine,
    row.port,
    row.expiresAt,
  );
}

/** A pass by its hash, ended or not. */
function selectPass(sql: SqlStorage, hash: string): PassRow | undefined {
  return sql
    .exec<PassRow>(
      "SELECT tokenId, machine, port, expiresAt FROM PortPass WHERE hash = ?",
      hash,
    )
    .toArray()[0];
}

export { insertCode, insertPass, migrations, selectPass, takeCode };
