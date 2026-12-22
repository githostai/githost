// The account aspect's DO SQL: the Account row, one per object. Every statement touches that row.

import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import * as AuditSql from "@githost/lib/audit-sql";
import migration0002 from "../../migrations/account/0002-tables.sql";
import migration0003 from "../../migrations/account/0003-site-admin-audit.sql";
import migration0005 from "../../migrations/account/0005-stand-in.sql";
import migration0006 from "../../migrations/account/0006-zone.sql";
import type { Migration } from "@githost/lib/migrate";
import * as AuditStart from "../audit/audit-start.ts";
import * as Account from "./account.ts";

/** The account aspect's migrations, spread into the Domain's list. Append only. */
const accountMigrations: readonly Migration[] = [
  { aspect: "account", version: 2, name: "tables", sql: migration0002 },
  {
    aspect: "account",
    version: 3,
    name: "site-admin-audit",
    sql: migration0003,
  },
  { aspect: "account", version: 4, name: "site-admin-start", run: startAdmin },
  { aspect: "account", version: 5, name: "stand-in", sql: migration0005 },
  { aspect: "account", version: 6, name: "zone", sql: migration0006 },
];

const ACCOUNT_COLUMNS =
  "accountId, login, type, name, bio, siteAdmin, ownerId, createdAt, revokedAt, retiredAt, placeholder, standIn, zone";

/** A site administrator from before their being one was recorded. */
function startAdmin(storage: DurableObjectStorage): void {
  // Only the columns there are at this step: later ones aren't added yet.
  const id = storage.sql
    .exec<{ accountId: number }>(
      "SELECT accountId FROM Account WHERE siteAdmin = 1",
    )
    .toArray()[0]?.accountId;
  if (id === undefined) return;
  AuditStart.alreadyThere(storage, id, Date.now(), () => {
    AuditSql.entry(storage.sql, {
      what: "site-admin",
      who: { kind: "account", id },
      on: { kind: "account", id },
      before: null,
      after: { siteAdmin: true },
    });
  });
}

/**
 * The account, or undefined when its row isn't there. The Domain reads it only once its schema is
 * built (lib/migrate.ts Schema): a fresh object never gets here, so any failure is a fault to see.
 */
function selectAccount(sql: SqlStorage): Account.Val | undefined {
  const row = sql
    .exec<Account.Row>("SELECT " + ACCOUNT_COLUMNS + " FROM Account")
    .toArray()[0];
  return row === undefined ? undefined : Account.fromRow(row);
}

function insertAccount(
  sql: SqlStorage,
  params: Account.Def & Partial<Account.Val>,
): Account.Val {
  const row = sql
    .exec<Account.Row>(
      "INSERT INTO Account (" +
        ACCOUNT_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        ACCOUNT_COLUMNS,
      params.accountId,
      params.login,
      params.type,
      params.name,
      params.bio ?? "",
      params.siteAdmin ? 1 : 0,
      params.ownerId,
      params.createdAt ?? Date.now(),
      params.revokedAt ?? null,
      params.retiredAt ?? null,
      params.placeholder === true ? 1 : 0,
      params.standIn === true ? 1 : 0,
      params.zone ?? null,
    )
    .one();
  return Account.fromRow(row);
}

/**
 * Change the account's mutable fields. The id, login, type and owner are fixed (a rename is out of
 * scope), so those fields of `update` are not read.
 */
function updateAccount(
  sql: SqlStorage,
  update: Account.Ref & Partial<Account.Val>,
): Account.Val {
  const columns: string[] = [];
  const values: (string | number | null)[] = [];
  if (update.name !== undefined) {
    columns.push("name = ?");
    values.push(update.name);
  }
  if (update.bio !== undefined) {
    columns.push("bio = ?");
    values.push(update.bio);
  }
  if (update.siteAdmin !== undefined) {
    columns.push("siteAdmin = ?");
    values.push(update.siteAdmin ? 1 : 0);
  }
  if (update.revokedAt !== undefined) {
    columns.push("revokedAt = ?");
    values.push(update.revokedAt);
  }
  if (update.retiredAt !== undefined) {
    columns.push("retiredAt = ?");
    values.push(update.retiredAt);
  }
  if (update.zone !== undefined) {
    columns.push("zone = ?");
    values.push(update.zone);
  }
  if (columns.length === 0) {
    const current = selectAccount(sql);
    if (current === undefined) throw new Error("account: no row to update");
    return current;
  }
  const row = sql
    .exec<Account.Row>(
      "UPDATE Account SET " +
        columns.join(", ") +
        " WHERE accountId = ? RETURNING " +
        ACCOUNT_COLUMNS,
      ...values,
      update.accountId,
    )
    .one();
  return Account.fromRow(row);
}

export {
  accountMigrations as migrations,
  selectAccount as select,
  insertAccount as insert,
  updateAccount as update,
};
