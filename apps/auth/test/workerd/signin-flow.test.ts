// The browser's sign-in, end to end against a fake GitHub (test/fake-github.ts): a start seals the
// flow and sends the browser to the provider; the callback signs a known person in, sends someone
// new to /join or refuses them, and links an identity for someone signed in; a join makes the
// account and signs in, and finishes one that stopped; sign-out ends the session.
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { addressKey } from "@githost/lib/client-ip";
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  SELF,
  createScheduledController,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import onlyOlderAccounts from "../../migrations/lineage/0002-only-older-accounts.sql";
import * as Account from "../../src/account/account.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as LeakedOps from "../../src/credential/leaked-ops.ts";
import { createAccount } from "@githost/directory/accounts";
import { reads } from "@githost/directory/d1";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import worker from "../../src/index.ts";
import {
  JOIN_WINDOW_MS,
  SWEEP_BATCH,
  sweepJoins,
} from "../../src/signin/signin-sweep.ts";
import { sha256b64url } from "../../src/signin/seal.ts";
import * as SignInOps from "../../src/signin/signin-ops.ts";
import { fixtureCode } from "../fake-github.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  rawToken,
  seedSignIn,
  serviceSeal,
  send,
  stubOf,
} from "./replay.ts";

const ORIGIN = "http://127.0.0.1:8787";
const CLAIM_CODE = "fixture-claim-code-0123456789-abcdef";

/** The next browser's address: each its own, as people's are, so none spends another's sign-in limit. */
let browsers = 0;
const nextAddress = (): string => `198.51.100.${(browsers++ % 250) + 1}`;

/** A browser's cookie jar: what auth set, by name, and the address it browses from. */
class Jar {
  readonly address = nextAddress();
  readonly cookies = new Map<string, string>();
  /** Each cookie's Path, as last set: where the browser would send it. */
  readonly paths = new Map<string, string>();
  /** Each cookie's Max-Age, in seconds, as last set. */
  readonly maxAges = new Map<string, number>();
  take(response: Response): void {
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      this.paths.set(name, /; Path=([^;]*)/.exec(line)?.[1] ?? "");
      this.maxAges.set(name, Number(/; Max-Age=(\d+)/.exec(line)?.[1] ?? "0"));
      if (/Max-Age=0/.test(line) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => k + "=" + v).join("; ");
  }
}

async function browse(
  jar: Jar,
  method: string,
  path: string,
  fields: Record<string, string> | null = null,
  origin = ORIGIN,
): Promise<{ status: number; location: string }> {
  const response = await SELF.fetch(ORIGIN + path, {
    method,
    redirect: "manual",
    headers: {
      Cookie: jar.header(),
      "CF-Connecting-IP": jar.address,
      ...(fields === null
        ? {}
        : {
            Origin: origin,
            "Content-Type": "application/x-www-form-urlencoded",
          }),
    },
    ...(fields === null
      ? {}
      : { body: new URLSearchParams(fields).toString() }),
  });
  jar.take(response);
  await response.body?.cancel();
  return {
    status: response.status,
    location: response.headers.get("Location") ?? "",
  };
}

/** Sign in at GitHub as whoever `code` names: the start, then the provider's return. */
async function signIn(
  jar: Jar,
  code: string,
  fields: Record<string, string> = { next: "/dashboard" },
): Promise<{ status: number; location: string }> {
  const started = await browse(jar, "POST", "/signin/github", fields);
  expect(started.status).toBe(303);
  const to = new URL(started.location);
  expect(to.origin + to.pathname).toBe(
    "https://github.com/login/oauth/authorize",
  );
  expect(to.searchParams.get("code_challenge_method")).toBe("S256");
  const state = to.searchParams.get("state") ?? "";
  return await browse(
    jar,
    "GET",
    "/signin/github/callback?" +
      new URLSearchParams({ code, state }).toString(),
  );
}

/** The session in the jar verifies at its account, as the fronts check it. */
async function sessionWorks(jar: Jar): Promise<boolean> {
  const token = jar.cookies.get("githost_session");
  const parsed = token === undefined ? null : Credential.verifiable(token);
  if (token === undefined || parsed === null) return false;
  const verified = await env.AccountDomain.getByName(
    Account.objectName({ accountId: parsed.accountId }),
  ).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  await verified.body?.cancel();
  return verified.status === 200;
}

async function seed(
  sql: string,
  ...values: (string | number)[]
): Promise<void> {
  await seedSignIn([env.signin.prepare(sql + " RETURNING 1").bind(...values)]);
}

/** Each test's own new person, since the directory keeps its logins across tests. */
let serial = 0;
const newcomer = (): { id: number; login: string; email: string } => {
  serial += 1;
  const login =
    "newcomer" + String(Date.now() % 100_000) + "x" + String(serial);
  return { id: 900_000 + serial, login, email: login + "@example.com" };
};

