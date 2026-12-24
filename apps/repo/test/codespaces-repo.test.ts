// Repo's /codespaces front (codespaces-repo-http.ts), with a real Repo and its keys object: one secret by
// name through the routes as the REST API reaches them (route-guard's matchPath on `:name`), the names a
// repository doesn't keep, and may-write, which decides whether an agent's start gets this repository's.
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { addAccount, placeRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { sealValue } from "../src/ci/secret-seal.ts";
import * as Codespaces from "../src/codespaces/codespaces.ts";
import { OBJECT_ROUTES, OBJECT_ROWS } from "../src/routes.ts";
import { declared, ownRowsOf } from "./rows-of.ts";

const OWNER = 11;
const STRANGER = 99;
const WRITER = 77;
/** An agent of OWNER's (agent ids are 2^40 and up), and one of STRANGER's. */
const AGENT = 2 ** 40 + 11;
const STRANGERS_AGENT = 2 ** 40 + 99;
/** Who makes every write straight to a keys object here. */
const ACTOR = {
  by: { kind: "user", id: OWNER, owner: null, chain: [] },
  through: { kind: "signed-in", id: null, session: null },
  login: "u11",
};
let next = 0;

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function repository(
  visibility: "public" | "private" = "public",
): Promise<number> {
  const repoId = 8800 + next++;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + seal },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "codespaces-" + String(repoId),
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  await tenantHolds(repoId);
  return repoId;
}

/** A service's own seal, for the Tenant's construct and replication routes. */
const service = async (
  iss: "auth" | "repo",
  purpose: string,
): Promise<Record<string, string>> => ({
  authorization:
    "Bearer " +
    (await testSeal({
      iss,
      key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose, anonymous: true },
    })),
  "Content-Type": "application/json",
});

/** A Tenant's route, on auth's or repo's own seal, which must succeed. */
async function atTenant(
  tenantId: number,
  path: string,
  iss: "auth" | "repo",
  purpose: string,
  body: unknown,
): Promise<void> {
  const res = await env.TenantDomain.getByName("t" + String(tenantId)).fetch(
    "https://tenant.local" + path,
    {
      method: "POST",
      headers: await service(iss, purpose),
      body: JSON.stringify(body),
    },
  );
  expect(res.status, path + ": " + (await res.text())).toBeLessThan(300);
}

/** An agent at its home, its owner's Tenant, as auth's account stream delivers it: the account, then its grant. */
async function addAgent(id: number, ownerId: number): Promise<void> {
  await addAccount(env.directory, {
    id: ownerId,
    login: "u" + String(ownerId),
  });
  await env.directory
    .prepare(
      "INSERT INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, ?, ?, NULL)",
    )
    .bind(id, ownerId, "a" + String(id), "a" + String(id))
    .run();
  await atTenant(ownerId, "/replication/deliver", "auth", "replication", {
    stream: { kind: "account", id },
    events: [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: id,
        login: "a" + String(id),
        kind: "Bot",
        ownerId,
        name: "",
      },
      {
        type: "account/standing",
        seq: 2,
        at: 0,
        accountId: id,
        version: 0,
        state: "live",
        given: { role: "write", repos: "all" },
        stopped: null,
      },
      { type: "account/chain", seq: 3, at: 0, accountId: id, chain: [ownerId] },
    ],
  });
}

