// An organization's public members, at its Tenant (githost#537): each member chooses whether
// strangers may see that they belong. A membership is private until its member makes it public,
// only that member changes it, an agent's never is, and a member who leaves takes it with them. The
// public ones are read through their own indexes, never by sorting or scanning the members.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { planKinds, singleRowTables } from "@githost/lib/query-plan";
import { beforeEach, describe, expect, it } from "vitest";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type * as Tenant from "../src/tenant/tenant.ts";
import * as TenantClient from "../src/tenant/tenant-client.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const ORG = 7504;
const OWNER = 7501;
const MEMBER = 7502;
const OUTSIDER = 7503;
const AGENT = 2 ** 40 + 7500;

const tenant = (id: number) => env.TenantDomain.getByName("t" + String(id));

const service = (purpose: string): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });
const personOf = (id: number): Principal => ({
  kind: "user",
  id,
  login: "p" + String(id),
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});
const as = (id: number): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: personOf(id) });

/** The org's Tenant, as `id` signed in, or signed out (null). */
const at = async (id: number | null): Promise<Tenant.DomainAccess> => ({
  TenantDomain: env.TenantDomain,
  token: id === null ? undefined : await as(id),
});
const REF = { tenantId: ORG };
const PAGE = { after: 0, limit: 100, role: null } as const;

const publicList = async (
  q: Partial<Reach.MembersQuery> = {},
): Promise<Reach.MembersAnswer> =>
  TenantClient.publicMembers(await at(null), REF, { ...PAGE, ...q });
const ids = (a: Reach.MembersAnswer): number[] =>
  a.members.map((m) => m.accountId);
const isPublic = async (id: number): Promise<boolean> =>
  TenantClient.isPublicMember(await at(null), REF, id);
const setPublic = async (
  caller: number | null,
  id: number,
  shown: boolean,
): Promise<void> =>
  TenantClient.setPublicMember(await at(caller), REF, id, shown);

/** What `act` was refused with: its status and type; "answered" when it wasn't. */
async function refusal(act: () => Promise<unknown>): Promise<unknown> {
  try {
    await act();
  } catch (e) {
    if (e instanceof HttpError) return [e.status, e.type];
    throw e;
  }
  return "answered";
}

/** An org whose owner is OWNER, with MEMBER and the agent AGENT as members, none public. */
async function org(): Promise<void> {
  await applyDirectory(env.directory);
  for (const id of [OWNER, MEMBER, OUTSIDER]) {
    await addAccount(env.directory, { id, login: "p" + String(id) });
    const t = tenant(id);
    await t.fetch("https://tenant.local/", {
      method: "DELETE",
      headers: { Authorization: "Bearer " + (await service("delete")) },
    });
    await t.fetch("https://tenant.local/", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await service("construct")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tenantId: id, kind: "User", firstOwner: null }),
    });
  }
  await tenant(ORG).fetch("https://tenant.local/", {
    method: "DELETE",
    headers: { Authorization: "Bearer " + (await service("delete")) },
  });
  const made = await tenant(ORG).fetch("https://tenant.local/", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + (await service("construct")),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      tenantId: ORG,
      kind: "Organization",
      firstOwner: OWNER,
    }),
  });
  expect(made.status).toBe(201);
  await addMembers(MEMBER, AGENT);
}

/** Members written as rows, as a restore would: private, as every new one is. */
const addMembers = (...accounts: readonly number[]): Promise<void> =>
  runInDurableObject(
    tenant(ORG),
    (_: TenantDomain, state: DurableObjectState) => {
      AuditSql.act(
        state.storage,
        { actor: Audit.NOBODY, admin: false, now: 1 },
        () => {
          for (const id of accounts)
            state.storage.sql.exec(
              "INSERT INTO members (account_id, role) VALUES (?, 'member')",
              id,
            );
        },
      );
    },
  );

