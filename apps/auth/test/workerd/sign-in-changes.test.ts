// How a person signs in, in their audit log: a way in added, removed or restored, an administrator's
// link made, revoked and used. Each change waits in the sign-in D1 beside itself, and the sweep takes
// it to the person's Account once, dated when it was made (src/signin/signin-changes.ts).
import { reads } from "@githost/directory/d1";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, inject, it } from "vitest";
import * as SignInActs from "../../src/signin/signin-acts.ts";
import * as SignInChanges from "../../src/signin/signin-changes.ts";
import * as SignInOps from "../../src/signin/signin-ops.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import { post, signedIn, verifies, world } from "./as-person.ts";
import { makeWorld, serviceSeal, stubOf } from "./replay.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";

const NOW = 1_800_000_000_000;
const GITHUB = "https://github.com";

const external = (subject: string, email: string | null) => ({
  provider: "github" as const,
  issuer: GITHUB,
  subject,
  email,
  emails: email === null ? [] : [email],
  name: "Mona",
  suggest: "mona",
});

const signin = () => reads(env.signin);
const deliver = async (now = NOW) =>
  await SignInChanges.deliverChanges(env, signin(), now);

const waiting = async (): Promise<number> =>
  (
    await env.signin
      .prepare("SELECT count(*) AS n FROM sign_in_changes")
      .first<{ n: number }>()
  )?.n ?? -1;

const isSignIn = (e: Audit.Entry): boolean =>
  e.what === "sign-in-method" || e.what === "sign-in";

/** The person's own entries for how they sign in, oldest first, and their copies waiting for their home (the account's own entry waits there too). */
async function recorded(): Promise<{
  entries: readonly Audit.Entry[];
  copies: readonly Audit.Copy[];
}> {
  return await runInDurableObject(stubOf("person"), (_instance, state) => ({
    entries: AuditSql.selectAfter(state.storage.sql, 0, 200)
      .map((r) => r.entry)
      .filter(isSignIn),
    copies: AuditSql.selectOut(state.storage.sql, 100).filter((c) =>
      isSignIn(JSON.parse(c.entry) as Audit.Entry),
    ),
  }));
}

const person = { kind: "account", id: ACCOUNTS.person };

beforeEach(async () => {
  await makeWorld(SERVICE_FIXTURES.identities);
});

