// Writing to an agent that has never run starts it (githost#813): auth's half. The consumer asks the agent's
// Account (POST /session/first), which starts it as the writer, once, if nothing shows it was ever at work.
import type * as Inbound from "@githost/lib/inbound";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as OwedOps from "../../src/session/owed-ops.ts";
import * as Session from "../../src/session/session.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as CredentialSql from "../../src/credential/credential-sql.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as PlaceSql from "../../src/place/place-sql.ts";
import * as ModStartQueue from "../../src/session/mod-start-queue.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import * as BudgetSpendOps from "../../src/budget/budget-spend-ops.ts";
import * as Money from "./money.ts";
import {
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  storeRunner,
  storeToken,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;
async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  for (const name of [
    "rr1",
    "i" + String(ACCOUNTS.person),
    "i" + String(ACCOUNTS.stranger),
  ])
    await runInDurableObject(
      name === "rr1"
        ? env.RunnerQueueDomain.getByName(name)
        : env.InboxDomain.getByName(name),
      async (_instance, state) => {
        await state.storage.deleteAll();
      },
    );
}

/** The agent's budget: $20, all of it spent when `spent`. */
async function budget(spent: boolean): Promise<void> {
  await Money.inAccount(AGENT, (context) => {
    Money.given(context, 20_000_000);
    if (spent) Money.spent(context, 20_000_000);
  });
}

/** What mona wrote just now, or `over`. */
const wrote = (
  over: Partial<Inbound.MessageStartMessage> = {},
): Inbound.MessageStartMessage => ({
  kind: "message-start",
  key: "m0a1b",
  agentId: AGENT,
  message: "0a1b",
  by: { id: ACCOUNTS.person, kind: "user", login: "mona" },
  byOwner: null,
  at: Date.now(),
  ...over,
});

/** The jobs r1's queue was sent, once the agent's own queue has queued what it had. */
async function jobs(): Promise<unknown[]> {
  await runDurableObjectAlarm(env.AccountDomain.getByName("a" + String(AGENT)));
  return (await sentTo(env.RunnerQueueDomain, "rr1"))
    .filter((s) => s.method === "POST" && s.path === "/jobs")
    .map((s) => s.body);
}

/** What the agent's queue holds to tell people (owed-ops.ts), told. */
async function owedSent(): Promise<void> {
  await Money.inAccount(AGENT, async (context) => {
    const held = context.sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'session/owed' RETURNING payload",
      )
      .toArray();
    for (const { payload } of held) {
      const { to } = JSON.parse(payload) as { readonly to: number };
      await OwedOps.tell(context, to, 0);
    }
  });
}

/** What `id` has been told: each delivery's body, whose subject has the title and link. */
async function told(id: number): Promise<unknown[]> {
  await owedSent();
  return (await sentTo(env.InboxDomain, "i" + String(id)))
    .filter((s) => s.path === "/deliver")
    .map((s) => s.body);
}

/** `method` `path` at the agent's Account, as the caller of `seal`. */
async function call(
  seal: string,
  method: string,
  path: string,
  body?: object,
): Promise<Response> {
  return await env.AccountDomain.getByName(
    Account.objectName({ accountId: AGENT }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Its sessions, as mona's page reads them. */
async function sessions(): Promise<{
  readonly begun: boolean;
  readonly sessions: readonly unknown[];
}> {
  const response = await call(
    await principalSeal("person", "session"),
    "GET",
    "/session/list",
  );
  expect(response.status).toBe(200);
  return await response.json();
}

/** What the agent's Account reads and writes from now on, as Cloudflare bills it: every cursor's rows. */
async function countRows(): Promise<() => { read: number; written: number }> {
  type Cursor = ReturnType<Account.Context["sql"]["exec"]>;
  const cursors: Cursor[] = [];
  await Money.inAccount(AGENT, ({ sql }) => {
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]): Cursor => {
        const cursor = exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      },
    });
  });
  return () => ({
    read: cursors.reduce((n, c) => n + c.rowsRead, 0),
    written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
  });
}

/** A start by hand, but for what it asks, as the pages, REST and start_agent send it: resuming what there is. */
const BY_HAND = {
  runner: null,
  goal: null,
  message: null,
  fresh: false,
  resume: true,
};

