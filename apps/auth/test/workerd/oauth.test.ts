// The OAuth authorization server for mcp, end to end in workerd: a client (its metadata document a
// fake, test/fake-client.ts) asks to connect, the person consents through web's service routes, the
// client exchanges its code with PKCE, its access token verifies as a connector only when mcp asks, and reaches repo nested in mcp's claim, refresh
// tokens rotate with one grace retry, a replayed code or refresh token revokes the grant, and Settings
// → Connections lists and ends it.
import { reads } from "@githost/directory/d1";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, inject, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as ConnectorActor from "../../src/connector/connector-actor.ts";
import { PRUNE_GRANTS } from "../../src/connector/connector-ops.ts";
import { NOBODY } from "@githost/lib/audit";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as ConnectorSql from "../../src/connector/connector-sql.ts";
import { endAccount } from "../../src/account/account-ops.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import { s256 } from "../../src/connector/connector-ops.ts";
import { CLIENT_ID, CLIENT_REDIRECT, LYING_CLIENT_ID } from "../fake-client.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import {
  makeWorld,
  send,
  serviceSeal,
  stubOf,
  type AnyFixture,
} from "./replay.ts";
import { countRowsAt, expectWithinRoute, type Rows } from "./rows-at.ts";
import { expectWithin, spentBy } from "./rows-spent.ts";

const ORIGIN = "http://127.0.0.1:8787";

/** A client's address, each call its own, so the file's calls don't spend one address's sign-in limit. */
let calls = 0;
const from = (): Record<string, string> => ({
  "CF-Connecting-IP": `198.51.100.${(calls++ % 250) + 1}`,
});
const RESOURCE = ORIGIN + "/mcp";
const VERIFIER =
  "a-pkce-verifier-of-at-least-forty-three-characters-0123456789";

/** A call to one of web's service routes, on the person's signed-in session. */
function asPerson(
  method: "GET" | "POST" | "DELETE",
  path: string,
  purpose: "consent" | "connections",
  body: unknown,
): AnyFixture {
  return {
    name: method + " " + path,
    method,
    route: path,
    path,
    account: null,
    caller: {
      kind: "service",
      iss: "web",
      purpose,
      for: null,
      on: "person",
    },
    body,
    status: 200,
    answer: null,
    match: [],
  };
}

const field = (body: unknown, key: string): unknown =>
  typeof body === "object" && body !== null
    ? Reflect.get(body, key)
    : undefined;

async function get(
  path: string,
): Promise<{ status: number; location: string }> {
  const response = await SELF.fetch(ORIGIN + path, {
    redirect: "manual",
    headers: from(),
  });
  await response.body?.cancel();
  return {
    status: response.status,
    location: response.headers.get("Location") ?? "",
  };
}

/** The client's authorization request, as its browser makes it. */
async function authorize(
  params: Record<string, string> = {},
): Promise<{ status: number; location: string }> {
  const q = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: CLIENT_REDIRECT,
    response_type: "code",
    code_challenge: (await s256(VERIFIER)) ?? "",
    code_challenge_method: "S256",
    state: "client-state",
    scope: "mcp offline_access",
    ...params,
  });
  return await get("/oauth/authorize?" + q.toString());
}

/** Authorize, then the person approves: the code on the client's redirect. */
async function approvedCode(): Promise<string> {
  const asked = await authorize();
  expect(asked.status).toBe(303);
  const req = new URL(asked.location, ORIGIN).searchParams.get("req") ?? "";
  const consented = await send(
    asPerson("POST", "/service/oauth/consent", "consent", {
      request: req,
      approve: true,
    }),
  );
  expect(consented.status).toBe(200);
  const location = new URL(String(field(consented.body, "location")));
  expect(location.origin + location.pathname).toBe(CLIENT_REDIRECT);
  expect(location.searchParams.get("state")).toBe("client-state");
  expect(location.searchParams.get("iss")).toBe(ORIGIN);
  return location.searchParams.get("code") ?? "";
}

/** POST /oauth/token as the client. */
async function tokenCall(
  fields: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const response = await SELF.fetch(ORIGIN + "/oauth/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...from(),
    },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...fields }).toString(),
  });
  return { status: response.status, body: await response.json() };
}

/** POST /oauth/revoke as the client (RFC 7009): its status, and its error body if any. */
async function revokeCall(
  fields: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const response = await SELF.fetch(ORIGIN + "/oauth/revoke", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...from(),
    },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...fields }).toString(),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : (JSON.parse(text) as unknown),
  };
}