describe("a way to sign in", () => {
  it("is recorded as its person adds and removes it, with its email beside the entry and never in it", async () => {
    await SignInOps.link(
      signin(),
      ACCOUNTS.person,
      external("1", null),
      null,
      NOW,
    );
    await SignInOps.link(
      signin(),
      ACCOUNTS.person,
      external("2", "mona@example.com"),
      null,
      NOW + 1,
    );
    await SignInOps.unlink(
      signin(),
      ACCOUNTS.person,
      { provider: "github", subject: "2" },
      [{ provider: "github", issuer: GITHUB }],
      null,
      NOW + 2,
    );
    const rows = await countRowsAt("person");
    // The sweep runs a while after: the entries say when each was made.
    expect(await deliver(NOW + 60_000)).toEqual({ delivered: 3, failed: 0 });
    expectWithinRoute("POST /audit/sign-ins", rows(), 3);
    expect(await waiting()).toBe(0);
    const { entries, copies } = await recorded();
    const by = { kind: "user", id: ACCOUNTS.person };
    const identity = await SignInChanges.identityId(external("2", null));
    const state = { identity, provider: "github", issuer: GITHUB };
    expect(entries).toMatchObject([
      { what: "sign-in-method", at: NOW, by, before: null, from: null },
      { at: NOW + 1, by, who: person, on: person, before: null, after: state },
      { at: NOW + 2, by, before: state, after: null },
    ]);
    expect(JSON.stringify(entries)).not.toContain("mona@example.com");
    expect(copies.map((c) => c.signIn)).toEqual([
      undefined,
      { id: identity, name: "mona@example.com" },
      { id: identity, name: "mona@example.com" },
    ]);
  });

  /** A browser of the person's, signed in with `method` now: its cookie. */
  async function browserOn(method: SignInOps.External): Promise<string> {
    const { status, body } = await post(
      "/sessions/oidc",
      await serviceSeal("auth", "sign-in", { for: ACCOUNTS.person }),
      {
        from: { agent: "Safari", near: "Portland, US" },
        method: {
          provider: "github",
          identity: await SignInChanges.identityId(method),
          link: false,
          line: [],
        },
        others: [],
      },
    );
    expect(status).toBe(201);
    return String(body["session"]);
  }

  it("signs out the browsers signed in with it as it's removed, and any that can't say, and no others", async () => {
    await world();
    const [other, gone] = [external("1", null), external("2", null)];
    const start = Date.now() - 1000;
    for (const method of [other, gone])
      await SignInOps.link(signin(), ACCOUNTS.person, method, null, start);
    await deliver();
    const kept = await browserOn(other);
    const ended = [
      // From before a session kept how it signed in.
      await signedIn(),
    ];
    for (let i = 0; i < 10; i += 1) ended.push(await browserOn(gone));
    const at = Date.now();
    await SignInOps.unlink(
      signin(),
      ACCOUNTS.person,
      { provider: "github", subject: "2" },
      [{ provider: "github", issuer: GITHUB }],
      null,
      at,
    );
    // Linked again, and signed in with, before the change gets there.
    await SignInOps.link(signin(), ACCOUNTS.person, gone, null, at + 1);
    while (Date.now() <= at) await new Promise((r) => setTimeout(r, 1));
    const again = await browserOn(gone);
    const rows = await countRowsAt("person");
    await SignInChanges.deliverChangesOf(
      env,
      signin(),
      ACCOUNTS.person,
      Date.now(),
    );
    const cost = rows();
    expectWithinRoute("POST /audit/sign-ins", cost, 2);
    // Each browser that ends is its row alone, by the list's own index (routes.ts counts 100 of them).
    const [, ending] =
      [...cost.by].find(([q]) => q.startsWith("DELETE FROM Token")) ?? [];
    expect(ending).toBeDefined();
    expect(ending?.written).toBe(ended.length);
    expect(ending?.read).toBeLessThanOrEqual(3 * (ended.length + 2));
    expect(await waiting()).toBe(0);
    expect(
      await Promise.all([kept, again].map(async (c) => await verifies(c))),
    ).toEqual([200, 200]);
    expect(
      await Promise.all(ended.map(async (c) => await verifies(c))),
    ).toEqual(ended.map(() => 401));
  });

  it("writes nothing when nothing changed, and leaves nobody acting", async () => {
    const same = external("1", null);
    await SignInOps.link(signin(), ACCOUNTS.person, same, null, NOW);
    expect(
      await SignInOps.link(signin(), ACCOUNTS.person, same, null, NOW + 1),
    ).toBe("linked");
    expect(
      await SignInOps.link(signin(), ACCOUNTS.stranger, same, null, NOW + 2),
    ).toBe("linked_other");
    expect(await waiting()).toBe(1);
    expect(
      await env.signin.prepare("SELECT 1 FROM sign_in_act").first(),
    ).toBeNull();
  });

  it("goes on working, recorded as nobody's, while the auth before this runs beside the new tables", async () => {
    // What it ran, as it wrote it: join, issue a link, follow it, unlink. It has no act to put in force.
    const { signin: db } = env;
    const columns =
      "provider, issuer, subject, account_id, email, created_at, last_used_at";
    const join = db
      .prepare(
        `INSERT INTO identities (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}`,
      )
      .bind("github", GITHUB, "1", ACCOUNTS.person, null, NOW, NOW);
    const issue = [
      db
        .prepare("DELETE FROM links WHERE account_id = ? RETURNING hash")
        .bind(ACCOUNTS.person),
      db
        .prepare(
          "INSERT INTO links (hash, account_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?) RETURNING hash",
        )
        .bind("h1", ACCOUNTS.person, ACCOUNTS.admin, NOW, NOW + 3_600_000),
    ];
    const follow = [
      db
        .prepare(
          `INSERT INTO identities (${columns}) SELECT ?, ?, ?, account_id, ?, ?, ? FROM links WHERE hash = ? ` +
            `ON CONFLICT (provider, issuer, subject) DO NOTHING RETURNING ${columns}`,
        )
        .bind("github", GITHUB, "2", null, NOW, NOW, "h1"),
      db
        .prepare(
          "DELETE FROM links WHERE hash = ? AND account_id = " +
            "(SELECT account_id FROM identities WHERE provider = ? AND issuer = ? AND subject = ?) RETURNING hash",
        )
        .bind("h1", "github", GITHUB, "2"),
    ];
    const unlink = db
      .prepare(
        "DELETE FROM identities WHERE provider = ? AND issuer = ? AND subject = ? AND account_id = ? RETURNING subject",
      )
      .bind("github", GITHUB, "1", ACCOUNTS.person);
    // This auth's own changes never go that way: every other test here refuses one that does.
    await expect(db.batch([join])).rejects.toThrow(/nobody is said/);
    await db.prepare("DROP TRIGGER sign_in_unsaid").run();
    await db.batch([join]);
    await db.batch(issue);
    await db.batch(follow);
    await db.batch([unlink]);
    expect(await deliver(Date.now())).toEqual({ delivered: 5, failed: 0 });
    const { entries } = await recorded();
    expect(entries.map((e) => [e.what, e.before === null])).toEqual([
      ["sign-in-method", true],
      ["sign-in", true],
      ["sign-in-method", true],
      ["sign-in", false],
      ["sign-in-method", false],
    ]);
    for (const e of entries)
      expect(e).toMatchObject({
        by: null,
        admin: false,
        from: { act: null, why: "during-upgrade" },
      });
  });

  it("says it came with joining", async () => {
    await SignInOps.joinIdentity(
      signin(),
      ACCOUNTS.person,
      external("9", "mona@example.com"),
      null,
      NOW,
    );
    await deliver();
    const { entries } = await recorded();
    expect(entries).toMatchObject([
      { by: { id: ACCOUNTS.person }, admin: false, from: { why: "joined" } },
    ]);
  });
});

