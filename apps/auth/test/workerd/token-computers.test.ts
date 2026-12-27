// What ends a computer besides its owner removing it (githost#549). One added with a person's own
// full-access token never outlives that token: on the person's own account it's refused at its next use
// once the token is revoked, and on an organization's it's removed as the person's queue tells it. It ends
// at the token's end, and a revoke while it collects means no computer. Whoever added a computer to an
// organization, signed in or with a token, takes it with them when they leave or stop owning it. Each
// ending goes through revokeRow, as DELETE /runners/:id does, so its queue's revoke (runner/removed),
// which closes the socket and ends the sessions on it, is queued with it.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { reads } from "@githost/directory/d1";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as RunnerOps from "../../src/runner/runner-ops.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import type * as Runner from "../../src/runner/runner.ts";
import { RUNNER_FIXTURES } from "../fixtures/runner.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  atObject,
  construct,
  jobSeal,
  joinComputer,
  makeWorld,
  principalSeal,
  serviceSeal,
  setMembers,
  storeToken,
  stubOf,
} from "./replay.ts";
import { expectWithin, spentBy } from "./rows-spent.ts";

const HOUR = 3_600_000;

/** The organization, its owner the person with a live full-access token `t-full`, and a stranger. */
async function world(endsIn = HOUR): Promise<number> {
  await makeWorld(RUNNER_FIXTURES.joinOrg);
  const made = await construct("stranger");
  if (made.status !== 201) throw new Error(await made.text());
  const endsAt = Date.now() + endsIn;
  await storeToken("person", "p", {
    full: true,
    revoked: false,
    tokenId: "t-full",
    expiresAt: endsAt,
  });
  return endsAt;
}

const runner = (account: FixtureAccount, id: string) =>
  runInDurableObject(stubOf(account), (_i, state) =>
    RunnerSql.select(state.storage.sql, { accountId: ACCOUNTS[account], id }),
  );

/**
 * The runner/removed messages queued at `account` for computer `id`, before its queue runs them. Only
 * revokeRow sets revokedBy, and it queues one with every removal, so after a queue has run, revokedBy
 * says the same.
 */
const closes = (account: FixtureAccount, id: string) =>
  runInDurableObject(
    stubOf(account),
    (_i, state) =>
      state.storage.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'runner/removed'",
        )
        .toArray()
        .filter((row) => row.payload.includes(id)).length,
  );

const live = (account: FixtureAccount) =>
  runInDurableObject(stubOf(account), (_i, state) =>
    RunnerSql.listLive(state.storage.sql, ACCOUNTS[account]).map((r) => r.id),
  );

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

/**
 * A code at `account` made with the person's token, answered, and said yes to on both sides, with the
 * words the computer showed: everything but the collect. The join, its secret, and the computer it chose.
 */
async function saidYes(
  account: FixtureAccount,
): Promise<{ join: string; secret: string; runnerId: string }> {
  const page = await principalSeal("person", "full");
  const made = await atObject(account, page, "POST", "/joins");
  expect(made.status).toBe(201);
  const join = String(field(made.body, "id"));
  const secret = "5e".repeat(32);
  const forIt = { for: ACCOUNTS[account] };
  const answered = await atObject(
    account,
    await serviceSeal("auth", "join", forIt),
    "POST",
    "/joins/answer",
    {
      code: field(made.body, "code"),
      secret,
      name: "office",
      system: "test",
      capacity: null,
      ip: "192.0.2.1",
      place: "",
    },
  );
  expect(answered.status).toBe(200);
  const api = await serviceSeal("api", "join", forIt);
  const said = await atObject(
    account,
    api,
    "POST",
    "/joins/" + join + "/said",
    {
      secret,
      yes: true,
    },
  );
  expect(said.status).toBe(204);
  const added = await atObject(
    account,
    page,
    "POST",
    "/joins/" + join + "/add",
    {
      words: (field(answered.body, "words") as string[]).join(" "),
    },
  );
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  return { join, secret, runnerId: String(field(added.body, "runnerId")) };
}

const verifies = async (account: FixtureAccount, token: string) =>
  (await atObject(account, token, "POST", "/runner/verify")).status;

/** The person revokes their token, signed in. */
async function revoke(): Promise<void> {
  const revoked = await atObject(
    "person",
    await principalSeal("person", "session"),
    "DELETE",
    "/tokens/t-full",
  );
  expect(revoked.status, JSON.stringify(revoked.body)).toBeLessThan(300);
}

