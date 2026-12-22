// What outlives a token that made it says which token that was: a connected app, from its approval to its row
// and its audit entries, and what's made through that app. (A token's own tokens end with it:
// mint-authority.test.ts.)
import { NOBODY } from "@githost/lib/audit";
import { reads } from "@githost/directory/d1";
import * as AuditSql from "@githost/lib/audit-sql";
import {
  SELF,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AccountDomain } from "../../src/account/account-domain.ts";
import { prune, s256 } from "../../src/connector/connector-ops.ts";
import {
  call,
  made,
  post,
  revoke,
  sealFor,
  signedIn,
  verifies,
  world,
} from "./as-person.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import { makeWorld, rawToken, serviceSeal, stubOf } from "./replay.ts";

/** `credential`'s seal at any account's object. */
async function sealAt(at: "admin", credential: string): Promise<string> {
  const response = await stubOf(at).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + credential,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["web", "auth"], rid: "test", meter: null }),
  });
  expect(response.status).toBe(200);
  return (await response.json<{ seal: string }>()).seal;
}

const VERIFIER =
  "a-pkce-verifier-of-at-least-forty-three-characters-0123456789";
const CLIENT = "https://client.example/metadata.json";
const REDIRECT = "http://127.0.0.1:33418/callback";

/** The browser a full-access token opened: its session's text. */
async function openedBy(token: string): Promise<string> {
  const { status, body } = await post("/sessions", token, {});
  expect(status).toBe(201);
  return String(body["session"]);
}

/** auth's consent for the person on `seal`: the answer, its code on it. */
const approve = async (seal: string) =>
  await post(
    "/connector/codes",
    await serviceSeal("auth", "consent", { on: seal }),
    {
      clientId: CLIENT,
      clientName: "Client",
      redirectUri: REDIRECT,
      scopes: ["mcp"],
      resource: "http://127.0.0.1:8787/mcp",
      codeChallenge: (await s256(VERIFIER)) ?? "",
    },
  );

const exchange = (code: string) =>
  post("/connector/token", code, {
    grantType: "authorization_code",
    clientId: CLIENT,
    redirectUri: REDIRECT,
    codeVerifier: VERIFIER,
  });

/** A full-access token's ask, as mint-authority.test.ts makes one. */
const MADE = { name: "minted", expires: { kind: "default" } };
/** A fine-grained one's, which an app may ask for too. */
const FINE = {
  ...MADE,
  full: false,
  permissions: { contents: "read" },
  repositories: [],
  refs: null,
  paths: null,
  agentsOrg: null,
};

type Made = {
  id: string;
  madeWith: string | null;
  madeWithId: string | null;
};

const connections = (): Promise<Made[]> =>
  runInDurableObject(stubOf("person"), (_instance, state) =>
    state.storage.sql
      .exec<Made>("SELECT id, madeWith, madeWithId FROM ConnectorGrant")
      .toArray(),
  );

/** What each connection still standing was approved with. */
const standing = (): Promise<(string | null)[]> =>
  runInDurableObject(stubOf("person"), (_instance, state) =>
    state.storage.sql
      .exec<{ madeWith: string | null }>(
        "SELECT madeWith FROM ConnectorGrant WHERE revokedAt IS NULL",
      )
      .toArray()
      .map((g) => g.madeWith),
  );

/** What each of the log's app entries says the person acted through. */
const through = () =>
  runInDurableObject(stubOf("person"), (_instance, state) =>
    AuditSql.selectAfter(state.storage.sql, 0, 100)
      .map((r) => r.entry)
      .filter((e) => e.what === "app")
      .map((e) => e.through),
  );

describe("an administrator's sign-in link", () => {
  it("keeps the line of the token it was made with", async () => {
    await makeWorld(SERVICE_FIXTURES.signInLink);
    const seal = await sealAt(
      "admin",
      await rawToken("admin", "personal", "admin"),
    );
    const answer = await SELF.fetch("https://auth/service/signin/links", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await serviceSeal("web", "admin", { on: seal })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ login: "mona", hours: 24 }),
    });
    expect(answer.status).toBe(201);
    await answer.body?.cancel();
    const link = await env.signin
      .prepare("SELECT made_with FROM links")
      .first<{ made_with: string }>();
    expect(JSON.parse(link?.made_with ?? "null")).toEqual({
      account: ACCOUNTS.admin,
      tokens: ["t-personal"],
      // No browser was in it.
      from: [],
    });
  });
});

