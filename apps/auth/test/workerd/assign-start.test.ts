// Assigning an issue to an agent starts it (program#393 journey 4): auth's half. The consumer asks
// the agent's Account (POST /session/assign), which starts it as the assigner with the issue as its
// goal, leaves a running one as it is, or tells the assigner why not, once per key.
import type * as Inbound from "@githost/lib/inbound";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as OwedOps from "../../src/session/owed-ops.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import * as ModStartQueue from "../../src/session/mod-start-queue.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import * as Money from "./money.ts";
import {
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  storeRunner,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const REPO = 978;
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

const message = (
  over: Partial<Inbound.AssignStartMessage> = {},
): Inbound.AssignStartMessage => ({
  kind: "assign-start",
  key: "a" + String(REPO) + ".12",
  agentId: AGENT,
  repo: { repoId: REPO, tenantId: ACCOUNTS.person, name: "mona/site" },
  issue: 7,
  pull: false,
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

/** The issue's repository told that the agent picked it up. */
async function reacted(): Promise<unknown[]> {
  return (await sentTo(env.RepoDomain, "r" + String(REPO)))
    .filter((s) => s.method === "POST" && s.path.endsWith("/picked-up"))
    .map((s) => ({ path: s.path, body: s.body }));
}

async function newest(): Promise<unknown> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: AGENT }),
  ).fetch("https://auth/session", {
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
    },
  });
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