describe("signing in with GitHub", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', '583231', ?, 'mona@example.com', 0)",
      ACCOUNTS.person,
    );
  });

  it("signs a known person in and sends them on to `next`", async () => {
    const jar = new Jar();
    const done = await signIn(
      jar,
      fixtureCode(583231, "mona", "mona@example.com"),
    );
    expect(done).toEqual({ status: 303, location: "/dashboard" });
    expect(jar.cookies.has("githost_signin")).toBe(false);
    expect(await sessionWorks(jar)).toBe(true);
    // The session slides with use, so the browser keeps its cookie as long as it will.
    expect(jar.maxAges.get("githost_session")).toBe(
      Credential.SESSION_COOKIE_S,
    );
  });

  it("refuses a callback whose state isn't the flow's, and a start from another site", async () => {
    const jar = new Jar();
    await browse(jar, "POST", "/signin/github", { next: "/" });
    const wrong = await browse(
      jar,
      "GET",
      "/signin/github/callback?code=x&state=not-the-state",
    );
    expect(wrong.location).toBe("/signin?error=state");
    const crossSite = await browse(
      new Jar(),
      "POST",
      "/signin/github",
      { next: "/" },
      "https://evil.example",
    );
    expect(crossSite.location).toBe("/signin?error=cross_site");
  });

  it("says why GitHub refused the code", async () => {
    const done = await signIn(new Jar(), "not-a-fixture");
    expect(done.location).toBe("/signin?error=code");
  });

  it("starts from an address whose anonymous API calls are used up, until its own attempts are", async () => {
    const jar = new Jar();
    const start = async (): Promise<string> =>
      (await browse(jar, "POST", "/signin/github", { next: "/" })).location;
    const at = env.LimitDomain.getByName(addressKey(jar.address));
    while (await at.charge("AnonLimiter"));
    expect(await start()).toContain("/login/oauth/authorize");
    while (await at.charge("SignInLimiter"));
    expect(await start()).toBe("/signin?error=busy");
  });

  it("answers 404 for a provider that's off", async () => {
    const off = await browse(new Jar(), "POST", "/signin/google", {
      next: "/",
    });
    expect(off.status).toBe(404);
  });

  it("refuses someone new the policy doesn't admit", async () => {
    const someone = newcomer();
    const done = await signIn(
      new Jar(),
      fixtureCode(someone.id, someone.login, someone.email),
    );
    expect(done.location).toBe(
      "/join/refused?" +
        new URLSearchParams({
          reason: "invite",
          provider: "github",
          as: someone.email,
        }).toString(),
    );
  });

  it("refuses someone new whose email another person signs in with, even where anyone may join", async () => {
    await seed(
      "INSERT INTO settings (key, value) VALUES ('join', '\"open\"') " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    );
    const someone = newcomer();
    const done = await signIn(
      new Jar(),
      fixtureCode(someone.id, someone.login, "mona@example.com"),
    );
    expect(done.location).toBe(
      "/join/refused?" +
        new URLSearchParams({
          reason: "email_in_use",
          provider: "github",
          as: "mona@example.com",
        }).toString(),
    );
  });

  it("refuses someone new whose GitHub account has no verified email, when the instance asks for one", async () => {
    await seed(
      "INSERT INTO settings (key, value) VALUES ('join', '\"open\"'), ('verifiedEmail', 'true') " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    );
    const someone = newcomer();
    const done = await signIn(
      new Jar(),
      fixtureCode(someone.id, someone.login, "-"),
    );
    expect(done.location).toBe(
      "/join/refused?" +
        new URLSearchParams({
          reason: "email_unverified",
          provider: "github",
          as: someone.login,
        }).toString(),
    );
    // Nothing was made: no identity for them.
    const made = await env.signin
      .prepare("SELECT account_id FROM identities WHERE subject = ?")
      .bind(String(someone.id))
      .first();
    expect(made).toBeNull();
  });

  it("sends someone invited to /join, makes their account, and signs them in", async () => {
    const someone = newcomer();
    await seed(
      "INSERT INTO invites (email, invited_by, created_at) VALUES (?, ?, 0)",
      someone.email,
      ACCOUNTS.admin,
    );
    const jar = new Jar();
    const pending = await signIn(
      jar,
      fixtureCode(someone.id, someone.login, someone.email),
    );
    expect(pending.location).toBe(
      "/join?" +
        new URLSearchParams({
          provider: "github",
          login: someone.login,
          as: someone.email,
        }).toString(),
    );
    expect(jar.cookies.has("githost_join")).toBe(true);
    // Everywhere, so web's /join sees one is pending and shows the form.
    expect(jar.paths.get("githost_join")).toBe("/");
    const joinCookie = jar.cookies.get("githost_join") ?? "";

    const bad = await browse(jar, "POST", "/signin/join", { login: "-no-" });
    expect(new URL(bad.location, ORIGIN).searchParams.get("error")).toBe(
      "invalid",
    );
    const joined = await browse(jar, "POST", "/signin/join", {
      login: someone.login,
    });
    expect(joined).toEqual({ status: 303, location: "/dashboard" });
    expect(jar.cookies.has("githost_join")).toBe(false);
    // Cleared where it was set: a browser keeps a cookie cleared at another path.
    expect(jar.paths.get("githost_join")).toBe("/");
    expect(await sessionWorks(jar)).toBe(true);

    const row = await env.signin
      .prepare("SELECT account_id FROM identities WHERE subject = ?")
      .bind(String(someone.id))
      .first<{ account_id: number }>();
    const invite = await env.signin
      .prepare("SELECT used_by FROM invites WHERE email = ?")
      .bind(someone.email)
      .first<{ used_by: number | null }>();
    expect(invite?.used_by).toBe(row?.account_id);

    // A second submit of the same form (a double click) finishes as the first did.
    const again = new Jar();
    again.cookies.set("githost_join", joinCookie);
    const twice = await browse(again, "POST", "/signin/join", {
      login: someone.login + "-other",
    });
    expect(twice).toEqual({ status: 303, location: "/dashboard" });
    expect(await sessionWorks(again)).toBe(true);
  });

  it("links another identity for someone signed in, and refuses one that's someone else's", async () => {
    const jar = new Jar();
    await signIn(jar, fixtureCode(583231, "mona", "mona@example.com"));
    const other = newcomer();
    const linked = await signIn(jar, fixtureCode(other.id, other.login, null), {
      intent: "link",
      next: "/",
    });
    expect(linked.location).toBe("/settings/sign-in?linked=github");
    const again = await signIn(jar, fixtureCode(other.id, other.login, null), {
      intent: "link",
      next: "/",
    });
    expect(again.location).toBe("/settings/sign-in?error=linked");

    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', '777', ?, NULL, 0)",
      ACCOUNTS.admin,
    );
    const theirs = await signIn(jar, fixtureCode(777, "someone", null), {
      intent: "link",
      next: "/",
    });
    expect(theirs.location).toBe("/settings/sign-in?error=linked_other");
  });

  it("links from a session the person's full-access token opened, which is them, and keeps the token's line", async () => {
    const account = env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS.person }),
    );
    const token = await rawToken("person", "personal", "person");
    const opened = await account.fetch("https://auth/sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
      body: "{}",
    });
    expect(opened.status).toBe(201);
    const { session } = await opened.json<{ session: string }>();
    const jar = new Jar();
    jar.cookies.set("githost_session", session);
    // What the token came from: one that's gone, whose id is all that's left of it.
    await runInDurableObject(account, (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        state.storage.sql.exec(
          "UPDATE Token SET madeWithId = 't-above' WHERE tokenId = 't-personal'",
        );
      });
    });
    const someone = newcomer();
    const code = fixtureCode(someone.id, someone.login, someone.email);
    expect(await signIn(jar, code, { intent: "link" })).toEqual({
      status: 303,
      location: "/settings/sign-in?linked=github",
    });
    const made = await env.signin
      .prepare(
        "SELECT i.made_with, c.head FROM identities i JOIN sign_in_changes c " +
          "ON json_extract(c.detail, '$.subject') = i.subject WHERE i.subject = ?",
      )
      .bind(String(someone.id))
      .first<{ made_with: string; head: string }>();
    expect(JSON.parse(made?.made_with ?? "null")).toEqual({
      account: ACCOUNTS.person,
      tokens: ["t-personal", "t-above"],
      // The browser itself, which only a leak follows.
      from: [expect.any(String)],
    });
    expect(JSON.parse(made?.head ?? "null")).toMatchObject({
      by: { kind: "user", id: ACCOUNTS.person },
      through: { kind: "token", id: "t-personal" },
    });
  });

  it("sends a link without a session to sign in first", async () => {
    const started = await browse(new Jar(), "POST", "/signin/github", {
      intent: "link",
      next: "/",
    });
    expect(started.location).toBe(
      "/signin?next=" + encodeURIComponent("/settings/sign-in"),
    );
  });

  it("signs out: the session ends and its cookie is cleared", async () => {
    const jar = new Jar();
    await signIn(jar, fixtureCode(583231, "mona", "mona@example.com"));
    const kept = new Jar();
    kept.cookies.set(
      "githost_session",
      jar.cookies.get("githost_session") ?? "",
    );
    const out = await browse(jar, "POST", "/signin/out", { next: "/bye" });
    expect(out).toEqual({ status: 303, location: "/bye" });
    expect(jar.cookies.has("githost_session")).toBe(false);
    expect(await sessionWorks(kept)).toBe(false);
  });
});

/** Whether this account's row says it's a site administrator. */
async function isAdmin(accountId: number): Promise<boolean> {
  const row = await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId })),
    (_instance, state) =>
      state.storage.sql
        .exec<{ siteAdmin: number }>(
          "SELECT siteAdmin FROM Account WHERE accountId = ?",
          accountId,
        )
        .toArray(),
  );
  // The directory's display copy says the same (PUT /site-admin writes it last).
  const listed = await env.directory
    .prepare("SELECT site_admin FROM accounts WHERE id = ?")
    .bind(accountId)
    .first<{ site_admin: number }>();
  expect(listed?.site_admin === 1).toBe(row[0]?.siteAdmin === 1);
  return row[0]?.siteAdmin === 1;
}

