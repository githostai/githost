// A first message, an assignment or a start by hand with nowhere for its agent to run waits at the agent's owner, and starts the agent
// by itself once there's a key, a computer or a codespace (githost#870).
import type * as Inbound from "@githost/lib/inbound";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as ModStartQueue from "../../src/session/mod-start-queue.ts";
import * as OwedOps from "../../src/session/owed-ops.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as SessionClient from "../../src/session/session-client.ts";
import type * as Session from "../../src/session/session.ts";
import * as WaitingStartActor from "../../src/waiting-start/waiting-start-actor.ts";
import * as WaitingStartLineOps from "../../src/waiting-start/waiting-start-line-ops.ts";
import * as WaitingStartOps from "../../src/waiting-start/waiting-start-ops.ts";
import * as WaitingStartQueue from "../../src/waiting-start/waiting-start-queue.ts";
import * as WaitingStartSql from "../../src/waiting-start/waiting-start-sql.ts";
import type * as WaitingStart from "../../src/waiting-start/waiting-start.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import * as Money from "./money.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  setMembers,
  storeRunner,
  stubOf,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const OWNER = ACCOUNTS.person;
const REPO = 978;
const WROTE_AT = Date.UTC(2026, 11, 1);

/** Whether mona keeps a Claude secret for the agent, or one that's not for it. */
async function keeps(kept: object): Promise<void> {
  await runInDurableObject(
    env.KeysDomain.getByName("a" + String(OWNER)),
    async (_instance, state) => {
      await state.storage.put("kept", kept);
    },
  );
}

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  for (const stub of [
    env.InboxDomain.getByName("i" + String(OWNER)),
    env.RunnerQueueDomain.getByName("rr1"),
    env.RepoDomain.getByName("r" + String(REPO)),
  ])
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAll();
    });
  await keeps({ kept: false });
  await Money.inAccount(AGENT, (context) => {
    Money.given(context, 20_000_000);
  });
});

/** What mona wrote. */
const wrote = (
  over: Partial<Inbound.MessageStartMessage> = {},
): Inbound.MessageStartMessage => ({
  kind: "message-start",
  key: "m1",
  agentId: AGENT,
  message: "1",
  by: { id: OWNER, kind: "user", login: "mona" },
  byOwner: null,
  at: WROTE_AT,
  ...over,
});

const assigned = (
  over: Partial<Inbound.AssignStartMessage> = {},
): Inbound.AssignStartMessage => ({
  kind: "assign-start",
  key: "a978.12",
  agentId: AGENT,
  repo: { repoId: REPO, tenantId: OWNER, name: "mona/site" },
  issue: 7,
  pull: false,
  by: { id: OWNER, kind: "user", login: "mona" },
  byOwner: null,
  at: WROTE_AT,
  ...over,
});

const start = (m: WaitingStart.Start): Promise<void> =>
  m.kind === "message-start"
    ? ModStartQueue.messageStartOne(env, m)
    : m.kind === "asked-start"
      ? ModStartQueue.askedStartOne(env, m)
      : ModStartQueue.assignStartOne(env, m);

/** mona presses Start, asking `over`. */
async function pressed(
  over: Partial<Session.StartBody> = {},
): Promise<{ readonly status: number; readonly body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: AGENT }),
  ).fetch("https://auth/session", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      runner: null,
      goal: { text: "Keep the tide tables right" },
      message: "Start with the harbor.",
      fresh: false,
      resume: true,
      ...over,
    }),
  });
  return { status: response.status, body: await response.json() };
}

/** What the owner's queue is to do, by type. */
const queued = (at: number, type: string): Promise<number> =>
  Money.inAccount(at, ({ sql }) =>
    sql.exec("SELECT 1 FROM actor_queue WHERE type = ?", type).toArray(),
  ).then((rows) => rows.length);

/** The owner's look at what waits, if one is queued: what it sends again, not yet delivered. */
async function sentAgain(): Promise<WaitingStart.Start[]> {
  const sent: WaitingStart.Start[] = [];
  await Money.inAccount(OWNER, async (context) => {
    const due = context.sql
      .exec(
        "DELETE FROM actor_queue WHERE type = 'waiting-start/look' RETURNING 1",
      )
      .toArray();
    if (due.length === 0) return;
    const ModStart = new Proxy(context.env.ModStartQueue, {
      get: (queue, name) =>
        name === "sendBatch"
          ? (batch: Iterable<{ readonly body: WaitingStart.Start }>) => {
              for (const { body } of batch) sent.push(body);
              return Promise.resolve();
            }
          : (Reflect.get(queue, name) as unknown),
    });
    await WaitingStartOps.tryPage(
      { ...context, env: { ...context.env, ModStartQueue: ModStart } },
      0,
      WaitingStartActor.PAGE,
    );
  });
  return sent;
}

/** A way to run arrived: what waited is tried again, through its queue. */
async function triedAgain(): Promise<number> {
  const sent = await sentAgain();
  for (const m of sent) await start(m);
  return sent.length;
}

