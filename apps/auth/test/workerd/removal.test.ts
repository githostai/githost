// Removing a person nobody ever used (removal-ops.ts, githost#320): what it takes, what stops it, and
// that it's carried to its end from wherever a failure stops it.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { reads } from "@githost/directory/d1";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as RemovalOps from "../../src/removal/removal-ops.ts";
import * as SignInChanges from "../../src/signin/signin-changes.ts";
import * as RemovalSql from "../../src/removal/removal-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";
import {
  WORLD,
  construct,
  makeWorld,
  principalSeal,
  rawToken,
  seedSignIn,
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
  await seedSignIn([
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

  it("says in the account's log that the administrator ended each way in", async () => {
    await seedSignIn([
      env.signin
        .prepare(
          "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) VALUES ('google', 'https://accounts.google.com', '9', ?, NULL, 0)",
        )
        .bind(ID),
    ]);
    expect((await removeAs("admin")).status).toBe(200);
    await SignInChanges.deliverChanges(env, reads(env.signin), Date.now());
    const [removal] = await logged("admin");
    const ended = await runInDurableObject(
      stubOf("stranger"),
      (_instance, state) =>
        state.storage.sql
          .exec<{ what: string; act: string; by: number; admin: number }>(
            "SELECT json_extract(entry, '$.what') AS what, json_extract(entry, '$.act') AS act, " +
              "json_extract(entry, '$.by.id') AS by, json_extract(entry, '$.admin') AS admin FROM audit_log " +
              "WHERE json_extract(entry, '$.what') LIKE 'sign-in%' AND json_type(entry, '$.after') = 'null' ORDER BY what, seq",
          )
          .toArray(),
    );
    const by = { act: removal?.act, by: ACCOUNTS.admin, admin: 1 };
    // Both identities and the link: one act ends them all, and none hides another.
    expect(ended).toEqual([
      { what: "sign-in", ...by },
      { what: "sign-in-method", ...by },
      { what: "sign-in-method", ...by },
    ]);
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

  it("refuses one a restore made, which may have been used before, though it has no former id", async () => {
    // The world's account again, as a restore makes it: with the time the backup says.
    await runInDurableObject(stubOf("stranger"), async (instance, state) => {
      await state.storage.deleteAll();
      if (instance instanceof AccountDomain) {
        instance.context = undefined;
        instance.schema.forget();
      }
    });
    const made = await stubOf("stranger").fetch("https://auth/", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await serviceSeal("auth", "create", { for: ID })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...WORLD.stranger, createdAt: 1_600_000_000_000 }),
    });
    expect(made.status).toBe(201);
    const refused = await removeAs("admin");
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({
      message: expect.stringContaining("can't tell") as unknown,
    });
    expect(await inDirectory()).toBe(1);
  });

  it("clears a sign-in linked while it was being removed", async () => {
    expect((await removeAs("admin")).status).toBe(200);
    await seedSignIn([
      env.signin
        .prepare(
          "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) VALUES ('github', 'https://github.com', '9', ?, NULL, 0)",
        )
        .bind(ID),
    ]);
    await drain();
    expect(await waysIn()).toBe(0);
  });

  it("stays gone when one run of the first step gives it back as another takes it from the directory", async () => {
    // As a run that found something would leave it, once the directory's delete has begun.
    await env.directory
      .prepare(
        "CREATE TRIGGER down BEFORE DELETE ON accounts BEGIN SELECT RAISE(ABORT, 'down'); END",
      )
      .run();
    expect((await removeAs("admin")).status).toBe(202);
    await env.directory.prepare("DROP TRIGGER down").run();
    await runInDurableObject(stubOf("stranger"), async (instance) => {
      if (!(instance instanceof AccountDomain)) throw new Error("no account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("no account");
      const act = RemovalSql.select(context.sql, ID)?.cause.act ?? "";
      // Two runs together: the second's answer from its home comes after the first has the directory's.
      const running = RemovalOps.step(context, {
        type: "removal/step",
        act,
        attempt: 0,
      });
      for (;;) {
        const left = await env.directory
          .prepare("SELECT count(*) AS n FROM accounts WHERE id = ?")
          .bind(ID)
          .first<{ n: number }>();
        if (left?.n === 0) break;
      }
      RemovalOps.giveBack(context, act);
      await running;
    });
    expect((await signIn()).status).toBe(403);
    await drain();
    expect(await waysIn()).toBe(0);
    expect(await logged("admin")).toHaveLength(1);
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

describe("the rows of a sign-in and of a removal", () => {
  it("stay within what their routes declare", async () => {
    const at = await countRowsAt("stranger");
    const administrator = await countRowsAt("admin");
    expect((await removeAs("admin")).status).toBe(200);
    expectWithinRoute("DELETE /", at());
    // The administrator's Account says they are one, then hears of it.
    expectWithinRoute("POST /removed", administrator());
  });

  it("a sign-in's include its entry in the log, and the copy for its home", async () => {
    const at = await countRowsAt("stranger");
    expect((await signIn()).status).toBe(201);
    expectWithinRoute("POST /sessions/oidc", at());
    const token = await rawToken("person", "personal", null);
    const person = await countRowsAt("person");
    expect((await call("person", token, "POST", "/sessions")).status).toBe(201);
    expectWithinRoute("POST /sessions", person());
  });
});