describe("claiming the first administrator", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', '583231', ?, 'mona@example.com', 0)",
      ACCOUNTS.person,
    );
  });

  it("lets someone new with the code join an invite-only instance and claim it", async () => {
    const someone = newcomer();
    const jar = new Jar();
    const pending = await signIn(
      jar,
      fixtureCode(someone.id, someone.login, someone.email),
      { intent: "claim", code: CLAIM_CODE },
    );
    expect(new URL(pending.location, ORIGIN).pathname).toBe("/join");
    const joined = await browse(jar, "POST", "/signin/join", {
      login: someone.login,
    });
    expect(joined.location).toBe("/join/claim");
    const claimed = await browse(jar, "POST", "/signin/claim", {});
    expect(claimed).toEqual({
      status: 303,
      location: "/settings/instance/sign-in?claimed=1",
    });
    expect(jar.cookies.has("githost_claim")).toBe(false);

    const row = await env.signin
      .prepare("SELECT account_id FROM identities WHERE subject = ?")
      .bind(String(someone.id))
      .first<{ account_id: number }>();
    const accountId = row?.account_id ?? 0;
    expect(await isAdmin(accountId)).toBe(true);
    // Their log says the instance was claimed, and that nobody signed in as an administrator gave it.
    const recorded = await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId })),
      (_instance, state) =>
        AuditSql.selectAfter(state.storage.sql, 0, 100)
          .map((r) => r.entry)
          .filter((e) => e.what === "site-admin"),
    );
    expect(recorded).toMatchObject([
      {
        by: null,
        admin: false,
        from: { act: null, why: "instance-claimed" },
        before: null,
        after: { siteAdmin: true },
      },
    ]);
    const listed = await env.signin
      .prepare("SELECT account_id FROM admins WHERE account_id = ?")
      .bind(accountId)
      .first<{ account_id: number }>();
    expect(listed?.account_id).toBe(accountId);

    // Once claimed, the code does nothing for anyone else.
    const mona = new Jar();
    await signIn(mona, fixtureCode(583231, "mona", "mona@example.com"));
    const late = await browse(mona, "POST", "/signin/claim", {
      code: CLAIM_CODE,
    });
    expect(late.location).toBe("/join/claim?error=claimed");
    expect(await isAdmin(ACCOUNTS.person)).toBe(false);
  });

  it("refuses a wrong code at the start and at the claim, and a claim without a session", async () => {
    const start = await browse(new Jar(), "POST", "/signin/github", {
      intent: "claim",
      code: "not-the-code",
    });
    expect(start.location).toBe("/join/claim?error=code");
    const jar = new Jar();
    await signIn(jar, fixtureCode(583231, "mona", "mona@example.com"));
    const wrong = await browse(jar, "POST", "/signin/claim", {
      code: "not-the-code",
    });
    expect(wrong.location).toBe("/join/claim?error=code");
    const anonymous = await browse(new Jar(), "POST", "/signin/claim", {
      code: CLAIM_CODE,
    });
    expect(anonymous.location).toBe("/join/claim?error=session");
  });

  it("lets someone signed in claim with the code typed, and again harmlessly", async () => {
    const jar = new Jar();
    await signIn(jar, fixtureCode(583231, "mona", "mona@example.com"));
    for (let i = 0; i < 2; i++) {
      const claimed = await browse(jar, "POST", "/signin/claim", {
        code: CLAIM_CODE,
      });
      expect(claimed.location).toBe("/settings/instance/sign-in?claimed=1");
    }
    expect(await isAdmin(ACCOUNTS.person)).toBe(true);
  });
});

/** The directory as auth writes it. */
const directoryWriter = () => ({
  reads: reads(env.directory),
  expected: DIRECTORY_MIGRATIONS,
});

/** A join that claimed `login` with `key` and stopped there, as a crash would leave it. */
async function stoppedJoin(
  subject: number,
  login: string,
  key: string,
  at: number,
): Promise<number> {
  await seed(
    "INSERT INTO joins (provider, issuer, subject, join_key, created_at) " +
      "VALUES ('github', 'https://github.com', ?, ?, ?)",
    String(subject),
    key,
    at,
  );
  return (
    await createAccount(directoryWriter(), {
      login,
      type: "User",
      joinKey: key,
    })
  ).id;
}

describe("a join that stopped after claiming its login", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    await seed("INSERT INTO settings (key, value) VALUES ('join', '\"open\"')");
  });

  it("is taken over by the same identity's next join, and by no one else's", async () => {
    const someone = newcomer();
    const claimed = await stoppedJoin(
      someone.id,
      someone.login,
      "key-" + someone.login,
      Date.now(),
    );

    const stranger = newcomer();
    const other = new Jar();
    await signIn(
      other,
      fixtureCode(stranger.id, stranger.login, stranger.email),
    );
    const taken = await browse(other, "POST", "/signin/join", {
      login: someone.login,
    });
    expect(new URL(taken.location, ORIGIN).searchParams.get("error")).toBe(
      "taken",
    );

    const jar = new Jar();
    await signIn(jar, fixtureCode(someone.id, someone.login, someone.email));
    const joined = await browse(jar, "POST", "/signin/join", {
      login: someone.login,
    });
    expect(joined).toEqual({ status: 303, location: "/dashboard" });
    expect(await sessionWorks(jar)).toBe(true);
    const row = await env.signin
      .prepare("SELECT account_id FROM identities WHERE subject = ?")
      .bind(String(someone.id))
      .first<{ account_id: number }>();
    expect(row?.account_id).toBe(claimed);
    const left = await env.signin
      .prepare("SELECT count(*) AS n FROM joins WHERE subject = ?")
      .bind(String(someone.id))
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it("is finished by signing in, once the identity is linked and there's no account yet (githost#858)", async () => {
    const someone = newcomer();
    const { id } = await createAccount(directoryWriter(), {
      login: someone.login,
      type: "User",
    });
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', ?, ?, ?, 0)",
      String(someone.id),
      id,
      someone.email,
    );
    const jar = new Jar();
    expect(
      await signIn(jar, fixtureCode(someone.id, someone.login, someone.email)),
    ).toEqual({ status: 303, location: "/dashboard" });
    expect(await sessionWorks(jar)).toBe(true);
  });

  it("is freed by the sweep a day on, while a recent one is kept", async () => {
    const now = Date.now();
    const gone = newcomer();
    const kept = newcomer();
    await stoppedJoin(
      gone.id,
      gone.login,
      "key-" + gone.login,
      now - JOIN_WINDOW_MS - 1,
    );
    const keptId = await stoppedJoin(
      kept.id,
      kept.login,
      "key-" + kept.login,
      now - 60_000,
    );

    const freed = await sweepJoins(
      reads(env.signin),
      reads(env.directory),
      now,
    );
    expect(freed).toHaveLength(1);
    const logins = await env.directory
      .prepare("SELECT login FROM accounts WHERE login IN (?, ?)")
      .bind(gone.login, kept.login)
      .all<{ login: string }>();
    expect(logins.results.map((r) => r.login)).toEqual([kept.login]);
    expect(freed).not.toContain(keptId);

    // The freed login is anyone's again.
    const jar = new Jar();
    await signIn(jar, fixtureCode(gone.id + 1_000, gone.login + "y", null));
    const joined = await browse(jar, "POST", "/signin/join", {
      login: gone.login,
    });
    expect(joined.location).toBe("/dashboard");
  });

  it("drains a backlog past one run's batch, a batch a run", async () => {
    const old = Date.now() - JOIN_WINDOW_MS - 60_000;
    for (let i = 0; i < 2 * SWEEP_BATCH + 5; i++) {
      const someone = newcomer();
      await stoppedJoin(
        someone.id,
        someone.login,
        "backlog-" + someone.login,
        old,
      );
    }
    const held = async (): Promise<number> =>
      (
        await env.directory
          .prepare(
            "SELECT count(*) AS n FROM accounts WHERE join_key LIKE 'backlog-%'",
          )
          .first<{ n: number }>()
      )?.n ?? -1;

    // Each cron run frees one batch, and the next run goes on where it stopped.
    const left: number[] = [];
    for (let run = 0; run < 3; run++) {
      await worker.scheduled(createScheduledController(), env);
      left.push(await held());
    }
    expect(left).toEqual([SWEEP_BATCH + 5, 5, 0]);
  }, 60_000);
});

