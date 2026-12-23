// What `git` and `gh` use in a codespace's terminal: whose it is, what it's for, who may have it, and when
// it ends.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import * as Codespace from "../../src/codespace/codespace.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as StopSql from "../../src/stop/stop-sql.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  construct,
  keeps,
  makeWorld,
  principalSeal,
  send,
  serviceSeal,
  stubOf,
} from "./replay.ts";

const REPO = 32;
const NAME = "harbor-" + "a".repeat(16);
const ID = "r-harbor";
const HOUR = 60 * 60_000;

async function set(
  stub: DurableObjectStub,
  values: Readonly<Record<string, unknown>>,
): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    for (const [key, value] of Object.entries(values))
      if (value === undefined) await state.storage.delete(key);
      else await state.storage.put(key, value);
  });
}
const repo = () => env.RepoDomain.getByName("r" + String(REPO));
const owner = () => env.TenantDomain.getByName("t" + String(ACCOUNTS.org));

const sql = <R>(run: (sql: DurableObjectState["storage"]["sql"]) => R) =>
  runInDurableObject(stubOf("person"), (_i, state) => run(state.storage.sql));

/** The person has a codespace on REPO, which they can read and may use one on; or on no repository. */
async function world(repoId: number | null = REPO): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  for (const other of ["stranger", "admin", "org"] as const) {
    const made = await construct(other);
    if (made.status !== 201 && made.status !== 409)
      throw new Error(await made.text());
  }
  await set(repo(), {
    repoView: { repo: { tenantId: ACCOUNTS.org, defaultBranch: "main" } },
    repoDown: false,
  });
  await sql((s) => {
    CodespaceSql.insert(
      s,
      {
        id: ID,
        number: Codespace.newNumber(),
        name: NAME,
        displayName: "harbor",
        on:
          repoId === null
            ? null
            : {
                repoId,
                ownerId: ACCOUNTS.org,
                ref: "main",
                devcontainerPath: null,
                setupCommit: null,
                image: null,
                imageAsked: null,
              },
        size: "standard-1",
        idleMinutes: 30,
        retentionMinutes: 60,
        standingBy: false,
        key: null,
        madeWith: "signed-in",
        madeWithId: null,
      },
      1000,
    );
  });
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function at(
  account: "person" | "stranger" | "org",
  bearer: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + bearer,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

/** The codespace's own runner's seal, as api gets it on the engine's claim. */
async function runnerSeal(): Promise<string> {
  const { body } = await at(
    "person",
    await serviceSeal("engine", "codespace-machine", { for: ACCOUNTS.person }),
    "POST",
    "/codespaces/machine",
    { codespace: ID },
  );
  return String(field(body, "seal"));
}

const ask = async (): Promise<Answer> =>
  await at("person", await runnerSeal(), "POST", "/codespaces/credential");

/** One given now. */
async function given(): Promise<string> {
  const { status, body } = await ask();
  const token = field(body, "token");
  if (status !== 200 || typeof token !== "string")
    throw new Error(JSON.stringify(body));
  return token;
}

/** What a front gets for it. */
const verify = (token: string): Promise<Answer> =>
  at("person", token, "POST", "/verify", {
    aud: ["repo", "auth"],
    rid: "test",
    meter: null,
  });

describe("a codespace's credential", () => {
  it("is its person's, for every repository they can reach, an hour, and kept only as a hash", async () => {
    await world();
    const before = Date.now();
    const { status, body } = await ask();
    expect(status).toBe(200);
    expect(body).toMatchObject({ login: "mona" });
    const token = String(field(body, "token"));
    expect(token).toMatch(/^ghm_/);
    const ends = Number(field(body, "expiresAt"));
    expect(ends).toBeGreaterThanOrEqual(before + HOUR);
    expect(ends).toBeLessThanOrEqual(Date.now() + HOUR);
    const verified = await verify(token);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      principal: { accountId: ACCOUNTS.person, login: "mona", type: "User" },
      limits: {
        repositories: "all",
        permissions: Codespace.TOKEN_MAY,
      },
      expiresAt: ends,
    });
    const rows = await sql((s) =>
      s.exec("SELECT * FROM CodespaceToken").toArray(),
    );
    expect(rows).toEqual([
      { hash: await Credential.hash(token), codespaceId: ID, expiresAt: ends },
    ]);
  });

  it("can't make another, sign a browser in, or reach the person's account or codespaces", async () => {
    await world();
    const token = await given();
    const seal = String(field((await verify(token)).body, "seal"));
    const names = { names: [NAME] };
    for (const [method, path, body] of [
      ["GET", "/codespaces"],
      ["GET", "/codespaces/" + NAME],
      ["PATCH", "/codespaces/" + NAME, { displayName: "mine" }],
      ["POST", "/codespaces/start", names],
      ["POST", "/codespaces/stop", names],
      ["POST", "/codespaces/delete", names],
      ["POST", "/codespaces/standing", { ...names, on: true }],
      ["POST", "/codespaces/credential"],
      ["POST", "/codespaces/claim", { for: "codespaces", write: false }],
      ["GET", "/tokens"],
      [
        "POST",
        "/tokens",
        {
          name: "another",
          permissions: { contents: "write" },
          repositories: [REPO],
        },
      ],
      ["POST", "/tokens/full", {}],
      ["POST", "/browser/code", {}],
      ["POST", "/joins"],
      [
        "POST",
        "/agents",
        { name: "helper", displayName: null, budget: null, given: null },
      ],
    ] as const) {
      const refused = await at("person", seal, method, path, body);
      expect(
        [401, 403, 404],
        method + " " + path + " " + JSON.stringify(refused.body),
      ).toContain(refused.status);
    }
    expect(await sql((s) => CodespaceSql.select(s, NAME)?.displayName)).toBe(
      "harbor",
    );
    // Nor what makes a repository, or keeps or gives a credential in one.
    for (const kept of [
      "administration",
      "secrets",
      "variables",
      "repository_hooks",
      "organization_projects",
    ])
      expect(Object.keys(Codespace.TOKEN_MAY)).not.toContain(kept);
  });

  it("is given to that codespace's own runner alone", async () => {
    await world();
    const seal = await runnerSeal();
    // Its seal opens nothing at another account.
    for (const other of ["stranger", "org"] as const)
      expect(
        (await at(other, seal, "POST", "/codespaces/credential")).status,
        other,
      ).toBe(404);
    for (const bearer of [
      await principalSeal("person", "session"),
      await principalSeal("person", "full"),
      await principalSeal("admin", "session"),
      await principalSeal("agent", "session"),
      await serviceSeal("engine", "codespace-machine", {
        for: ACCOUNTS.person,
      }),
      await serviceSeal("auth", "codespace", { for: ACCOUNTS.person }),
    ])
      expect([401, 403, 404]).toContain(
        (await at("person", bearer, "POST", "/codespaces/credential")).status,
      );
    expect(
      await sql((s) => s.exec("SELECT hash FROM CodespaceToken").toArray()),
    ).toEqual([]);
  });

  it("isn't given, with why, where its person may not use codespaces, and fails where that can't be asked", async () => {
    await world();
    const token = await given();
    await set(owner(), { useDown: true });
    expect((await ask()).status).toBe(503);
    // Not knowing ends nothing.
    expect((await verify(token)).status).toBe(200);
    await set(owner(), { useDown: false, mayUse: false });
    expect(await ask()).toMatchObject({
      status: 200,
      body: { token: null, why: "not-allowed" },
    });
    // And the one it has is refused at its next use.
    expect((await verify(token)).status).toBe(401);
    await set(repo(), { repoView: undefined });
    expect((await ask()).body).toEqual({ token: null, why: "no-access" });
    await set(repo(), { repoDown: true });
    expect((await ask()).status).toBe(503);
  });

  it("is given, and used, whether or not it stands by for its person's agents", async () => {
    await world();
    const token = await given();
    const standing = (on: boolean) =>
      sql((s) => {
        s.exec(
          "UPDATE Codespace SET standingBy = ? WHERE id = ?",
          on ? 1 : 0,
          ID,
        );
      });
    await standing(true);
    expect((await ask()).body).toMatchObject({ login: "mona" });
    expect((await verify(token)).status).toBe(200);
    await standing(false);
    expect((await verify(token)).status).toBe(200);
  });

  // git caches verify's seal and charges each later request of a push on it (apps/git deps.ts), and that
  // charge asks whether the credential still stands, by its hash.
  it("is charged on api's cached seal, as gh's REST calls are, and refused at the next once its access ends", async () => {
    await world();
    const token = await given();
    const verified = await verify(token);
    expect(verified.status).toBe(200);
    const seal = String(field(verified.body, "seal"));
    const charge = async (): Promise<number> =>
      (
        await at(
          "person",
          await serviceSeal("api", "rate", { on: seal }),
          "POST",
          "/rate/charge",
          {
            meter: {
              resource: "core",
              cost: 0,
              write: false,
              conditional: false,
            },
            credential: await Credential.hash(token),
          },
        )
      ).status;
    expect(await charge()).toBe(200);
    await sql((s) => {
      s.exec("UPDATE Codespace SET accessEndedAt = 2000 WHERE id = ?", ID);
    });
    expect(await charge()).toBe(401);
  });

  it("is charged on git's cached seal for as long as it stands, and refused once its access ends", async () => {
    await world();
    const token = await given();
    const verified = await verify(token);
    expect(verified.status).toBe(200);
    const seal = String(field(verified.body, "seal"));
    const charge = async (): Promise<number> => {
      const response = await SELF.fetch("https://auth/service/rate/charge", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " + (await serviceSeal("git", "rate", { on: seal })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          meter: { resource: "core", cost: 1, write: true, conditional: false },
          credential: await Credential.hash(token),
        }),
      });
      await response.body?.cancel();
      return response.status;
    };
    expect(await charge()).toBe(200);
    await sql((s) => {
      s.exec("UPDATE Codespace SET accessEndedAt = 2000 WHERE id = ?", ID);
    });
    expect(await charge()).toBe(401);
  });

  it("is the same for a codespace with no repository, and ends once that's locked", async () => {
    await world(null);
    const token = await given();
    expect((await verify(token)).body).toMatchObject({
      principal: { accountId: ACCOUNTS.person },
      limits: { repositories: "all", permissions: Codespace.TOKEN_MAY },
    });
    await sql((s) => {
      s.exec(
        "UPDATE Codespace SET lockedAt = 5, lockedWith = '' WHERE id = ?",
        ID,
      );
    });
    expect((await verify(token)).status).toBe(401);
    expect((await ask()).status).toBe(409);
  });

  it("is refused at its next use once the codespace is deleted, its hour is up, or its person's account ends", async () => {
    await world();
    const [one, two] = [await given(), await given()];
    const ended = async (token: string): Promise<void> => {
      expect(await verify(token)).toMatchObject({
        status: 401,
        body: { type: "bad_credentials" },
      });
    };
    const hash = await Credential.hash(one);
    await sql((s) => {
      s.exec("UPDATE CodespaceToken SET expiresAt = 5 WHERE hash = ?", hash);
    });
    await ended(one);
    expect((await verify(two)).status).toBe(200);
    await sql((s) => {
      s.exec("UPDATE Account SET revokedAt = 5");
    });
    await ended(two);
    await sql((s) => {
      s.exec("UPDATE Account SET revokedAt = NULL");
    });
    expect((await verify(two)).status).toBe(200);
    const seal = await runnerSeal();
    expect(
      (
        await at(
          "person",
          await principalSeal("person", "session"),
          "POST",
          "/codespaces/delete",
          { names: [NAME] },
        )
      ).status,
    ).toBe(200);
    await ended(two);
    // The runner's seal outlives it by a moment, and gets nothing.
    expect(
      (await at("person", seal, "POST", "/codespaces/credential")).status,
    ).toBe(404);
    expect(
      await sql((s) => s.exec("SELECT hash FROM CodespaceToken").toArray()),
    ).toEqual([]);
  });

  it("ends when it's found somewhere it shouldn't be, and its codespace keeps only a few", async () => {
    await world();
    const tokens: string[] = [];
    for (let i = 0; i < Codespace.TOKENS_KEPT + 2; i++)
      tokens.push(await given());
    expect(
      await sql((s) => s.exec("SELECT hash FROM CodespaceToken").toArray()),
    ).toHaveLength(Codespace.TOKENS_KEPT);
    const last = tokens.at(-1) ?? "";
    expect((await verify(last)).status).toBe(200);
    const leaked = await at(
      "person",
      await serviceSeal("auth", "leaked", { for: ACCOUNTS.person }),
      "POST",
      "/credential/leaked",
      {
        hashes: [await Credential.hash(last)],
        where: "in harbor/pier",
        kept: false,
      },
    );
    expect(leaked.status, JSON.stringify(leaked.body)).toBeLessThan(300);
    expect((await verify(last)).status).toBe(401);
  });
});

