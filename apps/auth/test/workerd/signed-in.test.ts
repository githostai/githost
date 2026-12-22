// What takes the person themselves (lib's actsAsPerson): approving an app, unlinking a sign-in method,
// making a sign-in link, making a site administrator, an agent's token as an administrator, and what a
// person does to their agents and computers. Each is tried on the real seal of every credential that
// is the person (signed in, their full-access token, a browser that token opened), which all go on to
// the act's own checks, a connected app included (githost#583), and on each that isn't (a fine-grained token, a claim only
// for their id, and anything their agent holds), which are refused.
import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { s256 } from "../../src/connector/connector-ops.ts";
import { CLIENT_ID, CLIENT_REDIRECT } from "../fake-client.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import {
  construct,
  makeWorld,
  seedSignIn,
  principalSeal,
  rawToken,
  serviceSeal,
} from "./replay.ts";

const ORIGIN = "http://127.0.0.1:8787";
const REFUSED = { status: 403, type: "sign-in-required" };

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

const field = (body: unknown, key: string): unknown =>
  typeof body === "object" && body !== null
    ? Reflect.get(body, key)
    : undefined;

async function answerOf(response: Response): Promise<Answer> {
  const raw = await response.text();
  return {
    status: response.status,
    body: raw === "" ? null : JSON.parse(raw),
  };
}

type Who = "person" | "admin" | "agent";

const account = (who: Who) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: ACCOUNTS[who] }));