describe("an assignment's start", () => {
  it("starts the agent as the assigner, with the issue as its goal and the assignment as its cause; once per key", async () => {
    await world();
    await budget(false);
    await ModStartQueue.assignStartOne(env, message());
    const [job] = await jobs();
    expect(job).toMatchObject({
      spec: {
        kind: "start",
        by: "mona",
        goal: { repo: "mona/site", number: 7 },
        message:
          "mona assigned you mona/site#7, and githost started you with it as your goal. When you first push work for it, open a draft pull request that says `Fixes mona/site#7`, so it links back to the issue.",
      },
      agentId: AGENT,
      // The person's own act: it brings up a codespace they stopped (program#474).
      asked: { by: ACCOUNTS.person },
    });
    expect(await newest()).toMatchObject({
      startedBy: ACCOUNTS.person,
      cause: {
        kind: "assignment",
        repo: { repoId: REPO, name: "mona/site" },
        issue: 7,
        by: { accountId: ACCOUNTS.person, login: "mona" },
      },
    });
    // 👀 on the issue, as the agent: it picked the work up.
    expect(await reacted()).toEqual([
      { path: "/issues/7/picked-up", body: { ownerId: ACCOUNTS.person } },
    ]);
    // The same message again (a retry): nothing more started, and no one told anything.
    await ModStartQueue.assignStartOne(env, message());
    expect(await jobs()).toHaveLength(1);
    expect(await reacted()).toHaveLength(1);
    expect(await told(ACCOUNTS.person)).toEqual([]);
  });

  it("costs the agent's Account no more rows than its route declares", async () => {
    await world();
    await budget(false);
    const rows = await countRows();
    await ModStartQueue.assignStartOne(env, message());
    const { read, written } = rows();
    const declared = ACCOUNT_ROUTES.find(
      (r) => r.path === "/session/assign",
    )?.rows;
    expect(read).toBeLessThanOrEqual(declared?.read ?? 0);
    expect(written).toBeLessThanOrEqual(declared?.written ?? 0);
  });

  it("leaves an agent that's already running as it is: it hears the assignment, and its goal stays", async () => {
    await world();
    await budget(false);
    await ModStartQueue.assignStartOne(env, message());
    await ModStartQueue.assignStartOne(
      env,
      message({ key: "a978.13", issue: 9, pull: true }),
    );
    expect(await jobs()).toHaveLength(1);
    expect(await newest()).toMatchObject({
      goal: { repo: "mona/site", number: 7 },
    });
    expect(await told(ACCOUNTS.person)).toEqual([]);
  });

  it("leaves a session asleep in a window on its machine: nothing starts beside it, and the window hears it (githost#725)", async () => {
    await world();
    await budget(false);
    // The agent's own call from a window, as its plugin makes it.
    const machine = async (path: string, body: unknown): Promise<Response> =>
      await env.AccountDomain.getByName(
        Account.objectName({ accountId: AGENT }),
      ).fetch("https://auth" + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await principalSeal("agent", "session")),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const begun = await machine("/session/machine", {
      nativeId: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
      machine: { id: "0b5e2a4c-6f1d", name: "Studio" },
    });
    expect(begun.status).toBe(200);
    const { session } = await begun.json<{ session: string }>();
    // Between turns, or its plugin's connection dropped: asleep there, its window may still be at work.
    expect(
      (await machine("/session/machine/end", { session, how: "away" })).status,
    ).toBe(204);
    await ModStartQueue.assignStartOne(env, message());
    const inWindow: unknown = expect.stringMatching(
      / is in a window on its machine, and hears the assignment there$/,
    );
    expect(
      await Money.inAccount(AGENT, ({ sql }) =>
        SessionSql.selectModStart(sql, AGENT, message().key),
      ),
    ).toMatchObject({ session: null, why: inWindow });
    expect(await jobs()).toEqual([]);
    expect(await newest()).toMatchObject({ id: session, state: "asleep" });
    expect(await told(ACCOUNTS.person)).toEqual([]);
  });

  it("tells an assigner who couldn't start it by hand why, linking the issue, and starts nothing", async () => {
    await world();
    await budget(false);
    const before = (await reacted()).length;
    await ModStartQueue.assignStartOne(
      env,
      message({ by: { id: ACCOUNTS.stranger, kind: "user", login: "octo" } }),
    );
    // A site administrator borrows no administration here either.
    await ModStartQueue.assignStartOne(
      env,
      message({
        key: "a978.13",
        pull: true,
        by: { id: ACCOUNTS.admin, kind: "user", login: "admin" },
      }),
    );
    expect(await jobs()).toEqual([]);
    expect(await reacted()).toHaveLength(before);
    expect(await told(ACCOUNTS.stranger)).toMatchObject([
      {
        subject: {
          title:
            "mona/scout wasn't started on mona/site#7: octo can't start mona/scout: only its owner, an owner of its organization, or someone in its chain can",
          url: "/mona/site/issues/7",
        },
      },
    ]);
    expect(await told(ACCOUNTS.admin)).toMatchObject([
      {
        subject: {
          title:
            "mona/scout wasn't started on mona/site#7: admin can't start mona/scout: only its owner, an owner of its organization, or someone in its chain can",
          url: "/mona/site/pull/7",
        },
      },
    ]);
  });

  it("never lifts a stop, even for the one who set it: the agent stays stopped, and they're told why", async () => {
    await world();
    await budget(false);
    const stopped = await env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    ).fetch("https://auth/stop", {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    expect(stopped.status).toBe(200);
    await ModStartQueue.assignStartOne(env, message());
    expect(await jobs()).toEqual([]);
    const said = await told(ACCOUNTS.person);
    expect(said).toHaveLength(1);
    // One notice, linking the issue, in the words a stop is said in.
    expect(JSON.stringify(said)).toMatch(
      /"title":"mona\/scout wasn't started on mona\/site#7: mona\/scout was stopped by mona; start it again first","url":"\/mona\/site\/issues\/7"/,
    );
  });

  it("starts it for an agent above it that may start agents, within what that one may start them on", async () => {
    await world();
    await budget(false);
    const LEAD = 1_099_511_720_021;
    const at = env.AccountDomain.getByName(
      Account.objectName({ accountId: LEAD }),
    );
    const send = async (
      method: string,
      path: string,
      seal: string,
      body: object,
    ): Promise<number> =>
      (
        await at.fetch("https://auth" + path, {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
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
    const byLead = (key: string): Inbound.AssignStartMessage =>
      message({
        key,
        by: { id: LEAD, kind: "agent", login: "mona/lead" },
        byOwner: ACCOUNTS.person,
      });
    await Money.inAccount(AGENT, (context) => {
      context.sql.exec(
        "UPDATE AgentTree SET chain = ? WHERE accountId = ?",
        JSON.stringify([LEAD, ACCOUNTS.person]),
        AGENT,
      );
    });
    // The agent runs on mona's computer, whose list says which agents may start something there.
    await Money.inAccount(ACCOUNTS.person, (context) => {
      context.sql.exec(
        "INSERT INTO RunnerAllowed (accountId, runnerId, allowedId, addedBy, addedAt) VALUES (?, 'r1', ?, ?, 0)",
        ACCOUNTS.person,
        LEAD,
        ACCOUNTS.person,
      );
    });
    // Its switch is off, so it can't start agents by hand, and assigning doesn't either.
    await ModStartQueue.assignStartOne(env, byLead("a978.20"));
    expect(await jobs()).toEqual([]);
    // Turned on, it may, and what it may start them on goes with the start.
    expect(
      await send("PUT", "/starts", await principalSeal("person", "session"), {
        mayStart: true,
        models: ["claude-sonnet-5-5"],
      }),
    ).toBe(200);
    await ModStartQueue.assignStartOne(env, byLead("a978.21"));
    const kept = await Money.inAccount(AGENT, (context) =>
      context.sql
        .exec("SELECT byId, byOwner, limitModels FROM SessionPrepare")
        .toArray(),
    );
    expect(kept).toEqual([
      {
        byId: LEAD,
        byOwner: ACCOUNTS.person,
        limitModels: JSON.stringify(["claude-sonnet-5-5"]),
      },
    ]);
    expect(await newest()).toMatchObject({ startedBy: LEAD });
  });

  it("tells the assigner once that the agent is retired or revoked, though nothing is left to settle (githost#821)", async () => {
    await world();
    await budget(false);
    await Money.inAccount(AGENT, ({ sql }) => {
      sql.exec("UPDATE Account SET revokedAt = 1 WHERE accountId = ?", AGENT);
    });
    await ModStartQueue.assignStartOne(env, message());
    const said = await told(ACCOUNTS.person);
    expect(said).toMatchObject([
      {
        subject: {
          title:
            "mona/scout wasn't started on mona/site#7: mona/scout is retired or revoked",
        },
      },
    ]);
    expect(said[0]).not.toHaveProperty("subject.id");
  });

  it("tells the assigner when the agent has nothing left of its budget", async () => {
    await world();
    await budget(true);
    await ModStartQueue.assignStartOne(env, message());
    expect(await jobs()).toEqual([]);
    expect(await told(ACCOUNTS.person)).toMatchObject([
      {
        subject: {
          title:
            "mona/scout wasn't started on mona/site#7: mona/scout has nothing left of its $20.00 budget: fund it first",
          url: "/mona/site/issues/7",
        },
      },
    ]);
  });
});
