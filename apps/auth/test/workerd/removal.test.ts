// Removing a person nobody ever used (removal-ops.ts, githost#320): what it takes, what stops it, and
// that it's carried to its end from wherever a failure stops it.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  stubOf,
} from "./replay.ts";

const ID = ACCOUNTS.stranger;
const home = () => env.TenantDomain.getByName("t" + String(ID));

async function call(
  at: FixtureAccount,
  bearer: string,
  method: string,
  path: string,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf(at).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const removeAs = async (as: FixtureAccount, at: FixtureAccount = "stranger") =>
  await call(at, await principalSeal(as, "session"), "DELETE", "/");

/** Sign-in, as auth's own callback opens a session for the person it resolved. */
const signIn = async () =>
  await call(
    "stranger",
    await serviceSeal("auth", "sign-in", { for: ID }),
    "POST",
    "/sessions/oidc",
  );

const rows = async (db: D1Database, sql: string): Promise<number> =>
  (await db.prepare(sql).first<{ n: number }>())?.n ?? -1;

const inDirectory = () =>
  rows(
    env.directory,
    `SELECT count(*) AS n FROM accounts WHERE id = ${String(ID)}`,
  );
const waysIn = () =>
  rows(
    env.signin,
    `SELECT (SELECT count(*) FROM identities WHERE account_id = ${String(ID)}) + ` +
      `(SELECT count(*) FROM links WHERE account_id = ${String(ID)}) + ` +
      `(SELECT count(*) FROM invites WHERE used_by = ${String(ID)}) AS n`,
  );

/** The entries of `at`'s audit log about the account, as what they were before and after. */
const logged = async (at: FixtureAccount) =>
  await runInDurableObject(stubOf(at), (_instance, state) =>
    state.storage.sql
      .exec<{ entry: string }>("SELECT entry FROM audit_log ORDER BY seq")
      .toArray()
      .map(
        (r) =>
          JSON.parse(r.entry) as {
            what: string;
            on: { id: number };
            by: { id: number } | null;
            admin: boolean;
            act: string;
            before: unknown;
            after: unknown;
          },
      )
      .filter((e) => e.what === "account" && e.on.id === ID),
  );

/** Run the account's queue until nothing is due, a failed step's wait passed over. */
async function drain(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await runInDurableObject(stubOf("stranger"), (_instance, state) => {
      state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
    });
    await runDurableObjectAlarm(stubOf("stranger"));
  }
}

const store = async (stub: DurableObjectStub, key: string, value: unknown) => {
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put(key, value);
  });
};

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  await env.directory
    .prepare(
      `UPDATE accounts SET former_ids = NULL, site_admin = 0 WHERE id = ${String(ID)}`,
    )
    .run();
  expect((await construct("stranger")).status).toBe(201);
  await env.signin.batch([
    env.signin.prepare("DELETE FROM links"),
    env.signin
      .prepare(
        "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) VALUES ('github', 'https://github.com', '9', ?, 'h@x.test', 0)",
      )
      .bind(ID),
    env.signin
      .prepare(
        "INSERT INTO links (hash, account_id, created_by, created_at, expires_at) VALUES ('h', ?, 1, 0, 1)",
      )
      .bind(ID),
    env.signin
      .prepare(
        "INSERT INTO invites (email, invited_by, created_at, used_by, used_at) VALUES ('h@x.test', 1, 0, ?, 0)",
      )
      .bind(ID),
  ]);
});