const exchangeCode = async (
  code: string,
): Promise<{ status: number; body: unknown }> =>
  await tokenCall({
    grant_type: "authorization_code",
    code,
    redirect_uri: CLIENT_REDIRECT,
    code_verifier: VERIFIER,
  });

/** The Workers mcp asks a seal for (apps/mcp's VERIFY_AUD): itself, auth and repo. */
const MCP_AUD = ["mcp", "auth", "repo"] as const;

/**
 * An access token verified through the service scope, as the front `via` (its service claim says
 * which), for `aud`: its status, the answer's kind, and the seal.
 */
async function verify(
  token: string,
  aud: readonly string[] = MCP_AUD,
  via: "mcp" | "api" = "mcp",
  // More of the body, as a front might send it.
  more: Readonly<Record<string, unknown>> = {},
): Promise<{ status: number; kind: unknown; seal: unknown }> {
  const response = await SELF.fetch("https://auth/service/credentials/verify", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " + (await serviceSeal(via, "verify", { anonymous: true })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...more,
      credential: token,
      aud,
      rid: "test",
      meter: null,
    }),
  });
  const body: unknown = await response.json();
  return {
    status: response.status,
    kind: field(body, "kind"),
    seal: field(body, "seal"),
  };
}

/** A POST straight to mona's Account, as a Worker bound to AccountDomain could make one. */
async function atAccount(
  path: string,
  authorization: string,
  body: unknown,
): Promise<Response> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: ACCOUNTS.person }),
  ).fetch("https://auth" + path, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  await response.body?.cancel();
  return response;
}

/** `seal` as repo opens it inside mcp's service claim (S(mcp, collab), on the seal). */
async function openedAtRepo(seal: string) {
  const key = await importSigningKey(inject("rings").mcp, {
    iss: "mcp",
    ring: "service",
  });
  const claim = await signClaims(key, {
    sub: { kind: "service", purpose: "collab", on: seal },
    aud: ["repo"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  return await getAuthClaims(
    new Request("https://repo/", {
      headers: { Authorization: "Bearer " + claim },
    }),
    { keys, self: "repo" },
  );
}

/** The person's own audit entries for connected apps, oldest first, and how many copies wait to go. */
async function appEntries(): Promise<{
  entries: readonly Audit.Entry[];
  waiting: number;
}> {
  return await runInDurableObject(stubOf("person"), (_instance, state) => ({
    entries: AuditSql.selectAfter(state.storage.sql, 0, 100)
      .map((r) => r.entry)
      .filter((e) => e.what === "app"),
    waiting: state.storage.sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM audit_out")
      .one().n,
  }));
}

/** End the person's one connection from Settings. */
async function endFromSettings(): Promise<void> {
  const listed = await send(
    asPerson("GET", "/service/connections", "connections", null),
  );
  const connections = field(listed.body, "connections");
  const id = String(
    field(Array.isArray(connections) ? connections[0] : undefined, "id"),
  );
  const ended = await send({
    ...asPerson(
      "DELETE",
      "/service/connections/" + encodeURIComponent(id),
      "connections",
      null,
    ),
    route: "/service/connections/:id",
  });
  expect(ended.status).toBe(204);
}

describe("a connected app in its person's audit log", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.connections);
  });

  it("says who connected it and what it may reach, and who ended it", async () => {
    await exchangeCode(await approvedCode());
    await endFromSettings();
    const { entries, waiting } = await appEntries();
    const [made, ended] = entries;
    expect(entries).toHaveLength(2);
    const account = { kind: "account", id: ACCOUNTS.person };
    expect(made).toMatchObject({
      who: account,
      on: account,
      by: { kind: "user", id: ACCOUNTS.person },
      from: null,
      before: null,
      after: {
        client: CLIENT_ID,
        scope: "mcp offline_access",
        resource: RESOURCE,
      },
    });
    expect(ended).toMatchObject({
      by: { kind: "user", id: ACCOUNTS.person },
      from: null,
      before: made?.after,
      after: null,
    });
    // Its own name for itself is free text, so the entry leaves it out.
    expect(Object.keys(made?.after ?? {}).sort()).toEqual([
      "app",
      "client",
      "endsAt",
      "resource",
      "scope",
    ]);
    expect(waiting).toBeGreaterThan(0);
  });

  it("says when the app gave it back, or its code or refresh token came twice", async () => {
    const why = async (): Promise<unknown> => {
      const last = (await appEntries()).entries.at(-1);
      expect(last?.after).toBeNull();
      expect(last?.by).toBeNull();
      return last?.from?.why;
    };
    const given = await exchangeCode(await approvedCode());
    await revokeCall({ token: String(field(given.body, "access_token")) });
    expect(await why()).toBe("app-gave-back");

    const code = await approvedCode();
    await exchangeCode(code);
    await exchangeCode(code);
    expect(await why()).toBe("credential-reused");

    const pair = await exchangeCode(await approvedCode());
    for (let i = 0; i < 3; i++)
      await tokenCall({
        grant_type: "refresh_token",
        refresh_token: String(field(pair.body, "refresh_token")),
      });
    expect(await why()).toBe("credential-reused");
    // Three connected and three ended: the retry that was allowed wrote nothing.
    expect((await appEntries()).entries).toHaveLength(6);
  });

  it("refuses a connection made with nobody said to have made it", async () => {
    await exchangeCode(await approvedCode());
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      const { sql } = state.storage;
      expect(() => sql.exec("UPDATE ConnectorGrant SET revokedAt = 1")).toThrow(
        /NOT NULL/,
      );
      expect(() =>
        sql.exec(
          "INSERT INTO ConnectorGrant SELECT 'x', clientId, clientName, redirectUri, resource, scope, createdAt, endsAt, lastUsedAt, NULL, madeWith, madeWithId FROM ConnectorGrant",
        ),
      ).toThrow(/NOT NULL/);
    });
  });

  it("starts with the apps connected before it was recorded, and not one that ran out", async () => {
    await exchangeCode(await approvedCode());
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      const { storage } = state;
      storage.sql.exec("DROP TRIGGER audit_app_ai");
      storage.sql.exec(
        "INSERT INTO ConnectorGrant SELECT 'over', clientId, clientName, redirectUri, resource, scope, 1, 2, 1, NULL, NULL, NULL FROM ConnectorGrant",
      );
      const start = ConnectorSql.migrations.find(
        (m) => m.name === "audit-start",
      );
      if (start === undefined || !("run" in start)) throw new Error("no start");
      start.run(storage);
    });
    const { entries } = await appEntries();
    const [made, started] = entries;
    expect(entries).toHaveLength(2);
    expect(started).toMatchObject({
      by: null,
      from: { act: null, why: "already-there" },
      before: null,
      after: made?.after,
    });
  });
});

