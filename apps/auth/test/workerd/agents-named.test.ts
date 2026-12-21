// The repositories a person names as they make an agent (agents-named-ops.ts, githost#648): checked at each
// owner's Tenant before anything is made, and given there once it is, on the person's own seal.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type * as Agents from "../../src/agents/agents.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  ownsRepos,
  principalSeal,
  sentTo,
  setMembers,
  stubOf,
} from "./replay.ts";

const GRANT: Agents.Grant = {
  scopes: { contents: "write", issues: "write" },
  repos: [501, 502],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path) at = Reflect.get(Object(at), key);
  return at;
}

const tenant = (id: number) => "t" + String(id);

const set = (id: number, key: string, value: unknown): Promise<void> =>
  runInDurableObject(env.TenantDomain.getByName(tenant(id)), (_, state) =>
    state.storage.put(key, value),
  );

/** What each Tenant was asked to check or give, in order. */
async function named(id: number): Promise<unknown[]> {
  return (await sentTo(env.TenantDomain, tenant(id)))
    .filter((s) => s.path === "/reach/named")
    .map((s) => s.body);
}

async function make(
  name: string,
  grant: Partial<Agents.Grant> | null,
  owner: "person" | "org" = "person",
): Promise<{ readonly status: number; readonly body: unknown }> {
  const response = await stubOf(owner).fetch("https://auth/agents", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name,
      displayName: null,
      budget: null,
      grant: grant === null ? null : { ...GRANT, ...grant },
      mayStart: true,
      secrets: [],
    }),
  });
  return { status: response.status, body: await response.json() };
}

/** Whether the person has an agent of this name, made or half made. */
const there = (name: string): Promise<boolean> =>
  runInDurableObject(
    stubOf("person"),
    (_, state) =>
      state.storage.sql
        .exec("SELECT 1 FROM OwnedAgent WHERE name = ?", name)
        .toArray().length > 0,
  );

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  await ownsRepos("org", [601, 602]);
  // The Tenants outlive a test: what an earlier one set goes.
  for (const id of [ACCOUNTS.person, ACCOUNTS.org])
    for (const key of ["refusedNamed", "refusedLater"]) await set(id, key, []);
  await set(ACCOUNTS.org, "namedDown", false);
});

describe("the repositories a person names as they make an agent", () => {
  it("are checked, then given, once at each owner's Tenant, at the most its permissions come to", async () => {
    const [person, org] = [
      (await named(ACCOUNTS.person)).length,
      (await named(ACCOUNTS.org)).length,
    ];
    const made = await make("finder", { repos: [501, 601, 502] });
    expect(made.status).toBe(201);
    expect(field(made.body, "notGiven")).toEqual([]);
    const agentId = field(made.body, "agent", "accountId");
    const asked = (repos: number[]) => [
      { repos, role: "write", agentId: null },
      { repos, role: "write", agentId },
    ];
    expect((await named(ACCOUNTS.person)).slice(person)).toEqual(
      asked([501, 502]),
    );
    expect((await named(ACCOUNTS.org)).slice(org)).toEqual(asked([601]));
    for (const [scopes, role] of [
      [{ contents: "read" }, "read"],
      [{ contents: "write", administration: "write" }, "admin"],
    ] as const) {
      expect((await make(role + "er", { scopes })).status).toBe(201);
      expect((await named(ACCOUNTS.person)).at(-1)).toMatchObject({ role });
    }
  });

  it("make nothing when one can't be given: every such one is said, with why and whom to ask", async () => {
    await set(ACCOUNTS.org, "refusedNamed", [
      { repoId: 601, why: "not-admin" },
      { repoId: 602, why: "not-found" },
    ]);
    const before = (await named(ACCOUNTS.person)).length;
    const refused = await make("finder", { repos: [501, 601, 602, 999] });
    expect([refused.status, field(refused.body, "type")]).toEqual([
      422,
      "repositories-not-given",
    ]);
    const errors = field(refused.body, "errors");
    expect(errors).toMatchObject([
      { field: "601", code: "custom" },
      { field: "602", code: "missing" },
      { field: "999", code: "missing" },
    ]);
    const said = (i: number) =>
      String(field(errors, String(i), "message")).replace(/\d+/u, "N");
    expect(said(0)).toContain("/rN, so you can't give an agent access");
    expect(said(0)).toContain("Ask an owner of ");
    // One they can't read is said as one that isn't there, and by nothing but its id.
    expect(said(1)).toBe(said(2));
    expect(await there("finder")).toBe(false);
    expect((await named(ACCOUNTS.person)).slice(before)).toEqual([
      { repos: [501], role: "write", agentId: null },
    ]);
  });

  it("are said by id where one wasn't given after all, and the agent stands", async () => {
    await set(ACCOUNTS.person, "refusedLater", [
      { repoId: 502, why: "not-admin" },
    ]);
    await set(ACCOUNTS.org, "namedDown", true);
    const made = await make("finder", { repos: [501, 502, 601] });
    expect(made.status).toBe(201);
    expect(field(made.body, "notGiven")).toEqual([502, 601]);
    expect(await there("finder")).toBe(true);
  });

  it("are at most five owners', and none for a grant that lists none", async () => {
    const owners = await env.directory.batch<{ readonly id: number }>(
      [1, 2, 3, 4, 5, 6].map((i) =>
        env.directory
          .prepare(
            "INSERT INTO accounts (login, login_lc, type, created_at) VALUES (?1, ?1, 'User', 0) RETURNING id",
          )
          .bind("owner-" + String(i) + "-" + crypto.randomUUID().slice(0, 8)),
      ),
    );
    await env.directory.batch(
      owners.map((o, i) =>
        env.directory
          .prepare(
            "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, 'x', 'x', 1, 'ready', 1) RETURNING id",
          )
          .bind(700 + i, o.results[0]?.id ?? 0),
      ),
    );
    const refused = await make("finder", {
      repos: [700, 701, 702, 703, 704, 705],
    });
    expect([refused.status, field(refused.body, "type")]).toEqual([
      422,
      "too-many-owners",
    ]);
    const before = (await named(ACCOUNTS.person)).length;
    for (const [name, grant] of [
      ["free", null],
      ["wide", { repos: "all" }],
      ["bare", { repos: [] }],
    ] as const)
      expect((await make(name, grant)).status).toBe(201);
    expect((await named(ACCOUNTS.person)).slice(before)).toEqual([]);
  });

  it("are an organization's own for its agent, whose grant gives them", async () => {
    expect((await construct("org")).status).toBe(201);
    await setMembers("org", ["person"], []);
    const before = (await named(ACCOUNTS.org)).length;
    const refused = await make("finder", { repos: [601, 501, 999] }, "org");
    expect(refused.status).toBe(422);
    const errors = field(refused.body, "errors");
    expect(errors).toMatchObject([
      { field: "501", code: "missing" },
      { field: "999", code: "missing" },
    ]);
    expect((await make("finder", { repos: [601] }, "org")).status).toBe(201);
    expect((await named(ACCOUNTS.org)).slice(before)).toEqual([]);
  });
});