describe("removing a person nobody ever used", () => {
  it("frees the login, ends every way in, withdraws its invitations and is kept in the administrator's log", async () => {
    await store(home(), "held", {
      tenants: 0,
      invitations: [{ tenantId: ACCOUNTS.org, inviteId: 7 }],
    });
    expect(await removeAs("admin")).toEqual({
      status: 200,
      body: { removed: true },
    });
    expect(await inDirectory()).toBe(0);
    expect(await waysIn()).toBe(0);
    expect((await signIn()).status).toBe(403);
    const [entry, ...more] = await logged("admin");
    expect(more).toEqual([]);
    expect(entry).toMatchObject({
      by: { id: ACCOUNTS.admin },
      admin: true,
      before: { login: "hubot" },
      after: null,
    });
    // The account's own log has the same act.
    expect((await logged("stranger")).at(-1)?.act).toBe(entry?.act);
    await drain();
    const withdrawn = (
      await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.org))
    ).filter((s) => s.method === "DELETE");
    expect(withdrawn.map((s) => s.path)).toEqual(["/reach/invitations/7"]);
    // It's gone: asked again, as for a login nobody has.
    expect((await removeAs("admin")).status).toBe(404);
  });

  it("is a site administrator's, and says nothing to anyone else", async () => {
    for (const as of ["person", "stranger"] as const)
      expect((await removeAs(as)).status).toBe(404);
    expect(await inDirectory()).toBe(1);
    expect((await signIn()).status).toBe(201);
  });

  it("takes only a person's account", async () => {
    expect((await construct("agent")).status).toBe(201);
    expect((await removeAs("admin", "agent")).status).toBe(422);
  });

  it("refuses one somebody signed in to, though the session has ended", async () => {
    expect((await signIn()).status).toBe(201);
    await runInDurableObject(stubOf("stranger"), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM Token");
    });
    const refused = await removeAs("admin");
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ type: "account_in_use" });
    expect((await signIn()).status).toBe(201);
  });

  it("refuses one whose log doesn't begin with its making: it can't be told", async () => {
    await runInDurableObject(stubOf("stranger"), (_instance, state) => {
      for (const { name } of state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit_log'",
        )
        .toArray())
        state.storage.sql.exec(`DROP TRIGGER "${name}"`);
      state.storage.sql.exec("DELETE FROM audit_out");
      state.storage.sql.exec("DELETE FROM audit_log");
    });
    const refused = await removeAs("admin");
    expect(refused.status).toBe(422);
    expect(await inDirectory()).toBe(1);
  });

  it("gives back one with a role elsewhere, or that the directory says holds something, and it works as before", async () => {
    await store(home(), "held", { tenants: 1, invitations: [] });
    expect((await removeAs("admin")).status).toBe(422);
    await store(home(), "held", { tenants: 0, invitations: [] });
    await env.directory
      .prepare(
        `UPDATE accounts SET former_ids = '[3]' WHERE id = ${String(ID)}`,
      )
      .run();
    expect((await removeAs("admin")).status).toBe(422);
    await drain();
    expect(await inDirectory()).toBe(1);
    expect(await waysIn()).toBe(3);
    expect(await logged("admin")).toEqual([]);
    expect((await signIn()).status).toBe(201);
  });

  it("removes one an administrator revoked and nobody used, and leaves a refused one revoked", async () => {
    const admin = await principalSeal("admin", "session");
    expect((await call("stranger", admin, "POST", "/revoke")).status).toBe(200);
    await store(home(), "held", { tenants: 1, invitations: [] });
    expect((await removeAs("admin")).status).toBe(422);
    expect((await signIn()).status).toBe(403);
    await store(home(), "held", { tenants: 0, invitations: [] });
    expect((await removeAs("admin")).status).toBe(200);
  });
});

describe("a removal that fails partway", () => {
  /** Each step made to fail, and mended. */
  const FAILURES: Record<string, (down: boolean) => Promise<void>> = {
    "its home": async (down) => {
      await store(home(), "heldFails", down);
    },
    "the directory": async (down) => {
      await env.directory
        .prepare(
          down
            ? "CREATE TRIGGER down BEFORE DELETE ON accounts BEGIN SELECT RAISE(ABORT, 'down'); END"
            : "DROP TRIGGER down",
        )
        .run();
    },
    "sign-in": async (down) => {
      await env.signin
        .prepare(
          down
            ? "CREATE TRIGGER down BEFORE DELETE ON identities BEGIN SELECT RAISE(ABORT, 'down'); END"
            : "DROP TRIGGER down",
        )
        .run();
    },
    "the administrator's Account": async (down) => {
      await runInDurableObject(stubOf("admin"), (_instance, state) => {
        state.storage.sql.exec(
          down
            ? "CREATE TRIGGER down BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'down'); END"
            : "DROP TRIGGER down",
        );
      });
    },
  };

  for (const [name, set] of Object.entries(FAILURES))
    it(
      "at " +
        name +
        " is finished from the queue, with nobody let in meanwhile",
      async () => {
        await set(true);
        try {
          expect(await removeAs("admin")).toEqual({
            status: 202,
            body: { removed: false },
          });
          expect((await signIn()).status).toBe(403);
          await drain();
          expect((await signIn()).status).toBe(403);
          expect(await logged("admin")).toEqual([]);
        } finally {
          await set(false);
        }
        await drain();
        expect(await inDirectory()).toBe(0);
        expect(await waysIn()).toBe(0);
        expect(await logged("admin")).toHaveLength(1);
        expect((await signIn()).status).toBe(403);
      },
    );
});