/** `account`'s audit entries about computer `id`, oldest first. */
const entries = (account: FixtureAccount, id: string) =>
  runInDurableObject(stubOf(account), (_i, state) =>
    state.storage.sql
      .exec<{ entry: string }>(
        "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'computer' ORDER BY seq",
      )
      .toArray()
      .map((row): unknown => JSON.parse(row.entry))
      .filter((entry) => field(field(entry, "on"), "id") === id),
  );

/** `account`'s queue, run until it's empty or `max` alarms. */
async function settle(account: FixtureAccount, max = 8): Promise<void> {
  for (let i = 0; i < max; i++)
    if (!(await runDurableObjectAlarm(stubOf(account)))) return;
}

describe("a computer added with a person's token", () => {
  it("waits for the computer's own yes: the right words before it are a 409 that ends nothing, and add once it's said", async () => {
    await world();
    const page = await principalSeal("person", "full");
    const made = await atObject("person", page, "POST", "/joins");
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const join = String(field(made.body, "id"));
    const secret = "6f".repeat(32);
    const forIt = { for: ACCOUNTS.person };
    const answered = await atObject(
      "person",
      await serviceSeal("auth", "join", forIt),
      "POST",
      "/joins/answer",
      {
        code: field(made.body, "code"),
        secret,
        name: "office",
        system: "test",
        capacity: null,
        ip: "192.0.2.1",
        place: "",
      },
    );
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    const words = (field(answered.body, "words") as string[]).join(" ");
    const early = await atObject(
      "person",
      page,
      "POST",
      "/joins/" + join + "/add",
      {
        words,
      },
    );
    expect(early.status).toBe(409);
    expect(early.body).toMatchObject({ type: "computer-not-yet" });
    const looked = await atObject("person", page, "GET", "/joins/" + join);
    expect(looked.body).toMatchObject({ state: "asking" });
    const said = await atObject(
      "person",
      await serviceSeal("api", "join", forIt),
      "POST",
      "/joins/" + join + "/said",
      { secret, yes: true },
    );
    expect(said.status).toBe(204);
    const added = await atObject(
      "person",
      page,
      "POST",
      "/joins/" + join + "/add",
      {
        words,
      },
    );
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ state: "adding" });
  });

  it("on their own account carries the token and its end, and is refused at once when it's revoked", async () => {
    const endsAt = await world();
    const { id, token } = await joinComputer(
      "person",
      "person",
      "laptop",
      "full",
    );
    const made = await runner("person", id);
    expect(made?.madeWith).toBe("t-full");
    expect(made?.endsAt).toBe(endsAt);
    expect(await verifies("person", token)).toBe(200);

    await revoke();
    // Its token is here, read at every use: refused before any queue runs.
    expect(await verifies("person", token)).toBe(401);
    await settle("person");
    const ended = await runner("person", id);
    expect(ended?.revokedBy).toBe("token");
    // Its owner's log has it added, by the person and through the token, and ended as that token did.
    const log = await entries("person", id);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({
      before: null,
      after: {
        name: "laptop",
        kind: "local",
        createdBy: ACCOUNTS.person,
        madeWith: "t-full",
      },
      by: { kind: "user", id: ACCOUNTS.person },
      through: { kind: "token", id: "t-full" },
    });
    expect(log[1]).toMatchObject({
      before: {
        createdBy: ACCOUNTS.person,
        madeWith: "t-full",
        removedAs: "token",
      },
      after: null,
      from: { why: "token-ended" },
    });
    // The token by its id, and the computer's credential not at all.
    expect(JSON.stringify(log)).not.toContain(token);
  });

  it("ends with the person's account, on their own account and on an organization's", async () => {
    await world();
    const own = await joinComputer("person", "person", "laptop", "full");
    const orgs = await joinComputer("org", "person", "office", "full");
    // A site administrator ends a person's account.
    const revoked = await atObject(
      "person",
      await principalSeal("admin", "session"),
      "POST",
      "/revoke",
    );
    expect(revoked.status, JSON.stringify(revoked.body)).toBeLessThan(300);
    expect(await verifies("person", own.token)).toBe(401);
    await settle("person");
    expect(await verifies("org", orgs.token)).toBe(401);
    expect((await runner("org", orgs.id))?.revokedBy).toBe("token");
    expect(await entries("org", orgs.id)).toHaveLength(2);
  });

  it("removed by its owner, or by itself, goes in the log by who did it", async () => {
    await world();
    const byOwner = await joinComputer("person", "person", "laptop", "full");
    const removed = await atObject(
      "person",
      await principalSeal("person", "session"),
      "DELETE",
      "/runners/" + byOwner.id,
    );
    expect(removed.status).toBeLessThan(300);
    expect((await entries("person", byOwner.id))[1]).toMatchObject({
      before: { removedAs: "owner" },
      by: { kind: "user", id: ACCOUNTS.person },
    });
    const byItself = await joinComputer("person", "person", "desk");
    expect((await entries("person", byItself.id))[0]).toMatchObject({
      after: { madeWith: null },
      through: { kind: "signed-in" },
    });
    const left = await atObject(
      "person",
      byItself.token,
      "POST",
      "/runner/leave",
    );
    expect(left.status).toBeLessThan(300);
    expect((await entries("person", byItself.id))[1]).toMatchObject({
      before: { name: "desk", removedAs: "self" },
      by: null,
    });
  });

  it("on an organization's is removed as the person's queue tells it", async () => {
    await world();
    const { id, token } = await joinComputer("org", "person", "office", "full");
    expect((await runner("org", id))?.madeWith).toBe("t-full");

    await revoke();
    // The organization's object doesn't hold the token: until it hears, the computer still works.
    expect(await verifies("org", token)).toBe(200);
    await settle("person");
    expect(await verifies("org", token)).toBe(401);
    expect((await runner("org", id))?.revokedBy).toBe("token");
  });

  it("ends for every owner that answers, whichever doesn't, and for that one once it does", async () => {
    await world();
    // The first the pass comes to, in the computers' order, is at an object that can't look it up.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "INSERT INTO TokenRunner (tokenId, ownerId, runnerId, name, at) VALUES ('t-full', ?, '0', 'first', 1)",
        ACCOUNTS.stranger,
      );
    });
    const rename = (from: string, to: string) =>
      runInDurableObject(stubOf("stranger"), (_i, state) => {
        state.storage.sql.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
      });
    const waiting = () =>
      runInDurableObject(stubOf("person"), (_i, state) =>
        state.storage.sql
          .exec<{ runnerId: string }>("SELECT runnerId FROM TokenRunner")
          .toArray()
          .map((row) => row.runnerId),
      );
    await rename("Runner", "Away");
    const { id, token } = await joinComputer("org", "person", "office", "full");
    expect(await waiting()).toEqual(["0", id]);

    await revoke();
    await settle("person", 3);
    expect(await verifies("org", token)).toBe(401);
    expect((await runner("org", id))?.revokedBy).toBe("token");
    expect(await waiting()).toEqual(["0"]);

    await rename("Away", "Runner");
    // Its next pass, due in 30 s, now.
    const due = await runInDurableObject(
      stubOf("person"),
      (_i, state) =>
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = 1 WHERE type = 'credential/runners-end'",
        ).rowsWritten,
    );
    expect(due).toBeGreaterThan(0);
    await settle("person", 3);
    expect(await waiting()).toEqual([]);
  });

  it("ends at the token's end: refused past it, and removed when it comes", async () => {
    const endsAt = await world(2_000);
    const { id, token } = await joinComputer("org", "person", "office", "full");
    expect(await verifies("org", token)).toBe(200);
    await new Promise((resolve) =>
      setTimeout(resolve, endsAt - Date.now() + 50),
    );
    expect(await verifies("org", token)).toBe(401);
    // Its runner/ends, queued for then, runs.
    await settle("org");
    expect((await runner("org", id))?.revokedBy).toBe("token");
  });

  it("reaches no more than its token: it adds no computer, names nobody else, and reads and changes nothing of the account's", async () => {
    await world();
    const { id, token } = await joinComputer(
      "person",
      "person",
      "laptop",
      "full",
    );
    const { join } = await saidYes("person");
    const verified = await atObject("person", token, "POST", "/runner/verify");
    expect(verified.status).toBe(200);
    // Its credential, and the seal it's given for one: neither is the person, at their account or the organization's.
    for (const as of [token, String(field(verified.body, "seal"))])
      for (const [method, path, body] of [
        ["POST", "/joins", null],
        ["GET", "/joins/" + join, null],
        ["POST", "/joins/" + join + "/add", { words: "a b c" }],
        ["GET", "/runners", null],
        ["DELETE", "/runners/" + id, null],
        ["PUT", "/runners/" + id + "/allowed/" + ACCOUNTS.stranger, null],
        ["POST", "/tokens", { name: "more", full: true }],
        ["GET", "/tokens", null],
        ["POST", "/agents", { name: "more" }],
      ] as const)
        for (const account of ["person", "org"] as const) {
          const refused = await atObject(account, as, method, path, body);
          expect([401, 403], account + " " + method + " " + path).toContain(
            refused.status,
          );
        }
    expect(await live("org")).toEqual([]);
  });

  it("isn't a CI job's to add: its token is refused at every join route", async () => {
    await world();
    const { join } = await saidYes("person");
    const job = await jobSeal();
    for (const [method, path, body] of [
      ["POST", "/joins", null],
      ["GET", "/joins/" + join, null],
      ["POST", "/joins/" + join + "/add", { words: "a b c" }],
      ["POST", "/joins/" + join + "/refuse", null],
    ] as const) {
      const refused = await atObject("person", job, method, path, body);
      expect([401, 403], method + " " + path).toContain(refused.status);
    }
  });

  it("names others who may start agents on it only by the person: their full-access token, never a fine-grained one", async () => {
    await world();
    const fine = await principalSeal("person", "fine-grained");
    const page = await principalSeal("person", "full");
    const { id } = await joinComputer("person", "person", "laptop", "full");
    const allow = (seal: string) =>
      atObject(
        "person",
        seal,
        "PUT",
        "/runners/" + id + "/allowed/" + String(ACCOUNTS.stranger),
      );
    expect((await allow(fine)).status).toBe(403);
    const made = await atObject("person", page, "POST", "/joins");
    const naming = await atObject(
      "person",
      page,
      "POST",
      "/joins/" + String(field(made.body, "id")) + "/add",
      { words: "a b c", others: [ACCOUNTS.stranger] },
    );
    expect(field(naming.body, "type"), JSON.stringify(naming.body)).not.toBe(
      "sign-in-required",
    );
    expect((await allow(page)).status).toBeLessThan(300);
  });

  it("ends earlier when its token is made to", async () => {
    await world();
    const own = await joinComputer("person", "person", "laptop", "full");
    const orgs = await joinComputer("org", "person", "office", "full");
    const sooner = Date.now() + HOUR / 2;
    const changed = await atObject(
      "person",
      await principalSeal("person", "session"),
      "PATCH",
      "/tokens/t-full",
      { expiresAt: sooner },
    );
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    await settle("person");
    expect((await runner("person", own.id))?.endsAt).toBe(sooner);
    expect((await runner("org", orgs.id))?.endsAt).toBe(sooner);
    // Revoked after, they still hear of it.
    await revoke();
    await settle("person");
    expect((await runner("org", orgs.id))?.revokedBy).toBe("token");
  });

  it("takes an earlier end, and never a later one", async () => {
    const endsAt = await world();
    const { id } = await joinComputer("org", "person", "office", "full");
    const tell = async (end: number) => {
      const told = await atObject(
        "org",
        await serviceSeal("auth", "runners-end", { for: ACCOUNTS.person }),
        "POST",
        "/runners/ended",
        { runnerId: id, tokenId: "t-full", endsAt: end },
      );
      expect(told.status, JSON.stringify(told.body)).toBe(204);
    };
    await tell(endsAt + HOUR);
    expect((await runner("org", id))?.endsAt).toBe(endsAt);
    await tell(endsAt - HOUR / 2);
    expect((await runner("org", id))?.endsAt).toBe(endsAt - HOUR / 2);
    // Another person can't end it, nor anyone for another token.
    const stranger = await atObject(
      "org",
      await serviceSeal("auth", "runners-end", { for: ACCOUNTS.stranger }),
      "POST",
      "/runners/ended",
      { runnerId: id, tokenId: "t-full", endsAt: Date.now() },
    );
    expect(stranger.status).toBe(204);
    expect((await runner("org", id))?.revokedAt).toBeNull();
    // Its end come, it's removed as DELETE /runners/:id removes it: its queue's revoke queued with it.
    await tell(Date.now());
    expect((await runner("org", id))?.revokedBy).toBe("token");
    expect(await closes("org", id)).toBe(1);
  });

  it("isn't made when the token is revoked before it collects", async () => {
    await world();
    await revoke();
    await expect(
      joinComputer("org", "person", "office", "full"),
    ).rejects.toThrow(/collect/);
    expect(await live("org")).toEqual([]);
  });

  it("isn't made when the token's end arrives while it collects", async () => {
    await world();
    const { join, secret, runnerId } = await saidYes("org");
    // The person's queue tells the organization before the computer's row is written: its join is refused.
    const told = await atObject(
      "org",
      await serviceSeal("auth", "runners-end", { for: ACCOUNTS.person }),
      "POST",
      "/runners/ended",
      { runnerId, tokenId: "t-full", endsAt: Date.now() },
    );
    expect(told.status).toBe(204);
    const collected = await atObject(
      "org",
      await serviceSeal("api", "join", { for: ACCOUNTS.org }),
      "POST",
      "/joins/" + join + "/collect",
      { secret },
    );
    expect(collected.status).toBe(200);
    expect(field(collected.body, "state")).toBe("refused");
    expect(await live("org")).toEqual([]);
  });

  it("is held only by a person's own full-access token that's live", async () => {
    await world();
    await storeToken("person", "p", {
      full: false,
      revoked: false,
      tokenId: "t-fine",
      // It ends, as one that holds a computer must: being limited is all that's wrong with it.
      expiresAt: Date.now() + HOUR,
    });
    const hold = async (tokenId: string) =>
      await atObject(
        "person",
        await serviceSeal("auth", "token-runner", { for: ACCOUNTS.org }),
        "POST",
        "/tokens/" + tokenId + "/runners",
        { ownerId: ACCOUNTS.org, runnerId: "r-x", name: "office" },
      );
    expect((await hold("t-fine")).status).toBe(404);
    expect((await hold("t-none")).status).toBe(404);
    const held = await hold("t-full");
    expect(held.status).toBe(200);
    // Only for the owner the seal acts for.
    const elsewhere = await atObject(
      "person",
      await serviceSeal("auth", "token-runner", { for: ACCOUNTS.stranger }),
      "POST",
      "/tokens/t-full/runners",
      { ownerId: ACCOUNTS.org, runnerId: "r-y", name: "office" },
    );
    expect(elsewhere.status).toBe(403);
  });
});

