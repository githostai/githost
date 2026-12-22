// Who made someone a site administrator, and who ended it, in that person's audit log: by an
// administrator, by the instance's claim, and one who was an administrator before it was recorded.
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import * as AccountSql from "../../src/account/account-sql.ts";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, send, stubOf } from "./replay.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";

const MAKES = ACCOUNT_FIXTURES.anAdministratorMakesAnother;

/** The person's entries for being an administrator, oldest first. */
const entries = async (): Promise<readonly Audit.Entry[]> =>
  await runInDurableObject(stubOf("person"), (_instance, state) =>
    AuditSql.selectAfter(state.storage.sql, 0, 100)
      .map((r) => r.entry)
      .filter((e) => e.what === "site-admin"),
  );

it("says which administrator made and unmade one, once each", async () => {
  await makeWorld(MAKES);
  const rows = await countRowsAt("person");
  expect((await send(MAKES)).status).toBe(200);
  expectWithinRoute("PUT /site-admin", rows());
  // The same again changes nothing, so it writes nothing.
  expect((await send(MAKES)).status).toBe(200);
  const ended = await send({ ...MAKES, body: { siteAdmin: false } });
  expect(ended.status).toBe(200);
  const account = { kind: "account", id: ACCOUNTS.person };
  const by = { kind: "user", id: ACCOUNTS.admin };
  expect(await entries()).toMatchObject([
    {
      who: account,
      on: account,
      by,
      admin: true,
      before: null,
      after: { siteAdmin: true },
    },
    { by, admin: true, before: { siteAdmin: true }, after: null },
  ]);
});

it("refuses the change with nobody said to have made it", async () => {
  await makeWorld(MAKES);
  await runInDurableObject(stubOf("person"), (_instance, state) => {
    expect(() =>
      state.storage.sql.exec("UPDATE Account SET siteAdmin = 1"),
    ).toThrow(/NOT NULL/);
  });
});

it("starts with an administrator from before it was recorded, and no one else", async () => {
  await makeWorld(MAKES);
  const start = AccountSql.migrations.find(
    (m) => m.name === "site-admin-start",
  );
  if (start === undefined || !("run" in start)) throw new Error("no start");
  await runInDurableObject(stubOf("person"), (_instance, state) => {
    start.run(state.storage);
  });
  expect(await entries()).toEqual([]);
  await runInDurableObject(stubOf("person"), (_instance, state) => {
    state.storage.sql.exec("DROP TRIGGER audit_site_admin");
    state.storage.sql.exec("UPDATE Account SET siteAdmin = 1");
    start.run(state.storage);
  });
  expect(await entries()).toMatchObject([
    {
      by: null,
      from: { act: null, why: "already-there" },
      before: null,
      after: { siteAdmin: true },
    },
  ]);
});

it("brings an administrator's account from before either was kept to today's, recorded and no stand-in", async () => {
  await makeWorld(MAKES);
  const audit = AccountSql.migrations.find(
    (m) => m.name === "site-admin-audit",
  );
  if (audit === undefined || !("sql" in audit)) throw new Error("no trigger");
  await runInDurableObject(stubOf("person"), (_instance, state) => {
    const { sql } = state.storage;
    // As version 3 left it, its person made an administrator before that was recorded.
    for (const undo of [
      "DROP TRIGGER stand_in_fixed",
      "DROP TRIGGER stand_in_never_admin",
      "DROP TRIGGER stand_in_never_made_admin",
      "ALTER TABLE Account DROP COLUMN zone",
      "ALTER TABLE Account DROP COLUMN standIn",
      "DROP TRIGGER audit_site_admin",
      "UPDATE Account SET siteAdmin = 1",
      audit.sql,
      "DELETE FROM _migrations WHERE aspect = 'account' AND version > 3",
    ])
      sql.exec(undo);
    expect(
      applyAspectMigrations(state.storage, AccountSql.migrations).map(
        (m) => m.version,
      ),
    ).toEqual([4, 5, 6]);
    expect(AccountSql.select(sql)).toMatchObject({
      accountId: ACCOUNTS.person,
      siteAdmin: true,
      standIn: false,
      zone: null,
    });
  });
  expect(await entries()).toMatchObject([
    { by: null, before: null, after: { siteAdmin: true } },
  ]);
});
