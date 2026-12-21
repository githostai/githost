// The repositories a person names as they make an agent (agents-named-ops.ts, githost#648): checked at each
// owner's Tenant before anything is made, and given there once it is, on the person's own seal.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import type * as Agents from "../../src/agents/agents.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  ownsRepos,
  principalSeal,
  sentTo,
  serviceSeal,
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
  firstToken = true,
  bearer?: string,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const response = await stubOf(owner).fetch("https://auth/agents", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " + (bearer ?? (await principalSeal("person", "session"))),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name,
      displayName: null,
      budget: null,
      grant: grant === null ? null : { ...GRANT, ...grant },
      mayStart: true,
      secrets: [],
      ...(firstToken ? {} : { firstToken }),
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
    for (const key of ["refusedNamed", "refusedLater", "openNamed"])
      await set(id, key, []);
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
      { repos, role: "write", agentId: null, making: false },
      { repos, role: "write", agentId, making: true },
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

  it("are named on the person's own seal when a front makes it for them, never the front's", async () => {
    const seal = await principalSeal("person", "session");
    const before = (await sentTo(env.TenantDomain, tenant(ACCOUNTS.person)))
      .length;
    // mcp's start_agent: its service claim acts on the person's seal, and a service claim nests in no other.
    const made = await make(
      "helper",
      { repos: [501] },
      "person",
      true,
      await serviceSeal("mcp", "agents", { on: seal }),
    );
    expect(made.status).toBe(201);
    const asked = (await sentTo(env.TenantDomain, tenant(ACCOUNTS.person)))
      .slice(before)
      .filter((s) => s.path === "/reach/named");
    expect(asked).toHaveLength(2);
    for (const call of asked) {
      const payload = String(call.authorization).split(".")[1] ?? "";
      const claims: unknown = JSON.parse(
        atob(payload.replace(/-/gu, "+").replace(/_/gu, "/")),
      );
      expect(field(claims, "sub", "on")).toBe(seal);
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
      { repos: [501], role: "write", agentId: null, making: false },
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

  it("don't stop it where they're public: it's made with no role there, whatever it may do elsewhere", async () => {
    await set(ACCOUNTS.org, "refusedNamed", [
      { repoId: 601, why: "not-admin" },
    ]);
    await set(ACCOUNTS.org, "openNamed", [601, 602]);
    const before = (await named(ACCOUNTS.org)).length;
    const made = await make("finder", { repos: [501, 601, 602] });
    expect([
      made.status,
      field(made.body, "notGiven"),
      field(made.body, "takesPart"),
    ]).toEqual([201, [], [601]]);
    const agentId = field(made.body, "agent", "accountId");
    // The one it may be given is; the other is never asked for again.
    expect((await named(ACCOUNTS.org)).slice(before)).toEqual([
      { repos: [601, 602], role: "write", agentId: null, making: false },
      { repos: [602], role: "write", agentId, making: true },
    ]);
    // Taken from its person between the two asks: it takes part there too, with nothing to try again.
    await set(ACCOUNTS.org, "refusedLater", [
      { repoId: 602, why: "not-admin" },
    ]);
    const later = await make("finder-2", { repos: [602] });
    expect([
      field(later.body, "notGiven"),
      field(later.body, "takesPart"),
    ]).toEqual([[], [602]]);
    // A private one beside a public one still stops it.
    await set(ACCOUNTS.org, "openNamed", [602]);
    const refused = await make("finder-3", { repos: [601, 602] });
    expect(field(refused.body, "errors")).toMatchObject([{ field: "601" }]);
    expect(await there("finder-3")).toBe(false);
  });

  it("are given again by the try that finishes a half-made one, each checked again first", async () => {
    const made = await make("finder", { repos: [501] });
    const agentId = field(made.body, "agent", "accountId");
    const unmake = () =>
      runInDurableObject(stubOf("person"), (_, state) => {
        state.storage.sql.exec(
          "UPDATE OwnedAgent SET made = 0 WHERE name = 'finder'",
        );
      });
    await unmake();
    const before = (await named(ACCOUNTS.person)).length;
    expect((await make("finder", { repos: [501] })).status).toBe(201);
    expect((await named(ACCOUNTS.person)).slice(before)).toEqual([
      { repos: [501], role: "write", agentId: null, making: false },
      { repos: [501], role: "write", agentId, making: true },
    ]);
    // Its person can't give it any more: the retry is refused at the check, and nothing is given.
    await unmake();
    await set(ACCOUNTS.person, "refusedNamed", [
      { repoId: 501, why: "not-admin" },
    ]);
    const again = (await named(ACCOUNTS.person)).length;
    expect((await make("finder", { repos: [501] })).status).toBe(422);
    expect((await named(ACCOUNTS.person)).slice(again)).toEqual([
      { repos: [501], role: "write", agentId: null, making: false },
    ]);
  });

  it("are at most two owners', and none for a grant that lists none", async () => {
    const owners = await env.directory.batch<{ readonly id: number }>(
      [1, 2, 3].map((i) =>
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
      repos: [700, 701, 702],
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
    // Somebody else's public one, which its maker may even administer: it takes part, and is given nothing.
    await set(ACCOUNTS.person, "openNamed", [501]);
    const asked = (await named(ACCOUNTS.person)).length;
    const outside = await make("helper", { repos: [601, 501] }, "org");
    expect([outside.status, field(outside.body, "takesPart")]).toEqual([
      201,
      [501],
    ]);
    expect((await named(ACCOUNTS.person)).slice(asked)).toEqual([
      { repos: [501], role: "write", agentId: null, making: false },
    ]);
    expect((await named(ACCOUNTS.org)).slice(before)).toEqual([]);
  });
});

describe("the repositories a person names for an agent that's made", () => {
  /** POST /grant/named at the agent's own Account, on its person's seal. */
  const nameFor = async (
    agentId: number,
    repos: readonly number[],
  ): Promise<{ readonly status: number; readonly body: unknown }> => {
    const response = await env.AccountDomain.getByName(
      Account.objectName({ accountId: agentId }),
    ).fetch("https://auth/grant/named", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ repos }),
    });
    return { status: response.status, body: await response.json() };
  };

  it("are checked, added to its grant and given, one owner's a request, as a making names them (githost#648)", async () => {
    const made = await make("finder", { repos: [501] });
    expect(made.status).toBe(201);
    const agentId = Number(field(made.body, "agent", "accountId"));
    const before = (await named(ACCOUNTS.org)).length;
    // Twice: the second finds them named, and gives them again, which changes nothing there.
    for (const _ of [1, 2]) {
      const answer = await nameFor(agentId, [601, 602]);
      expect([answer.status, field(answer.body, "grant", "repos")]).toEqual([
        200,
        [501, 601, 602],
      ]);
      expect(field(answer.body, "notGiven")).toEqual([]);
      expect(field(answer.body, "takesPart")).toEqual([]);
    }
    expect((await named(ACCOUNTS.org)).slice(before, before + 2)).toEqual([
      { repos: [601, 602], role: "write", agentId: null, making: false },
      { repos: [601, 602], role: "write", agentId, making: false },
    ]);
    // Two owners at once is two requests.
    const both = await nameFor(agentId, [502, 601]);
    expect([both.status, field(both.body, "type")]).toEqual([
      422,
      "too-many-owners",
    ]);
  });

  it("change nothing when one can't be given, and say each with why", async () => {
    const made = await make("finder", { repos: [501] });
    const agentId = Number(field(made.body, "agent", "accountId"));
    await set(ACCOUNTS.org, "refusedNamed", [
      { repoId: 602, why: "not-admin" },
    ]);
    const refused = await nameFor(agentId, [601, 602]);
    expect([refused.status, field(refused.body, "type")]).toEqual([
      422,
      "repositories-not-given",
    ]);
    expect(field(refused.body, "errors")).toMatchObject([
      { field: "602", code: "custom" },
    ]);
    const grant = await env.AccountDomain.getByName(
      Account.objectName({ accountId: agentId }),
    ).fetch("https://auth/grant", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    expect(field(await grant.json(), "grant", "repos")).toEqual([501]);
  });
});

describe("an agent made with no first token", () => {
  it("has none, and is otherwise made the same", async () => {
    const made = await make("finder", { repos: [501] }, "person", false);
    expect(made.status).toBe(201);
    expect(made.body).not.toHaveProperty("token");
    expect(field(made.body, "notGiven")).toEqual([]);
    const id = Number(field(made.body, "agent", "accountId"));
    const tokens = await runInDurableObject(
      env.AccountDomain.getByName("a" + String(id)),
      (_, state) =>
        state.storage.sql.exec("SELECT COUNT(*) AS n FROM Token").toArray(),
    );
    expect(tokens).toEqual([{ n: 0 }]);
    expect(await there("finder")).toBe(true);
  });
});