describe("a connected app", () => {
  it("names the token whose browser approved it, and so do its audit entries", async () => {
    await world();
    const seal = await sealFor(
      await openedBy(await rawToken("person", "personal", "person")),
    );
    const code = await approve(seal);
    expect(code.status).toBe(201);
    expect((await exchange(String(code.body["code"]))).status).toBe(200);
    const [grant] = await connections();
    expect(grant).toMatchObject({
      madeWith: "token",
      madeWithId: "t-personal",
    });
    const ended = await call(
      "DELETE",
      "/connector/grants/" + String(grant?.id),
      await serviceSeal("auth", "connections", { on: seal }),
      undefined,
    );
    expect(ended.status).toBe(204);
    const named = { kind: "token", id: "t-personal" };
    expect(await through()).toMatchObject([named, named]);
  });

  it("says its person was signed in where they were", async () => {
    await world();
    const code = await approve(await sealFor(await signedIn()));
    expect((await exchange(String(code.body["code"]))).status).toBe(200);
    expect(await connections()).toMatchObject([
      { madeWith: "signed-in", madeWithId: null },
    ]);
    expect(await through()).toMatchObject([{ kind: "signed-in", id: null }]);
  });

  it("isn't made once the token that approved it has ended", async () => {
    await world();
    const seal = await sealFor(
      await openedBy(await rawToken("person", "personal", "person")),
    );
    const code = await approve(seal);
    expect(code.status).toBe(201);
    await revoke("t-personal");
    // Its code, still good for the minute, and its seal, good for as long.
    expect(await exchange(String(code.body["code"]))).toMatchObject({
      status: 400,
      body: { type: "invalid_grant" },
    });
    expect((await approve(seal)).status).toBe(401);
    expect(await connections()).toEqual([]);
  });

  it("ends with the token that approved it, and with the one that token came from", async () => {
    await world();
    const first = await rawToken("person", "personal", "person");
    const connect = async (token: string): Promise<string> => {
      const code = await approve(await sealFor(await openedBy(token)));
      const pair = await exchange(String(code.body["code"]));
      expect(pair.status).toBe(200);
      return String(pair.body["refresh_token"]);
    };
    const second = made(await post("/tokens/full", first, MADE));
    const apps = [await connect(first), await connect(second.text)];
    // One approved where the person was signed in isn't the token's.
    const own = await approve(await sealFor(await signedIn()));
    expect((await exchange(String(own.body["code"]))).status).toBe(200);
    await revoke("t-personal");
    expect(await standing()).toEqual(["signed-in"]);
    for (const refresh of apps)
      expect(
        await post("/connector/token", refresh, {
          grantType: "refresh_token",
          clientId: CLIENT,
        }),
      ).toMatchObject({ status: 400, body: { type: "invalid_grant" } });
  });

  it("ends from the queue where its token connected more than a page of them", async () => {
    await world();
    const seal = await sealFor(
      await openedBy(await rawToken("person", "personal", "person")),
    );
    for (let i = 0; i < 21; i += 1) {
      const code = await approve(seal);
      expect((await exchange(String(code.body["code"]))).status).toBe(200);
    }
    await revoke("t-personal");
    expect(await standing()).toHaveLength(1);
    for (let i = 0; i < 5 && (await standing()).length > 0; i += 1)
      await runDurableObjectAlarm(stubOf("person"));
    expect(await standing()).toEqual([]);
  });

  it("is its token's maker's once that token has run out and gone", async () => {
    await world();
    const seal = await sealFor(
      await openedBy(await rawToken("person", "personal", "person")),
    );
    const code = await approve(seal);
    expect((await exchange(String(code.body["code"]))).status).toBe(200);
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        const { sql } = state.storage;
        sql.exec(
          "UPDATE Token SET madeWithId = 't-above' WHERE tokenId = 't-personal'",
        );
        sql.exec("DELETE FROM Token WHERE tokenId = 't-personal'");
      });
    });
    expect(await connections()).toMatchObject([
      { madeWith: "token", madeWithId: "t-above" },
    ]);
  });
});

