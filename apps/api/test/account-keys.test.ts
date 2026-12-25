// A person's or an organization's keys for their agents, by name (src/rest/account-keys-ops.ts): names in and out, the
// Tenant asked by its own numbers on the caller's seal, and an agent's passing one on. Who may, and what a key is, are
// repo's (apps/repo/test/account-keys.test.ts). Every key here is made up.
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const KEYS = "/api/accounts/acceptance/keys";
const SCOUT = 2 ** 40 + 1025;
const DEPLOYER = 2 ** 40 + 2049;
const PIN = 501;
const WHERE = {
  hosts: ["api.example.com"],
  headers: [{ header: "authorization", how: "bearer" }],
  calls: null,
};
const BODY = { name: "SITE", value: "made-up", where: WHERE };

const user = (agentId: number, ownerId: number) => ({
  agentId,
  ownerId,
  givenBy: 101,
  fromId: null,
});
const KEY = {
  id: "a1.7",
  number: 7,
  name: "SITE",
  users: [user(DEPLOYER, 1), { ...user(SCOUT, 101), fromId: DEPLOYER }],
  repositories: [{ repoId: PIN }, { repoId: 999 }],
};

const USED = {
  by: { kind: "agent", id: SCOUT },
  hour: 1,
  host: "api.example.com",
  sent: 2,
  in: [PIN, 999],
};

const world = (
  answer: (s: Sent) => Answer | undefined = () => undefined,
  o: Parameters<typeof fakeWorld>[0] = {},
) =>
  fakeWorld({
    ...o,
    tenant: (s) =>
      answer(s) ??
      (s.path.startsWith("/account-keys")
        ? s.method === "DELETE" || s.path.includes("/passed/")
          ? { status: 204, body: null }
          : s.path === "/account-keys" && s.method === "GET"
            ? { status: 200, body: { canSave: true, keys: [KEY] } }
            : s.path.includes("/uses")
              ? { status: 200, body: { uses: [USED], after: null } }
              : { status: 200, body: KEY }
        : undefined),
  });

const ask = async (
  w: ReturnType<typeof fakeWorld>,
  method: string,
  path: string,
  body?: unknown,
) => {
  const r = await call(w, method, path, {
    auth: "Bearer " + w.accounts.person.token,
    ...(body === undefined ? {} : { body }),
  });
  return {
    ...r,
    asked: w.sent
      .filter((s) => s.to === "tenant")
      .map((s) => [s.name, s.method, s.path, s.body]),
  };
};