/** A call to `who`'s Account on a credential's own text. */
async function atAccount(
  who: Who,
  bearer: string,
  path: string,
  body: unknown,
): Promise<Answer> {
  return await answerOf(
    await account(who).fetch("https://auth" + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + bearer,
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

async function sealFor(who: Who, credential: string): Promise<string> {
  const verified = await atAccount(who, credential, "/verify", {
    aud: ["api", "auth", "repo"],
    rid: "test",
    meter: null,
  });
  expect(verified.status).toBe(200);
  return String(field(verified.body, "seal"));
}

/** The seals that are `who` themselves: signed in, their full-access token, and a browser it opened. */
async function personSeals(who: Who): Promise<[string, string][]> {
  const full = await rawToken(who, "personal", who);
  const opened = await atAccount(who, full, "/sessions", null);
  expect(opened.status).toBe(201);
  const own = await atAccount(
    who,
    await serviceSeal("auth", "sign-in", { for: ACCOUNTS[who] }),
    "/sessions/oidc",
    null,
  );
  expect(own.status).toBe(201);
  return [
    ["signed in", await sealFor(who, String(field(own.body, "session")))],
    ["a full-access token", await sealFor(who, full)],
    [
      "a browser a full-access token opened",
      await sealFor(who, String(field(opened.body, "session"))),
    ],
  ];
}

/** Seals the person's agent holds, and a browser its token opened: never the person. */
async function agentSeals(): Promise<[string, string][]> {
  const full = await rawToken("agent", "personal", "agent");
  const opened = await atAccount("agent", full, "/sessions", null);
  expect(opened.status).toBe(201);
  return [
    ["the agent's token", await principalSeal("agent", "full")],
    [
      "the agent's session token",
      await principalSeal("agent", "full", false, "a-session"),
    ],
    [
      "the agent's ending seal",
      await principalSeal("agent", "full", false, null, {
        at: Date.now(),
        by: "githost",
      }),
    ],
    [
      "a browser the agent's token opened",
      await sealFor("agent", String(field(opened.body, "session"))),
    ],
  ];
}

/** A front's claims on each of `seals`, the person's. */
async function asPerson(
  seals: readonly [string, string][],
  iss: "web" | "api",
  purpose: string,
): Promise<[string, string][]> {
  return await Promise.all(
    seals.map(async ([what, seal]): Promise<[string, string]> => [
      what,
      await serviceSeal(iss, purpose, { on: seal }),
    ]),
  );
}

/** A front's claims for each credential that isn't the person themselves. */
async function notPerson(
  who: Who,
  iss: "web" | "api",
  purpose: string,
): Promise<[string, string][]> {
  const on = async (seal: string) =>
    await serviceSeal(iss, purpose, { on: seal });
  return [
    [
      "a fine-grained token",
      await on(await principalSeal(who, "fine-grained")),
    ],
    // Says who, never what they presented.
    [
      "a claim only for their id",
      await serviceSeal(iss, purpose, { for: ACCOUNTS[who] }),
    ],
  ];
}

async function atService(
  claim: string,
  method: "POST" | "DELETE",
  path: string,
  body: unknown,
): Promise<Answer> {
  return await answerOf(
    await SELF.fetch("https://auth.local" + path, {
      method,
      headers: {
        Authorization: "Bearer " + claim,
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

/**
 * `answer` is a refusal: the one that says it takes the person themselves, or for a fine-grained
 * token, whatever refused it first (403 either way).
 */
const expectRefused = (answer: Answer, what: string): void => {
  if (what === "a fine-grained token") expect(answer.status, what).toBe(403);
  else
    expect(
      { status: answer.status, type: field(answer.body, "type") },
      what,
    ).toEqual(REFUSED);
};

describe("the person themselves, signed in or on their full-access token", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.signInLink);
    for (const who of ["person", "admin"] as const)
      expect([201, 409]).toContain((await construct(who)).status);
  });

  it("a person connects an app, and anything less may only decline", async () => {
    const ask = async (): Promise<string> => {
      const asked = await SELF.fetch(
        ORIGIN +
          "/oauth/authorize?" +
          new URLSearchParams({
            client_id: CLIENT_ID,
            redirect_uri: CLIENT_REDIRECT,
            response_type: "code",
            code_challenge: (await s256("v".repeat(43))) ?? "",
            code_challenge_method: "S256",
            state: "s",
            scope: "mcp offline_access",
          }).toString(),
        { redirect: "manual" },
      );
      await asked.body?.cancel();
      const request =
        new URL(asked.headers.get("Location") ?? "", ORIGIN).searchParams.get(
          "req",
        ) ?? "";
      expect(request).not.toBe("");
      return request;
    };
    const answer = async (claim: string, approve: boolean) =>
      await atService(claim, "POST", "/service/oauth/consent", {
        request: await ask(),
        approve,
      });
    for (const [what, claim] of await notPerson("person", "web", "consent")) {
      // A connected app or a fine-grained token isn't the person here at all: it answers no
      // request, either way.
      if (what !== "a claim only for their id") {
        expect((await answer(claim, true)).status).toBe(403);
        expect((await answer(claim, false)).status).toBe(403);
        continue;
      }
      expectRefused(await answer(claim, true), what);
      expect((await answer(claim, false)).status, what).toBe(200);
    }
    for (const [what, claim] of await asPerson(
      await personSeals("person"),
      "web",
      "consent",
    )) {
      const approved = await answer(claim, true);
      expect(approved.status, what).toBe(200);
      expect(String(field(approved.body, "location")), what).toContain("code=");
    }
  });

  it("a person unlinks a sign-in method", async () => {
    for (const subject of ["1", "2", "3", "4"])
      await seedSignIn([
        env.signin
          .prepare(
            "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
              "VALUES ('github', 'https://github.com', ?, ?, NULL, 0)",
          )
          .bind(subject, ACCOUNTS.person),
      ]);
    const unlink = (claim: string, subject: string) =>
      atService(
        claim,
        "DELETE",
        "/service/signin/identities/github/" + subject,
        null,
      );
    for (const [what, claim] of await notPerson("person", "web", "identities"))
      expectRefused(await unlink(claim, "1"), what);
    const people = await asPerson(
      await personSeals("person"),
      "web",
      "identities",
    );
    for (const [i, [what, claim]] of people.entries())
      expect((await unlink(claim, String(i + 1))).status, what).toBe(204);
  });

  it("an administrator makes someone a sign-in link, from the site or the API", async () => {
    const link = (claim: string) =>
      atService(claim, "POST", "/service/signin/links", {
        login: "mona",
        hours: 1,
      });
    for (const [what, claim] of await notPerson("admin", "api", "admin"))
      expectRefused(await link(claim), what);
    const admins = await personSeals("admin");
    for (const iss of ["web", "api"] as const)
      for (const [what, claim] of await asPerson(admins, iss, "admin"))
        expect((await link(claim)).status, what).toBe(201);
    // Being the person isn't enough: they must be an administrator.
    const refused = await link(
      await serviceSeal("api", "admin", {
        on: await principalSeal("person", "full"),
      }),
    );
    expect([refused.status, field(refused.body, "message")]).toEqual([
      403,
      "Must be a site administrator",
    ]);
  });

  it("an administrator makes and unmakes another, as the first claim does", async () => {
    const put = async (seal: string, siteAdmin: boolean): Promise<Answer> =>
      await answerOf(
        await account("person").fetch("https://auth/site-admin", {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ siteAdmin }),
        }),
      );
    const made = async (seal: string, siteAdmin: boolean, what: string) => {
      const answer = await put(seal, siteAdmin);
      expect([answer.status, field(answer.body, "siteAdmin")], what).toEqual([
        200,
        siteAdmin,
      ]);
    };
    for (const siteAdmin of [true, false]) {
      expectRefused(
        await put(await principalSeal("admin", "fine-grained"), siteAdmin),
        "a fine-grained token",
      );
      // An administrator's connected app is them (githost#583).
      const app = await put(
        await principalSeal("admin", "session", true),
        siteAdmin,
      );
      expect(app.status, "a connected app").toBeLessThan(300);
    }
    // Being the person isn't enough: they must be an administrator.
    expect(
      (await put(await principalSeal("person", "full"), true)).status,
    ).toBe(403);

    for (const [what, seal] of await personSeals("admin")) {
      await made(seal, true, what);
      await made(seal, false, what);
    }
    await made(
      await serviceSeal("auth", "claim", { for: ACCOUNTS.person }),
      true,
      "the first claim",
    );
  });
});

describe("another account's agent's token, to a site administrator", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.signInLink);
    for (const who of ["person", "admin", "agent"] as const)
      expect([201, 409]).toContain((await construct(who)).status);
  });

  const FINE = {
    name: "ci",
    full: false,
    permissions: { contents: "read" },
    repositories: [],
    refs: null,
    paths: null,
    agentsOrg: null,
    expires: { kind: "default" },
  };

  const post = async (
    seal: string,
    path: string,
    body: unknown,
  ): Promise<Answer> =>
    await answerOf(
      await env.AccountDomain.getByName(
        Account.objectName({ accountId: ACCOUNTS.agent }),
      ).fetch("https://auth" + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          ...(body === null ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      }),
    );

  it("is ended and restored, with no token, by an administrator themselves, who makes and rotates none", async () => {
    const fine = await principalSeal("admin", "fine-grained");
    const owner = await principalSeal("person", "session");
    const made = await post(owner, "/tokens", FINE);
    expect(made.status).toBe(201);
    const token =
      "/tokens/" + String(field(field(made.body, "view"), "tokenId"));
    expect((await post(fine, "/tokens", FINE)).status).toBe(403);
    const admins = await personSeals("admin");
    for (const [what, seal] of admins) {
      expect((await post(seal, "/tokens", FINE)).status, what).toBe(403);
      expect((await post(seal, token + "/rotate", null)).status, what).toBe(
        403,
      );
    }

    // Revoked by an administrator: only one undoes it, as themselves.
    for (const [what, seal] of admins) {
      expect((await post(seal, "/revoke", null)).status).toBeLessThan(300);
      expect((await post(fine, "/restore", null)).status, what).toBe(403);
      expect(
        field((await post(owner, "/restore", null)).body, "type"),
        what,
      ).toBe("outranked");
      const restored = await post(seal, "/restore", null);
      expect(restored.status, what).toBe(200);
      expect(field(restored.body, "token"), what).toBeNull();
    }
  });
});