/** OWNER's and STRANGER's Tenants, each with its agent, made once; OWNER's holds `repoId` (ci-secrets.test's withReader). */
let tenantsMade = false;
async function tenantHolds(repoId: number): Promise<void> {
  const tenant = env.TenantDomain.getByName("t" + String(OWNER));
  if (!tenantsMade) {
    for (const [tenantId, agentId] of [
      [OWNER, AGENT],
      [STRANGER, STRANGERS_AGENT],
    ] as const) {
      await atTenant(tenantId, "/", "auth", "construct", {
        tenantId,
        kind: "User",
        firstOwner: null,
      });
      await addAgent(agentId, tenantId);
    }
    tenantsMade = true;
  }
  await placeRepo(env.directory, repoId, OWNER);
  const delivered = await tenant.fetch(
    "https://tenant.local/replication/deliver",
    {
      method: "POST",
      headers: await service("repo", "replication"),
      body: JSON.stringify({
        stream: { kind: "repo", id: repoId },
        events: [
          {
            type: "repo/created",
            seq: 1,
            at: 0,
            repoId,
            name: "codespaces-" + String(repoId),
            ownerId: OWNER,
            visibility: "public",
          },
        ],
      }),
    },
  );
  expect(delivered.status).toBeLessThan(300);
  // Owning an agent gives it no role (reach-ops): OWNER gives theirs write here, as a collaborator, and
  // answers its invitation, as its person.
  const asOwner = async (path: string, body: unknown): Promise<unknown> => {
    const res = await tenant.fetch("https://tenant.local" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + (await person(OWNER)),
        "Content-Type": "application/json",
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(res.status, path + ": " + text).toBeLessThan(300);
    return text === "" ? null : JSON.parse(text);
  };
  const invited = await asOwner("/reach/invitations", {
    kind: "repo",
    repoId,
    inviteeId: AGENT,
    role: "write",
  });
  const inviteId: unknown = Reflect.get(Object(invited), "inviteId");
  expect(typeof inviteId).toBe("number");
  await asOwner("/reach/invitations/" + String(inviteId) + "/accept", null);
}

/** `id`, a person, joins the repository at `role`: OWNER's invitation, and their own answer. */
async function joins(repoId: number, id: number, role: string): Promise<void> {
  await addAccount(env.directory, { id, login: "u" + String(id) });
  const tenant = env.TenantDomain.getByName("t" + String(OWNER));
  const post = async (by: number, path: string, body?: unknown) => {
    const res = await tenant.fetch("https://tenant.local" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + (await person(by)),
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(res.status, path + ": " + text).toBeLessThan(300);
    return text;
  };
  const invited: unknown = JSON.parse(
    await post(OWNER, "/reach/invitations", {
      kind: "repo",
      repoId,
      inviteeId: id,
      role,
    }),
  );
  const inviteId: unknown = Reflect.get(Object(invited), "inviteId");
  expect(typeof inviteId).toBe("number");
  await post(id, "/reach/invitations/" + String(inviteId) + "/accept");
}

/** A person signed in, as auth seals them, or on a fine-grained token of theirs with `scopes`. */
const person = (
  id: number,
  scopes?: Record<string, "read" | "write">,
): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id,
      login: "u" + String(id),
      owner: null,
      chain: [],
      token:
        scopes === undefined
          ? null
          : {
              id: "t",
              scopes,
              repos: "all",
              refs: null,
              paths: null,
              expiresAt: null,
              agentsOrg: null,
            },
      grantVersion: null,
      credential:
        scopes === undefined
          ? { kind: "signed-in" }
          : { kind: "token", id: "t", expiresAt: null },
      session: null,
    },
  });

/** api's claim for an agent's start. */
const start = (forId: number): Promise<string> =>
  testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "codespaces-start", for: forId },
  });