describe("an account's keys over REST", () => {
  it("saves one for the agents and repositories named, and answers with their names", async () => {
    const r = await ask(world(), "POST", KEYS, {
      ...BODY,
      agents: ["mona/Scout", "acceptance/deployer"],
      repositories: ["pin", "acceptance/pin"],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.asked).toEqual([
      [
        "t1",
        "POST",
        "/account-keys",
        {
          ...BODY,
          agents: [
            { agentId: SCOUT, ownerId: 101, until: null, mayPassOn: true },
            { agentId: DEPLOYER, ownerId: 1, until: null, mayPassOn: true },
          ],
          repoIds: [PIN, PIN],
          reposUntil: null,
        },
      ],
    ]);
    expect(r.body).toMatchObject({
      users: [
        { login: "acceptance/deployer", givenByLogin: "mona" },
        { login: "mona/scout", fromLogin: "acceptance/deployer" },
      ],
      // One it was given to that's gone keeps its id.
      repositories: [
        { fullName: "acceptance/pin" },
        { repoId: 999, fullName: null },
      ],
    });
  });

  it("saves one until a time, for the agents and the repositories, and not to be passed on", async () => {
    const until = 4_000_000_000_000;
    const r = await ask(world(), "POST", KEYS, {
      ...BODY,
      agents: ["mona/scout"],
      repositories: ["pin"],
      until,
      mayPassOn: false,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.asked[0]?.[3]).toEqual({
      ...BODY,
      agents: [{ agentId: SCOUT, ownerId: 101, until, mayPassOn: false }],
      repoIds: [PIN],
      reposUntil: until,
    });
    for (const wrong of [{ until: "Friday" }, { mayPassOn: "no" }]) {
      const refused = await ask(world(), "POST", KEYS, { ...BODY, ...wrong });
      expect(refused.status).toBe(422);
      expect(refused.asked).toEqual([]);
    }
  });

  it("saves nothing where a name is nobody's, and says each that is", async () => {
    for (const [body, type, said] of [
      [{ agents: ["mona/nobody", "mona/scout"] }, "no-agent", "mona/nobody"],
      [{ repositories: ["pin", "attic"] }, "no-repository", "attic"],
      [{ agents: "mona/scout" }, "validation", "agents"],
    ] as const) {
      const r = await ask(world(), "POST", KEYS, { ...BODY, ...body });
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body), type).toContain(said);
      expect(r.asked).toEqual([]);
    }
  });

  it("names each agent a save was refused for by its login", async () => {
    const r = await ask(
      world(() => ({
        status: 422,
        body: {
          type: "agent-stopped",
          message: "It can't use this key: it's stopped",
          errors: [
            {
              resource: "Key",
              field: "agents." + String(SCOUT),
              code: "agent-stopped",
              message: "it's stopped",
            },
          ],
        },
      })),
      "POST",
      KEYS,
      { ...BODY, agents: ["mona/scout"] },
    );
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain("agents.mona/scout");
    expect(JSON.stringify(r.body)).not.toContain(String(SCOUT));
  });

  it("asks for each thing done to one by its name", async () => {
    const at = "/account-keys/SITE";
    for (const [method, path, body, status, asked] of [
      ["GET", "/SITE", undefined, 200, ["GET", at, null]],
      ["PUT", "/SITE", { about: "Maps" }, 200, ["PUT", at, { about: "Maps" }]],
      ["DELETE", "/SITE", undefined, 204, ["DELETE", at, null]],
      [
        "GET",
        "/SITE/uses?after=x",
        undefined,
        200,
        ["GET", at + "/uses?after=x", null],
      ],
      [
        "PUT",
        "/SITE/agents/mona%2Fscout",
        { until: 9 },
        200,
        [
          "PUT",
          at + "/agents/" + String(SCOUT),
          { ownerId: 101, until: 9, mayPassOn: true },
        ],
      ],
      [
        "DELETE",
        "/SITE/agents/mona%2Fscout",
        undefined,
        204,
        ["DELETE", at + "/agents/" + String(SCOUT), null],
      ],
      [
        "PUT",
        "/SITE/repositories/pin",
        {},
        200,
        ["PUT", at + "/repositories/501", { until: null }],
      ],
      [
        "DELETE",
        "/SITE/repositories/pin",
        undefined,
        204,
        ["DELETE", at + "/repositories/501", null],
      ],
    ] as const) {
      const r = await ask(world(), method, KEYS + path, body);
      expect(r.status, method + path + JSON.stringify(r.body)).toBe(status);
      expect(r.asked, method + path).toEqual([["t1", ...asked]]);
    }
    const list = await ask(world(), "GET", KEYS);
    expect(list.body).toMatchObject({
      canSave: true,
      keys: [{ users: [{ login: "acceptance/deployer" }, {}] }],
    });
  });

  it("says who used it and where they were working, by name", async () => {
    const r = await ask(world(), "GET", KEYS + "/SITE/uses");
    expect(r.body).toEqual({
      uses: [
        {
          ...USED,
          by: { kind: "agent", id: SCOUT, login: "mona/scout" },
          in: [
            { repoId: PIN, fullName: "acceptance/pin" },
            { repoId: 999, fullName: null },
          ],
        },
      ],
      after: null,
    });
  });

  it("is a stranger's, a narrower token's or nobody's account's with no Tenant asked", async () => {
    const w = world();
    expect((await call(w, "GET", KEYS)).status).toBe(401);
    const narrow = await call(w, "POST", KEYS, {
      auth: "Bearer " + w.accounts.narrow.token,
      body: BODY,
    });
    expect(narrow.status).toBe(403);
    expect((await ask(w, "GET", "/api/accounts/nobody/keys")).status).toBe(404);
    expect((await ask(w, "GET", "/api/accounts/acceptance")).status).toBe(404);
    expect((await ask(w, "PATCH", KEYS + "/SITE")).asked).toEqual([]);
  });
});