describe("connecting an OAuth client to mcp", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.connections);
  });

  it("publishes the authorization server's metadata", async () => {
    const response = await SELF.fetch(
      ORIGIN + "/.well-known/oauth-authorization-server",
    );
    const body: unknown = await response.json();
    expect(field(body, "issuer")).toBe(ORIGIN);
    expect(field(body, "token_endpoint")).toBe(ORIGIN + "/oauth/token");
    expect(field(body, "code_challenge_methods_supported")).toEqual(["S256"]);
    expect(field(body, "revocation_endpoint")).toBe(ORIGIN + "/oauth/revoke");
  });

  it("shows the consent page the request, then issues a pair the client can use at mcp only", async () => {
    const asked = await authorize();
    const req = new URL(asked.location, ORIGIN).searchParams.get("req") ?? "";
    expect(new URL(asked.location, ORIGIN).pathname).toBe("/connect");
    const view = await send(
      asPerson(
        "GET",
        "/service/oauth/request?req=" + encodeURIComponent(req),
        "consent",
        null,
      ),
    );
    expect(view.body).toEqual({
      clientId: CLIENT_ID,
      // The document's bidi override is shown as a space.
      clientName: "Example Client",
      redirectUri: CLIENT_REDIRECT,
      scopes: ["mcp", "offline_access"],
      resource: RESOURCE,
    });

    const code = await approvedCode();
    const pair = await exchangeCode(code);
    expect(pair.status).toBe(200);
    expect(field(pair.body, "token_type")).toBe("Bearer");
    expect(field(pair.body, "scope")).toBe("mcp offline_access");
    const access = String(field(pair.body, "access_token"));
    const verified = await verify(access);
    expect(verified.status).toBe(200);
    expect(verified.kind).toBe("u");
    // Only mcp may verify it: another front is refused, whatever aud it asks for, and mcp itself
    // only for a seal that names mcp.
    expect((await verify(access, ["api"], "api")).status).toBe(401);
    expect((await verify(access, MCP_AUD, "api")).status).toBe(401);
    // A front can't say it's mcp: who asked is its claim's, never its JSON's.
    expect((await verify(access, MCP_AUD, "api", { via: "mcp" })).status).toBe(
      401,
    );
    expect((await verify(access, ["repo"])).status).toBe(401);
    // Nor can a Worker bound to the Account go round the service scope: the raw /verify takes no
    // `via` (a connector there is bad credentials), and /verify/front takes only auth's own claim
    // (another's is 403, claims the route doesn't take).
    expect(
      (
        await atAccount("/verify", "Bearer " + access, {
          aud: MCP_AUD,
          rid: "test",
          meter: null,
          via: "mcp",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await atAccount(
          "/verify/front",
          "Bearer " + (await serviceSeal("mcp", "verify", { anonymous: true })),
          {
            credential: access,
            aud: MCP_AUD,
            rid: "test",
            meter: null,
            via: "mcp",
          },
        )
      ).status,
    ).toBe(403);
    // The seal reaches repo as mcp's: nested in mcp's service claim, its person, through the app.
    const opened = await openedAtRepo(String(verified.seal));
    expect(opened?.iss).toBe("mcp");
    expect(opened?.claims).toMatchObject({
      kind: "service",
      purpose: "collab",
      acting: {
        kind: "on",
        claims: {
          kind: "user",
          id: ACCOUNTS.person,
          // The app as they approved it: its cleaned name, and the host its document is from.
          credential: {
            kind: "connector",
            app: `Example Client (${new URL(CLIENT_ID).hostname})`,
          },
        },
      },
    });

    const listed = await send(
      asPerson("GET", "/service/connections", "connections", null),
    );
    const connections = field(listed.body, "connections");
    expect(Array.isArray(connections) ? connections.length : -1).toBe(1);
    const shown: unknown = Array.isArray(connections)
      ? connections[0]
      : undefined;
    expect(field(shown, "redirectUri")).toBe(CLIENT_REDIRECT);
    // Unused, it ends 30 days after it was last used (a year's grant ends later).
    expect(field(shown, "endsAt")).toBe(
      Number(field(shown, "lastUsedAt")) + 30 * 24 * 60 * 60 * 1000,
    );
  });

  it("is one yes: its seal and its row name the app and nothing it was let do", async () => {
    const pair = await exchangeCode(await approvedCode());
    const verified = await verify(String(field(pair.body, "access_token")));
    expect(
      JSON.stringify((await openedAtRepo(String(verified.seal)))?.claims),
    ).not.toContain("acts");
    const list = await send(
      asPerson("GET", "/service/connections", "connections", null),
    );
    const [newest] = field(list.body, "connections") as readonly unknown[];
    expect(field(newest, "acts")).toBeUndefined();
  });

  it("makes its person's tokens, as they would: the seal it verifies to is them (githost#583)", async () => {
    const pair = await exchangeCode(await approvedCode());
    const verified = await verify(String(field(pair.body, "access_token")));
    expect(verified.status).toBe(200);
    const made = await atAccount("/tokens", "Bearer " + String(verified.seal), {
      name: "minted",
      full: false,
      permissions: { contents: "read" },
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    });
    expect(made.status).toBe(201);
  });

  it("refuses a replayed code, and revokes what its first use made", async () => {
    const code = await approvedCode();
    const first = await exchangeCode(code);
    const access = String(field(first.body, "access_token"));
    const again = await exchangeCode(code);
    expect(again).toEqual({
      status: 400,
      body: {
        error: "invalid_grant",
        error_description: "code already used; its grant is revoked",
      },
    });
    expect((await verify(access)).status).toBe(401);
  });

  it("refuses a wrong verifier or redirect", async () => {
    const code = await approvedCode();
    const wrong = await tokenCall({
      grant_type: "authorization_code",
      code,
      redirect_uri: CLIENT_REDIRECT,
      code_verifier: VERIFIER.replace("a-", "b-"),
    });
    expect(field(wrong.body, "error")).toBe("invalid_grant");
    const elsewhere = await tokenCall({
      grant_type: "authorization_code",
      code: await approvedCode(),
      redirect_uri: "http://127.0.0.1:1/other",
      code_verifier: VERIFIER,
    });
    expect(field(elsewhere.body, "error_description")).toBe(
      "redirect_uri differs from the authorization request's",
    );
  });

  it("refuses a code or a refresh token another client brings, which still work for their own", async () => {
    const code = await approvedCode();
    const theirs = await tokenCall({
      client_id: LYING_CLIENT_ID,
      grant_type: "authorization_code",
      code,
      redirect_uri: CLIENT_REDIRECT,
      code_verifier: VERIFIER,
    });
    expect([theirs.status, field(theirs.body, "error_description")]).toEqual([
      400,
      "code issued to another client",
    ]);
    const pair = await exchangeCode(code);
    const refresh = String(field(pair.body, "refresh_token"));
    const refreshed = await tokenCall({
      client_id: LYING_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    expect([
      refreshed.status,
      field(refreshed.body, "error_description"),
      field(refreshed.body, "refresh_token"),
    ]).toEqual([400, "refresh token issued to another client", undefined]);
    expect(
      (await tokenCall({ grant_type: "refresh_token", refresh_token: refresh }))
        .status,
    ).toBe(200);
  });

  it("refuses a code that has run out, and one kind of token as another", async () => {
    const code = await approvedCode();
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      storage.sql.exec("UPDATE ConnectorCode SET expiresAt = ?", Date.now());
    });
    expect(field((await exchangeCode(code)).body, "error_description")).toBe(
      "code expired",
    );
    const pair = await exchangeCode(await approvedCode());
    const refresh = String(field(pair.body, "refresh_token"));
    const access = String(field(pair.body, "access_token"));
    expect((await exchangeCode(refresh)).status).toBe(400);
    for (const not of [access, await approvedCode()])
      expect(
        (await tokenCall({ grant_type: "refresh_token", refresh_token: not }))
          .status,
      ).toBe(400);
    expect((await verify(access)).status).toBe(200);
  });

  it("rotates refresh tokens, allows one retry, and revokes on any other reuse", async () => {
    const pair = await exchangeCode(await approvedCode());
    const refresh = String(field(pair.body, "refresh_token"));
    const next = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    expect(next.status).toBe(200);
    const nextAccess = String(field(next.body, "access_token"));
    expect((await verify(nextAccess)).status).toBe(200);

    // A retry of the same refresh token (the answer was lost): a fresh pair, and the first one ends.
    const retried = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    expect(retried.status).toBe(200);
    expect((await verify(nextAccess)).status).toBe(401);
    const retriedAccess = String(field(retried.body, "access_token"));
    expect((await verify(retriedAccess)).status).toBe(200);

    // A third use is a stolen token's: the connection ends.
    const stolen = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    expect(field(stolen.body, "error_description")).toBe(
      "refresh token reused; the connection is revoked",
    );
    expect((await verify(retriedAccess)).status).toBe(401);
  });

  it("ends a connection from Settings, and its tokens with it", async () => {
    const pair = await exchangeCode(await approvedCode());
    const access = String(field(pair.body, "access_token"));
    const listed = await send(
      asPerson("GET", "/service/connections", "connections", null),
    );
    const connections = field(listed.body, "connections");
    const first: unknown = Array.isArray(connections)
      ? connections[0]
      : undefined;
    const id = String(field(first, "id"));
    const ended = await send({
      ...asPerson(
        "DELETE",
        "/service/connections/" + encodeURIComponent(id),
        "connections",
        null,
      ),
      route: "/service/connections/:id",
    });
    expect(ended.status).toBe(204);
    expect((await verify(access)).status).toBe(401);
  });

  it("ends the connection when the client gives back its access token", async () => {
    const pair = await exchangeCode(await approvedCode());
    const access = String(field(pair.body, "access_token"));
    const refresh = String(field(pair.body, "refresh_token"));
    expect((await revokeCall({ token: access })).status).toBe(200);
    expect((await verify(access)).status).toBe(401);
    const refreshed = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    expect(field(refreshed.body, "error")).toBe("invalid_grant");
    const listed = await send(
      asPerson("GET", "/service/connections", "connections", null),
    );
    expect(field(listed.body, "connections")).toEqual([]);
    // Giving it back again changes nothing, and answers the same.
    expect((await revokeCall({ token: access })).status).toBe(200);
  });

  it("ends the connection when the client gives back its refresh token", async () => {
    const pair = await exchangeCode(await approvedCode());
    const access = String(field(pair.body, "access_token"));
    const refresh = String(field(pair.body, "refresh_token"));
    const given = await revokeCall({
      token: refresh,
      token_type_hint: "refresh_token",
    });
    expect(given.status).toBe(200);
    expect((await verify(access)).status).toBe(401);
  });

  it("answers a token it doesn't know as it answers one it ended", async () => {
    expect((await revokeCall({ token: "not-a-token" })).status).toBe(200);
    const pair = await exchangeCode(await approvedCode());
    const access = String(field(pair.body, "access_token"));
    // The same shape, one character off: no such token at that account.
    const forged = access.slice(0, -1) + (access.endsWith("A") ? "B" : "A");
    expect((await revokeCall({ token: forged })).status).toBe(200);
    expect((await verify(access)).status).toBe(200);
  });

  it("refuses another client's token, which stands", async () => {
    const pair = await exchangeCode(await approvedCode());
    const access = String(field(pair.body, "access_token"));
    const refused = await revokeCall({
      token: access,
      client_id: LYING_CLIENT_ID,
    });
    expect(refused).toEqual({
      status: 401,
      body: {
        error: "invalid_client",
        error_description: "the token was issued to another client",
      },
    });
    expect((await verify(access)).status).toBe(200);
    const missing = await revokeCall({ token: "" });
    expect(missing.status).toBe(400);
  });

  it("ends every connection with the account, for good", async () => {
    const pair = await exchangeCode(await approvedCode());
    const access = String(field(pair.body, "access_token"));
    const refreshToken = String(field(pair.body, "refresh_token"));
    expect((await verify(access)).status).toBe(200);

    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS.person }),
    );
    const standing = await runInDurableObject(
      stub,
      (instance: AccountDomain, state: DurableObjectState) => {
        const context = instance.view(reads(env.directory), reads(env.signin));
        if (context === undefined) throw new Error("the account isn't open");
        const now = Date.now();
        endAccount(context, { revokedAt: now }, now, NOBODY);
        // Reopened, as a restore would (verify reads the row back first): nothing of the
        // connection comes back with it.
        AccountSql.update(state.storage.sql, {
          accountId: ACCOUNTS.person,
          revokedAt: null,
        });
        return state.storage.sql
          .exec(
            "SELECT id FROM ConnectorGrant WHERE revokedAt IS NULL UNION ALL " +
              "SELECT hash FROM ConnectorToken WHERE revokedAt IS NULL",
          )
          .toArray().length;
      },
    );
    expect(standing).toBe(0);
    expect((await verify(access)).status).toBe(401);
    const refreshed = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    expect(refreshed.status).toBe(400);
    expect(field(refreshed.body, "error")).toBe("invalid_grant");
  });

  it("sends a declined consent back to the client with access_denied", async () => {
    const asked = await authorize();
    const req = new URL(asked.location, ORIGIN).searchParams.get("req") ?? "";
    const declined = await send(
      asPerson("POST", "/service/oauth/consent", "consent", {
        request: req,
        approve: false,
      }),
    );
    const location = new URL(String(field(declined.body, "location")));
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("client-state");
  });

  it("refuses a request it can't trust on the consent page, and the rest at the client", async () => {
    expect((await authorize({ client_id: LYING_CLIENT_ID })).location).toBe(
      "/connect?error=invalid_client",
    );
    expect(
      (await authorize({ client_id: "https://10.0.0.1/client.json" })).location,
    ).toBe("/connect?error=invalid_client");
    expect(
      (await authorize({ redirect_uri: "https://evil.example/callback" }))
        .location,
    ).toBe("/connect?error=invalid_request");
    const noPkce = new URL(
      (await authorize({ code_challenge_method: "plain" })).location,
    );
    expect(noPkce.origin + noPkce.pathname).toBe(CLIENT_REDIRECT);
    expect(noPkce.searchParams.get("error")).toBe("invalid_request");
    const otherResource = new URL(
      (await authorize({ resource: "https://elsewhere.example/mcp" })).location,
    );
    expect(otherResource.searchParams.get("error")).toBe("invalid_target");
    // mcp.<host>/mcp, mcp's first address, which still answers and names itself: the same resource.
    const first = new URL(
      (
        await authorize({
          resource: "http://mcp." + new URL(ORIGIN).host + "/mcp",
        })
      ).location,
      ORIGIN,
    );
    expect(first.searchParams.get("error")).toBeNull();
  });
});

