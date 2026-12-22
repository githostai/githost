// The Account stream and how an agent stands, beyond their fixtures: what reaches the home Tenant (the
// fake records it), in order, and what the agent's next seal says.
import { reads } from "@githost/directory/d1";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as StreamOps from "../../src/stream/stream-ops.ts";
import { STANDING_RETRY_CAP_MS } from "../../src/stream/stream-ops.ts";
import * as StreamSql from "../../src/stream/stream-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  rawToken,
  sentTo,
  serviceSeal,
  storeToken,
  stubOf,
} from "./replay.ts";

interface Answered {
  readonly status: number;
  readonly body: unknown;
}

/** The events the owner's Tenant was delivered on `accountId`'s stream, in order. */
async function delivered(accountId: number): Promise<unknown[]> {
  const sent = await sentTo(env.TenantDomain, "t" + ACCOUNTS.person);
  return sent
    .filter((s) => s.path === "/replication/deliver")
    .flatMap((s) => {
      const body = s.body;
      if (typeof body !== "object" || body === null) return [];
      const stream: unknown = Reflect.get(body, "stream");
      const events: unknown = Reflect.get(body, "events");
      if (
        typeof stream !== "object" ||
        stream === null ||
        Reflect.get(stream, "id") !== accountId ||
        !Array.isArray(events)
      )
        return [];
      const list: unknown[] = events;
      return list;
    });
}

/** Set something on the owner's fake Tenant (worker.ts): a failing next delivery, or a stream's ack. */
async function onTenant(key: string, value: boolean | number): Promise<void> {
  await runInDurableObject(
    env.TenantDomain.getByName("t" + ACCOUNTS.person),
    async (_instance, state) => {
      await state.storage.put(key, value);
    },
  );
}

/** Make the agent's queued delivery due now, and run its alarm. */
async function runQueuedDelivery(): Promise<void> {
  await runInDurableObject(stubOf("agent"), (_instance, state) =>
    state.storage.sql
      .exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'stream/deliver' RETURNING messageId",
      )
      .toArray(),
  );
  await runDurableObjectAlarm(stubOf("agent"));
}

/** When the agent's queued delivery is due. */
async function queuedDue(): Promise<number> {
  return await runInDurableObject(
    stubOf("agent"),
    (_instance, state) =>
      state.storage.sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = 'stream/deliver' ORDER BY scheduled DESC LIMIT 1",
        )
        .one().scheduled,
  );
}

