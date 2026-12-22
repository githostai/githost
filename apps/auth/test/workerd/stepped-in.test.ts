// What a site administrator does to somebody's account or agent, in its audit log (githost#766): marked theirs, with
// why, where nothing but administering the site let them do it, and not where they own it. Its home tells whoever it's
// about by those marks (apps/repo's stepped-in-ops.ts), so one left out is something nobody hears of.
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { reasonHeader } from "@githost/lib/reason";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { ACCOUNTS, type Account as Who } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { construct, makeWorld, principalSeal, setMembers } from "./replay.ts";

const WHY = "it was pushing to main all night";

const stubAt = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

const field = (v: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (at, key) =>
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined,
    v,
  );

async function call(
  id: number,
  as: Who,
  method: string,
  path: string,
  body?: unknown,
  reason?: string,
): Promise<unknown> {
  const response = await stubAt(id).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal(as, "session")),
      "Content-Type": "application/json",
      ...reasonHeader(reason),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  expect(response.status, method + " " + path + ": " + text).toBeLessThan(300);
  return text === "" ? null : JSON.parse(text);
}

async function makeAgent(owner: Who, name: string, by: Who): Promise<number> {
  const made = await call(ACCOUNTS[owner], by, "POST", "/agents", {
    name,
    displayName: null,
    budget: null,
    given: null,
  });
  return Number(field(made, "agent", "accountId"));
}

/** Account `id`'s own entries since `after`, with the reason each was given; and the last one's number. */
async function entriesOf(
  id: number,
  after = 0,
): Promise<{ last: number; rows: (Audit.Entry & { why: string | null })[] }> {
  return await runInDurableObject(stubAt(id), (_i, { storage: { sql } }) => {
    const rows = AuditSql.selectAfter(sql, after, 100);
    return {
      last: rows.at(-1)?.seq ?? after,
      rows: rows.map(({ entry }) => ({
        ...entry,
        why: AuditSql.reasonFor(sql, entry.act),
      })),
    };
  });
}

async function settle(id: number): Promise<void> {
  for (let i = 0; i < 8; i++)
    if (!(await runDurableObjectAlarm(stubAt(id)))) return;
}

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  for (const other of ["org", "stranger"] as const)
    expect((await construct(other)).status).toBe(201);
});

describe("what a site administrator does to somebody else's", () => {
  // In an order each can follow the one before.
  const TO_AN_AGENT = [
    { method: "PUT", path: "/stop", body: { why: WHY }, header: false },
    { method: "DELETE", path: "/stop", body: undefined, header: true },
    { method: "PUT", path: "/stop/tree", body: { why: WHY }, header: false },
    { method: "DELETE", path: "/stop/tree", body: undefined, header: true },
    { method: "POST", path: "/revoke", body: undefined, header: true },
    { method: "POST", path: "/restore", body: undefined, header: true },
    { method: "POST", path: "/retire", body: { reason: WHY }, header: false },
  ] as const;

  it("is marked theirs, with why, whatever they do to an agent", async () => {
    const agent = await makeAgent("person", "lookout", "person");
    let { last } = await entriesOf(agent);
    for (const { method, path, body, header } of TO_AN_AGENT) {
      await call(agent, "admin", method, path, body, header ? WHY : undefined);
      const done = await entriesOf(agent, last);
      expect(done.rows.length, method + " " + path).toBeGreaterThan(0);
      for (const row of done.rows)
        expect(row, method + " " + path).toMatchObject({
          admin: true,
          by: { id: ACCOUNTS.admin },
          why: WHY,
        });
      ({ last } = done);
    }
  });

  it("isn't, when the agent is their own", async () => {
    const agent = await makeAgent("admin", "scout", "admin");
    let { last } = await entriesOf(agent);
    for (const { method, path, body } of TO_AN_AGENT) {
      await call(agent, "admin", method, path, body, WHY);
      const done = await entriesOf(agent, last);
      for (const row of done.rows)
        expect(row, method + " " + path).toMatchObject({
          admin: false,
          why: null,
        });
      ({ last } = done);
    }
  });

  it("is marked on a person's account: signed out everywhere, made an administrator, revoked", async () => {
    let { last } = await entriesOf(ACCOUNTS.person);
    await call(ACCOUNTS.person, "person", "POST", "/tokens", {
      name: "ci",
      full: false,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    });
    ({ last } = await entriesOf(ACCOUNTS.person, last));
    for (const { method, path, body } of [
      { method: "DELETE", path: "/credentials", body: undefined },
      { method: "PUT", path: "/site-admin", body: { siteAdmin: true } },
      { method: "PUT", path: "/site-admin", body: { siteAdmin: false } },
      { method: "POST", path: "/revoke", body: undefined },
    ]) {
      await call(ACCOUNTS.person, "admin", method, path, body, WHY);
      const done = await entriesOf(ACCOUNTS.person, last);
      expect(done.rows.length, path).toBeGreaterThan(0);
      for (const row of done.rows)
        expect(row, path).toMatchObject({
          admin: true,
          by: { id: ACCOUNTS.admin },
          why: WHY,
        });
      ({ last } = done);
    }
  });
});

it("says who revoked a person at every agent that goes with them, as one act, and never the person in between", async () => {
  await setMembers("org", ["person"], []);
  const agent = await makeAgent("org", "org-scout", "person");
  const { last } = await entriesOf(agent);
  await call(ACCOUNTS.person, "admin", "POST", "/revoke", undefined, WHY);
  await settle(ACCOUNTS.person);
  const [top] = (await entriesOf(ACCOUNTS.person)).rows.filter(
    (e) => e.what === "account" && e.before !== null,
  );
  const { rows } = await entriesOf(agent, last);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows)
    expect(row).toMatchObject({
      act: top?.act,
      admin: true,
      by: { id: ACCOUNTS.admin },
      why: WHY,
    });
});

it("has their reason beside a cause that's read, and none where it isn't an administrator's", () => {
  const cause = { ...Audit.causeOf(undefined, true), reason: " a\nreason " };
  expect(Audit.parseCause(cause)).toMatchObject({ reason: "a reason" });
  expect(Audit.parseCause(Audit.causeOf(undefined))).not.toHaveProperty(
    "reason",
  );
});