/**
 * Old connections at the person's Account: `grants` ended ones, each with `tokens` tokens, and
 * `history` more tokens of every connection that stands (the pairs its refreshes replaced).
 */
async function oldConnections(
  grants: number,
  tokens: number,
  history: number,
): Promise<void> {
  await runInDurableObject(stubOf("person"), (_instance, state) => {
    const { sql } = state.storage;
    const now = Date.now();
    const token = (grantId: string, i: number): void => {
      sql.exec(
        "INSERT INTO ConnectorToken (hash, grantId, kind, pair, expiresAt, rotatedAt, createdAt) VALUES (?, ?, 'refresh', ?, NULL, ?, ?)",
        crypto.randomUUID(),
        grantId,
        grantId + "-" + String(i),
        now - 1_000,
        now - 2_000,
      );
    };
    const standing = sql
      .exec<{ id: string }>(
        "SELECT id FROM ConnectorGrant WHERE revokedAt IS NULL",
      )
      .toArray();
    for (const { id } of standing)
      for (let i = 0; i < history; i++) token(id, i);
    sql.exec("INSERT INTO audit_act (id, head, homes) VALUES (1, '{}', '[]')");
    for (let g = 0; g < grants; g++) {
      const id = "old-" + String(g);
      sql.exec(
        "INSERT INTO ConnectorGrant (id, clientId, clientName, redirectUri, resource, scope, createdAt, endsAt, lastUsedAt, revokedAt) VALUES (?, ?, 'Old', ?, ?, 'mcp', ?, ?, ?, ?)",
        id,
        CLIENT_ID,
        CLIENT_REDIRECT,
        RESOURCE,
        now - 2_000,
        now + 86_400_000,
        now - 2_000,
        now - 1_000,
      );
      for (let i = 0; i < tokens; i++) token(id, i);
    }
    sql.exec("DELETE FROM audit_act");
  });
}

