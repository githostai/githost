// What takes the person signed in themselves, past a personal token (org-agents.test.ts): approving an
// app, unlinking a sign-in method, making a sign-in link, linking an identity and making a site
// administrator. Each is tried on the real seal of every
// credential a leaked token is or can make, through the service route a front calls, then in a session
// the person signed in to.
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

type Who = "person" | "admin";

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

/** The claims a front would send for each credential that isn't the person signed in. */
async function notSignedIn(
  who: Who,
  iss: "web" | "api",
  purpose: string,
): Promise<[string, string][]> {
  const full = await rawToken(who, "personal", who);
  const opened = await atAccount(who, full, "/sessions", null);
  expect(opened.status).toBe(201);
  const on = async (seal: string) =>
    await serviceSeal(iss, purpose, { on: seal });
  return [
    ["a full token", await on(await sealFor(who, full))],
    [
      "a session a token opened",
      await on(await sealFor(who, String(field(opened.body, "session")))),
    ],
    ["a connected app", await on(await principalSeal(who, "session", true))],
    // Says who, never what they presented.
    [
      "a claim only for their id",
      await serviceSeal(iss, purpose, { for: ACCOUNTS[who] }),
    ],
  ];
}

/** The same claim, on a session the person signed in to with a provider. */
async function signedIn(
  who: Who,
  iss: "web" | "api",
  purpose: string,
): Promise<string> {
  const opened = await atAccount(
    who,
    await serviceSeal("auth", "sign-in", { for: ACCOUNTS[who] }),
    "/sessions/oidc",
    null,
  );
  expect(opened.status).toBe(201);
  return await serviceSeal(iss, purpose, {
    on: await sealFor(who, String(field(opened.body, "session"))),
  });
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

/** `claim`'s answer is the refusal that tells its person to sign in. */
const expectRefused = (answer: Answer, what: string): void => {
  expect(
    { status: answer.status, type: field(answer.body, "type") },
    what,
  ).toEqual(REFUSED);
};

describe("in a session they signed in to, and on nothing a token is or opened", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.signInLink);
    for (const who of ["person", "admin"] as const)
      expect([201, 409]).toContain((await construct(who)).status);
  });

  it("a person connects an app, and may decline with a token", async () => {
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
    const answer = (claim: string, approve: boolean) =>
      atService(claim, "POST", "/service/oauth/consent", { request, approve });
    for (const [what, claim] of await notSignedIn("person", "web", "consent")) {
      // A connected app isn't a person here at all: it answers no request, either way.
      if (what === "a connected app") {
        expect((await answer(claim, true)).status).toBe(403);
        expect((await answer(claim, false)).status).toBe(403);
        continue;
      }
      expectRefused(await answer(claim, true), what);
      expect((await answer(claim, false)).status, what).toBe(200);
    }
    const approved = await answer(
      await signedIn("person", "web", "consent"),
      true,
    );
    expect(approved.status).toBe(200);
    expect(String(field(approved.body, "location"))).toContain("code=");
  });

  it("a person unlinks a sign-in method", async () => {
    for (const subject of ["1", "2"])
      await seedSignIn([
        env.signin
          .prepare(
            "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
              "VALUES ('github', 'https://github.com', ?, ?, NULL, 0)",
          )
          .bind(subject, ACCOUNTS.person),
      ]);
    const unlink = (claim: string) =>
      atService(claim, "DELETE", "/service/signin/identities/github/1", null);
    for (const [what, claim] of await notSignedIn(
      "person",
      "web",
      "identities",
    ))
      expectRefused(await unlink(claim), what);
    expect(
      (await unlink(await signedIn("person", "web", "identities"))).status,
    ).toBe(204);
  });

  it("an administrator makes someone a sign-in link, from the site or the API", async () => {
    const link = (claim: string) =>
      atService(claim, "POST", "/service/signin/links", {
        login: "mona",
        hours: 1,
      });
    for (const [what, claim] of await notSignedIn("admin", "api", "admin"))
      expectRefused(await link(claim), what);
    for (const iss of ["web", "api"] as const)
      expect((await link(await signedIn("admin", iss, "admin"))).status).toBe(
        201,
      );
    // Signing in isn't enough: they must be an administrator.
    const other = await link(await signedIn("person", "api", "admin"));
    expect([other.status, field(other.body, "message")]).toEqual([
      403,
      "Must be a site administrator",
    ]);
  });

  /** The administrator's seal for a restore's run, as api gets it once the engine says it's going. */
  async function restoreSealOf(who: Who): Promise<Answer> {
    return await atService(
      await serviceSeal("api", "instance-restore", { for: ACCOUNTS[who] }),
      "POST",
      "/service/restore-seal",
      { restore: "11111111-2222-4333-8444-555555555555" },
    );
  }

  it("an administrator links someone an identity, as the instance's restore does", async () => {
    const link = (claim: string) =>
      atService(claim, "POST", "/service/signin/accounts/mona/identities", {
        provider: "github",
        issuer: "https://github.com",
        subject: "583231",
        email: null,
      });
    for (const [what, claim] of await notSignedIn("admin", "api", "admin"))
      expectRefused(await link(claim), what);
    const none = await env.signin
      .prepare("SELECT COUNT(*) AS n FROM identities WHERE subject = '583231'")
      .first<{ n: number }>();
    expect(none?.n).toBe(0);
    expect((await link(await signedIn("admin", "api", "admin"))).status).toBe(
      201,
    );
    await seedSignIn([
      env.signin.prepare("DELETE FROM identities WHERE subject = '583231'"),
    ]);
    const restore = await restoreSealOf("admin");
    expect(restore.status).toBe(200);
    expect(
      (
        await link(
          await serviceSeal("api", "admin", {
            on: String(field(restore.body, "seal")),
          }),
        )
      ).status,
    ).toBe(201);
    const other = await link(await signedIn("person", "api", "admin"));
    expect([other.status, field(other.body, "message")]).toEqual([
      403,
      "Must be a site administrator",
    ]);
  });

  it("an administrator makes and unmakes another, as the instance's restore and the first claim do", async () => {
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
    const made = async (seal: string, siteAdmin: boolean) => {
      const answer = await put(seal, siteAdmin);
      expect([answer.status, field(answer.body, "siteAdmin")]).toEqual([
        200,
        siteAdmin,
      ]);
    };
    const full = await rawToken("admin", "personal", "admin");
    const opened = await atAccount("admin", full, "/sessions", null);
    expect(opened.status).toBe(201);
    const byToken = await sealFor("admin", full);
    const byOpened = await sealFor(
      "admin",
      String(field(opened.body, "session")),
    );
    for (const siteAdmin of [true, false]) {
      expectRefused(await put(byToken, siteAdmin), "a full token");
      expectRefused(await put(byOpened, siteAdmin), "a session it opened");
      const app = await put(
        await principalSeal("admin", "session", true),
        siteAdmin,
      );
      expect(app.status, "a connected app").toBe(403);
    }
    // Signing in isn't enough: they must be an administrator.
    expect(
      (await put(await principalSeal("person", "session"), true)).status,
    ).toBe(403);

    const own = await principalSeal("admin", "session");
    await made(own, true);
    await made(own, false);
    const restore = await restoreSealOf("admin");
    await made(String(field(restore.body, "seal")), true);
    await made(own, false);
    await made(
      await serviceSeal("auth", "claim", { for: ACCOUNTS.person }),
      true,
    );
  });
});