describe("an organization's public members", () => {
  beforeEach(org);

  it("is private by default: strangers see none, and the members list says so", async () => {
    expect(await publicList()).toEqual({
      members: [],
      next: null,
      cursor: null,
      total: 0,
    });
    for (const id of [OWNER, MEMBER, AGENT])
      expect(await isPublic(id), String(id)).toBe(false);
    const all = await TenantClient.members(await at(OWNER), REF, PAGE);
    expect(all.members).toEqual([
      { accountId: OWNER, role: "owner", state: "active", public: false },
      { accountId: MEMBER, role: "member", state: "active", public: false },
      { accountId: AGENT, role: "member", state: "active", public: false },
    ]);
    // The members list stays the members': the public one lets no stranger into it.
    expect(
      await refusal(async () =>
        TenantClient.members(await at(null), REF, PAGE),
      ),
    ).toEqual([401, "unauthenticated"]);
    expect(
      await refusal(async () =>
        TenantClient.members(await at(OUTSIDER), REF, PAGE),
      ),
    ).toEqual([404, "not-found"]);
  });

  it("shows a member who makes theirs public to a stranger, and hides them again", async () => {
    await setPublic(MEMBER, MEMBER, true);
    expect(await publicList()).toEqual({
      members: [
        { accountId: MEMBER, role: "member", state: "active", public: true },
      ],
      next: null,
      cursor: null,
      total: 1,
    });
    expect(await isPublic(MEMBER)).toBe(true);
    // Paged and filtered as the members list is: by role, by login.
    expect(await publicList({ role: "owner" })).toMatchObject({
      members: [],
      total: 0,
    });
    expect(ids(await publicList({ role: "member" }))).toEqual([MEMBER]);
    expect(ids(await publicList({ sort: "login" }))).toEqual([MEMBER]);
    // Those inside see it in the members list.
    const all = await TenantClient.members(await at(OWNER), REF, PAGE);
    expect(all.members.find((m) => m.accountId === MEMBER)?.public).toBe(true);
    // Saying it twice changes nothing.
    await setPublic(MEMBER, MEMBER, true);
    expect((await publicList()).total).toBe(1);

    await setPublic(MEMBER, MEMBER, false);
    expect(await publicList()).toMatchObject({ members: [], total: 0 });
    expect(await isPublic(MEMBER)).toBe(false);
  });

  it("pages the public ones by id, with the count of them all", async () => {
    for (const id of [OWNER, MEMBER]) await setPublic(id, id, true);
    const first = await publicList({ limit: 1 });
    expect(ids(first)).toEqual([OWNER]);
    expect(first.next).toBe(OWNER);
    expect(first.total).toBe(2);
    const rest = await publicList({ limit: 1, after: OWNER });
    expect(ids(rest)).toEqual([MEMBER]);
    expect(rest.next).toBeNull();
  });

  it("is only that member's to change: an owner, an outsider and a stranger are refused", async () => {
    for (const shown of [true, false]) {
      for (const caller of [OWNER, OUTSIDER])
        expect(
          await refusal(() => setPublic(caller, MEMBER, shown)),
          String(caller),
        ).toEqual([403, "forbidden"]);
      expect(await refusal(() => setPublic(null, MEMBER, shown))).toEqual([
        401,
        "unauthenticated",
      ]);
    }
    // One who isn't a member has no membership to show.
    expect(await refusal(() => setPublic(OUTSIDER, OUTSIDER, true))).toEqual([
      403,
      "not-a-member",
    ]);
    expect(ids(await publicList())).toEqual([]);
  });

  it("never makes an agent's public: organization members who show are people", async () => {
    expect(await refusal(() => setPublic(OWNER, AGENT, true))).toEqual([
      422,
      "not-a-user",
    ]);
    expect(await isPublic(AGENT)).toBe(false);
  });

  it("goes with a member who leaves: back, they're private again", async () => {
    await setPublic(MEMBER, MEMBER, true);
    await TenantClient.deleteMember(await at(MEMBER), REF, MEMBER, {
      keep: false,
    });
    expect((await publicList()).total).toBe(0);
    await addMembers(MEMBER);
    expect(await isPublic(MEMBER)).toBe(false);
  });

  it("reads the public members through an index: no statement sorts or scans", async () => {
    const plans = await runInDurableObject(
      tenant(ORG),
      (_: TenantDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const single = singleRowTables(
          sql
            .exec<{
              name: string;
              sql: string;
            }>("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
            .toArray(),
        );
        // Each statement the reads run, with its bindings, as they run it.
        const statements: [string, ...unknown[]][] = [];
        const spy = new Proxy(sql, {
          get(target, key): unknown {
            if (key !== "exec") {
              const kept: unknown = Reflect.get(target, key);
              return kept;
            }
            return (query: string, ...args: unknown[]) => {
              statements.push([query, ...args]);
              return target.exec(query, ...args);
            };
          },
        });
        for (const role of [null, "owner", "member"] as const) {
          ReachSql.listMembers(spy, 0, {
            limit: 101,
            role,
            publicOnly: true,
            skip: 0,
          });
          ReachSql.listMembersByLogin(spy, null, {
            limit: 101,
            role,
            publicOnly: true,
          });
        }
        ReachSql.isPublicMember(spy, MEMBER);
        ReachSql.selectPublicCounts(spy);
        ReachSql.setMemberPublic(spy, MEMBER, false);
        return statements.map(([query, ...args]) => ({
          query,
          kinds: planKinds(
            sql
              .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...args)
              .toArray()
              .map((r) => r.detail),
            single,
          ),
        }));
      },
    );
    expect(plans.length).toBeGreaterThan(5);
    for (const p of plans) expect(p.kinds, p.query).toEqual([]);
  });
});