describe("what a person does to an agent or their computers", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.signInLink);
    for (const who of ["person", "agent"] as const)
      expect([201, 409]).toContain((await construct(who)).status);
  });

  /** A call to `id`'s Account on a seal, as a front passes it on. */
  async function at(
    id: number,
    seal: string,
    method: "POST" | "PUT",
    path: string,
  ): Promise<Answer> {
    return await answerOf(
      await env.AccountDomain.getByName(
        Account.objectName({ accountId: id }),
      ).fetch("https://auth" + path, {
        method,
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
    );
  }

  const ACTS: readonly [number, "POST" | "PUT", string][] = [
    [ACCOUNTS.agent, "PUT", "/starts"],
    [ACCOUNTS.agent, "POST", "/budget/fund"],
    [ACCOUNTS.agent, "PUT", "/budget"],
    [ACCOUNTS.agent, "PUT", "/goal"],
    [ACCOUNTS.agent, "PUT", "/session/goal"],
    [ACCOUNTS.agent, "PUT", "/session/role"],
    [ACCOUNTS.person, "POST", "/agents"],
    [ACCOUNTS.person, "POST", "/joins"],
    [ACCOUNTS.person, "PUT", "/runners/r1/allowed/" + String(ACCOUNTS.agent)],
    [ACCOUNTS.person, "PUT", "/places/" + String(ACCOUNTS.agent)],
  ];

  it("lets each seal that is the person go on to the act's own checks, and refuses a fine-grained token", async () => {
    const type = (a: Answer) => field(a.body, "type");
    const people = await personSeals("person");
    const fine = await principalSeal("person", "fine-grained");
    for (const [id, method, path] of ACTS) {
      for (const [what, seal] of people)
        expect(
          type(await at(id, seal, method, path)),
          method + " " + path + ", " + what,
        ).not.toBe("sign-in-required");
      // Refused, by this check or one before it (a body it can't read, for one).
      for (const [what, seal] of [["a fine-grained token", fine]] as const)
        expect(
          (await at(id, seal, method, path)).status,
          method + " " + path + ", " + what,
        ).toBeGreaterThanOrEqual(400);
    }
  });
});