/** Something is taken from the agent, which moves its version on: its person revokes a token of its own. */
async function take(): Promise<Answered> {
  const tokenId = "t-" + crypto.randomUUID();
  await storeToken("agent", "p", { full: true, revoked: false, tokenId });
  const response = await stubOf("agent").fetch(
    "https://auth/tokens/" + tokenId,
    {
      method: "DELETE",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    },
  );
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const took = async (): Promise<number> => (await take()).status;

async function heldEvents(): Promise<number> {
  return await runInDurableObject(
    stubOf("agent"),
    (_instance, state) =>
      state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM StreamEvent")
        .one().n,
  );
}

describe("the Account stream", () => {
  it("delivers an agent's creation and how it stands at version 0 to its owner's Tenant, then prunes them", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    const events = await delivered(ACCOUNTS.agent);
    expect(events).toMatchObject([
      {
        seq: 1,
        type: "account/created",
        accountId: ACCOUNTS.agent,
        kind: "Bot",
      },
      {
        seq: 2,
        type: "account/standing",
        accountId: ACCOUNTS.agent,
        version: 0,
        state: "live",
        given: null,
      },
      // Its chain, which its home keeps: who may read the agent's pages there.
      { seq: 3, type: "account/chain", accountId: ACCOUNTS.agent },
    ]);
    expect(await heldEvents()).toBe(0);
  });

  it("never gives a number out twice, once what had it is gone", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    const seen = await runInDurableObject(stubOf("agent"), (instance) => {
      const context =
        instance instanceof AccountDomain
          ? instance.initContext(reads(env.directory), reads(env.signin))
          : undefined;
      if (context === undefined) throw new Error("not constructed");
      const { sql } = context;
      const record = (): number =>
        StreamOps.record(
          context,
          { type: "account/deleted", accountId: ACCOUNTS.agent },
          Date.now(),
        );
      // Everything delivered and gone, the next goes on from the last.
      const first = record();
      const second = record();
      const cursor = StreamSql.selectCursor(sql);
      StreamSql.ackThrough(sql, second);
      const held = StreamSql.selectOldestSeq(sql);
      const third = record();
      // A Tenant that says it has more than was sent acks no further than that.
      const acked = StreamSql.ackThrough(sql, third + 50);
      return { first, second, cursor, held, third, acked, next: record() };
    });
    expect(seen).toMatchObject({
      first: 4,
      second: 5,
      cursor: { lastSeq: 5, acked: 3 },
      held: undefined,
      third: 6,
      acked: 6,
      next: 7,
    });
  });

  it("writes one row for an event it records, and the queue's for the first while none waits (#373)", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    const written = await runInDurableObject(stubOf("agent"), (instance) => {
      const context =
        instance instanceof AccountDomain
          ? instance.initContext(reads(env.directory), reads(env.signin))
          : undefined;
      if (context === undefined) throw new Error("not constructed");
      const cursors: { rowsWritten: number }[] = [];
      const exec = context.sql.exec.bind(context.sql);
      const sql = Object.create(context.sql) as typeof context.sql;
      Object.defineProperty(sql, "exec", {
        value: (query: string, ...bindings: unknown[]) => {
          const cursor = exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        },
      });
      const counted = { ...context, sql };
      const step = (): number => {
        cursors.length = 0;
        const now = Date.now();
        StreamOps.record(
          counted,
          { type: "account/deleted", accountId: ACCOUNTS.agent },
          now,
        );
        StreamOps.schedulePending(counted, now);
        return cursors.reduce((n, c) => n + c.rowsWritten, 0);
      };
      return [step(), step()];
    });
    expect(written).toEqual([3, 1]);
  });

  it("queues one delivery for all that's recorded while it waits", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    await runInDurableObject(stubOf("agent"), (instance) => {
      const context =
        instance instanceof AccountDomain
          ? instance.initContext(reads(env.directory), reads(env.signin))
          : undefined;
      if (context === undefined) throw new Error("not constructed");
      const now = Date.now();
      for (let i = 0; i < 3; i++) {
        StreamOps.record(
          context,
          { type: "account/deleted", accountId: ACCOUNTS.agent },
          now + i,
        );
        StreamOps.schedulePending(context, now + i);
      }
      expect(
        context.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'stream/deliver'")
          .toArray(),
      ).toHaveLength(1);
    });
    await runQueuedDelivery();
    expect(await heldEvents()).toBe(0);
  });

  it("delivers a token's end before answering, and the agent's next seal carries its version", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    expect((await take()).status).toBe(204);
    expect((await delivered(ACCOUNTS.agent)).at(-1)).toMatchObject({
      seq: 4,
      type: "account/standing",
      version: 1,
      state: "live",
      given: null,
    });

    const token = await rawToken("agent", "personal", "agent");
    const verified = await stubOf("agent").fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
    });
    const answer: unknown = await verified.json<unknown>();
    const seal: unknown =
      typeof answer === "object" && answer !== null
        ? Reflect.get(answer, "seal")
        : undefined;
    if (typeof seal !== "string") throw new Error("no seal");
    const keys = await importIssuerKeys(
      env.PRINCIPAL_PUBLIC_KEYS,
      env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(
      new Request("https://x/", {
        headers: { Authorization: "Bearer " + seal },
      }),
      { keys, self: "repo" },
    );
    expect(opened?.claims).toMatchObject({ kind: "agent", grantVersion: 1 });
  });

  it("answers 503 when the home doesn't take it, and the queued delivery finishes it", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    await onTenant("deliverFails", true);
    const { status, body } = await take();
    expect(status).toBe(503);
    expect(body).toMatchObject({ type: "grant-undelivered" });
    expect(await heldEvents()).toBe(1);
    await runQueuedDelivery();
    expect(await heldEvents()).toBe(0);
    expect((await delivered(ACCOUNTS.agent)).at(-1)).toMatchObject({
      seq: 4,
      version: 1,
    });
  });

  it("tries a standing still on its way home at least every 30 seconds, and never sooner than the home asks", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    // The home refuses for a while, as one did while a deploy changed over (githost#77).
    await onTenant("deliverFails", 12);
    expect((await take()).status).toBe(503);
    const waits: number[] = [];
    for (let i = 0; i < 10; i++) {
      const before = Date.now();
      waits.push((await queuedDue()) - before);
      await runQueuedDelivery();
    }
    // Doubling from 2 s, held at 30 s: never the 10 minutes other deliveries back off to.
    expect(Math.max(...waits)).toBeLessThanOrEqual(STANDING_RETRY_CAP_MS);
    expect(waits.at(-1)).toBeGreaterThan(STANDING_RETRY_CAP_MS - 1000);
    // A home that asks for longer is given it, up to the general cap.
    await onTenant("deliverRetryAfter", 90);
    await runQueuedDelivery();
    expect((await queuedDue()) - Date.now()).toBeGreaterThan(85_000);
    await onTenant("deliverFails", 0);
    await runQueuedDelivery();
    expect(await heldEvents()).toBe(0);
  });

  it("backs off from a home stuck at an event, and carries the newest standing past a backlog", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    await onTenant("stuckAt", 4);
    // It answers, and takes nothing: the token's end didn't reach it, so it isn't said to have.
    expect((await take()).status).toBe(503);
    expect(await heldEvents()).toBe(1);
    const before = Date.now();
    await runQueuedDelivery();
    expect((await queuedDue()) - before).toBeGreaterThan(1_000);
    // The standing is in the delivery itself, so nothing goes besides.
    const last = async (): Promise<unknown> =>
      (await sentTo(env.TenantDomain, "t" + ACCOUNTS.person))
        .filter((s) => s.path === "/replication/deliver")
        .at(-1)?.body;
    expect(await last()).not.toHaveProperty("ahead");
    // 120 events on, with the newest standing the last of them: one delivery takes 100.
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      const { sql } = state.storage;
      for (let i = 0; i < 119; i++)
        StreamSql.appendEvent(
          sql,
          { type: "account/profile", accountId: ACCOUNTS.agent, name: "K" },
          0,
        );
      StreamSql.appendEvent(
        sql,
        {
          type: "account/standing",
          accountId: ACCOUNTS.agent,
          version: 2,
          state: "live",
          given: null,
          stopped: { at: 1, by: "mona" },
        },
        0,
      );
    });
    await runQueuedDelivery();
    expect(await last()).toMatchObject({
      events: { length: 100 },
      ahead: { seq: 124, version: 2, stopped: { by: "mona" } },
    });
    // Unstuck, all of it goes, in order.
    await onTenant("stuckAt", 1_000);
    await runQueuedDelivery();
    await runQueuedDelivery();
    expect(await heldEvents()).toBe(0);
    expect(await last()).not.toHaveProperty("ahead");
  });

  it("catches up when the home asks to resend from past what it holds", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    await onTenant("deliverFails", true);
    expect((await take()).status).toBe(503);
    // Meanwhile another delivery got seq 4 through: the home answers resendFrom 5.
    await onTenant("ack:" + String(ACCOUNTS.agent), 4);
    await runQueuedDelivery();
    expect(await heldEvents()).toBe(0);
  });

  it("fails closed when the home asks for an event already pruned", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    // The home lost seq 2, which this account pruned when it was acked.
    await onTenant("ack:" + String(ACCOUNTS.agent), 1);
    const { status } = await take();
    expect(status).toBe(503);
    expect(await heldEvents()).toBe(1);
  });

  it("bumps an agent's version when its token is revoked or rotated, and delivers it", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    // An owner rotates its agent's fine-grained token; a full-access one is the agent's own to
    // rotate, or an administrator's (credential-ops.ts rotateToken).
    await rawToken("agent", "fine-grained", "agent");
    const asOwner = async (method: string, path: string) =>
      await stubOf("agent").fetch("https://auth" + path, {
        method,
        headers: {
          Authorization: "Bearer " + (await principalSeal("person", "session")),
        },
      });
    expect(
      (await asOwner("POST", "/tokens/t-fine-grained/rotate")).status,
    ).toBe(201);
    expect((await delivered(ACCOUNTS.agent)).at(-1)).toMatchObject({
      type: "account/standing",
      version: 1,
    });
    const fresh = await runInDurableObject(
      stubOf("agent"),
      (_instance, state) =>
        state.storage.sql
          .exec<{ tokenId: string }>(
            "SELECT tokenId FROM Token WHERE revokedAt IS NULL AND kind = 'p'",
          )
          .one().tokenId,
    );
    expect((await asOwner("DELETE", "/tokens/" + fresh)).status).toBe(204);
    expect((await delivered(ACCOUNTS.agent)).at(-1)).toMatchObject({
      type: "account/standing",
      version: 2,
    });
  });
});