describe("what a connection's routes read and write at the person's Account", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.connections);
  });

  /** Each route's rows through one connection's life, beside `grants` old connections. */
  async function life(grants: number): Promise<Record<string, Rows>> {
    const rows: Record<string, Rows> = {};
    const at = async (
      route: string,
      run: () => Promise<unknown>,
    ): Promise<void> => {
      const count = await countRowsAt("person");
      await run();
      const r = count();
      for (const [query, q] of r.by)
        console.log(
          "  " + String(q.read) + " R " + String(q.written) + " W  " + query,
        );
      rows[route] = { read: r.read, written: r.written };
    };
    await oldConnections(grants, 10, 0);
    let code = "";
    await at("POST /connector/codes", async () => {
      code = await approvedCode();
    });
    let pair: { status: number; body: unknown } = { status: 0, body: null };
    await at("POST /connector/token (a code)", async () => {
      pair = await exchangeCode(code);
    });
    expect(pair.status).toBe(200);
    // The connection has refreshed many times before.
    await oldConnections(0, 0, grants);
    await at("POST /connector/token (a refresh)", async () => {
      const next = await tokenCall({
        grant_type: "refresh_token",
        refresh_token: String(field(pair.body, "refresh_token")),
      });
      expect(next.status).toBe(200);
    });
    let id = "";
    await at("GET /connector/grants", async () => {
      const listed = await send(
        asPerson("GET", "/service/connections", "connections", null),
      );
      const connections = field(listed.body, "connections");
      id = String(
        field(Array.isArray(connections) ? connections[0] : undefined, "id"),
      );
    });
    await at("DELETE /connector/grants/:id", async () => {
      const ended = await send({
        ...asPerson(
          "DELETE",
          "/service/connections/" + encodeURIComponent(id),
          "connections",
          null,
        ),
        route: "/service/connections/:id",
      });
      expect(ended.status).toBe(204);
    });
    const again = await exchangeCode(await approvedCode());
    await oldConnections(0, 0, grants);
    await at("POST /connector/revoke", async () => {
      const given = await revokeCall({
        token: String(field(again.body, "access_token")),
      });
      expect(given.status).toBe(200);
    });
    return rows;
  }

  it("measures each beside a few old connections and beside many", async () => {
    const few = await life(0);
    await makeWorld(SERVICE_FIXTURES.connections);
    const many = await life(200);
    for (const [label, rows] of [
      ...Object.entries(few),
      ...Object.entries(many),
    ])
      expectWithinRoute(label.replace(/ \(.*\)$/, ""), rows);
  });
});