/** The agent tells its owner of a wait that's over. */
async function agentSettles(): Promise<void> {
  await runDurableObjectAlarm(env.AccountDomain.getByName("a" + String(AGENT)));
}

/** mona saves a Claude key: her Account hears it from her Tenant (repo's claude-saved-actor.ts). */
async function savesKey(): Promise<void> {
  await keeps({ kept: true, name: "ANTHROPIC_API_KEY" });
  await SessionClient.claudeSaved(
    {
      AccountDomain: env.AccountDomain,
      token: await serviceSeal("auth", "runner-queue/moved", { for: OWNER }),
    },
    { accountId: OWNER },
    {
      kind: "claude/saved",
      agentId: OWNER,
      by: { id: OWNER, login: "mona" },
      at: Date.now(),
    },
  );
}

async function told(): Promise<string[]> {
  await Money.inAccount(AGENT, async (context) => {
    const held = context.sql
      .exec("DELETE FROM actor_queue WHERE type = 'session/owed' RETURNING 1")
      .toArray();
    if (held.length > 0) await OwedOps.tell(context, OWNER, 0);
  });
  return (await sentTo(env.InboxDomain, "i" + String(OWNER)))
    .filter((s) => s.path === "/deliver")
    .map(
      (s) =>
        (s.body as { readonly subject: { readonly title: string } }).subject
          .title,
    );
}

async function call(
  at: number,
  seal: string,
  method: string,
  path: string,
): Promise<Response> {
  return await env.AccountDomain.getByName(
    Account.objectName({ accountId: at }),
  ).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + seal },
  });
}

async function sessions(
  token: Parameters<typeof principalSeal>[1] = "session",
): Promise<Session.List> {
  const response = await call(
    AGENT,
    await principalSeal("person", token),
    "GET",
    "/session/list",
  );
  expect(response.status).toBe(200);
  return await response.json<Session.List>();
}

async function waiting(): Promise<WaitingStart.List> {
  const response = await call(
    OWNER,
    await principalSeal("person", "session"),
    "GET",
    "/waiting-starts",
  );
  expect(response.status).toBe(200);
  return await response.json<WaitingStart.List>();
}

/** The issue as its repository has it when asked, once. */
async function issueStands(stands: boolean): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName("r" + String(REPO)),
    async (_instance, state) => {
      await state.storage.put("answers:GET /issues/7/still-assigned", [
        {
          status: 200,
          body: { stands, open: stands, closedAt: stands ? null : WROTE_AT },
        },
      ]);
    },
  );
}

const NONE = { total: 0, starts: [] };

/** What the agent's home is told it waits for: `trying` of its last run told, or to be, once its queue has said it. */
async function homeHears(of: "trying" | "goal" = "trying"): Promise<unknown> {
  return await Money.inAccount(AGENT, (context) => {
    const due = context.sql
      .exec("DELETE FROM actor_queue WHERE type = 'session/told' RETURNING 1")
      .toArray();
    if (due.length > 0) SessionOps.tellMoved(context, Date.now());
    const runs = context.sql
      .exec<{ event: string }>("SELECT event FROM StreamEvent ORDER BY seq")
      .toArray()
      .map((r) => JSON.parse(r.event) as Record<string, unknown>)
      .filter((e) => e["type"] === "account/run");
    return runs.at(-1)?.[of] ?? null;
  });
}