describe("a first message's start", () => {
  it("starts an agent that has never been at work as whoever wrote, woken by their message, whose words stay in its Inbox; once", async () => {
    await world();
    await budget(false);
    expect(await sessions()).toMatchObject({ begun: false, sessions: [] });
    await ModStartQueue.messageStartOne(env, wrote());
    const [job] = await jobs();
    expect(job).toMatchObject({
      spec: { kind: "start", by: "mona" },
      agentId: AGENT,
      asked: { by: ACCOUNTS.person },
    });
    expect(JSON.stringify(job)).not.toContain('"message"');
    expect(await sessions()).toMatchObject({
      begun: true,
      sessions: [
        {
          startedBy: ACCOUNTS.person,
          cause: null,
          wokenBy: ACCOUNTS.person,
          wokenFrom: { by: ACCOUNTS.person, what: "message", id: "0a1b" },
        },
      ],
    });
    // The same again, and a second message while it starts: nothing more, and nobody is told anything.
    await ModStartQueue.messageStartOne(env, wrote());
    await ModStartQueue.messageStartOne(
      env,
      wrote({ key: "m0a1c", message: "0a1c" }),
    );
    expect(await jobs()).toHaveLength(1);
    expect(await told(ACCOUNTS.person)).toEqual([]);
  });

  it("gives its place to a start by hand before it has come up", async () => {
    await world();
    await budget(false);
    await ModStartQueue.messageStartOne(env, wrote());
    const start = async (body: object): Promise<[number, unknown]> => {
      const answer = await call(
        await principalSeal("person", "session"),
        "POST",
        "/session",
        { ...BY_HAND, ...body },
      );
      return [answer.status, await answer.json()];
    };
    const asks = {
      goal: { text: "Every kettle has a photo" },
      message: "Look at issue 1.",
    };
    const [status, started] = await start(asks);
    expect([status, started]).toMatchObject([
      202,
      { state: "starting", message: "Look at issue 1.", goal: asks.goal },
    ]);
    // One live session, on what was asked; the message waits in the agent's Inbox, as it did.
    const { sessions: all } = await sessions();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ goal: asks.goal, state: "starting" });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "fresh", message: "Look at issue 1." },
    });
    // The same start again is that one; another is busy, as over any start by hand.
    expect(await start(asks)).toMatchObject([
      200,
      { id: Reflect.get(Object(started), "id") as unknown },
    ]);
    expect(await start({ message: "Something else." })).toMatchObject([
      409,
      { type: "busy" },
    ]);
  });

  it("is said to be at work by its message, never offered up, once it has come up", async () => {
    await world();
    await budget(false);
    await ModStartQueue.messageStartOne(env, wrote());
    await Money.inAccount(AGENT, ({ sql }) => {
      sql.exec(
        "UPDATE Session SET state = 'running' WHERE accountId = ?",
        AGENT,
      );
    });
    const answer = await call(
      await principalSeal("person", "session"),
      "POST",
      "/session",
      { ...BY_HAND, message: "Look at issue 1." },
    );
    expect(answer.status).toBe(409);
    const said = await answer.text();
    expect(said).toContain("was started already, by a message to it");
    expect(said).not.toContain("stop");
    expect((await sessions()).sessions).toHaveLength(1);
    // Asked to renew it, that's what somebody means: it's renewed as any other.
    const renewed = await call(
      await principalSeal("person", "session"),
      "POST",
      "/session",
      { ...BY_HAND, fresh: true, resume: false },
    );
    expect(renewed.status).toBe(202);
    expect((await jobs()).at(-1)).toMatchObject({ spec: { kind: "fresh" } });
  });

  it("is replaced by a start that names the same place, and by none that names another", async () => {
    await world();
    await budget(false);
    const start = async (runner: string): Promise<Response> =>
      await call(await principalSeal("person", "session"), "POST", "/session", {
        ...BY_HAND,
        message: "Look at issue 1.",
        runner,
      });
    await ModStartQueue.messageStartOne(env, wrote());
    await runInDurableObject(
      env.AccountDomain.getByName(
        Account.objectName({ accountId: ACCOUNTS.person }),
      ),
      (_instance, state) => {
        RunnerSql.insert(state.storage.sql, {
          accountId: ACCOUNTS.person,
          id: "r2",
          name: "desk",
          kind: "local",
          capacity: 4,
          hash: "0".repeat(64),
          agentId: null,
          createdBy: ACCOUNTS.person,
          createdAt: Date.now(),
          revokedAt: null,
          revokedBy: null,
        });
      },
    );
    const elsewhere = await start("desk");
    expect([elsewhere.status, await elsewhere.text()]).toEqual([
      409,
      expect.stringContaining(
        "cancel that start, then start it there",
      ) as unknown,
    ]);
    expect((await start("laptop")).status).toBe(202);
    expect((await sessions()).sessions).toHaveLength(2);
  });

  it("isn't replaced by one that stays there, once a person has chosen another place for the agent", async () => {
    await world();
    await budget(false);
    await ModStartQueue.messageStartOne(env, wrote());
    // githost can run it: its person keeps a Claude secret.
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(ACCOUNTS.person)),
      async (_instance, state) => {
        await state.storage.put("kept", { kept: true });
      },
    );
    // The Start form keeps the choice, and then starts the agent naming none.
    await runInDurableObject(
      env.AccountDomain.getByName(
        Account.objectName({ accountId: ACCOUNTS.person }),
      ),
      (_instance, state) => {
        PlaceSql.set(
          state.storage.sql,
          AGENT,
          { place: "githost", runner: null },
          { id: ACCOUNTS.person, at: Date.now() },
        );
      },
    );
    const answer = await call(
      await principalSeal("person", "session"),
      "POST",
      "/session",
      { ...BY_HAND, message: "Look at issue 1." },
    );
    expect([answer.status, await answer.text()]).toEqual([
      409,
      expect.stringContaining(
        "cancel that start, then start it there",
      ) as unknown,
    ]);
    expect((await sessions()).sessions).toHaveLength(1);
  });

  it("isn't replaced once it has come up, or another start has taken its place, while this one asks where to run", async () => {
    const meanwhile = async (
      does: () => Promise<unknown>,
    ): Promise<[number, string]> => {
      await world();
      await budget(false);
      await ModStartQueue.messageStartOne(env, wrote());
      const { standing } = BudgetSpendOps;
      const spy = vi
        .spyOn(BudgetSpendOps, "standing")
        .mockImplementationOnce(async (context, rid) => {
          const stands = await standing(context, rid);
          await does();
          return stands;
        });
      try {
        const answer = await call(
          await principalSeal("person", "session"),
          "POST",
          "/session",
          { ...BY_HAND, message: "Look at issue 1." },
        );
        return [answer.status, await answer.text()];
      } finally {
        spy.mockRestore();
      }
    };
    const up = await meanwhile(() =>
      Money.inAccount(AGENT, ({ sql }) => {
        sql.exec(
          "UPDATE Session SET state = 'running' WHERE accountId = ?",
          AGENT,
        );
      }),
    );
    expect(up).toEqual([
      409,
      expect.stringContaining("by a message to it") as unknown,
    ]);
    expect((await sessions()).sessions).toHaveLength(1);

    const taken = await meanwhile(async () => {
      const first = await call(
        await principalSeal("person", "session"),
        "POST",
        "/session",
        { ...BY_HAND, message: "Something else." },
      );
      expect(first.status).toBe(202);
    });
    expect(taken).toEqual([
      409,
      expect.stringContaining("has a live session") as unknown,
    ]);
    expect((await sessions()).sessions).toHaveLength(2);
  });

  it("costs the agent's Account no more rows than its route declares", async () => {
    await world();
    await budget(false);
    const rows = await countRows();
    await ModStartQueue.messageStartOne(env, wrote());
    const { read, written } = rows();
    const declared = ACCOUNT_ROUTES.find(
      (r) => r.path === "/session/first",
    )?.rows;
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThanOrEqual(declared?.read ?? 0);
    expect(written).toBeLessThanOrEqual(declared?.written ?? 0);
  });

  it("starts nothing beside an agent whose own token was ever used, though the token's row is gone", async () => {
    await world();
    await budget(false);
    const token = await storeToken("agent", "p", {
      full: true,
      revoked: false,
      tokenId: "t-own",
    });
    // Made and never used, as each new agent's first is: that's no sign.
    expect((await sessions()).begun).toBe(false);
    const used = await env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    ).fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
    });
    expect(used.status).toBe(200);
    expect(
      await Money.inAccount(AGENT, ({ sql }) =>
        sql.exec("SELECT accountId FROM CredentialUsed").toArray(),
      ),
    ).toEqual([{ accountId: AGENT }]);
    // Its own use says so by itself, as where a rollback's code kept no mark.
    await Money.inAccount(AGENT, ({ sql }) => {
      sql.exec("DELETE FROM CredentialUsed");
    });
    expect((await sessions()).begun).toBe(true);
    await Money.inAccount(AGENT, ({ sql }) => {
      CredentialSql.markUsed(sql, AGENT, 1);
    });
    // Its row goes once it has been over for long enough (pruneEnded).
    await Money.inAccount(AGENT, ({ sql }) => {
      sql.exec("DELETE FROM Token WHERE accountId = ?", AGENT);
    });
    await ModStartQueue.messageStartOne(env, wrote());
    expect(await jobs()).toEqual([]);
    expect(await sessions()).toMatchObject({ begun: true, sessions: [] });
    expect(await told(ACCOUNTS.person)).toEqual([]);
  });

  it("starts nothing beside one that ran in a window on somebody's machine, though it ended", async () => {
    await world();
    await budget(false);
    const seal = await principalSeal("agent", "session");
    const begun = await call(seal, "POST", "/session/machine", {
      nativeId: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
      machine: { id: "0b5e2a4c-6f1d", name: "Studio" },
    });
    expect(begun.status).toBe(200);
    const { session } = await begun.json<{ session: string }>();
    expect(
      (
        await call(seal, "POST", "/session/machine/end", {
          session,
          how: "ended",
        })
      ).status,
    ).toBe(204);
    await ModStartQueue.messageStartOne(env, wrote());
    expect(await jobs()).toEqual([]);
    expect((await sessions()).sessions).toHaveLength(1);
  });

  it("tries again on what's written after a start that never came up, not on what was written before it ended", async () => {
    await world();
    await budget(false);
    await ModStartQueue.messageStartOne(env, wrote());
    const ended = Date.now() + 1000;
    await Money.inAccount(AGENT, ({ sql }) => {
      sql.exec(
        "UPDATE Session SET state = 'ended', endedAt = ?, endedWhy = 'x' WHERE accountId = ?",
        ended,
        AGENT,
      );
    });
    await ModStartQueue.messageStartOne(
      env,
      wrote({ key: "m2", message: "2", at: ended - 1 }),
    );
    expect((await sessions()).sessions).toHaveLength(1);
    await ModStartQueue.messageStartOne(
      env,
      wrote({ key: "m3", message: "3", at: ended + 1 }),
    );
    expect((await sessions()).sessions).toHaveLength(2);
  });

  it("starts nothing for someone who couldn't press Start, an administrator too, and tells them nothing", async () => {
    await world();
    await budget(false);
    for (const [key, id, login] of [
      ["m2", ACCOUNTS.stranger, "octo"],
      ["m3", ACCOUNTS.admin, "admin"],
    ] as const)
      await ModStartQueue.messageStartOne(
        env,
        wrote({ key, by: { id, kind: "user", login } }),
      );
    expect(await jobs()).toEqual([]);
    expect((await sessions()).sessions).toEqual([]);
    expect(await told(ACCOUNTS.stranger)).toEqual([]);
    expect(await told(ACCOUNTS.admin)).toEqual([]);
  });

  it("never lifts a stop, and says so to whoever wrote", async () => {
    await world();
    await budget(false);
    expect(
      (await call(await principalSeal("person", "session"), "PUT", "/stop"))
        .status,
    ).toBe(200);
    await ModStartQueue.messageStartOne(env, wrote());
    expect(await jobs()).toEqual([]);
    expect(await told(ACCOUNTS.person)).toMatchObject([
      {
        subject: {
          title:
            "mona/scout wasn't started by your message: it was stopped by mona; start it again first",
          url: "/agents/mona/scout",
        },
      },
    ]);
  });

  it("has one line for whoever wrote, unread for each message, that's over once it's started (githost#821)", async () => {
    await world();
    await budget(false);
    const seal = await principalSeal("person", "session");
    expect((await call(seal, "PUT", "/stop")).status).toBe(200);
    await ModStartQueue.messageStartOne(env, wrote());
    const id = "agent:" + String(AGENT);
    expect(await told(ACCOUNTS.person)).toMatchObject([
      { subject: { id }, settled: false },
    ]);
    // The same reason again, of another message.
    await ModStartQueue.messageStartOne(
      env,
      wrote({ key: "m2", message: "2" }),
    );
    const twice = await told(ACCOUNTS.person);
    expect(twice).toMatchObject([
      { subject: { id } },
      { subject: { id }, settled: false },
    ]);
    expect(new Set(twice.map((d) => (d as { event: string }).event)).size).toBe(
      2,
    );
    expect((await call(seal, "DELETE", "/stop")).status).toBeLessThan(300);
    await ModStartQueue.messageStartOne(
      env,
      wrote({ key: "m3", message: "3" }),
    );
    expect((await sessions()).sessions).toHaveLength(1);
    const after = (await told(ACCOUNTS.person)).slice(2);
    expect(after).toMatchObject([
      { subject: { title: "mona/scout was started", id }, settled: true },
    ]);
    expect(await told(ACCOUNTS.person)).toHaveLength(3);
  });

  it("leaves the word that a stop was never confirmed, and tells whoever wrote once beside it (githost#821)", async () => {
    await world();
    await budget(true);
    const at = Date.now();
    await Money.inAccount(AGENT, (context) => {
      OwedOps.owe(
        context,
        {
          to: ACCOUNTS.person,
          as: "above",
          kind: "unconfirmed",
          session: "s0",
          title: "mona/scout may still be running",
          url: "/agents/mona/scout",
        },
        at,
      );
    });
    expect(await told(ACCOUNTS.person)).toHaveLength(1);
    await ModStartQueue.messageStartOne(env, wrote());
    const said = await told(ACCOUNTS.person);
    expect(said).toHaveLength(2);
    // A line of its own, which nothing settles.
    expect(said[1]).not.toHaveProperty("subject.id");
    expect(
      await Money.inAccount(AGENT, ({ sql }) =>
        Session.owedOf(SessionSql.selectState(sql, AGENT)?.owed ?? null),
      ),
    ).toMatchObject([{ kind: "unconfirmed", sent: true }]);
  });

  it("says why to whoever wrote when it has nothing left of its budget", async () => {
    await world();
    await budget(true);
    await ModStartQueue.messageStartOne(env, wrote());
    expect(await jobs()).toEqual([]);
    expect(await told(ACCOUNTS.person)).toMatchObject([
      {
        subject: {
          title:
            "mona/scout wasn't started by your message: mona/scout has nothing left of its $20.00 budget: fund it first",
        },
      },
    ]);
  });

  it("starts it for an agent above it only while that one may start agents and isn't stopped", async () => {
    await world();
    await budget(false);
    const LEAD = 1_099_511_720_022;
    const at = env.AccountDomain.getByName(
      Account.objectName({ accountId: LEAD }),
    );
    const send = async (
      method: string,
      path: string,
      seal: string,
      body?: object,
    ): Promise<number> =>
      (
        await at.fetch("https://auth" + path, {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      ).status;
    expect(
      await send(
        "POST",
        "/",
        await serviceSeal("auth", "create", { for: LEAD }),
        {
          accountId: LEAD,
          login: "mona/lead",
          type: "Bot",
          name: "lead",
          ownerId: ACCOUNTS.person,
          mayStart: false,
          given: null,
          models: null,
          effort: null,
          creatorId: ACCOUNTS.person,
          chain: [ACCOUNTS.person],
        },
      ),
    ).toBe(201);
    await Money.inAccount(AGENT, (context) => {
      context.sql.exec(
        "UPDATE AgentTree SET chain = ? WHERE accountId = ?",
        JSON.stringify([LEAD, ACCOUNTS.person]),
        AGENT,
      );
    });
    await Money.inAccount(ACCOUNTS.person, (context) => {
      context.sql.exec(
        "INSERT INTO RunnerAllowed (accountId, runnerId, allowedId, addedBy, addedAt) VALUES (?, 'r1', ?, ?, 0)",
        ACCOUNTS.person,
        LEAD,
        ACCOUNTS.person,
      );
    });
    const byLead = (key: string): Inbound.MessageStartMessage =>
      wrote({
        key,
        by: { id: LEAD, kind: "agent", login: "mona/lead" },
        byOwner: ACCOUNTS.person,
      });
    const seal = await principalSeal("person", "session");
    // Its switch is off.
    await ModStartQueue.messageStartOne(env, byLead("m20"));
    expect((await sessions()).sessions).toEqual([]);
    // On, but it was stopped after it wrote.
    expect(await send("PUT", "/starts", seal, { mayStart: true })).toBe(200);
    expect(await send("PUT", "/stop", seal)).toBe(200);
    await ModStartQueue.messageStartOne(env, byLead("m21"));
    expect((await sessions()).sessions).toEqual([]);
    expect(JSON.stringify(await told(LEAD))).toContain(
      "mona/lead is stopped, so it can't start agents",
    );
    expect(await send("DELETE", "/stop", seal)).toBeLessThan(300);
    await ModStartQueue.messageStartOne(env, byLead("m22"));
    expect(await sessions()).toMatchObject({
      sessions: [{ startedBy: LEAD }],
    });
  });
});