/** Issue mona a sign-in link as the administrator: its URL's path and query, on this origin. */
async function issueLink(): Promise<string> {
  const issued = await send(SERVICE_FIXTURES.signInLink);
  expect(issued.status).toBe(201);
  const url: unknown =
    typeof issued.body === "object" && issued.body !== null
      ? Reflect.get(issued.body, "url")
      : undefined;
  if (typeof url !== "string") throw new Error("no link");
  const parsed = new URL(url);
  expect(parsed.origin).toBe(ORIGIN);
  return parsed.pathname + parsed.search;
}

/** Whose an identity is, by GitHub's id. */
async function ownerOf(githubId: number): Promise<number | undefined> {
  const row = await env.signin
    .prepare("SELECT account_id FROM identities WHERE subject = ?")
    .bind(String(githubId))
    .first<{ account_id: number }>();
  return row?.account_id;
}

/** An administrator's token, as what it made keeps it. */
const ADMINS = { account: ACCOUNTS.admin, tokens: ["t-personal"] };

describe("a one-time sign-in link", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    // Invite only: the link lets its person in all the same.
    await seed(
      "INSERT INTO settings (key, value) VALUES ('join', '\"invite\"') " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    );
  });

  it("connects whatever provider its person continues with, signs them in, and works once", async () => {
    const link = await issueLink();
    const jar = new Jar();
    const followed = await browse(jar, "GET", link);
    expect(followed).toEqual({ status: 303, location: "/join/link?for=mona" });
    expect(jar.cookies.has("githost_link")).toBe(true);

    const someone = newcomer();
    const done = await signIn(
      jar,
      fixtureCode(someone.id, someone.login, someone.email),
      { intent: "account" },
    );
    expect(done).toEqual({
      status: 303,
      location: "/settings/sign-in?linked=github",
    });
    expect(jar.cookies.has("githost_link")).toBe(false);
    expect(await sessionWorks(jar)).toBe(true);
    expect(await ownerOf(someone.id)).toBe(ACCOUNTS.person);

    // Used up.
    const again = await browse(new Jar(), "GET", link);
    expect(again.location).toBe("/join/link?error=link");
  });

  it("made on an administrator's token, gives that token's line to the method it adds", async () => {
    await issueLink();
    // As postLink keeps it, on a token (made-with.test.ts makes one through the route).
    await env.signin
      .prepare("UPDATE links SET made_with = ? RETURNING hash")
      .bind(JSON.stringify(ADMINS))
      .run();
    const link = await env.signin
      .prepare("SELECT hash FROM links")
      .first<{ hash: string }>();
    const someone = newcomer();
    const used = await SignInOps.useLink(
      reads(env.signin),
      link?.hash ?? "",
      {
        provider: "github",
        issuer: "https://github.com",
        subject: String(someone.id),
        email: null,
        emails: [],
        name: "New Comer",
        suggest: "newcomer",
      },
      Date.now(),
    );
    expect(used).toMatchObject({ accountId: ACCOUNTS.person, linked: true });
    const made = await env.signin
      .prepare("SELECT made_with FROM identities WHERE subject = ?")
      .bind(String(someone.id))
      .first<{ made_with: string }>();
    expect(JSON.parse(made?.made_with ?? "null")).toEqual(ADMINS);
  });

  /** A link made on the administrator's token t-personal, as postLink keeps it (made-with.test.ts). */
  const linkOnToken = async (): Promise<string> => {
    await rawToken("admin", "personal", "admin");
    const link = await issueLink();
    await env.signin
      .prepare("UPDATE links SET made_with = ? RETURNING hash")
      .bind(JSON.stringify(ADMINS))
      .run();
    return link;
  };
  const atAdmin = async (method: string, path: string): Promise<void> => {
    const response = await stubOf("admin").fetch("https://auth" + path, {
      method,
      headers: {
        Authorization: "Bearer " + (await principalSeal("admin", "session")),
      },
    });
    await response.body?.cancel();
    expect(response.ok).toBe(true);
  };
  const DEAD = { status: 303, location: "/join/link?error=link" };

  it("ends with the token it was made on, for somebody already on their way too", async () => {
    const link = await linkOnToken();
    const jar = new Jar();
    expect((await browse(jar, "GET", link)).location).toBe(
      "/join/link?for=mona",
    );
    await atAdmin("DELETE", "/tokens/t-personal");
    const someone = newcomer();
    const code = fixtureCode(someone.id, someone.login, someone.email);
    expect(await signIn(jar, code, { intent: "account" })).toEqual(DEAD);
    expect(await ownerOf(someone.id)).toBeUndefined();
    expect(await sessionWorks(jar)).toBe(false);
    expect(await browse(new Jar(), "GET", link)).toEqual(DEAD);
  });

  it("outlives a token that only ran out", async () => {
    const link = await linkOnToken();
    await runInDurableObject(stubOf("admin"), (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        state.storage.sql.exec(
          "UPDATE Token SET expiresAt = 1 WHERE tokenId = 't-personal'",
        );
      });
    });
    expect((await browse(new Jar(), "GET", link)).location).toBe(
      "/join/link?for=mona",
    );
  });

  it("ends once the administrator who made it signs out everywhere, and one made after works", async () => {
    const link = await issueLink();
    await atAdmin("DELETE", "/credentials");
    expect(await browse(new Jar(), "GET", link)).toEqual(DEAD);
    expect((await browse(new Jar(), "GET", await issueLink())).location).toBe(
      "/join/link?for=mona",
    );
  });

  it("ends when what made its token was revoked, or that token's row is gone", async () => {
    const link = await linkOnToken();
    const line = async (tokens: readonly string[]): Promise<void> => {
      await env.signin
        .prepare("UPDATE links SET made_with = ? RETURNING hash")
        .bind(JSON.stringify({ ...ADMINS, tokens }))
        .run();
    };
    await line(["t-personal", "t-long-gone"]);
    expect(await browse(new Jar(), "GET", link)).toEqual(DEAD);
    await rawToken("admin", "fine-grained", "admin");
    await line(["t-personal", "t-fine-grained"]);
    expect((await browse(new Jar(), "GET", link)).location).toBe(
      "/join/link?for=mona",
    );
    await atAdmin("DELETE", "/tokens/t-fine-grained");
    expect(await browse(new Jar(), "GET", link)).toEqual(DEAD);
  });

  it("counts as made when its administrator's seal was signed, before a sign-out it arrived after", async () => {
    const before = Date.now();
    const link = await issueLink();
    const row = await env.signin
      .prepare("SELECT created_at FROM links")
      .first<{ created_at: number }>();
    expect(row?.created_at).toBeLessThanOrEqual(Date.now());
    expect(row?.created_at).toBeGreaterThan(before - 120_000);
    // They signed out after the seal was signed, and before the link was written.
    await runInDurableObject(stubOf("admin"), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO CodespaceSignedOut (k, at) VALUES (1, ?)",
        row?.created_at ?? 0,
      );
    });
    expect(await browse(new Jar(), "GET", link)).toEqual(DEAD);
  });

  it("ends once whoever made it is no longer an administrator", async () => {
    const link = await issueLink();
    await runInDurableObject(stubOf("admin"), (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        state.storage.sql.exec("UPDATE Account SET siteAdmin = 0");
      });
    });
    expect(await browse(new Jar(), "GET", link)).toEqual(DEAD);
  });

  it("is left as it was, to open again, when its maker's Account can't be asked", async () => {
    const link = await linkOnToken();
    const rename = async (from: string, to: string): Promise<void> => {
      await runInDurableObject(stubOf("admin"), (_instance, state) => {
        state.storage.sql.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
      });
    };
    const jar = new Jar();
    await browse(jar, "GET", link);
    await rename("CodespaceSignedOut", "Away");
    const later = { status: 303, location: "/join/link?error=later" };
    expect(await browse(jar, "GET", link)).toEqual(later);
    const someone = newcomer();
    const code = fixtureCode(someone.id, someone.login, someone.email);
    expect(await signIn(jar, code, { intent: "account" })).toEqual(later);
    expect(await ownerOf(someone.id)).toBeUndefined();
    expect(jar.cookies.has("githost_link")).toBe(true);
    await rename("Away", "CodespaceSignedOut");
    const again = fixtureCode(someone.id, someone.login, someone.email);
    await signIn(jar, again, { intent: "account" });
    expect(await ownerOf(someone.id)).toBe(ACCOUNTS.person);
  });

  it("leaves the link usable when the identity is someone else's", async () => {
    const link = await issueLink();
    const taken = newcomer();
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', ?, ?, NULL, 0)",
      String(taken.id),
      ACCOUNTS.stranger,
    );
    const jar = new Jar();
    await browse(jar, "GET", link);
    const refused = await signIn(
      jar,
      fixtureCode(taken.id, taken.login, taken.email),
      { intent: "account" },
    );
    expect(refused.location).toBe("/join/link?error=linked_other");
    expect(await ownerOf(taken.id)).toBe(ACCOUNTS.stranger);
    expect((await browse(new Jar(), "GET", link)).location).toBe(
      "/join/link?for=mona",
    );
  });

  it("is refused once replaced, revoked or expired, and without its cookie", async () => {
    const first = await issueLink();
    const second = await issueLink();
    expect((await browse(new Jar(), "GET", first)).location).toBe(
      "/join/link?error=link",
    );
    const revoked = await send(SERVICE_FIXTURES.signInLinkRevoke);
    expect(revoked.status).toBe(204);
    expect((await browse(new Jar(), "GET", second)).location).toBe(
      "/join/link?error=link",
    );

    const code = "expired-" + String(Date.now());
    await seed(
      "INSERT INTO links (hash, account_id, created_by, created_at, expires_at) " +
        "VALUES (?, ?, ?, 0, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET hash = excluded.hash, expires_at = excluded.expires_at",
      await sha256b64url(code),
      ACCOUNTS.person,
      ACCOUNTS.admin,
      Date.now() - 1,
    );
    expect(
      (await browse(new Jar(), "GET", "/signin/link?code=" + code)).location,
    ).toBe("/join/link?error=link");

    const bare = await browse(new Jar(), "POST", "/signin/github", {
      intent: "account",
    });
    expect(bare.location).toBe("/join/link?error=link");
  });
});