describe("a start with nowhere to run", () => {
  it("waits, says so, and starts by itself once a key is saved", async () => {
    await start(wrote());
    expect(await sessions()).toMatchObject({
      sessions: [],
      waitsToStart: WROTE_AT,
    });
    expect(await waiting()).toEqual({
      total: 1,
      starts: [
        {
          agentId: AGENT,
          login: "mona/scout",
          by: { id: OWNER, login: "mona" },
          at: WROTE_AT,
          on: null,
        },
      ],
    });
    expect(await told()).toEqual([
      expect.stringMatching(
        /^mona\/scout hasn't started on your message yet, and starts by itself once it can: /,
      ),
    ]);

    await savesKey();
    expect(await triedAgain()).toBe(1);
    expect(await sessions()).toMatchObject({
      waitsToStart: null,
      waitsOn: null,
      sessions: [
        {
          startedBy: OWNER,
          wokenFrom: { by: OWNER, what: "message", id: "1" },
        },
      ],
    });
    expect(await waiting()).toEqual(NONE);
    // Nothing more to try, whatever arrives next.
    await savesKey();
    expect(await queued(OWNER, "waiting-start/look")).toBe(0);
  });

  it("starts by itself once a computer is added", async () => {
    await start(wrote());
    await storeRunner("person", false);
    await Money.inAccount(OWNER, ({ sql }) => {
      // What adding it does, in the same act (join-ops.ts).
      WaitingStartQueue.look(sql);
    });
    expect(await triedAgain()).toBe(1);
    expect((await sessions()).sessions).toHaveLength(1);
    expect(await waiting()).toEqual(NONE);
  });

  /** mona's codespace `id`, where agents may work, and nobody has signed in to Claude yet. */
  const makesCodespace = (id: string, number: number): Promise<void> =>
    Money.inAccount(OWNER, ({ sql }) => {
      RunnerSql.insert(sql, {
        accountId: OWNER,
        id,
        name: id,
        kind: "codespace",
        capacity: 2,
        hash: null,
        agentId: null,
        createdBy: OWNER,
        createdAt: Date.now(),
      });
      CodespaceSql.insert(
        sql,
        {
          id,
          number,
          name: id,
          displayName: id,
          on: null,
          size: "standard-1",
          idleMinutes: 30,
          retentionMinutes: 43_200,
          standingBy: false,
          key: "k" + id,
          madeWith: null,
          madeWithId: null,
        },
        Date.now(),
      );
      CodespaceSql.setStandingBy(sql, id, { standingBy: true, choice: 5 });
    });
  const signsIn = (id: string, signedIn: boolean): Promise<void> =>
    Money.inAccount(OWNER, ({ sql }) => {
      CodespaceSql.setSignedIn(sql, id, signedIn);
    });

  it("waits until somebody signs in to Claude in a codespace, and is tried once for it", async () => {
    await start(wrote());
    await makesCodespace("tide", 1);
    await signsIn("tide", false);
    await triedAgain();
    expect((await sessions()).sessions).toHaveLength(0);
    expect((await waiting()).total).toBe(1);
    await signsIn("tide", true);
    expect(await triedAgain()).toBe(1);
    const { sessions: begun, waitsToStart } = await sessions();
    expect(begun.map((s) => s.runner)).toEqual(["tide"]);
    expect(waitsToStart).toBeNull();
    expect(await waiting()).toEqual(NONE);
    // Said again, it's no news.
    await Money.inAccount(OWNER, ({ sql }) => {
      WaitingStartSql.put(sql, wrote({ agentId: AGENT + 1 }));
    });
    await signsIn("tide", true);
    expect(await queued(OWNER, "waiting-start/look")).toBe(0);
  });

  it("starts on a computer that comes while nobody has signed in to Claude in the codespace", async () => {
    await makesCodespace("tide", 1);
    await start(wrote());
    await storeRunner("person", false);
    await Money.inAccount(OWNER, ({ sql }) => {
      sql.exec("UPDATE Runner SET lastUsedAt = ? WHERE id = 'r1'", Date.now());
      WaitingStartQueue.look(sql);
    });
    expect(await triedAgain()).toBe(1);
    const { sessions: begun } = await sessions();
    expect(begun.map((s) => s.runner)).toEqual(["r1"]);
    await signsIn("tide", true);
    expect(await triedAgain()).toBe(0);
    expect((await sessions()).sessions).toHaveLength(1);
  });

  it("is held in the codespace for the sign-in, where the only computer is off", async () => {
    await storeRunner("person", false);
    await makesCodespace("tide", 1);
    await Money.inAccount(OWNER, ({ sql }) => {
      // It's up; the computer was never on.
      sql.exec(
        "UPDATE Runner SET lastUsedAt = ? WHERE id = 'tide'",
        Date.now(),
      );
    });
    await start(wrote());
    await signsIn("tide", true);
    await triedAgain();
    expect((await sessions()).sessions.map((s) => s.runner)).toEqual(["tide"]);
  });

  it("starts with a key that comes while nobody has signed in to Claude in the codespace", async () => {
    await makesCodespace("tide", 1);
    await start(wrote());
    await savesKey();
    expect(await triedAgain()).toBe(1);
    const { sessions: begun } = await sessions();
    expect(begun.map((s) => s.place)).toEqual(["githost"]);
  });

  it("starts where the first of two codespaces is signed in to", async () => {
    await makesCodespace("reef", 1);
    await makesCodespace("tide", 2);
    await start(wrote());
    await signsIn("tide", true);
    expect(await triedAgain()).toBe(1);
    expect((await sessions()).sessions.map((s) => s.runner)).toEqual(["tide"]);
  });

  it("doesn't start on the sign-in once the agent was stopped", async () => {
    await makesCodespace("tide", 1);
    await start(wrote());
    await call(AGENT, await principalSeal("person", "session"), "PUT", "/stop");
    await signsIn("tide", true);
    await triedAgain();
    expect((await sessions()).sessions).toHaveLength(0);
  });

  it("says where to sign in to Claude, to whose codespace it is", async () => {
    await makesCodespace("tide", 1);
    const { status, body } = await pressed();
    expect(status).toBe(202);
    expect((body as { readonly why: string }).why).toContain(
      "needs you to sign in to Claude in tide",
    );
    // Named by its person, it's held there as before.
    expect((await sessions()).sessions).toHaveLength(0);
    await pressed({ runner: "tide" });
    expect((await sessions()).sessions.map((s) => s.runner)).toEqual(["tide"]);
  });

  it("goes on waiting, with nobody told again, while what arrives isn't for it", async () => {
    await start(wrote());
    expect(await told()).toHaveLength(1);
    await savesKey();
    await keeps({ kept: false, notChosen: "ANTHROPIC_API_KEY" });
    expect(await triedAgain()).toBe(1);
    expect((await sessions()).waitsToStart).toBe(WROTE_AT);
    expect((await waiting()).total).toBe(1);
    expect(await told()).toHaveLength(1);
    await savesKey();
    await triedAgain();
    expect((await sessions()).sessions).toHaveLength(1);
  });

  it("starts once, however many messages wait and however often they're sent", async () => {
    await start(wrote());
    await start(wrote({ key: "m2", message: "2", at: WROTE_AT + 5 }));
    expect(await waiting()).toMatchObject({
      total: 1,
      starts: [{ at: WROTE_AT + 5 }],
    });
    await savesKey();
    const sent = await sentAgain();
    expect(sent).toHaveLength(1);
    for (const m of [...sent, ...sent, wrote()]) await start(m);
    expect((await sessions()).sessions).toHaveLength(1);
    expect(await waiting()).toEqual(NONE);
  });

  it("isn't missed when the key is saved while githost is looking for one", async () => {
    await start(wrote());
    // The refusal was on its way: the look comes from the save, whose row was there before the key was read.
    expect(
      await Money.inAccount(OWNER, ({ sql }) => WaitingStartSql.waitsAny(sql)),
    ).toBe(true);
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(OWNER)),
      async (_instance, state) => {
        await state.storage.put("down", true);
      },
    );
    await expect(
      start(wrote({ key: "m3", at: WROTE_AT + 9 })),
    ).rejects.toThrow();
    // Kept though what there is to run on couldn't be read.
    expect(await waiting()).toMatchObject({ starts: [{ at: WROTE_AT + 9 }] });
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(OWNER)),
      async (_instance, state) => {
        await state.storage.delete("down");
      },
    );
  });

  it("starts nothing once the agent is stopped, and its owner's pages stop naming it", async () => {
    await start(wrote());
    expect((await told()).at(-1)).toContain("starts by itself once it can");
    expect(
      (
        await call(
          AGENT,
          await principalSeal("person", "session"),
          "PUT",
          "/stop",
        )
      ).status,
    ).toBe(200);
    // Notifications no longer says that it starts by itself.
    expect((await told()).at(-1)).toMatch(/ was stopped$/);
    expect((await sessions()).waitsToStart).toBeNull();
    await agentSettles();
    expect(await waiting()).toEqual(NONE);
    await savesKey();
    expect(await triedAgain()).toBe(0);
    expect((await sessions()).sessions).toEqual([]);
  });

  it("starts nothing once the agent is retired", async () => {
    await start(wrote());
    await Money.inAccount(OWNER, ({ sql }) => {
      AgentsSql.markListed(sql, AGENT, {
        revoked: true,
        retired: true,
        creatorId: OWNER,
        at: Date.now(),
      });
    });
    expect(await waiting()).toEqual(NONE);
    await savesKey();
    expect(await triedAgain()).toBe(0);
    expect(
      await Money.inAccount(OWNER, ({ sql }) => WaitingStartSql.waitsAny(sql)),
    ).toBe(false);
  });

  it("starts nothing for a spent budget: whoever wrote hears why, and the wait is over", async () => {
    await start(wrote());
    await Money.inAccount(AGENT, (context) => {
      Money.spent(context, 20_000_000);
    });
    await savesKey();
    await triedAgain();
    expect((await sessions()).sessions).toEqual([]);
    expect((await told()).at(-1)).toContain("has nothing left of its $20.00");
    await agentSettles();
    expect(await waiting()).toEqual(NONE);
  });

  it("is over once its person starts the agent on their own computer, for a message and an assignment", async () => {
    await start(assigned());
    await start(wrote());
    const begun = await env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    ).fetch("https://auth/session/machine", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await principalSeal("agent", "session")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        nativeId: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
        machine: { id: "0b5e2a4c-6f1d", name: "Studio" },
      }),
    });
    expect(begun.status).toBe(200);
    expect((await sessions()).waitsToStart).toBeNull();
    await agentSettles();
    expect(await waiting()).toEqual(NONE);
  });

  it.each([
    ["an assignment", assigned({ waited: { ownerId: OWNER } })],
    ["a message", wrote({ waited: { ownerId: OWNER } })],
  ])(
    "is over at its owner once %s sent again is answered, though the agent kept nothing of it",
    async (_what, again) => {
      await start({ ...again, waited: undefined });
      // Its refusal was lost on the way back, and the agent was started some other way since.
      await Money.inAccount(AGENT, ({ sql }) => {
        WaitingStartSql.endHere(sql, null, null);
      });
      await Money.inAccount(OWNER, ({ sql }) => {
        WaitingStartSql.put(sql, again);
      });
      await Money.inAccount(AGENT, (context) => {
        Money.spent(context, 20_000_000);
      });
      await issueStands(true);
      await start(again);
      await agentSettles();
      expect(await waiting()).toEqual(NONE);
      // And asked once more, by its kept answer.
      await Money.inAccount(OWNER, ({ sql }) => {
        WaitingStartSql.put(sql, again);
      });
      await start(again);
      await agentSettles();
      expect(await waiting()).toEqual(NONE);
    },
  );

  it("is over at a revoked agent too, so one restored doesn't say that it waits", async () => {
    await start(wrote());
    const revoked = await call(
      AGENT,
      await principalSeal("person", "session"),
      "POST",
      "/revoke",
    );
    expect(revoked.status).toBeLessThan(300);
    expect(
      await Money.inAccount(AGENT, ({ sql }) =>
        WaitingStartSql.selectHere(sql),
      ),
    ).toEqual([]);
    await agentSettles();
    expect(
      await Money.inAccount(OWNER, ({ sql }) => WaitingStartSql.waitsAny(sql)),
    ).toBe(false);
  });

  it("starts nothing for an owner the agent no longer has", async () => {
    await start(wrote());
    await savesKey();
    await start(wrote({ waited: { ownerId: ACCOUNTS.stranger } }));
    expect((await sessions()).sessions).toEqual([]);
  });

  it("starts on an assigned issue that still stands, before a message written since", async () => {
    await start(assigned());
    await start(wrote({ at: WROTE_AT + 5 }));
    expect((await waiting()).starts).toMatchObject([
      { on: { repo: "mona/site", number: 7, pull: false } },
    ]);
    await issueStands(true);
    await savesKey();
    expect(await triedAgain()).toBe(1);
    expect((await sessions()).sessions).toMatchObject([
      { goal: { repo: "mona/site", number: 7 } },
    ]);
    expect(await waiting()).toEqual(NONE);
  });

  it("starts nothing on an issue that was closed or given away, says so, and tries the message that waits too", async () => {
    await start(assigned());
    await start(wrote());
    await issueStands(false);
    await savesKey();
    await triedAgain();
    expect((await sessions()).sessions).toEqual([]);
    expect((await told()).at(-1)).toBe(
      "mona/scout wasn't started on mona/site#7: it was closed, or given to somebody else, before there was somewhere to run",
    );
    await agentSettles();
    expect(await triedAgain()).toBe(1);
    const { sessions: all } = await sessions();
    expect(all).toMatchObject([{ goal: null, wokenFrom: { what: "message" } }]);
  });

  it("isn't kept for a computer that doesn't take whoever wrote, or one stopped already", async () => {
    await call(AGENT, await principalSeal("person", "session"), "PUT", "/stop");
    await start(wrote());
    expect(await waiting()).toEqual(NONE);
    expect((await told()).at(-1)).toContain("wasn't started by your message");
  });

  it("names who waits only to whoever may add a computer there, and is ended only by the agent itself", async () => {
    await start(wrote());
    const stranger = await principalSeal("stranger", "session");
    expect((await call(OWNER, stranger, "GET", "/waiting-starts")).status).toBe(
      403,
    );
    const other = await serviceSeal("auth", "session", {
      for: ACCOUNTS.stranger,
    });
    expect(
      (
        await call(
          OWNER,
          other,
          "DELETE",
          "/waiting-starts/" + String(AGENT) + "?until=" + String(Date.now()),
        )
      ).status,
    ).toBe(403);
    expect((await waiting()).total).toBe(1);
  });

  it("tries any number a page at a time, one send each", async () => {
    const many = WaitingStartActor.PAGE + 7;
    await Money.inAccount(OWNER, ({ sql }) => {
      for (let n = 0; n < many; n++)
        WaitingStartSql.put(
          sql,
          wrote({ agentId: AGENT + 1 + n, key: "m" + String(n) }),
        );
    });
    const pages: number[] = [];
    await Money.inAccount(OWNER, async (context) => {
      let after: number | undefined = 0;
      while (after !== undefined) {
        pages.push(after);
        after = await WaitingStartOps.tryPage(
          context,
          after,
          WaitingStartActor.PAGE,
        );
      }
    });
    expect(pages).toHaveLength(2);
  });
});