describe("an agent passing on a key it has", () => {
  it("is asked of its own home, for the agent named", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.agent.token;
    const path = "/api/keys/site/agents/mona%2Fscout";
    const put = await call(w, "PUT", path, {
      auth,
      body: { until: 9, of: "a5" },
    });
    expect(put.status, JSON.stringify(put.body)).toBe(204);
    const del = await call(w, "DELETE", path + "?of=r12", { auth });
    expect(del.status).toBe(204);
    const at = "/account-keys/passed/SITE/agents/" + String(SCOUT);
    expect(
      w.sent
        .filter((s) => s.to === "tenant")
        .map((s) => [s.method, s.path, s.body]),
    ).toEqual([
      ["PUT", at, { ownerId: 101, until: 9, scope: "a5" }],
      ["DELETE", at + "?scope=r12", null],
    ]);
    const home = w.sent.find((s) => s.to === "tenant")?.name;
    expect(home).toBe("t" + String(w.accounts.agent.principal.owner));
    const bad = await call(w, "PUT", path, { auth, body: { of: 5 } });
    expect(bad.status).toBe(422);
  });
});

describe("an agent's asks for a key", () => {
  const ASKED = { id: 4, name: "SITE", agentId: SCOUT };
  const asking = () =>
    world((s) =>
      s.path === "/account-keys/asks/4" && s.method === "GET"
        ? { status: 200, body: { ask: ASKED, over: null, key: KEY } }
        : undefined,
    );

  it("are made at its own home, saying where it works when it reads that repository; one it can't is one there isn't", async () => {
    const w = world(undefined, {
      repos: [{ id: 888, owner_id: 1, name: "not-theirs" }],
    });
    const bodies = [];
    for (const repository of [
      "acceptance/pin",
      "acceptance/not-theirs",
      "acceptance/nothing",
      null,
    ]) {
      const r = await call(w, "POST", "/api/keys/asks", {
        auth: "Bearer " + w.accounts.agent.token,
        body: { name: "SITE", where: WHERE, why: "Ships", repository },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      bodies.push(r.body);
    }
    expect(bodies[1]).toEqual(bodies[2]);
    const sent = { name: "SITE", where: WHERE, why: "Ships" };
    const home = "t" + String(w.accounts.agent.principal.owner);
    expect(
      w.sent
        .filter((s) => s.to === "tenant")
        .map((s) => [s.name, s.method, s.path, s.body]),
    ).toEqual(
      [PIN, null, null, null].map((repoId) => [
        home,
        "POST",
        "/account-keys/asks",
        { ...sent, repoId },
      ]),
    );
    const bad = await call(w, "POST", "/api/keys/asks", {
      auth: "Bearer " + w.accounts.agent.token,
      body: { name: "SITE", repository: "pin" },
    });
    expect(bad.status).toBe(422);
  });

  it("are read, given and refused by whose keys they are, each name said", async () => {
    const one = await ask(asking(), "GET", KEYS + "/asks/4");
    expect(one.body).toMatchObject({
      ask: ASKED,
      over: null,
      key: { users: [{ login: "acceptance/deployer" }, {}] },
    });
    const given = await ask(asking(), "PUT", KEYS + "/asks/4", { value: "x" });
    expect(given.asked).toEqual([
      ["t1", "PUT", "/account-keys/asks/4", { value: "x" }],
    ]);
    const because = { because: "Use the staging one" };
    const no = await ask(asking(), "DELETE", KEYS + "/asks/4", because);
    expect([no.status, no.asked]).toEqual([
      204,
      [["t1", "DELETE", "/account-keys/asks/4", because]],
    ]);
    // Without why, and what isn't there.
    expect((await ask(asking(), "DELETE", KEYS + "/asks/4")).status).toBe(204);
    expect((await ask(asking(), "GET", KEYS + "/asks/x")).status).toBe(404);
    expect((await ask(asking(), "POST", KEYS + "/asks", {})).status).toBe(405);
  });
});