/** A connection its person approved on `seal`: its id, and its app's own two credentials. */
async function connect(seal: string): Promise<{
  readonly id: string;
  readonly access: string;
  readonly refresh: string;
}> {
  const before = new Set((await connections()).map((c) => c.id));
  const code = await approve(seal);
  const pair = await exchange(String(code.body["code"]));
  expect(pair.status).toBe(200);
  const mine = (await connections()).find((c) => !before.has(c.id));
  return {
    id: String(mine?.id),
    access: String(pair.body["access_token"]),
    refresh: String(pair.body["refresh_token"]),
  };
}

/** The seal mcp acts on for an app's access token. */
async function appSeal(access: string): Promise<string> {
  const response = await SELF.fetch("https://auth/service/credentials/verify", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " + (await serviceSeal("mcp", "verify", { anonymous: true })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      credential: access,
      aud: ["mcp", "auth", "repo"],
      rid: "test",
      meter: null,
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json<{ seal: string }>()).seal;
}

const refreshed = (refresh: string) =>
  post("/connector/token", refresh, {
    grantType: "refresh_token",
    clientId: CLIENT,
  });

const disconnect = async (id: string): Promise<void> => {
  const ended = await call(
    "DELETE",
    "/connector/grants/" + id,
    await serviceSeal("auth", "connections", {
      on: await sealFor(await signedIn()),
    }),
    undefined,
  );
  expect(ended.status).toBe(204);
};

/** A row's madeWith and madeWithId, by token. */
const makerOf = (tokenId: string) =>
  runInDurableObject(stubOf("person"), (_instance, state) =>
    state.storage.sql
      .exec("SELECT madeWith, madeWithId FROM Token WHERE tokenId = ?", tokenId)
      .one(),
  );

/** A codespace on no repository. */
const PLAIN = {
  displayName: "harbor",
  count: 1,
  repoId: null,
  ref: null,
  devcontainerPath: null,
  setup: false,
  size: "standard-1",
  idleMinutes: 30,
  retentionMinutes: 60,
  standingBy: false,
  key: null,
};

