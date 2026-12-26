// The lineage aspect's DO SQL: MadeFrom, what each thing was made from all the way up, and Leaked, what of
// this account's was found where it leaked (migrations/lineage/0001-initial.sql says why).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/lineage/0001-initial.sql";
import migration0002 from "../../migrations/lineage/0002-only-older-accounts.sql";

// It writes three tables other aspects own (Token, credential's; ConnectorGrant and ConnectorCode,
// connector's), which is a departure from each aspect writing its own. What a leaked token made must all end in
// one transaction, a bounded page of each kind at a time, found through MadeFrom. A change to what ends a token or a
// connection has to be made here too. The caller (leaked-ops.ts) queues the prune of what it ended, as connector's own ends do.
/** The lineage aspect's migrations, spread into the Domain's list after every table they name. Append only. */
const lineageMigrations: readonly Migration[] = [
  { aspect: "lineage", version: 1, name: "initial", sql: migration0001 },
  {
    aspect: "lineage",
    version: 2,
    name: "only-older-accounts",
    sql: migration0002,
  },
];

/** `ids`, and everything any of them was made from. */
function withAbove(sql: SqlStorage, ids: readonly string[]): readonly string[] {
  return sql
    .exec<{ id: string }>(
      "SELECT value AS id FROM json_each(?1) UNION SELECT m.ancestor FROM json_each(?1) j " +
        "CROSS JOIN MadeFrom m INDEXED BY MadeFromId ON m.id = j.value",
      JSON.stringify(ids),
    )
    .toArray()
    .map((r) => r.id);
}

/** `id` was made from each of `above`. */
function insertMadeFrom(
  sql: SqlStorage,
  id: string,
  above: readonly string[],
): void {
  if (above.length === 0) return;
  sql.exec(
    "INSERT OR IGNORE INTO MadeFrom (ancestor, id) SELECT value, ? FROM json_each(?)",
    id,
    JSON.stringify(above),
  );
}

/** `to` stands where `from` did (a rotation): made from what it was, and what was made from it is `to`'s too. */
function replaceMadeFrom(sql: SqlStorage, from: string, to: string): void {
  sql.exec(
    "INSERT OR IGNORE INTO MadeFrom (ancestor, id) SELECT ancestor, ?2 FROM MadeFrom INDEXED BY MadeFromId WHERE id = ?1 " +
      "UNION ALL SELECT ?2, id FROM MadeFrom WHERE ancestor = ?1",
    from,
    to,
  );
}

/** Everything made from `ancestor` that still has a row. */
const MADE_FROM = "(SELECT id FROM MadeFrom WHERE ancestor = ?1)";

/** Revoke, at `now`, up to `limit` live personal tokens made from `ancestor`; their ids. */
function revokeTokensFrom(
  sql: SqlStorage,
  ancestor: string,
  accountId: number,
  now: number,
  limit: number,
): readonly string[] {
  return sql
    .exec<{ tokenId: string }>(
      "UPDATE Token SET revokedAt = ?3 WHERE accountId = ?2 AND tokenId IN (" +
        "SELECT t.tokenId FROM MadeFrom m CROSS JOIN Token t ON t.accountId = ?2 AND t.tokenId = m.id " +
        "WHERE m.ancestor = ?1 AND t.kind = 'p' AND t.revokedAt IS NULL AND " +
        "(t.expiresAt IS NULL OR t.expiresAt > ?3) LIMIT ?4) RETURNING tokenId",
      ancestor,
      accountId,
      now,
      limit,
    )
    .toArray()
    .map((r) => r.tokenId);
}

/** End, at `now`, up to `limit` connections made from `ancestor`; how many. Their tokens are refused with them. */
function revokeGrantsFrom(
  sql: SqlStorage,
  ancestor: string,
  now: number,
  limit: number,
): number {
  return sql
    .exec(
      "UPDATE ConnectorGrant SET revokedAt = ?2 WHERE id IN (" +
        "SELECT g.id FROM MadeFrom m CROSS JOIN ConnectorGrant g ON g.id = m.id " +
        "WHERE m.ancestor = ?1 AND g.revokedAt IS NULL LIMIT ?3) RETURNING id",
      ancestor,
      now,
      limit,
    )
    .toArray().length;
}