describe("an administrator's sign-in link", () => {
  const act = (now: number): SignInActs.SignInAct =>
    SignInActs.byAdmin(
      {
        by: { kind: "user", id: ACCOUNTS.admin, owner: null, chain: [] },
        through: { kind: "signed-in", id: null, session: null },
        login: null,
      },
      now,
    );
  const link = (hash: string, now: number) => ({
    hash,
    account_id: ACCOUNTS.person,
    created_by: ACCOUNTS.admin,
    created_at: now,
    expires_at: now + 3_600_000,
    made_with: null,
  });

  it("is what an identity added through it points back to, and nobody is said to have followed it", async () => {
    const made = act(NOW);
    await SignInOps.issueLink(signin(), link("h1", NOW), made);
    const used = await SignInOps.useLink(
      signin(),
      "h1",
      external("5", null),
      NOW + 5,
    );
    expect(used).toMatchObject({ accountId: ACCOUNTS.person, linked: true });
    await deliver();
    const { entries } = await recorded();
    const from = { act: made.act, why: "sign-in-link" };
    expect(entries).toMatchObject([
      {
        what: "sign-in",
        act: made.act,
        by: { id: ACCOUNTS.admin },
        admin: true,
        after: { link: "made", expiresAt: NOW + 3_600_000 },
      },
      { what: "sign-in-method", by: null, admin: false, from, before: null },
      { what: "sign-in", by: null, from, after: null },
    ]);
  });

  it("is recorded when it's replaced and revoked, and not when someone else's identity left it unused", async () => {
    await SignInOps.link(
      signin(),
      ACCOUNTS.stranger,
      external("7", null),
      null,
      NOW,
    );
    await SignInOps.issueLink(signin(), link("h1", NOW), act(NOW));
    expect(
      await SignInOps.useLink(signin(), "h1", external("7", null), NOW + 1),
    ).toEqual({ refused: "linked_other" });
    const second = act(NOW + 2);
    await SignInOps.issueLink(signin(), link("h2", NOW + 2), second);
    await SignInOps.revokeLink(signin(), ACCOUNTS.person, act(NOW + 3));
    await deliver();
    const { entries } = await recorded();
    expect(
      entries.map((e) => [e.at - NOW, e.before === null, e.act === second.act]),
    ).toEqual([
      [0, true, false],
      [2, false, true],
      [2, true, true],
      [3, false, false],
    ]);
  });
});