async function call<T>(
  repoId: number,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await stub(repoId).fetch("https://repo/codespaces" + path, {
    method,
    headers: { authorization: "Bearer " + token },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

/** `value` sealed to repository `r`'s Codespaces public key, as `gh secret set --app codespaces` sends it. */
async function sealed(
  r: number,
  token: string,
  value: string,
): Promise<{ encrypted_value: string; key_id: string }> {
  const k = await call<{ keyId: string; key: string }>(
    r,
    token,
    "GET",
    "/public-key",
  );
  const encrypted = sealValue(value, k.body.key);
  if (encrypted === undefined) throw new Error("no public key");
  return { encrypted_value: encrypted, key_id: k.body.keyId };
}

describe("Repo's /codespaces", () => {
  it("puts, reads and deletes one secret by its name, any case, and never answers its value", async () => {
    const r = await repository();
    const owner = await person(OWNER);
    const put = await call(
      r,
      owner,
      "PUT",
      "/secrets/my_token",
      await sealed(r, owner, "made-up-value"),
    );
    expect(put.status, JSON.stringify(put.body)).toBe(201);
    const got = await call<Record<string, unknown>>(
      r,
      owner,
      "GET",
      "/secrets/MY_TOKEN",
    );
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    expect(got.body).toMatchObject({ name: "MY_TOKEN", visibility: "all" });
    expect(JSON.stringify(got.body)).not.toContain("made-up-value");
    const again = await call(
      r,
      owner,
      "PUT",
      "/secrets/MY_TOKEN",
      await sealed(r, owner, "another-value"),
    );
    // A value in clear is never taken, as GitHub never takes one (the wiki's How-an-agent-uses-a-key-it-never-sees).
    expect(
      (await call(r, owner, "PUT", "/secrets/MY_TOKEN", { value: "x" })).status,
    ).toBe(422);
    expect(again.status).toBe(200);
    const list = await call<{ secrets: { name: string }[] }>(
      r,
      owner,
      "GET",
      "/secrets",
    );
    expect(list.body.secrets.map((s) => s.name)).toEqual(["MY_TOKEN"]);
    expect((await call(r, owner, "DELETE", "/secrets/my_token")).status).toBe(
      204,
    );
    expect((await call(r, owner, "GET", "/secrets/MY_TOKEN")).status).toBe(404);
  });

  it("keeps neither Claude subscription name, and refuses a bad name and anyone who can't write secrets", async () => {
    const r = await repository();
    const owner = await person(OWNER);
    for (const name of [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "remote_control_credentials_json",
      "GITHUB_TOKEN",
      "9LIVES",
    ])
      expect(
        (
          await call(
            r,
            owner,
            "PUT",
            "/secrets/" + name,
            await sealed(r, owner, "x"),
          )
        ).status,
        name,
      ).toBe(422);
    const stranger = await person(STRANGER);
    expect(
      (await call(r, stranger, "PUT", "/secrets/MINE", { value: "x" })).status,
    ).toBe(403);
    expect((await call(r, stranger, "GET", "/secrets")).status).toBe(403);
  });

  it("lets a writer see a repository's secrets, and only an administrator set or delete one", async () => {
    const r = await repository();
    const owner = await person(OWNER);
    const writer = await person(WRITER);
    await joins(r, WRITER, "write");
    const place = (hosts: readonly string[]) => ({
      hosts,
      headers: [{ header: "authorization", how: "bearer" }],
      calls: null,
    });
    const put = (token: string, body: unknown) =>
      call(r, token, "PUT", "/secrets/ANTHROPIC_AUTH_TOKEN", body);
    const held = place(["api.example.com", "b.example.com"]);
    const narrower = place(["api.example.com"]);
    expect(
      (
        await put(owner, {
          ...(await sealed(r, owner, "made-up")),
          where: held,
        })
      ).status,
    ).toBe(201);
    expect((await call(r, writer, "GET", "/secrets")).status).toBe(200);
    expect((await call(r, writer, "GET", "/public-key")).status).toBe(200);
    // Refused for who they are: the narrowing is the administrator's to make below.
    for (const body of [
      { where: narrower },
      { where: place(["other.example.net"]) },
      { where: null },
      await sealed(r, owner, "another"),
    ])
      expect((await put(writer, body)).status, JSON.stringify(body)).toBe(403);
    expect(
      (await call(r, writer, "DELETE", "/secrets/ANTHROPIC_AUTH_TOKEN")).status,
    ).toBe(403);
    expect((await put(owner, { where: narrower })).status).toBe(200);
    for (const where of [place(["other.example.net"]), held, null]) {
      const refused = await put(owner, { where });
      expect(refused.status, JSON.stringify(where)).toBe(422);
      expect(refused.body).toMatchObject({ type: "value-needed" });
    }
    expect(
      (
        await put(owner, {
          ...(await sealed(r, owner, "made-up")),
          where: null,
        })
      ).status,
    ).toBe(200);
  });

  it("names an organization's secrets that reach the repository to whoever may list its own, and never a person's", async () => {
    const r = await repository();
    const owner = await person(OWNER);
    const writer = await person(WRITER);
    const reader = await person(STRANGER);
    await joins(r, WRITER, "write");
    await joins(r, STRANGER, "read");
    const auths = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "codespaces", for: OWNER },
    });
    // The same in both of the owner's objects, each name with its object's letter: Actions secrets in `o`,
    // Codespaces ones in `a`, which for a person holds their own.
    for (const level of ["o", "a"]) {
      const at = (method: string, path: string, body?: unknown) =>
        env.KeysDomain.getByName(level + String(OWNER)).fetch(
          "https://keys.local/codespaces" + path,
          {
            method,
            headers: { authorization: "Bearer " + auths },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          },
        );
      const k = await (
        await at("GET", "/public-key")
      ).json<{ keyId: string; key: string }>();
      const encrypted = sealValue("made-up", k.key);
      if (encrypted === undefined) throw new Error("no public key");
      for (const [name, more] of [
        ["EVERYWHERE", { visibility: "all" }],
        ["PRIVATE_ONES", { visibility: "private" }],
        ["CHOSEN", { selected: [r] }],
        ["ELSEWHERE", { selected: [r + 999] }],
      ] as const) {
        const res = await at(
          "PUT",
          "/secrets/" + level.toUpperCase() + "_" + name,
          {
            actor: ACTOR,
            home: null,
            value: { encrypted, keyId: k.keyId },
            ...more,
          },
        );
        expect(res.status, name + ": " + (await res.text())).toBe(201);
      }
    }
    const secret = await repository("private");
    const list = async (
      token: string,
      area: string,
      query = "",
      repoId = r,
    ) => {
      const res = await stub(repoId).fetch(
        `https://repo/${area}/organization-secrets${query}`,
        { headers: { authorization: "Bearer " + token } },
      );
      return {
        status: res.status,
        body: await res.json<Codespaces.Reaching>(),
      };
    };
    const nothing = { totalCount: 0, secrets: [] };
    // Theirs, as a person's: nobody here is told of it, an administrator included.
    for (const token of [owner, writer])
      for (const area of ["ci", "codespaces"])
        expect((await list(token, area)).body, area).toEqual(nothing);

    await env.directory
      .prepare("UPDATE accounts SET type = 'Organization' WHERE id = ?")
      .bind(OWNER)
      .run();
    try {
      for (const [area, letter] of [
        ["ci", "O"],
        ["codespaces", "A"],
      ] as const) {
        const got = await list(writer, area);
        expect(got.status, area).toBe(200);
        // Not the private repositories' (this one is public), nor another repository's.
        expect(
          got.body.secrets.map((s) => s.name),
          area,
        ).toEqual([letter + "_CHOSEN", letter + "_EVERYWHERE"]);
        for (const s of got.body.secrets)
          expect(Object.keys(s).toSorted()).toEqual([
            "createdAt",
            "name",
            "updatedAt",
          ]);
        const second = await list(writer, area, "?limit=1&offset=1");
        expect(second.body.totalCount).toBe(2);
        expect(second.body.secrets.map((s) => s.name)).toEqual([
          letter + "_EVERYWHERE",
        ]);
        // A private one gets those for private repositories too, and not what's chosen for this one.
        expect(
          (await list(owner, area, "", secret)).body.secrets.map((s) => s.name),
        ).toEqual([letter + "_EVERYWHERE", letter + "_PRIVATE_ONES"]);
        // As the repository's own list answers them: a reader, and a writer's token that doesn't carry secrets.
        expect((await list(reader, area)).status, area).toBe(403);
        const token = await person(WRITER, { contents: "write" });
        expect((await list(token, area)).status, area).toBe(403);
      }
    } finally {
      await env.directory
        .prepare("UPDATE accounts SET type = 'User' WHERE id = ?")
        .bind(OWNER)
        .run();
    }
  });

  it("says whether an agent's start may have this repository's secrets: an agent of its owner's yes, a stranger's no", async () => {
    const r = await repository();
    const may = async (forId: number, ownerId: number): Promise<unknown> => {
      const res = await call<unknown>(
        r,
        await start(forId),
        "POST",
        "/may-write",
        // As auth's AgentTree has it: its creator first.
        { ownerId, chain: [ownerId] },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body;
    };
    expect(await may(AGENT, OWNER)).toEqual({ may: true, private: false });
    expect(await may(STRANGERS_AGENT, STRANGER)).toEqual({ may: false });
    // Only api's start claim asks it, and a person's credential manages, never asks.
    expect(
      (
        await call(r, await person(OWNER), "POST", "/may-write", {
          ownerId: OWNER,
          chain: [],
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
  });
});

// The front's own rows, at two sizes (#220): a repository with one secret, and one at MAX_SECRETS. The
// front reads only can()'s, and passes the call to the keys object, whose rows its own routes declare
// (codespaces-rows.test.ts): so its own cost doesn't grow with the secrets.
describe("rows the front costs (#220)", () => {
  async function measured(secrets: number) {
    const r = await repository();
    const owner = await person(OWNER);
    const value = await sealed(r, owner, "made-up-value");
    for (let i = 0; i < secrets - 1; i++)
      await call(r, owner, "PUT", "/secrets/S" + String(i), value);
    const out: Record<
      string,
      { read: number; written: number; status: number }
    > = {};
    const at = async (
      key: string,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      let status = 0;
      const used = await ownRowsOf(stub(r), async () => {
        status = (await call(r, owner, method, path, body)).status;
      });
      out[key] = { ...used, status };
    };
    await at("GET /codespaces/public-key", "GET", "/public-key");
    await at("PUT /codespaces/secrets/:name", "PUT", "/secrets/T", value);
    await at("GET /codespaces/secrets", "GET", "/secrets?per_page=100");
    await at("GET /codespaces/secrets/:name", "GET", "/secrets/T");
    await at("DELETE /codespaces/secrets/:name", "DELETE", "/secrets/T");
    return out;
  }

  it(
    "reads can()'s rows and no more, whatever the repository's secrets",
    { timeout: 120_000 },
    async () => {
      const few = await measured(1);
      const most = await measured(Codespaces.MAX_SECRETS);
      const routes = OBJECT_ROUTES["RepoDomain"] ?? [];
      const floor = OBJECT_ROWS["RepoDomain"]?.request ?? {
        read: 0,
        written: 0,
      };
      for (const [key, f] of Object.entries(few)) {
        const m = most[key];
        console.log(`${key}: ${JSON.stringify(f)} ${JSON.stringify(m)}`);
        const [method = "", path = ""] = key.split(" ");
        const rows = declared(routes, method, path);
        expect(f.status, key).toBeLessThan(300);
        expect(m?.status, key).toBeLessThan(300);
        expect(m?.read ?? Infinity, key).toBeLessThanOrEqual(
          rows.read + floor.read,
        );
        expect(m?.written ?? Infinity, key).toBeLessThanOrEqual(
          rows.written + floor.written,
        );
        expect(m?.read, key).toBe(f.read);
      }
    },
  );
});