describe("a computer added to an organization", () => {
  it("ends when whoever added it leaves, signed in or with a token, and not one added after", async () => {
    await world();
    const signedIn = await joinComputer("org", "person", "office");
    const byToken = await joinComputer("org", "person", "rack", "full");
    const at = Date.now();
    const heard = await atObject(
      "org",
      await serviceSeal("auth", "member-left", { for: ACCOUNTS.person }),
      "POST",
      "/agents/member-left",
      { memberId: ACCOUNTS.person, at },
    );
    expect(heard.status, JSON.stringify(heard.body)).toBe(204);
    await settle("org");
    for (const { id, token } of [signedIn, byToken]) {
      const ended: Runner.Val | undefined = await runner("org", id);
      expect(ended?.revokedBy).toBe("adder");
      expect((await entries("org", id))[1]).toMatchObject({
        before: { removedAs: "adder" },
        from: { why: "adder-gone" },
      });
      expect(await verifies("org", token)).toBe(401);
    }
  });
});

describe("a deleted organization's computers", () => {
  it("are removed as it's deleted, whoever added them, and a restore adds none back (githost#862)", async () => {
    await world();
    await setMembers("org", ["person"], []);
    const signedIn = await joinComputer("org", "person", "office");
    const byToken = await joinComputer("org", "person", "rack", "full");
    const elsewhere = await joinComputer("person", "person", "laptop");
    const deletion = async (method: string): Promise<number> =>
      (
        await atObject(
          "org",
          await principalSeal("person", "session"),
          method,
          "/deletion",
        )
      ).status;
    expect(await deletion("PUT")).toBe(200);
    // As its queue does, and what that reads and writes.
    const spent = await runInDurableObject(stubOf("org"), (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      return spentBy(context, (c) => {
        RunnerOps.endWithOrgStep(c, Date.now());
      });
    });
    expectWithin("runner/org-gone", spent);
    await settle("org");
    for (const { id, token } of [signedIn, byToken]) {
      const ended: Runner.Val | undefined = await runner("org", id);
      expect(ended?.revokedBy).toBe("org");
      expect((await entries("org", id))[1]).toMatchObject({
        before: { removedAs: "org" },
        from: { why: "org-deleted" },
      });
      expect(await verifies("org", token)).toBe(401);
    }
    // A person's own is theirs, and stays.
    expect((await runner("person", elsewhere.id))?.revokedAt).toBeNull();
    expect(await deletion("DELETE")).toBe(200);
    await settle("org");
    expect(await verifies("org", signedIn.token)).toBe(401);
    // One added after the restore stays.
    const again = await joinComputer("org", "person", "office");
    await settle("org");
    expect(await verifies("org", again.token)).toBe(200);
  });
});