describe("a browser that's signed in already", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', '583231', ?, 'mona@example.com', 0) " +
        "ON CONFLICT DO NOTHING",
      ACCOUNTS.person,
    );
  });

  async function signedIn(): Promise<Jar> {
    const jar = new Jar();
    await signIn(jar, fixtureCode(583231, "mona", "mona@example.com"));
    expect(await sessionWorks(jar)).toBe(true);
    return jar;
  }

  it("isn't signed in again: a start, a provider's answer and a join go to /signin", async () => {
    const jar = await signedIn();
    const started = await browse(jar, "POST", "/signin/github", { next: "/" });
    expect(started).toEqual({ status: 303, location: "/signin" });

    // A flow started signed out (another tab), answered once signed in, changes nothing.
    const other = new Jar();
    const flow = await browse(other, "POST", "/signin/github", { next: "/" });
    const state = new URL(flow.location).searchParams.get("state") ?? "";
    const session = jar.cookies.get("githost_session") ?? "";
    other.cookies.set("githost_session", session);
    const someone = newcomer();
    const answered = await browse(
      other,
      "GET",
      "/signin/github/callback?" +
        new URLSearchParams({
          code: fixtureCode(someone.id, someone.login, someone.email),
          state,
        }).toString(),
    );
    expect(answered.location).toBe("/signin");
    expect(other.cookies.get("githost_session")).toBe(session);
    expect(await ownerOf(someone.id)).toBeUndefined();
  });

  it("still links from Settings", async () => {
    const jar = await signedIn();
    const someone = newcomer();
    const linked = await signIn(
      jar,
      fixtureCode(someone.id, someone.login, someone.email),
      { intent: "link" },
    );
    expect(linked.location).toBe("/settings/sign-in?linked=github");
  });
});

describe("a start at another address of the instance", () => {
  it("is sent to start again at the public origin", async () => {
    const elsewhere = "http://localhost:8787";
    const response = await SELF.fetch(elsewhere + "/signin/github", {
      method: "POST",
      redirect: "manual",
      headers: {
        Origin: elsewhere,
        "Content-Type": "application/x-www-form-urlencoded",
        "CF-Connecting-IP": nextAddress(),
      },
      body: "next=%2F",
    });
    await response.body?.cancel();
    expect(response.headers.get("Location")).toBe(
      ORIGIN + "/signin?error=host",
    );
  });
});