describe("a codespace's secrets", () => {
  const post = async (path: string, body: unknown, id = ID) =>
    await at(
      "person",
      await serviceSeal("engine", "codespace-machine", {
        for: ACCOUNTS.person,
      }),
      "POST",
      "/codespaces/" + path,
      { codespace: id, ...Object(body) },
    );
  const keptNames = () =>
    sql((s) => CodespaceSql.select(s, NAME)?.orgSecrets ?? null);

  it("are its person's, and its repository's while they may use codespaces there", async () => {
    await world();
    expect(await post("start-secrets", {})).toEqual({
      status: 200,
      body: { start: { personId: ACCOUNTS.person, repoId: REPO } },
    });
    expect((await post("start-secrets", {}, "rn-other")).status).toBe(401);
    // Not known isn't a no, and isn't a yes.
    await set(owner(), { useDown: true });
    expect((await post("start-secrets", {})).status).toBe(503);
    await set(owner(), { useDown: false, mayUse: false });
    expect(await post("start-secrets", {})).toEqual({
      status: 200,
      body: { start: null },
    });
  });

  it("are its person's alone with no repository", async () => {
    await world(null);
    expect((await post("start-secrets", {})).body).toEqual({
      start: { personId: ACCOUNTS.person, repoId: null },
    });
    expect((await post("org-secrets", { names: ["ORG"] })).body).toEqual({
      given: false,
    });
  });

  it("keep which of the organization's it was given, and none once access ended", async () => {
    await world();
    for (const names of [["B", "A"], ["A"]])
      expect((await post("org-secrets", { names })).body).toEqual({
        given: true,
      });
    expect(await keptNames()).toEqual(["A", "B"]);
    expect((await post("org-secrets", { names: "A" })).status).toBe(422);
    await set(owner(), { mayUse: false });
    await post("start-secrets", {});
    expect((await post("org-secrets", { names: ["C"] })).body).toEqual({
      given: false,
    });
    expect(await keptNames()).toEqual(["A", "B"]);
  });

  it("keep none of their names once another organization owns the repository", async () => {
    await world();
    await post("org-secrets", { names: ["A"] });
    const owned = (ownerId: number) =>
      sql((s) => {
        CodespaceSql.setAccess(s, ID, { may: true, ownerId }, Date.now());
        return CodespaceSql.select(s, NAME)?.on?.ownerId;
      });
    const was = await sql(
      (s) => CodespaceSql.select(s, NAME)?.on?.ownerId ?? 0,
    );
    await owned(was);
    expect(await keptNames()).toEqual(["A"]);
    await owned(was + 1);
    expect(await keptNames()).toEqual([]);
  });

  /** The person's agent has its live session in the codespace: its id. */
  async function working(): Promise<string> {
    await keeps(ACCOUNTS.person);
    const picked = await at(
      "person",
      await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
      "POST",
      "/runners/pick",
      { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
    );
    expect(picked.status).toBe(200);
    const started = await send(SESSION_FIXTURES.start);
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    return await ofAgent((s) => {
      const [row] = s
        .exec<{ id: string }>("UPDATE Session SET runner = ? RETURNING id", ID)
        .toArray();
      if (row === undefined) throw new Error("the agent has no session");
      return row.id;
    });
  }
  const ofAgent = <R>(run: (s: DurableObjectState["storage"]["sql"]) => R) =>
    runInDurableObject(stubOf("agent"), (_i, state) => run(state.storage.sql));
  const forAgent = async (
    session: string,
    agentId: number = ACCOUNTS.agent,
  ): Promise<unknown> => {
    const { status, body } = await post("agent-secrets", { agentId, session });
    expect(status, JSON.stringify(body)).toBe(200);
    return field(body, "start");
  };

  it("for an agent there are chosen as on its own machine, for its live session in this codespace alone", async () => {
    await world();
    const session = await working();
    await sql((s) => s.exec("UPDATE Account SET zone = 'Asia/Kathmandu'"));
    expect(await forAgent(session)).toEqual({
      zone: "Asia/Kathmandu",
      agentId: ACCOUNTS.agent,
      ownerId: ACCOUNTS.person,
      personId: ACCOUNTS.person,
      chain: [ACCOUNTS.person],
      repo: "mona/site",
      worksFor: "mona/site",
      remoteControl: false,
      remoteControlBy: null,
      repoOwnerId: ACCOUNTS.org,
    });
    // Its repository was somebody else's when it was last asked: whose it is now, from the first start on.
    await sql((s) =>
      s.exec("UPDATE Codespace SET repoOwnerId = ?", ACCOUNTS.stranger),
    );
    expect(await forAgent(session)).toMatchObject({
      repoOwnerId: ACCOUNTS.org,
    });
    expect(await forAgent("another")).toBeNull();
    // Nobody of this person's.
    expect(await forAgent(session, ACCOUNTS.stranger)).toBeNull();
    await ofAgent((s) => s.exec("UPDATE Session SET runner = 'elsewhere'"));
    expect(await forAgent(session)).toBeNull();
  });

  it("for an agent there are none once it's stopped, or its person may not be in the codespace", async () => {
    await world();
    const session = await working();
    await sql((s) =>
      s.exec("UPDATE Codespace SET lockedAt = 1, lockedWith = ''"),
    );
    expect(await forAgent(session)).toBeNull();
    await sql((s) =>
      s.exec("UPDATE Codespace SET lockedAt = NULL, lockedWith = NULL"),
    );
    await ofAgent((s) => {
      StopSql.putMark(s, ACCOUNTS.agent, {
        at: 1,
        by: { id: ACCOUNTS.person, login: "mona", rank: "owner" },
        why: "test",
      });
    });
    expect(await forAgent(session)).toBeNull();
    await ofAgent((s) => {
      s.exec("DELETE FROM StopMark");
    });
    expect(await forAgent(session)).not.toBeNull();
    await set(owner(), { mayUse: false });
    expect(await forAgent(session)).toBeNull();
  });

  it("are none, for its person or an agent, while it's locked", async () => {
    await world();
    await sql((s) =>
      s.exec("UPDATE Codespace SET lockedAt = 1, lockedWith = ''"),
    );
    expect((await post("start-secrets", {})).body).toEqual({ start: null });
    expect((await post("org-secrets", { names: ["A"] })).body).toEqual({
      given: false,
    });
  });

  it("are asked for on the engine's claim for it alone", async () => {
    await world();
    for (const bearer of [
      await runnerSeal(),
      await principalSeal("person", "session"),
      await serviceSeal("engine", "container", { for: ACCOUNTS.person }),
    ])
      for (const path of ["start-secrets", "agent-secrets", "org-secrets"])
        expect([401, 403]).toContain(
          (
            await at("person", bearer, "POST", "/codespaces/" + path, {
              codespace: ID,
              names: ["A"],
            })
          ).status,
        );
  });
});