/** Delete the web sessions made from `ancestor`, and any codes for a connection. */
function deleteBrowsersFrom(
  sql: SqlStorage,
  ancestor: string,
  accountId: number,
): void {
  sql.exec("DELETE FROM ConnectorCode WHERE hash IN " + MADE_FROM, ancestor);
  sql.exec(
    "DELETE FROM Token WHERE accountId = ?2 AND kind = 's' AND tokenId IN " +
      MADE_FROM,
    ancestor,
    accountId,
  );
}

/** Delete the web sessions they signed in to before any kept what it was made from: none, on an account made since. */
function deleteBrowsersBefore(sql: SqlStorage, accountId: number): void {
  sql.exec(
    "DELETE FROM Token INDEXED BY TokenSignedIn WHERE accountId = ? AND kind = 's' AND openedBy IS NULL " +
      "AND createdAt < (SELECT at FROM MadeFromBegan WHERE k = 1)",
    accountId,
  );
}

/** The codespaces made from `ancestor`. */
function selectCodespacesFrom(
  sql: SqlStorage,
  ancestor: string,
): readonly string[] {
  return sql
    .exec<{ id: string }>(
      "SELECT c.id FROM MadeFrom m CROSS JOIN Codespace c ON c.id = m.id WHERE m.ancestor = ?",
      ancestor,
    )
    .toArray()
    .map((r) => r.id);
}

/**
 * A sign-in link an administrator made for `accountId`, among what was made from each of `line`. Nothing deletes
 * it: whoever the link let in may be there long after the link, and the way in it added, are gone.
 */
function insertLinkFor(
  sql: SqlStorage,
  accountId: number,
  line: readonly string[],
): void {
  insertMadeFrom(sql, LINK + String(accountId), line);
}

const LINK = "link:";

/** The accounts sign-in links made from `ancestor` were for, up to `limit` past `after` ("" from the first), in the order they're read on. */
function pageLinksFrom(
  sql: SqlStorage,
  ancestor: string,
  after: string,
  limit: number,
): readonly { readonly key: string; readonly accountId: number }[] {
  return sql
    .exec<{ id: string }>(
      // "link;" is the first text past every "link:…".
      "SELECT id FROM MadeFrom WHERE ancestor = ?1 AND id > ?2 AND id < 'link;' ORDER BY id LIMIT ?3",
      ancestor,
      after === "" ? LINK : after,
      limit,
    )
    .toArray()
    .map(({ id }) => ({ key: id, accountId: Number(id.slice(LINK.length)) }));
}

/**
 * `id` was found where it leaked: a token, a connection or a web session here, or at an account whose sign-in link
 * let somebody in here. Whether that's news: the first time stands.
 */
function insertLeaked(sql: SqlStorage, id: string, now: number): boolean {
  return (
    sql
      .exec(
        "INSERT OR IGNORE INTO Leaked (id, at) VALUES (?, ?) RETURNING id",
        id,
        now,
      )
      .toArray().length > 0
  );
}

/** Those of `ids` that leaked. */
function selectLeaked(
  sql: SqlStorage,
  ids: readonly string[],
): ReadonlySet<string> {
  if (ids.length === 0) return new Set();
  return new Set(
    sql
      .exec<{ id: string }>(
        "SELECT l.id FROM json_each(?) j CROSS JOIN Leaked l ON l.id = j.value",
        JSON.stringify(ids),
      )
      .toArray()
      .map((r) => r.id),
  );
}

export {
  lineageMigrations as migrations,
  deleteBrowsersBefore,
  deleteBrowsersFrom,
  insertLeaked,
  insertLinkFor,
  insertMadeFrom,
  pageLinksFrom,
  replaceMadeFrom,
  revokeGrantsFrom,
  revokeTokensFrom,
  selectCodespacesFrom,
  selectLeaked,
  withAbove,
};