describe("who could use a computer before the log had it", () => {
  it("goes to the log as it was changed, by whom and when, and its own table goes", async () => {
    await world();
    const { id } = await joinComputer("person", "person", "laptop", "full");
    const log = await runInDurableObject(stubOf("person"), (_i, state) => {
      const { sql } = state.storage;
      // As the table was, before the migration this runs again.
      sql.exec(
        "CREATE TABLE RunnerAllowedChange (seq INTEGER PRIMARY KEY AUTOINCREMENT, accountId INTEGER NOT NULL, " +
          "runnerId TEXT NOT NULL, allowedId INTEGER NOT NULL, change TEXT NOT NULL, changedBy INTEGER NOT NULL, " +
          "through TEXT NOT NULL, at INTEGER NOT NULL) STRICT",
      );
      for (const [change, through, at] of [
        ["added", "session", 1_000],
        ["removed", "t-full", 2_000],
      ] as const)
        sql.exec(
          "INSERT INTO RunnerAllowedChange (accountId, runnerId, allowedId, change, changedBy, through, at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
          ACCOUNTS.person,
          id,
          ACCOUNTS.agent,
          change,
          ACCOUNTS.person,
          through,
          at,
        );
      const move = RunnerSql.migrations.find(
        (m) => m.name === "who-may-use-one",
      );
      if (move === undefined || !("run" in move)) throw new Error("no move");
      move.run(state.storage);
      expect(
        sql
          .exec(
            "SELECT 1 FROM sqlite_master WHERE name = 'RunnerAllowedChange'",
          )
          .toArray(),
      ).toEqual([]);
      return sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'computer-use' ORDER BY seq",
        )
        .toArray()
        .map((row): unknown => JSON.parse(row.entry));
    });
    expect(log).toHaveLength(2);
    const who = { kind: "account", id: ACCOUNTS.agent };
    expect(log).toMatchObject([
      {
        at: 1_000,
        by: { id: ACCOUNTS.person },
        through: { kind: "signed-in" },
        who,
        before: null,
        after: { name: "laptop" },
      },
      {
        at: 2_000,
        by: { id: ACCOUNTS.person },
        through: { kind: "token", id: "t-full" },
        who,
        before: { name: "laptop" },
        after: null,
      },
    ]);
  });
});

