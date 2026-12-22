// What outlives a token that made it says which token that was: a connected app, from its approval to its row
// and its audit entries. (A token's own tokens end with it: mint-authority.test.ts.)
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import {
  SELF,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { s256 } from "../../src/connector/connector-ops.ts";
import {
  call,
  made,
  post,
  revoke,
  sealFor,
  signedIn,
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