/** What the person's Account holds of its connections: each grant's id, and how many tokens each has. */
async function heldConnections(): Promise<Readonly<Record<string, number>>> {
  return await runInDurableObject(stubOf("person"), (_instance, state) => {
    const { sql } = state.storage;
    const held: Record<string, number> = {};
    for (const { id } of sql
      .exec<{ id: string }>("SELECT id FROM ConnectorGrant")
      .toArray())
      held[id] = 0;
    for (const { grantId, n } of sql
      .exec<{ grantId: string; n: number }>(
        "SELECT grantId, count(*) AS n FROM ConnectorToken GROUP BY grantId",
      )
      .toArray())
      held[grantId] = n;
    return held;
  });
}

/** One connector/prune step at the person's Account, as its queue runs it: the rows it spent. */
async function pruneStep(): Promise<{ read: number; written: number }> {
  return await runInDurableObject(stubOf("person"), async (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    return await spentBy(context, (c) =>
      ConnectorActor.receive({ context: c }, { type: "connector/prune" }),
    );
  });
}

/** Whether a connector/prune step waits on the person's queue. */
async function pruneWaits(): Promise<boolean> {
  return await runInDurableObject(
    stubOf("person"),
    (_instance, state) =>
      state.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM actor_queue WHERE type = 'connector/prune'",
        )
        .one().n > 0,
  );
}