describe("the sweep", () => {
  it("keeps one entry when a delivery is sent twice", async () => {
    await SignInOps.link(
      signin(),
      ACCOUNTS.person,
      external("1", null),
      null,
      NOW,
    );
    const [row] = (
      await env.signin.prepare("SELECT * FROM sign_in_changes").all()
    ).results;
    await deliver();
    // As if the run had stopped before it took the row out.
    await env.signin
      .prepare(
        "INSERT INTO sign_in_changes (account_id, what, made, head, detail) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(
        ...["account_id", "what", "made", "head", "detail"].map(
          (k) => row?.[k],
        ),
      )
      .run();
    expect(await deliver()).toEqual({ delivered: 1, failed: 0 });
    expect((await recorded()).entries).toHaveLength(1);
  });

  it("puts off an account that doesn't answer, longer each time, and takes the others", async () => {
    // An account nobody has made: a join that stopped before it.
    const unmade = 987_654;
    await SignInOps.link(signin(), unmade, external("1", null), null, NOW);
    await SignInOps.link(
      signin(),
      ACCOUNTS.person,
      external("2", null),
      null,
      NOW,
    );
    expect(await deliver(NOW)).toEqual({ delivered: 1, failed: 1 });
    expect(await deliver(NOW + 59_999)).toEqual({ delivered: 0, failed: 0 });
    expect(await deliver(NOW + 60_000)).toEqual({ delivered: 0, failed: 1 });
    const due = async (): Promise<unknown> =>
      await env.signin
        .prepare("SELECT attempts, due_at FROM sign_in_changes")
        .first();
    expect(await due()).toEqual({ attempts: 2, due_at: NOW + 180_000 });
    await env.signin
      .prepare("UPDATE sign_in_changes SET attempts = 40, due_at = 0")
      .run();
    await deliver(NOW);
    expect(await due()).toEqual({ attempts: 41, due_at: NOW + 86_400_000 });
  });

  it("keeps an account's changes in order when an earlier one was put off", async () => {
    await SignInOps.link(
      signin(),
      ACCOUNTS.person,
      external("1", null),
      null,
      NOW,
    );
    await env.signin
      .prepare("UPDATE sign_in_changes SET attempts = 1, due_at = ?")
      .bind(NOW + 60_000)
      .run();
    await SignInOps.link(
      signin(),
      ACCOUNTS.person,
      external("2", null),
      null,
      NOW,
    );
    expect(await deliver(NOW)).toEqual({ delivered: 0, failed: 0 });
    expect(await deliver(NOW + 60_000)).toEqual({ delivered: 1, failed: 0 });
    expect(await deliver(NOW + 60_000)).toEqual({ delivered: 1, failed: 0 });
    const ids = (await recorded()).entries.map((e) => e.after?.["identity"]);
    expect(ids).toEqual([
      await SignInChanges.identityId(external("1", null)),
      await SignInChanges.identityId(external("2", null)),
    ]);
  });

  it("starts with the ways to sign in that stood before it was recorded", async () => {
    // The migration's own last statement, on an identity from before its triggers.
    const start = inject("signinMigrations")
      .find((m) => m.name === "0009-sign-in-changes.sql")
      ?.queries.at(-1);
    await SignInOps.link(
      signin(),
      ACCOUNTS.person,
      external("1", "mona@example.com"),
      null,
      NOW,
    );
    await env.signin.prepare("DELETE FROM sign_in_changes").run();
    await env.signin.prepare(start ?? "").run();
    expect(await deliver(Date.now())).toEqual({ delivered: 1, failed: 0 });
    const { entries, copies } = await recorded();
    expect(entries).toMatchObject([
      {
        what: "sign-in-method",
        by: null,
        through: null,
        from: { act: null, why: "already-there" },
        before: null,
        after: { provider: "github" },
      },
    ]);
    expect(copies.at(-1)?.signIn?.name).toBe("mona@example.com");
  });
});