describe("a start by hand with nowhere to run", () => {
  it("waits with all it asked, says so, and starts by itself on it once a key is saved", async () => {
    const answer = await pressed({ model: "claude-opus-5-6", effort: "high" });
    expect(answer).toMatchObject({
      status: 202,
      body: { id: null, waitsToStart: expect.any(Number) as number },
    });
    expect((answer.body as Session.WaitingStart).why).not.toBe("");
    // Its page shows what they asked, so they see it was kept.
    expect(await sessions()).toMatchObject({
      waitsToStart: expect.any(Number) as number,
      waitsOn: {
        goal: { text: "Keep the tide tables right" },
        message: "Start with the harbor.",
      },
    });
    // A token that doesn't read what an agent is told reads that it waits, and none of what on.
    expect(await sessions("fine-grained")).toMatchObject({
      waitsToStart: expect.any(Number) as number,
      waitsOn: { goal: null, message: null },
    });
    expect(await waiting()).toMatchObject({
      total: 1,
      starts: [{ login: "mona/scout", by: { login: "mona" }, on: null }],
    });
    // They have the answer in front of them.
    expect(await told()).toEqual([]);

    await savesKey();
    const sent = await sentAgain();
    // What they asked stays with the agent.
    expect(JSON.stringify(sent)).not.toContain("harbor");
    for (const m of [...sent, ...sent]) await start(m);
    const { sessions: all, waitsToStart } = await sessions();
    expect(waitsToStart).toBeNull();
    expect(all).toMatchObject([
      {
        startedBy: OWNER,
        goal: { text: "Keep the tide tables right" },
        message: "Start with the harbor.",
        model: "claude-opus-5-6",
        effort: "high",
      },
    ]);
    expect(await waiting()).toEqual(NONE);
  });

  it("tells the agent's home that it waits and why, and nothing of what it was asked, until it starts or is stopped (githost#1194)", async () => {
    const mona = await principalSeal("person", "session");
    await pressed();
    const since = (await sessions()).waitsToStart;
    // Named whole: neither the goal nor the message goes with it.
    expect(await homeHears()).toEqual({
      cause: "no-way-to-run",
      since,
      until: null,
    });
    // Stopped, it waits for nothing, and lifting that brings nothing back.
    await call(AGENT, mona, "PUT", "/stop");
    expect(await homeHears()).toBeNull();
    await call(AGENT, mona, "DELETE", "/stop");
    expect(await homeHears()).toBeNull();

    await pressed();
    expect(await homeHears()).toMatchObject({ cause: "no-way-to-run" });
    await savesKey();
    expect(await triedAgain()).toBe(1);
    expect((await sessions()).sessions).toHaveLength(1);
    expect(await homeHears()).toBeNull();
  });

  it("is what starts the agent, whatever was written before it or since", async () => {
    await start(wrote());
    await pressed();
    await start(wrote({ key: "m2", message: "2", at: Date.now() + 5 }));
    await savesKey();
    expect(await triedAgain()).toBe(1);
    expect((await sessions()).sessions).toMatchObject([
      { goal: { text: "Keep the tide tables right" }, wokenFrom: null },
    ]);
    expect(await waiting()).toEqual(NONE);
  });

  it("names the issue it was pressed on, to its owner", async () => {
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(REPO)),
      async (_instance, state) => {
        await state.storage.put("answers:GET /starts/transcripts", [
          { status: 200, body: { days: null } },
        ]);
      },
    );
    await pressed({ goal: { repo: "mona/site", number: 7 } });
    expect((await waiting()).starts).toMatchObject([
      { on: { repo: "mona/site", number: 7, pull: false } },
    ]);
    // Its home too, so that issue's page says who was started on it (githost#1194). Not what it's asked in words.
    expect(await homeHears("goal")).toBe("mona/site#7");
    await pressed({ goal: { text: "Keep the tide tables right" } });
    expect(await homeHears()).toMatchObject({ cause: "no-way-to-run" });
    expect(await homeHears("goal")).toBeNull();
  });

  it("goes by what was pressed last", async () => {
    await pressed();
    await pressed({ message: "Start with the bay." });
    await savesKey();
    expect(await triedAgain()).toBe(1);
    expect((await sessions()).sessions).toMatchObject([
      { message: "Start with the bay." },
    ]);
  });

  it("goes by a model chosen for the agent since", async () => {
    await pressed({ model: "claude-opus-5-6", effort: "high" });
    const chose = await env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    ).fetch("https://auth/session/model", {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "claude-sonnet-5-6" }),
    });
    expect(chose.status).toBe(200);
    await savesKey();
    await triedAgain();
    expect((await sessions()).sessions).toMatchObject([
      { model: "claude-sonnet-5-6", effort: "high" },
    ]);
  });

  it("starts nothing once the agent is stopped, even one already on its way", async () => {
    await pressed();
    await savesKey();
    const sent = await sentAgain();
    expect(sent).toHaveLength(1);
    await call(AGENT, await principalSeal("person", "session"), "PUT", "/stop");
    await call(
      AGENT,
      await principalSeal("person", "session"),
      "DELETE",
      "/stop",
    );
    for (const m of sent) await start(m);
    expect(await sessions()).toMatchObject({
      sessions: [],
      waitsToStart: null,
      waitsOn: null,
    });
    await agentSettles();
    expect(await waiting()).toEqual(NONE);
  });

  it("tells whoever pressed why it can't start any more, and is over", async () => {
    await pressed();
    await Money.inAccount(AGENT, (context) => {
      Money.spent(context, 20_000_000);
    });
    await savesKey();
    await triedAgain();
    expect((await sessions()).sessions).toEqual([]);
    expect(await told()).toEqual([
      expect.stringMatching(
        /^mona\/scout wasn't started: .*has nothing left of its \$20\.00/,
      ),
    ]);
    await agentSettles();
    expect(await waiting()).toEqual(NONE);
  });

  it("starts nothing for somebody who may no longer start the agent", async () => {
    await pressed();
    await savesKey();
    const sent = await sentAgain();
    await Money.inAccount(AGENT, ({ sql }) => {
      const asked = WaitingStartSql.selectAsked(sql);
      if (asked === undefined) throw new Error("nothing waits");
      WaitingStartSql.putHere(
        sql,
        {
          kind: "asked-start",
          key: "asked",
          agentId: AGENT,
          on: null,
          by: asked.by,
          at: asked.at,
        },
        {
          ...asked,
          by: { id: ACCOUNTS.stranger, kind: "user", login: "octo" },
        },
      );
    });
    for (const m of sent) await start(m);
    expect(await sessions()).toMatchObject({
      sessions: [],
      waitsToStart: null,
      waitsOn: null,
    });
    expect(await told()).toEqual([]);
  });

  it("is over once a later press is refused for something a way to run wouldn't change", async () => {
    await pressed();
    expect((await pressed({ runner: "no-such-computer" })).status).toBe(422);
    expect((await sessions()).waitsToStart).toBeNull();
    expect(await waiting()).toEqual(NONE);
  });

  it("answers a program's start with no session, then with the one it began", async () => {
    const seal = await serviceSeal("auth", "program", { for: OWNER });
    const press = async (): Promise<unknown> => {
      const response = await env.AccountDomain.getByName(
        Account.objectName({ accountId: AGENT }),
      ).fetch("https://auth/session/program", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          id: "0123456789abcdef0123456789abcdef",
          login: "mona",
          goal: { text: "Lead it" },
          message: "Read the issue.",
          role: { program: "mona/program", role: "program-lead" },
          cause: {
            act: "a1",
            by: { id: OWNER, kind: "user", owner: null, chain: [] },
            admin: false,
            through: null,
          },
        }),
      });
      expect(response.status).toBe(200);
      return await response.json();
    };
    expect(await press()).toEqual({ session: null });
    await savesKey();
    expect(await triedAgain()).toBe(1);
    const [session] = (await sessions()).sessions;
    expect(session).toMatchObject({ message: "Read the issue." });
    expect(await press()).toEqual({ session: session?.id });
  });

  it("stays called off when the stop comes while its owner is asked where it could run", async () => {
    const mona = await principalSeal("person", "session");
    const judged = async (
      judge: (access: Account.ContextAccess) => Promise<Session.ModStart>,
    ): Promise<void> => {
      await Money.inAccount(AGENT, async (context) => {
        const owners = context.env.AccountDomain;
        // Its owner has answered that it waits, and mona stops it before the answer is here.
        const AccountDomain = new Proxy(owners, {
          get: (_, name) =>
            name === "getByName"
              ? (at: string) => ({
                  fetch: async (url: string, init: RequestInit) => {
                    const answer = await owners.getByName(at).fetch(url, init);
                    if (new URL(url).pathname === "/runners/pick")
                      expect(
                        (await call(AGENT, mona, "PUT", "/stop")).status,
                      ).toBe(200);
                    return answer;
                  },
                })
              : (Reflect.get(owners, name) as unknown),
        });
        const { why } = await judge({
          context: { ...context, env: { ...context.env, AccountDomain } },
          caller: { kind: "anonymous" },
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
        });
        expect(why).toContain("suspended");
        expect(WaitingStartSql.selectHere(context.sql)).toEqual([]);
      });
      expect((await call(AGENT, mona, "DELETE", "/stop")).status).toBeLessThan(
        300,
      );
    };

    await judged((access) =>
      SessionOps.startByMessage(access, wrote(), Date.now()),
    );
    await agentSettles();
    expect(await waiting()).toEqual(NONE);

    await pressed();
    await savesKey();
    const [again] = await sentAgain();
    if (again?.kind !== "asked-start") throw new Error("nothing was sent");
    await keeps({ kept: false });
    await judged((access) => SessionOps.startAsked(access, again, Date.now()));
    await agentSettles();
    expect(await waiting()).toEqual(NONE);
  });

  it("isn't ended by a stop from before it that reaches its owner late", async () => {
    await pressed();
    const since = (await sessions()).waitsToStart ?? 0;
    const seal = await serviceSeal("auth", "session", { for: AGENT });
    const end = (until: number, key: string): Promise<Response> =>
      call(
        OWNER,
        seal,
        "DELETE",
        `/waiting-starts/${String(AGENT)}?until=${String(until)}${key}`,
      );
    expect((await end(since - 1, "")).status).toBe(204);
    expect((await end(since - 1, "&key=asked")).status).toBe(204);
    expect((await waiting()).total).toBe(1);
    expect((await end(since, "&key=asked")).status).toBe(204);
    expect(await waiting()).toEqual(NONE);
  });
});

