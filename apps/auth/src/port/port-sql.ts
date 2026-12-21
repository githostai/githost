// The port aspect's SQL, at a person's object: its codes and its passes.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/port/0001-initial.sql";
import * as Port from "./port.ts";

const migrations: readonly Migration[] = [
  { aspect: "port", version: 1, name: "initial", sql: migration0001 },
];

type CodeRow = {
  readonly tokenId: string;
  readonly agentId: number;
  readonly port: number;
  readonly state: string;
  readonly path: string;
  readonly expiresAt: number;
};
type PassRow = Pick<CodeRow, "tokenId" | "agentId" | "port" | "expiresAt">;

/** Keep a code, the ended ones gone with it. Whether there was room. */
function insertCode(
  sql: SqlStorage,
  hash: string,
  row: CodeRow,
  now: number,
): boolean {
  sql.exec("DELETE FROM PortCode WHERE expiresAt <= ?", now);
  const { n } = sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM PortCode")
    .one();
  if (n >= Port.MAX_CODES) return false;
  sql.exec(
    "INSERT INTO PortCode (hash, tokenId, agentId, port, state, path, expiresAt) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)",
    hash,
    row.tokenId,
    row.agentId,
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
        "RETURNING tokenId, agentId, port, state, path, expiresAt",
      hash,
    )
    .toArray()[0];
}

/** Keep a pass: the ended ones go, and the ones nearest their end past MAX_PASSES. */
function insertPass(
  sql: SqlStorage,
  hash: string,
  row: PassRow,
  now: number,
): void {
  sql.exec("DELETE FROM PortPass WHERE expiresAt <= ?", now);
  sql.exec(
    "DELETE FROM PortPass WHERE hash IN " +
      "(SELECT hash FROM PortPass ORDER BY expiresAt DESC LIMIT -1 OFFSET ?)",
    Port.MAX_PASSES - 1,
  );
  sql.exec(
    "INSERT INTO PortPass (hash, tokenId, agentId, port, expiresAt) VALUES (?, ?, ?, ?, ?)",
    hash,
    row.tokenId,
    row.agentId,
    row.port,
    row.expiresAt,
  );
}

/** A pass by its hash, ended or not. */
function selectPass(sql: SqlStorage, hash: string): PassRow | undefined {
  return sql
    .exec<PassRow>(
      "SELECT tokenId, agentId, port, expiresAt FROM PortPass WHERE hash = ?",
      hash,
    )
    .toArray()[0];
}

export { insertCode, insertPass, migrations, selectPass, takeCode };