describe("the computers added before adding one was recorded", () => {
  it("start the log with each live one, as its adding says, and none that was removed", async () => {
    await world();
    const kept = await joinComputer("person", "person", "laptop", "full");
    const gone = await joinComputer("person", "person", "desk", "full");
    const removed = await atObject(
      "person",
      await principalSeal("person", "session"),
      "DELETE",
      "/runners/" + gone.id,
    );
    expect(removed.status, JSON.stringify(removed.body)).toBeLessThan(300);
    await runInDurableObject(stubOf("person"), (_i, state) => {
      const start = RunnerSql.migrations.find(
        (m) => m.name === "already-there",
      );
      if (start === undefined || !("run" in start)) throw new Error("no start");
      start.run(state.storage);
    });
    const added = {
      kind: "local",
      createdBy: ACCOUNTS.person,
      madeWith: "t-full",
    };
    expect(await entries("person", kept.id)).toMatchObject([
      { by: { id: ACCOUNTS.person }, before: null, after: added },
      {
        by: null,
        from: { act: null, why: "already-there" },
        before: null,
        after: added,
      },
    ]);
    expect(
      (await entries("person", gone.id)).filter(
        (e) => field(field(e, "from"), "why") === "already-there",
      ),
    ).toEqual([]);
  });
});