describe("the Account stream, started over", () => {
  const f = AGENTS_FIXTURES.mayStartOff;

  /** What a recovery puts back, of what these tests change: the stream's cursor and the version. */
  const moment = async (): Promise<() => Promise<void>> => {
    const kept = await runInDurableObject(stubOf("agent"), (_i, state) => {
      const { sql } = state.storage;
      return {
        cursor: sql
          .exec<{ lastSeq: number; acked: number; epoch: number }>(
            "SELECT lastSeq, acked, epoch FROM StreamCursor",
          )
          .one(),
        standing: sql
          .exec<{ version: number }>("SELECT version FROM AgentStanding")
          .one(),
      };
    });
    return async () => {
      await runInDurableObject(stubOf("agent"), (_i, state) => {
        const { sql } = state.storage;
        const { cursor, standing } = kept;
        sql.exec("DELETE FROM StreamEvent");
        sql.exec(
          "UPDATE StreamCursor SET lastSeq = ?, acked = ?, epoch = ?, standingSeq = NULL",
          cursor.lastSeq,
          cursor.acked,
          cursor.epoch,
        );
        sql.exec("UPDATE AgentStanding SET version = ?", standing.version);
      });
    };
  };
  const ended = async (at: number): Promise<number> => {
    const response = await stubOf("agent").fetch("https://auth/pitr/ended", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("api", "admin", { for: ACCOUNTS.admin })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ at }),
    });
    await response.text();
    return response.status;
  };
  /** Each delivery to the agent's home: its epoch, and its events. */
  const deliveries = async (): Promise<
    { readonly epoch: number; readonly events: readonly unknown[] }[]
  > =>
    (await sentTo(env.TenantDomain, "t" + ACCOUNTS.person)).flatMap((s) => {
      const body: object = Object(s.body) as object;
      const stream: unknown = Reflect.get(body, "stream");
      const events: unknown = Reflect.get(body, "events");
      return s.path === "/replication/deliver" &&
        Reflect.get(Object(stream) as object, "id") === ACCOUNTS.agent &&
        Array.isArray(events)
        ? [
            {
              epoch: Number(Reflect.get(Object(stream) as object, "epoch")),
              events,
            },
          ]
        : [];
    });
  const startOverNow = async (): Promise<void> => {
    await runInDurableObject(stubOf("agent"), (_i, state) =>
      state.storage.sql
        .exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'stream/start-over' RETURNING messageId",
        )
        .toArray(),
    );
    await runDurableObjectAlarm(stubOf("agent"));
  };

  it("tells the home what the account is after a recovery, once for each, and what changes next arrives", async () => {
    await makeWorld(f);
    const back = await moment();
    expect(await took()).toBe(204);
    await onTenant("version", 1);
    let epoch = 0;
    for (const held of [1, 3]) {
      await back();
      await onTenant("version", held);
      const before = (await deliveries()).length;
      const at = Date.now();
      // Again, as after an answer that was lost.
      expect([await ended(at), await ended(at)]).toEqual([204, 204]);
      const since = (await deliveries()).slice(before);
      // A second recovery to the same moment is a later run too.
      expect(since[0]?.epoch).toBeGreaterThan(epoch);
      epoch = since[0]?.epoch ?? 0;
      expect(since.map((d) => d.epoch)).toEqual(since.map(() => epoch));
      const events = since.flatMap((d) => d.events);
      expect(events.slice(0, 3)).toMatchObject([
        { seq: 1, type: "account/created", accountId: ACCOUNTS.agent },
        { seq: 2, type: "account/chain" },
        {
          seq: 3,
          type: "account/standing",
          // Past the home's.
          version: held + 1,
          state: "live",
        },
      ]);
      expect(
        events.filter(
          (e) => Reflect.get(Object(e) as object, "type") === "account/created",
        ),
      ).toHaveLength(1);
      // What's taken from it after that reaches the home.
      expect(await took()).toBe(204);
      expect((await deliveries()).at(-1)).toMatchObject({ epoch });
      expect((await deliveries()).at(-1)?.events.at(-1)).toMatchObject({
        type: "account/standing",
        version: held + 2,
      });
    }
  });

  it("numbers what its audit log says next above all it had sent, which the home takes for what it has", async () => {
    await makeWorld(f);
    const back = await moment();
    expect(await took()).toBe(204);
    const numbers = async (): Promise<number[]> =>
      await runInDurableObject(stubOf("agent"), (_i, state) =>
        state.storage.sql
          .exec<{ seq: number }>("SELECT seq FROM audit_log ORDER BY seq")
          .toArray()
          .map((r) => r.seq),
      );
    const sent = await numbers();
    expect(sent.length).toBeGreaterThan(0);
    await back();
    // Its log goes back too, to before the last entry, and so does what numbers the next.
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      const { sql } = state.storage;
      sql.exec("DROP TRIGGER audit_log_no_delete");
      sql.exec("DELETE FROM audit_out");
      sql.exec("DELETE FROM audit_log WHERE seq >= ?", sent.at(-1));
      sql.exec(
        "UPDATE sqlite_sequence SET seq = ? WHERE name = 'audit_log'",
        Number(sent.at(-1)) - 1,
      );
    });
    await onTenant("version", 1);
    const at = Date.now();
    expect(await ended(at)).toBe(204);
    expect(await took()).toBe(204);
    const next = (await numbers()).filter((seq) => !sent.includes(seq));
    expect(next.length).toBeGreaterThan(0);
    expect(Math.min(...next)).toBeGreaterThanOrEqual(at);
  });

  it("numbers nothing else it tells as it had before", async () => {
    await makeWorld(f);
    const listed = (): Promise<number> =>
      runInDurableObject(stubOf("agent"), (_i, state) =>
        Number(
          state.storage.sql
            .exec<{ n: number | null }>(
              "SELECT max(listedGeneration) AS n FROM SessionState",
            )
            .one().n,
        ),
      );
    const at = Date.now();
    expect(await ended(at)).toBe(204);
    expect(await listed()).toBeGreaterThanOrEqual(at);

    // Its person, whose agents and codespaces these are.
    await runInDurableObject(stubOf("person"), (_i, { storage: { sql } }) => {
      AgentsSql.setBlock(sql, 1_073_900_000, 1_073_900_099);
      // As many as a person keeps (caps.ts), for the route's rows.
      for (let n = 1; n <= 30; n++)
        sql.exec(
          "INSERT INTO Codespace (id, number, name, displayName, repoId, repoOwnerId, ref, setupCommit, size, idleMinutes, " +
            "retentionMinutes, createdAt, lastUsedAt, state, stateAt) VALUES (?, ?, ?, 'c', 9, 4, 'main', 'abc', " +
            "'standard-1', 30, 60, 0, 1, 'Available', 0)",
          "r" + String(n),
          n,
          "c-" + String(n),
        );
      // The organization has heard all of it.
      sql.exec("UPDATE CodespaceTold SET due = 0, toldId = 4");
    });
    const response = await stubOf("person").fetch("https://auth/pitr/ended", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("api", "admin", { for: ACCOUNTS.admin })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ at }),
    });
    await response.text();
    expect(response.status).toBe(204);
    const now = await runInDurableObject(
      stubOf("person"),
      (_i, { storage: { sql } }) => ({
        id: AgentsSql.takeId(sql),
        codespace: sql
          .exec<{ seq: number }>("SELECT min(seq) AS seq FROM Codespace")
          .one().seq,
        telling: sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'codespace/tell'")
          .toArray().length,
      }),
    );
    // The next agent asks the directory for a block.
    expect(now.id).toBeUndefined();
    expect(now.codespace).toBeGreaterThanOrEqual(at);
    expect(now.telling).toBe(1);
  });

  it("finds by itself that it went back, from a home that has applied more than it ever sent", async () => {
    await makeWorld(f);
    const back = await moment();
    expect(await took()).toBe(204);
    expect(await took()).toBe(204);
    await back();
    await onTenant("version", 2);
    // The home takes it for one it has, so it isn't said to have arrived.
    expect(await took()).toBe(503);
    await startOverNow();
    const last = (await deliveries()).findLast((d) =>
      d.events.some(
        (e) => Reflect.get(Object(e) as object, "type") === "account/standing",
      ),
    );
    expect(last?.epoch).toBeGreaterThan(0);
    expect(last?.events[2]).toMatchObject({
      type: "account/standing",
      version: 3,
    });
    // And when the home is on a later run than the one it went back to.
    await back();
    await onTenant("version", 3);
    expect(await took()).toBe(503);
    await startOverNow();
    expect((await deliveries()).at(-1)?.epoch).toBeGreaterThan(
      last?.epoch ?? 0,
    );
  });

  it("says so while the home can't be reached, and carries on", async () => {
    await makeWorld(f);
    const back = await moment();
    expect(await took()).toBe(204);
    await back();
    await onTenant("deliverFails", true);
    const at = Date.now();
    expect(await ended(at)).toBe(503);
    expect(await ended(at)).toBe(204);
    expect(await heldEvents()).toBe(0);
  });

  it("asks again when a version sent before the recovery reaches the home after it was asked", async () => {
    await makeWorld(f);
    const back = await moment();
    expect(await took()).toBe(204);
    await back();
    await onTenant("version", 0);
    await onTenant("lateVersion", 1);
    expect(await ended(Date.now())).toBe(503);
    const first = (await deliveries()).at(-1);
    expect(first?.events[2]).toMatchObject({ version: 1 });
    await startOverNow();
    const last = (await deliveries()).at(-1);
    expect(last?.epoch).toBeGreaterThan(first?.epoch ?? 0);
    expect(last?.events[2]).toMatchObject({
      type: "account/standing",
      version: 2,
    });
    expect(await heldEvents()).toBe(0);
  });

  it("takes the moment of the recovery, and nothing else", async () => {
    await makeWorld(f);
    expect(await ended(0)).toBe(422);
    expect(await ended(1.5)).toBe(422);
  });
});