describe("what's made through a connected app", () => {
  /** An app, a token and a second app made through it, a token made through that, and one made signed in. */
  async function family() {
    await world();
    const own = await sealFor(await signedIn());
    const app = await connect(own);
    const seal = await appSeal(app.access);
    const first = made(await post("/tokens", seal, FINE));
    const other = await connect(seal);
    const second = made(
      await post("/tokens", await appSeal(other.access), FINE),
    );
    const signed = made(await post("/tokens", own, FINE));
    return { app, seal, first, second, other, signed };
  }

  /** Everything `family` made through its app has ended, and what its person made signed in hasn't. */
  async function gone(f: Awaited<ReturnType<typeof family>>): Promise<void> {
    expect(await verifies(f.first.text)).toBe(401);
    expect(await verifies(f.second.text)).toBe(401);
    expect((await refreshed(f.other.refresh)).status).toBe(400);
    expect(await verifies(f.signed.text)).toBe(200);
  }

  it("names its connection, and ends with it, all the way down; what its person made signed in doesn't", async () => {
    const f = await family();
    expect(await makerOf(f.first.id)).toEqual({
      madeWith: "connector",
      madeWithId: f.app.id,
    });
    await disconnect(f.app.id);
    await gone(f);
    // Its seal is good for up to a minute more, and makes nothing in that time.
    expect((await post("/tokens", f.seal, FINE)).status).toBe(401);
  });

  it("ends when a used refresh token comes back", async () => {
    const f = await family();
    const next = await refreshed(f.app.refresh);
    expect(next.status).toBe(200);
    // Its next one used too, so the first isn't a retry.
    expect((await refreshed(String(next.body["refresh_token"]))).status).toBe(
      200,
    );
    expect((await refreshed(f.app.refresh)).status).toBe(400);
    await gone(f);
  });

  it("ends when the app's credential is found somewhere it shouldn't be", async () => {
    const f = await family();
    const hash = [
      ...new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(f.app.access),
        ),
      ),
    ]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      expect(
        state.storage.sql
          .exec("SELECT hash FROM ConnectorToken WHERE hash = ?", hash)
          .toArray(),
      ).toHaveLength(1);
    });
    const told = await post(
      "/credential/leaked",
      await serviceSeal("repo", "leaked", { for: ACCOUNTS.person }),
      { hashes: [hash], where: "a public repository", kept: false },
    );
    expect(told.status, JSON.stringify(told.body)).toBe(200);
    await gone(f);
  });

  it("ends when the app gives its connection back", async () => {
    const f = await family();
    const given = await post("/connector/revoke", f.app.refresh, {
      clientId: CLIENT,
    });
    expect(given.status).toBeLessThan(300);
    await gone(f);
  });

  it("ends with the token above its connection", async () => {
    await world();
    const seal = await sealFor(
      await openedBy(await rawToken("person", "personal", "person")),
    );
    const app = await connect(seal);
    const token = made(await post("/tokens", await appSeal(app.access), FINE));
    await revoke("t-personal");
    expect(await verifies(token.text)).toBe(401);
  });

  it("goes on when its connection only runs out, and is the connection's maker's then", async () => {
    await world();
    const above = await rawToken("person", "personal", "person");
    const app = await connect(await sealFor(await openedBy(above)));
    const token = made(await post("/tokens", await appSeal(app.access), FINE));
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        state.storage.sql.exec("DELETE FROM ConnectorToken");
        state.storage.sql.exec(
          "DELETE FROM ConnectorGrant WHERE id = ?",
          app.id,
        );
      });
    });
    expect(await verifies(token.text)).toBe(200);
    expect(await makerOf(token.id)).toMatchObject({ madeWithId: "t-personal" });
    await revoke("t-personal");
    expect(await verifies(token.text)).toBe(401);
  });

  it("ends below an app that ended first, though ended apps are cleared away before the queue gets there", async () => {
    await world();
    const app = await connect(await sealFor(await signedIn()));
    const seal = await appSeal(app.access);
    const below = await connect(seal);
    const last = made(await post("/tokens", await appSeal(below.access), FINE));
    // A page of tokens that come before that one.
    for (let i = 0; i < 20; i += 1)
      expect((await post("/tokens", seal, FINE)).status).toBe(201);
    await disconnect(app.id);
    expect(await standing()).toEqual([]);
    expect(await verifies(last.text)).toBe(200);
    const kept = await runInDurableObject(
      stubOf("person"),
      (instance: AccountDomain, state) => {
        const context = instance.view(reads(env.directory), reads(env.signin));
        if (context === undefined) throw new Error("the account isn't open");
        expect(prune(context, Date.now())).toBe(false);
        return state.storage.sql
          .exec<{ id: string }>("SELECT id FROM ConnectorGrant")
          .toArray()
          .map((g) => g.id);
      },
    );
    expect(kept).toContain(below.id);
    for (let i = 0; i < 6; i += 1)
      await runDurableObjectAlarm(stubOf("person"));
    expect(await verifies(last.text)).toBe(401);
    // And then they go.
    expect(await connections()).toEqual([]);
  });

  it("stops the codespace made through it, which says which app that was", async () => {
    await world();
    const app = await connect(await sealFor(await signedIn()));
    const making = await post("/codespaces", await appSeal(app.access), PLAIN);
    expect(making.status, JSON.stringify(making.body)).toBe(201);
    const locks = () =>
      runInDurableObject(stubOf("person"), (_instance, state) =>
        state.storage.sql
          .exec("SELECT madeWithId, lockedWith FROM Codespace")
          .toArray(),
      );
    expect(await locks()).toEqual([{ madeWithId: app.id, lockedWith: null }]);
    await disconnect(app.id);
    expect(await locks()).toEqual([
      { madeWithId: app.id, lockedWith: "Client" },
    ]);
  });
});