describe("removing the connections that no longer stand", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.connections);
  });

  it("removes an ended connection with its tokens, and keeps a standing one's, so a reuse is still caught", async () => {
    // One connection that stands, refreshed twice: its first refresh token is rotated history.
    const kept = await exchangeCode(await approvedCode());
    const first = String(field(kept.body, "refresh_token"));
    const second = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: first,
    });
    expect(second.status).toBe(200);
    expect(
      (
        await tokenCall({
          grant_type: "refresh_token",
          refresh_token: String(field(second.body, "refresh_token")),
        })
      ).status,
    ).toBe(200);
    // Another, ended from Settings.
    const ended = await exchangeCode(await approvedCode());
    const listed = await send(
      asPerson("GET", "/service/connections", "connections", null),
    );
    const connections = field(listed.body, "connections");
    const ids = Array.isArray(connections)
      ? connections.map((c: unknown) => String(field(c, "id")))
      : [];
    expect(ids.length).toBe(2);
    const before = await heldConnections();
    // Newest first: the one just made is the one to end.
    const [endedId = "", keptId = ""] = ids;
    expect(
      (
        await send({
          ...asPerson(
            "DELETE",
            "/service/connections/" + encodeURIComponent(endedId),
            "connections",
            null,
          ),
          route: "/service/connections/:id",
        })
      ).status,
    ).toBe(204);
    expect(await pruneWaits()).toBe(true);
    await pruneStep();
    expect(await heldConnections()).toEqual({ [keptId]: before[keptId] });
    expect(before[keptId]).toBe(6);
    // Its tokens are refused as they were before it went.
    expect(
      (await verify(String(field(ended.body, "access_token")))).status,
    ).toBe(401);
    // The standing connection's first refresh token, used again: the connection ends.
    const reused = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: first,
    });
    expect(field(reused.body, "error_description")).toBe(
      "refresh token reused; the connection is revoked",
    );
  });

  it("removes the connections that ended by time once a new one is made", async () => {
    await oldConnections(0, 0, 0);
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      const { sql } = state.storage;
      const now = Date.now();
      sql.exec(
        "INSERT INTO audit_act (id, head, homes) VALUES (1, '{}', '[]')",
      );
      // One idle 31 days, one past its end; neither was ever revoked.
      for (const [id, endsAt, lastUsedAt] of [
        ["idle", now + 86_400_000, now - 31 * 86_400_000],
        ["over", now - 1_000, now - 2_000],
      ] as const) {
        sql.exec(
          "INSERT INTO ConnectorGrant (id, clientId, clientName, redirectUri, resource, scope, createdAt, endsAt, lastUsedAt, revokedAt) VALUES (?, ?, 'Old', ?, ?, 'mcp', ?, ?, ?, NULL)",
          id,
          CLIENT_ID,
          CLIENT_REDIRECT,
          RESOURCE,
          now - 40 * 86_400_000,
          endsAt,
          lastUsedAt,
        );
        sql.exec(
          "INSERT INTO ConnectorToken (hash, grantId, kind, pair, expiresAt, createdAt) VALUES (?, ?, 'refresh', ?, NULL, ?)",
          crypto.randomUUID(),
          id,
          id,
          now - 40 * 86_400_000,
        );
      }
      sql.exec("DELETE FROM audit_act");
    });
    expect((await exchangeCode(await approvedCode())).status).toBe(200);
    expect(await pruneWaits()).toBe(true);
    await pruneStep();
    const held = await heldConnections();
    expect(Object.keys(held)).toHaveLength(1);
    expect(held["idle"]).toBeUndefined();
    expect(held["over"]).toBeUndefined();
  });

  it("removes a page of tokens a step, and asks again while there are more", async () => {
    await oldConnections(PRUNE_GRANTS + 5, 120, 0);
    const steps: { read: number; written: number }[] = [];
    for (let i = 0; i < 10 && (i === 0 || (await pruneWaits())); i++) {
      await runInDurableObject(stubOf("person"), (_instance, state) => {
        state.storage.sql.exec(
          "DELETE FROM actor_queue WHERE type = 'connector/prune'",
        );
      });
      const spent = await pruneStep();
      expectWithin("connector/prune", spent);
      steps.push(spent);
    }
    // 25 connections of 120 tokens, 1,000 a step: four steps, the last finding none left to ask for.
    expect(steps).toHaveLength(4);
    expect(await heldConnections()).toEqual({});
    console.log("connector/prune steps " + JSON.stringify(steps));
  });
});