describe("a way to sign in added from something that leaks", () => {
  const T = { id: 701, login: "mona-two" };
  const code = (who: { id: number; login: string }): string =>
    fixtureCode(who.id, who.login, "-");
  const MONA = fixtureCode(583231, "mona", "mona@example.com");

  /** The person's own GitHub account, linked before any of this. */
  const linkMona = async (): Promise<void> => {
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES ('github', 'https://github.com', '583231', ?, 'mona@example.com', 0)",
      ACCOUNTS.person,
    );
  };

  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.identities);
    await linkMona();
  });

  const accountOf = (
    path: string,
    bearer: string,
    body: unknown,
    at: "person" | "admin" = "person",
  ): Promise<Response> =>
    env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS[at] }),
    ).fetch("https://auth" + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + bearer,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  /** A browser `token` opened, as somebody holding it would. */
  async function openedBy(token: string): Promise<Jar> {
    const r = await accountOf("/sessions", token, {});
    expect(r.status).toBe(201);
    const jar = new Jar();
    const { session } = await r.json<{ session: string }>();
    jar.cookies.set("githost_session", session);
    return jar;
  }

  /** `who` linked in the browser `jar`. */
  async function linkIn(
    jar: Jar,
    who: { id: number; login: string },
  ): Promise<void> {
    const done = await signIn(jar, code(who), { intent: "link" });
    expect(done.location).toBe("/settings/sign-in?linked=github");
  }

  const cookieOf = (jar: Jar): string =>
    jar.cookies.get("githost_session") ?? "";

  /** A full-access token made in the browser `jar`: whether it still works. */
  async function madeIn(jar: Jar): Promise<() => Promise<boolean>> {
    return await working(
      await accountOf("/tokens/full", cookieOf(jar), {
        name: "made in a browser",
        expires: { kind: "default" },
      }),
    );
  }

  /** A fine-grained one, made as a page makes it: on the browser's seal, which names the browser. */
  async function fineMadeIn(jar: Jar): Promise<() => Promise<boolean>> {
    return await working(
      await accountOf("/tokens", await sealOf(jar), {
        name: "made on a page",
        full: false,
        permissions: { contents: "read" },
        repositories: "all",
        refs: null,
        paths: null,
        agentsOrg: null,
        expires: { kind: "default" },
      }),
    );
  }

  /** The browser's seal for auth, as its cookie verifies. */
  async function sealOf(jar: Jar): Promise<string> {
    const v = await accountOf("/verify", cookieOf(jar), {
      aud: ["auth"],
      rid: "test",
      meter: null,
    });
    const { seal } = await v.json<{ seal: string }>();
    return seal;
  }

  /** Whether the token `r` made still works, each time it's asked. */
  async function working(r: Response): Promise<() => Promise<boolean>> {
    expect(r.status).toBe(201);
    const { token } = await r.json<{ token: string }>();
    return async () => {
      const v = await accountOf("/verify", token, {
        aud: ["repo"],
        rid: "test",
        meter: null,
      });
      await v.body?.cancel();
      return v.status === 200;
    };
  }

  async function leak(
    text: string,
    at: "person" | "admin" = "person",
  ): Promise<void> {
    const r = await accountOf(
      "/credential/leaked",
      await serviceSeal("repo", "leaked", { for: ACCOUNTS[at] }),
      {
        hashes: [await Credential.hash(text)],
        where: "pushed to acme/widgets",
        kept: false,
      },
      at,
    );
    expect(r.status).toBe(200);
    await r.body?.cancel();
  }

  /** Where signing in as `who` in a new browser leads, and that browser. */
  async function tryAs(who: string): Promise<{ to: string; jar: Jar }> {
    const jar = new Jar();
    const { location: to } = await signIn(jar, who);
    return { to, jar };
  }

  const asWeb = async (
    method: string,
    path: string,
    jar: Jar,
  ): Promise<Response> => {
    const seal = await sealOf(jar);
    return await SELF.fetch("https://auth/service/signin/identities" + path, {
      method,
      headers: {
        Authorization:
          "Bearer " + (await serviceSeal("web", "identities", { on: seal })),
      },
    });
  };

  const standings = async (jar: Jar): Promise<Record<string, string>> => {
    const { identities } = await (
      await asWeb("GET", "", jar)
    ).json<{ identities: { subject: string; standing: string }[] }>();
    return Object.fromEntries(identities.map((i) => [i.subject, i.standing]));
  };

  it("is paused, with every browser and token that came through it, until its person keeps it", async () => {
    const token = await rawToken("person", "personal", "person");
    await linkIn(await openedBy(token), T);
    // Signed in with it, somebody links another and makes a token: none of that names the token it began with.
    const { to, jar: through } = await tryAs(code(T));
    expect(to).toBe("/dashboard");
    const second = { id: 702, login: "mona-three" };
    await linkIn(through, second);
    const works = await madeIn(through);
    const fine = await fineMadeIn(through);
    expect(await fine()).toBe(true);
    const mine = await tryAs(MONA);
    const myToken = await madeIn(mine.jar);
    expect(await works()).toBe(true);

    await leak(token);
    expect(await sessionWorks(through)).toBe(false);
    expect(await works()).toBe(false);
    expect(await fine()).toBe(false);
    for (const who of [T, second])
      expect((await tryAs(code(who))).to).toBe("/signin?error=paused");

    // The person's own way in works, and what they made signed in with it.
    expect(await myToken()).toBe(true);
    const { to: home, jar } = await tryAs(MONA);
    expect(home).toBe("/dashboard");
    expect(await standings(jar)).toEqual({
      "583231": "good",
      "701": "paused",
      "702": "paused",
    });
    // They keep one: it lets them in again, and the other stays paused.
    expect((await asWeb("POST", "/github/701/keep", jar)).status).toBe(204);
    expect((await tryAs(code(T))).to).toBe("/dashboard");
    expect((await tryAs(code(second))).to).toBe("/signin?error=paused");
    expect((await asWeb("POST", "/github/701/keep", jar)).status).toBe(409);
  });

  it("still lets its person in where it's the only one that isn't in question, and can't be kept then", async () => {
    const token = await rawToken("person", "personal", "person");
    await linkIn(await openedBy(token), T);
    await seedSignIn([
      env.signin
        .prepare("DELETE FROM identities WHERE subject = ? RETURNING 1")
        .bind("583231"),
    ]);
    await leak(token);
    const { to, jar } = await tryAs(code(T));
    expect(to).toBe("/dashboard");
    expect(await standings(jar)).toEqual({ "701": "leaked" });
    expect((await asWeb("POST", "/github/701/keep", jar)).status).toBe(409);
    // One linked in that browser is in question too, so it doesn't count as another way in.
    await linkIn(jar, { id: 702, login: "mona-three" });
    expect((await tryAs(code(T))).to).toBe("/dashboard");
  });

  it("is left alone by an ordinary revoke of the token it was added with", async () => {
    const token = await rawToken("person", "personal", "person");
    await linkIn(await openedBy(token), T);
    const { jar: through } = await tryAs(code(T));
    const works = await madeIn(through);
    const r = await env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS.person }),
    ).fetch("https://auth/tokens/t-personal", {
      method: "DELETE",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    expect(r.status).toBe(204);
    expect(await sessionWorks(through)).toBe(true);
    expect(await works()).toBe(true);
    expect((await tryAs(code(T))).to).toBe("/dashboard");
  });

  it("leaves the browsers its person signed in to themselves, on an account as old as the record of it", async () => {
    const token = await rawToken("person", "personal", "person");
    const { jar: mine } = await tryAs(MONA);
    const theirs = await openedBy(token);
    await leak(token);
    expect(await sessionWorks(theirs)).toBe(false);
    expect(await sessionWorks(mine)).toBe(true);
  });

  it("ends a browser from before any kept how it came to be, on an older account", async () => {
    const token = await rawToken("person", "personal", "person");
    const { jar: before } = await tryAs(MONA);
    // The account as the record came to it: somebody is signed in, so the time it began at stays.
    await runInDurableObject(stubOf("person"), (_i, { storage: { sql } }) => {
      sql.exec(
        "INSERT INTO MadeFromBegan (k, at) VALUES (1, ?)",
        Date.now() + 1,
      );
      sql.exec(onlyOlderAccounts);
    });
    await new Promise((done) => setTimeout(done, 5));
    const { jar: since } = await tryAs(MONA);
    await leak(token);
    expect(await sessionWorks(before)).toBe(false);
    expect(await sessionWorks(since)).toBe(true);
  });

  it("is paused when a browser's own cookie leaks, and what was made in it ends", async () => {
    const { jar } = await tryAs(MONA);
    const works = await madeIn(jar);
    await linkIn(jar, T);
    await leak(cookieOf(jar));
    expect(await sessionWorks(jar)).toBe(false);
    expect(await works()).toBe(false);
    expect((await tryAs(code(T))).to).toBe("/signin?error=paused");
    expect((await tryAs(MONA)).to).toBe("/dashboard");
  });

  it("is paused when it was added by an administrator's link whose token leaked", async () => {
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, created_at, made_with) " +
        "VALUES ('github', 'https://github.com', '701', ?, 0, ?)",
      ACCOUNTS.person,
      JSON.stringify({ account: ACCOUNTS.admin, tokens: ["t-personal"] }),
    );
    expect((await tryAs(code(T))).to).toBe("/dashboard");
    await leak(await rawToken("admin", "personal", "admin"), "admin");
    expect((await tryAs(code(T))).to).toBe("/signin?error=paused");
  });

  it("gives way to the one an administrator's link added once their own were unlinked, and one always works", async () => {
    const token = await rawToken("person", "personal", "person");
    await linkIn(await openedBy(token), T);
    await seedSignIn([
      env.signin
        .prepare("DELETE FROM identities WHERE subject = ? RETURNING 1")
        .bind("583231"),
    ]);
    await leak(token);
    expect((await tryAs(code(T))).to).toBe("/dashboard");
    const back = { id: 703, login: "mona-back" };
    await seed(
      "INSERT INTO identities (provider, issuer, subject, account_id, created_at, made_with) " +
        "VALUES ('github', 'https://github.com', '703', ?, 0, ?)",
      ACCOUNTS.person,
      JSON.stringify({
        account: ACCOUNTS.admin,
        tokens: ["t-personal"],
        from: [],
      }),
    );
    expect((await tryAs(code(T))).to).toBe("/signin?error=paused");
    const { to, jar } = await tryAs(code(back));
    expect(to).toBe("/dashboard");
    expect(await standings(jar)).toEqual({ "701": "paused", "703": "good" });
    // Which of them the page may call theirs.
    const { identities } = await (
      await asWeb("GET", "", jar)
    ).json<{ identities: { subject: string; linkedBy: string }[] }>();
    expect(
      Object.fromEntries(identities.map((i) => [i.subject, i.linkedBy])),
    ).toEqual({ "701": "person", "703": "administrator" });
    // The administrator's leaked too: theirs still lets the person in, and the first stays paused.
    await leak(await rawToken("admin", "personal", "admin"), "admin");
    expect((await tryAs(code(T))).to).toBe("/signin?error=paused");
    const again = await tryAs(code(back));
    expect(again.to).toBe("/dashboard");
    expect(await standings(again.jar)).toEqual({
      "701": "paused",
      "703": "leaked",
    });
  });

  // ---- a token at one account, whose sign-in link let somebody in to another

  type Who = "person" | "admin" | "stranger";
  const at = (who: Who) => stubOf(who);

  const postAt = async (
    who: Who,
    path: string,
    bearer: string,
    body: unknown,
  ): Promise<Response> =>
    await at(who).fetch("https://auth" + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + bearer,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  /** A full-access token `who` made signed in, by an id no other account has. */
  async function tokenOf(who: Who): Promise<string> {
    const opened = await postAt(
      who,
      "/sessions/oidc",
      await serviceSeal("auth", "sign-in", { for: ACCOUNTS[who] }),
      {},
    );
    const { session } = await opened.json<{ session: string }>();
    const r = await postAt(who, "/tokens/full", session, {
      name: "a script",
      expires: { kind: "default" },
    });
    expect(r.status).toBe(201);
    return (await r.json<{ token: string }>()).token;
  }

  /** `bearer`'s seal at `who`, as a front has it. */
  async function sealAt(who: Who, bearer: string): Promise<string> {
    const r = await postAt(who, "/verify", bearer, {
      aud: ["auth"],
      rid: "test",
      meter: null,
    });
    return (await r.json<{ seal: string }>()).seal;
  }

  const LOGINS = { person: "mona", admin: "ada", stranger: "hubot" };

  /** `by`, an administrator, makes `to` a sign-in link on `bearer`, and `who` follows it: the browser it lets in. */
  async function letIn(
    by: Who,
    bearer: string,
    to: Who,
    who: { id: number; login: string },
  ): Promise<Jar> {
    const made = await SELF.fetch("https://auth/service/signin/links", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("api", "admin", {
            on: await sealAt(by, bearer),
          })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ login: LOGINS[to], hours: 1 }),
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const { url } = await made.json<{ url: string }>();
    const link = new URL(url);
    const jar = new Jar();
    await browse(jar, "GET", link.pathname + link.search);
    const { location } = await signIn(jar, code(who), { intent: "account" });
    expect(location).not.toContain("error");
    return jar;
  }

  /** `text` is found leaked at `who`, and everything that queues runs, wherever it goes. */
  async function leakAt(who: Who, text: string): Promise<void> {
    const r = await postAt(
      who,
      "/credential/leaked",
      await serviceSeal("repo", "leaked", { for: ACCOUNTS[who] }),
      {
        hashes: [await Credential.hash(text)],
        where: "pushed to acme/widgets",
        kept: false,
      },
    );
    expect(r.status).toBe(200);
    await r.body?.cancel();
    await settle();
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 6; i++)
      for (const who of ["admin", "person", "stranger"] as const)
        await runDurableObjectAlarm(at(who));
  }

  const inObject = async <T>(who: Who, f: (sql: SqlStorage) => T): Promise<T> =>
    await runInDurableObject(at(who), (_i, { storage }) => f(storage.sql));

  /** The words this person was told of a link's leak. */
  const toldOf = async (who: Who): Promise<readonly string[]> =>
    (
      await inObject(who, (sql) =>
        sql.exec<{ row: string }>("SELECT * FROM Notice").toArray(),
      )
    )
      .map((r) => JSON.stringify(r))
      .filter((r) => r.includes("sign-in link"));

  const makeAdmin = async (who: Who): Promise<void> => {
    const r = await at(who).fetch("https://auth/site-admin", {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + (await principalSeal("admin", "session")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ siteAdmin: true }),
    });
    expect(r.status).toBe(200);
    await r.body?.cancel();
  };

  it("ends all that came in by an administrator's link, though the way in it added was unlinked first", async () => {
    const theirs = await tokenOf("admin");
    const through = await letIn("admin", theirs, "person", T);
    const second = { id: 702, login: "mona-three" };
    await linkIn(through, second);
    const works = await madeIn(through);
    const fine = await fineMadeIn(through);
    expect((await asWeb("DELETE", "/github/701", through)).status).toBe(204);
    const viaSecond = await tryAs(code(second));
    expect(viaSecond.to).toBe("/dashboard");
    const mine = await tryAs(MONA);
    const myToken = await madeIn(mine.jar);

    await leakAt("admin", theirs);
    for (const jar of [through, viaSecond.jar])
      expect(await sessionWorks(jar)).toBe(false);
    expect([await works(), await fine()]).toEqual([false, false]);
    expect((await tryAs(code(second))).to).toBe("/signin?error=paused");
    // The person's own is as it was, and they're told once.
    expect(await sessionWorks(mine.jar)).toBe(true);
    expect(await myToken()).toBe(true);
    expect(await standings(mine.jar)).toEqual({
      "583231": "good",
      "702": "paused",
    });
    expect(await toldOf("person")).toHaveLength(1);
    await leakAt("admin", theirs);
    expect(await toldOf("person")).toHaveLength(1);
  });

  it("can't be kept by whoever an administrator's leaked link let in, and can by its person", async () => {
    const own = await rawToken("person", "personal", "person");
    await linkIn(await openedBy(own), T);
    await seedSignIn([
      env.signin
        .prepare("DELETE FROM identities WHERE subject = ? RETURNING 1")
        .bind("583231"),
    ]);
    await leak(own);
    const theirs = await tokenOf("admin");
    const back = { id: 703, login: "mona-back" };
    await letIn("admin", theirs, "person", back);
    await leakAt("admin", theirs);
    // The one way in there is, so it lets them in, and what's added there is in question as it is.
    const { to, jar } = await tryAs(code(back));
    expect(to).toBe("/dashboard");
    const kept = await asWeb("POST", "/github/701/keep", jar);
    expect([kept.status, await kept.json()]).toMatchObject([
      403,
      { type: "came-from-leaked" },
    ]);
    const added = { id: 704, login: "mona-four" };
    await linkIn(jar, added);
    expect(await standings(jar)).toMatchObject({
      "701": "paused",
      "704": "paused",
    });

    // A new link, followed with the same account, clears it: everything they then keep stands.
    const fresh = await letIn("admin", await tokenOf("admin"), "person", back);
    expect((await asWeb("POST", "/github/704/keep", fresh)).status).toBe(204);
    expect(await standings(fresh)).toEqual({
      "701": "paused",
      "703": "good",
      "704": "good",
    });
    const again = await tryAs(code(back));
    expect(again.to).toBe("/dashboard");
    expect(await sessionWorks(fresh)).toBe(true);
    expect((await tryAs(code(added))).to).toBe("/dashboard");
  });

  it("is refused by what the person's own account was told, though the administrator's says nothing yet", async () => {
    await letIn("admin", await tokenOf("admin"), "person", T);
    expect((await tryAs(code(T))).to).toBe("/dashboard");
    // As the word of a leak reaches this account between a sign-in's question there and its browser here.
    const id = await inObject(
      "admin",
      (sql) =>
        sql
          .exec<{ tokenId: string }>(
            "SELECT tokenId FROM Token WHERE name = 'a script'",
          )
          .one().tokenId,
    );
    await inObject("person", (sql) => {
      sql.exec("INSERT INTO Leaked (id, at) VALUES (?, 1)", id);
    });
    expect((await tryAs(code(T))).to).toBe("/signin?error=paused");
    expect((await tryAs(MONA)).to).toBe("/dashboard");
  });

  it("leaves a person's own ways in alone where the link was never used", async () => {
    const theirs = await tokenOf("admin");
    const made = await SELF.fetch("https://auth/service/signin/links", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("api", "admin", {
            on: await sealAt("admin", theirs),
          })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ login: "mona", hours: 1 }),
    });
    expect(made.status).toBe(201);
    const mine = await tryAs(MONA);
    const works = await madeIn(mine.jar);
    await leakAt("admin", theirs);
    expect(await sessionWorks(mine.jar)).toBe(true);
    expect(await works()).toBe(true);
    expect(await standings(mine.jar)).toEqual({ "583231": "good" });
  });

  it("goes on from account to account, once each, though two made each other links", async () => {
    expect((await construct("stranger")).status).toBe(201);
    const theirs = await tokenOf("admin");
    const asMona = await letIn("admin", theirs, "person", T);
    await makeAdmin("person");
    // Whoever is in there makes links of their own: one for the next account, and one back.
    const nextOne = { id: 801, login: "next-one" };
    const asNext = await letIn("person", cookieOf(asMona), "stranger", nextOne);
    const asRoot = await letIn("person", cookieOf(asMona), "admin", {
      id: 802,
      login: "back-again",
    });
    expect(await sessionWorks(asNext)).toBe(true);
    await leakAt("admin", theirs);
    for (const jar of [asMona, asNext, asRoot])
      expect(await sessionWorks(jar)).toBe(false);
    expect(await toldOf("person")).toHaveLength(1);
    expect(await toldOf("stranger")).toHaveLength(1);
    for (const who of ["admin", "person", "stranger"] as const)
      expect(
        await inObject(who, (sql) =>
          sql
            .exec(
              "SELECT 1 FROM actor_queue WHERE type LIKE 'credential/leaked%'",
            )
            .toArray(),
        ),
        who,
      ).toEqual([]);
  });

  it("tells the others where one account doesn't answer, and that one once it does", async () => {
    expect((await construct("stranger")).status).toBe(201);
    const theirs = await tokenOf("admin");
    const asMona = await letIn("admin", theirs, "person", T);
    const asOther = await letIn("admin", theirs, "stranger", {
      id: 801,
      login: "next-one",
    });
    await inObject("person", (sql) => {
      sql.exec("ALTER TABLE Leaked RENAME TO LeakedAway");
    });
    await leakAt("admin", theirs);
    expect(await sessionWorks(asOther)).toBe(false);
    expect(await sessionWorks(asMona)).toBe(true);
    await inObject("person", (sql) => {
      sql.exec("ALTER TABLE LeakedAway RENAME TO Leaked");
    });
    // As its next try comes.
    await inObject("admin", (sql) => {
      sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'credential/leaked-tell'",
      );
    });
    await settle();
    expect(await sessionWorks(asMona)).toBe(false);
  });

  it("tries again an account that isn't found, as one still on the last release says, and lets it go in the end", async () => {
    const theirs = await tokenOf("admin");
    await letIn("admin", theirs, "person", T);
    // One not found yet, and one that never is.
    const never = 999_999;
    await inObject("admin", (sql) => {
      for (const to of [ACCOUNTS.stranger, never])
        sql.exec(
          "INSERT INTO MadeFrom (ancestor, id) SELECT ancestor, ? FROM MadeFrom WHERE id = ?",
          "link:" + String(to),
          "link:" + String(ACCOUNTS.person),
        );
    });
    await leakAt("admin", theirs);
    const waiting = () =>
      inObject("admin", (sql) =>
        sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'credential/leaked-tell' ORDER BY payload",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
      );
    expect(await waiting()).toHaveLength(2);
    expect(await waiting()).toEqual(
      expect.arrayContaining(
        [ACCOUNTS.stranger, never].map((accountId): unknown =>
          expect.objectContaining({ accountId, missing: 1 }),
        ),
      ),
    );
    expect((await construct("stranger")).status).toBe(201);
    /** Its next try, with `missing` answered so before. */
    const nextTry = async (missing: number): Promise<void> => {
      await inObject("admin", (sql) => {
        sql.exec(
          "UPDATE actor_queue SET scheduled = 0, payload = json_set(payload, '$.missing', ?) WHERE type = 'credential/leaked-tell'",
          missing,
        );
      });
      await settle();
    };
    await nextTry(LeakedOps.MISSING_TRIES - 2);
    expect(await toldOf("stranger")).toHaveLength(1);
    expect(await waiting()).toEqual([
      expect.objectContaining({
        accountId: never,
        missing: LeakedOps.MISSING_TRIES - 1,
      }),
    ]);
    await nextTry(LeakedOps.MISSING_TRIES - 1);
    expect(await waiting()).toEqual([]);
  });
});