describe("an agent is never its person", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.signInLink);
    for (const who of ["person", "agent"] as const)
      expect([201, 409]).toContain((await construct(who)).status);
  });

  it("nothing the agent holds, nor a browser its token opened, does what takes its person", async () => {
    const atPerson = async (
      seal: string,
      method: "POST" | "PUT",
      path: string,
      body: unknown,
    ): Promise<Answer> =>
      await answerOf(
        await account("person").fetch("https://auth" + path, {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );
    const FINE = {
      name: "ci",
      full: false,
      permissions: { contents: "read" },
      repositories: [],
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    };
    for (const [what, seal] of await agentSeals()) {
      expect(
        (await atPerson(seal, "POST", "/tokens", FINE)).status,
        what + ": its person's token",
      ).toBe(403);
      expect(
        (await atPerson(seal, "PUT", "/site-admin", { siteAdmin: true }))
          .status,
        what + ": a site administrator",
      ).toBe(403);
      expect(
        (
          await atPerson(
            seal,
            "PUT",
            "/runners/r1/allowed/" + String(ACCOUNTS.agent),
            {},
          )
        ).status,
        what + ": its person's computer",
      ).toBe(403);
      // And no front's claim on it is its person, wherever a front asks for the person themselves.
      const claim = await serviceSeal("web", "identities", { on: seal });
      expect(
        (
          await atService(
            claim,
            "DELETE",
            "/service/signin/identities/github/1",
            null,
          )
        ).status,
        what + ": unlinking its person's sign-in",
      ).toBe(403);
    }
  });
});
