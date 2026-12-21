// Who made someone a site administrator, and who ended it, in that person's audit log: by an
// administrator, by the instance's claim, and one who was an administrator before it was recorded.
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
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