describe("an organization's owners, while its agents can't start", () => {
  const ORG = ACCOUNTS.org;
  const OWNERS = [ACCOUNTS.person, ACCOUNTS.stranger];

  beforeEach(async () => {
    expect((await construct("org")).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    for (const id of OWNERS)
      await runInDurableObject(
        env.InboxDomain.getByName("i" + String(id)),
        async (_instance, state) => {
          await state.storage.deleteAll();
        },
      );
  });

  /** An agent of the organization's, made as its page makes one. */
  async function made(name: string): Promise<number> {
    const response = await stubOf("org").fetch("https://auth/agents", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name,
        displayName: null,
        budget: null,
        given: null,
        mayStart: false,
        secrets: [],
        firstToken: false,
      }),
    });
    expect(response.status, await response.text()).toBe(201);
    return await Money.inAccount(
      ORG,
      ({ sql }) =>
        sql
          .exec<{ accountId: number }>(
            "SELECT accountId FROM OwnedAgent WHERE name = ?",
            name,
          )
          .one().accountId,
    );
  }

  /** The organization's queue runs until its owners' line has nothing left to say. */
  async function said(): Promise<void> {
    for (let n = 0; n < 20; n++) {
      const left =
        (await queued(ORG, "waiting-start/say")) +
        (await queued(ORG, "waiting-start/tell"));
      if (left === 0) return;
      await runDurableObjectAlarm(stubOf("org"));
    }
    throw new Error("The line is still being said");
  }

  /** What `owner`'s Inbox was sent of the line, in order: its words, and whether it rings, changes or settles. */
  async function line(owner: number): Promise<(readonly [string, string])[]> {
    await said();
    return (await sentTo(env.InboxDomain, "i" + String(owner)))
      .filter((s) => s.path === "/deliver")
      .map(
        (s) =>
          s.body as {
            readonly subject: { readonly id?: string; readonly title: string };
            readonly settled?: boolean;
            readonly quiet?: boolean;
          },
      )
      .filter((b) => b.subject.id === "waiting-starts:" + String(ORG))
      .map((b) => [
        b.settled === true ? "settles" : b.quiet === true ? "changes" : "rings",
        b.subject.title,
      ]);
  }

  async function ownersTold(agent: number): Promise<boolean> {
    const response = await call(
      agent,
      await principalSeal("person", "session"),
      "GET",
      "/session/list",
    );
    expect(response.status).toBe(200);
    return (await response.json<Session.List>()).ownersTold;
  }

  /** The agent says that what waited is over, as a stop has it say. */
  async function calledOff(agent: number): Promise<void> {
    const over = await call(
      ORG,
      await serviceSeal("auth", "session", { for: agent }),
      "DELETE",
      "/waiting-starts/" + String(agent) + "?until=" + String(Date.now()),
    );
    expect(over.status).toBe(204);
  }

  const ONE =
    "octo-org/diver can't start until it has a way to use Claude. mona wrote to octo-org/diver.";
  const TWO =
    "octo-org/diver and 1 more of octo-org's agents can't start until they have a way to use Claude. mona wrote to octo-org/diver.";
  const OVER =
    "None of octo-org's agents is waiting for a way to use Claude now.";

  it("each hear once, on one line that counts further agents and settles when none waits", async () => {
    const diver = await made("diver");
    const reader = await made("reader");
    await start(wrote({ agentId: diver }));
    expect(await ownersTold(diver)).toBe(false);
    for (const owner of OWNERS)
      expect(await line(owner)).toEqual([["rings", ONE]]);
    expect(await ownersTold(diver)).toBe(true);
    expect(await ownersTold(reader)).toBe(false);

    await start(wrote({ agentId: reader, key: "m2", at: WROTE_AT + 1 }));
    for (const owner of OWNERS)
      expect((await line(owner)).slice(1)).toEqual([["changes", TWO]]);

    // Tried again with nothing changed: nothing is said.
    await start(wrote({ agentId: diver, waited: { ownerId: ORG } }));
    expect(await line(ACCOUNTS.person)).toHaveLength(2);

    await calledOff(reader);
    expect((await line(ACCOUNTS.person)).slice(2)).toEqual([["changes", ONE]]);
    await calledOff(diver);
    for (const owner of OWNERS)
      expect((await line(owner)).slice(3)).toEqual([["settles", OVER]]);

    // The next to wait is news again.
    await start(wrote({ agentId: reader, key: "m3", at: Date.now() }));
    expect((await line(ACCOUNTS.person)).slice(4)).toEqual([
      ["rings", ONE.replaceAll("diver", "reader")],
    ]);
  });

  it("hear nothing of a start that was called off before the line went out", async () => {
    const diver = await made("diver");
    await start(wrote({ agentId: diver }));
    await calledOff(diver);
    expect(await line(ACCOUNTS.person)).toEqual([]);
  });

  it("are named an issue of the organization's, and never another's", async () => {
    const diver = await made("diver");
    const words = (
      repo: string,
      tenantId: number,
    ): Promise<string | undefined> =>
      Money.inAccount(ORG, (context) => {
        WaitingStartSql.put(
          context.sql,
          assigned({
            agentId: diver,
            at: Date.now(),
            repo: { repoId: REPO, tenantId, name: repo },
          }),
        );
        WaitingStartLineOps.say(context, Date.now());
        return WaitingStartSql.selectLine(context.sql)?.title;
      });
    expect(await words("octo-org/site", ORG)).toContain(
      "mona assigned octo-org/diver octo-org/site#7.",
    );
    const other = await words("octo-org/secret", OWNER);
    expect(other).toContain("mona assigned octo-org/diver an issue.");
  });

  it("have no line for a person's own agent", async () => {
    await start(wrote());
    expect(await queued(OWNER, "waiting-start/say")).toBe(0);
    expect((await sessions()).ownersTold).toBe(false);
  });
});