describe("what a person does to an agent or their computers, never in a browser a token opened", () => {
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
    [ACCOUNTS.agent, "PUT", "/grant"],
    [ACCOUNTS.agent, "POST", "/budget/fund"],
    [ACCOUNTS.agent, "PUT", "/budget"],
    [ACCOUNTS.agent, "PUT", "/goal"],
    [ACCOUNTS.agent, "PUT", "/session/goal"],
    [ACCOUNTS.agent, "PUT", "/session/role"],
    [ACCOUNTS.person, "POST", "/agents"],
    [ACCOUNTS.person, "POST", "/joins"],
    [ACCOUNTS.person, "PUT", "/runners/r1/allowed/" + String(ACCOUNTS.agent)],
  ];

  it("refuses each to a session a token opened, and lets a full token and the person signed in go on to its own checks", async () => {
    const full = await rawToken("person", "personal", "person");
    const opened = await atAccount("person", full, "/sessions", null);
    expect(opened.status).toBe(201);
    const tokenSeal = await sealFor("person", full);
    const openedSeal = await sealFor(
      "person",
      String(field(opened.body, "session")),
    );
    const own = await atAccount(
      "person",
      await serviceSeal("auth", "sign-in", { for: ACCOUNTS.person }),
      "/sessions/oidc",
      null,
    );
    expect(own.status).toBe(201);
    const signedInSeal = await sealFor(
      "person",
      String(field(own.body, "session")),
    );
    const type = (a: Answer) => field(a.body, "type");
    for (const [id, method, path] of ACTS) {
      const what = method + " " + path;
      expectRefused(await at(id, openedSeal, method, path), what);
      expect(type(await at(id, signedInSeal, method, path)), what).not.toBe(
        "sign-in-required",
      );
      // Letting someone else use a computer takes the person themselves. The rest, for now, a full
      // token too: a code to add a computer is made with one from githost-runner's terminal (#549).
      const byToken = await at(id, tokenSeal, method, path);
      if (path.includes("/allowed/")) expectRefused(byToken, what);
      else expect(type(byToken), what).not.toBe("sign-in-required");
    }
  });
});
