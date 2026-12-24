// Agents asleep on a Claude limit go on before its reset, where another on the same sign-in shows that it has lifted
// (githost#1049): from that one's answer, as its Account tells it, to the word on the queue each agent's Account hears
// (apps/auth/test/workerd/session.test.ts has what it does with it). Every value here is made up.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import type * as Inbound from "@githost/lib/inbound";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import * as LimitLiftedActor from "../src/tenant/limit-lifted/limit-lifted-actor.ts";
import { applyDirectory } from "./directory.ts";
import { ACCOUNTS as A } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const TENANT = "t" + String(A.person);
const FIRST = 2 ** 40 + 9_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const tenant = () => env.TenantDomain.getByName(TENANT);

const service = (
  iss: "auth" | "repo",
  purpose: string,
  forId: number | null,
): Promise<string> =>
  testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub: {
      kind: "service",
      purpose,
      ...(forId === null ? { anonymous: true as const } : { for: forId }),
    },
  });

async function ok(
  stub: { fetch(url: string, init: RequestInit): Promise<Response> },
  method: string,
  path: string,
  token: string,
  body: unknown = null,
): Promise<unknown> {
  const res = await stub.fetch("https://repo.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${String(res.status)} ${text}`);
  return text === "" ? null : JSON.parse(text);
}

const deliver = async (
  id: number,
  events: readonly Ingest.StreamEvent[],
): Promise<unknown> =>
  ok(
    tenant(),
    "POST",
    "/replication/deliver",
    await service("auth", "replication", null),
    { stream: { kind: "account", id }, events },
  );

/** The sign-in they share: the account's own. */
const MINE = { kind: "account", id: String(A.person) } as const;
const LAPTOP = { kind: "runner", id: "r7", of: A.person } as const;

let seqs: Map<number, number>;
const seqOf = (id: number): number => {
  const seq = (seqs.get(id) ?? 0) + 1;
  seqs.set(id, seq);
  return seq;
};

/** Agent `n`'s run: asleep on a limit until `until`, else at work. */
async function run(
  n: number,
  until: number | null,
  {
    since = Date.now() - 24 * HOUR,
    about = MINE,
    offline = false,
  }: {
    readonly since?: number;
    readonly about?: Ingest.AgentStopped["about"];
    readonly offline?: boolean;
  } = {},
): Promise<void> {
  const id = FIRST + n;
  if (!seqs.has(id))
    await deliver(id, [
      {
        type: "account/created",
        seq: seqOf(id),
        at: 10,
        accountId: id,
        login: "mona/a" + String(n),
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      {
        type: "account/chain",
        seq: seqOf(id),
        at: 11,
        accountId: id,
        chain: [A.person],
      },
    ]);
  await deliver(id, [
    {
      type: "account/run",
      seq: seqOf(id),
      at: Date.now(),
      accountId: id,
      state: until === null ? "running" : "asleep",
      since,
      session: "s" + String(id),
      resting: null,
      cause: until === null ? null : "limit",
      last: null,
      asks: null,
      asksAt: null,
      asksOn: null,
      asksRepo: null,
      asksThing: null,
      asksMachine: null,
      asksMachineName: null,
      answered: null,
      answeredAt: null,
      waits: true,
      goal: null,
      stopped: until === null ? null : { cause: "limit", about, since, until },
      offline: offline
        ? { account: A.person, computer: "laptop", since }
        : null,
    },
  ]);
}

/** Claude answered agent `n`, which had slept on the limit until `waited` when it came up. */
async function answered(
  n: number,
  waited: number | null,
  about: Ingest.AgentStopped["about"] = MINE,
  answeredAt = Date.now(),
): Promise<void> {
  const id = FIRST + n;
  await deliver(id, [
    {
      type: "account/answered",
      seq: seqOf(id),
      at: Date.now(),
      accountId: id,
      about,
      waited,
      answeredAt,
    },
  ]);
  await drain();
}

/** Every word put on the queue since last asked, as sent. */
let sent: Inbound.LimitPassedMessage[];
const told = (): number[] =>
  sent.splice(0).map(({ agentId }) => agentId - FIRST);

async function drain(): Promise<void> {
  for (let n = 0; n < 20 && (await runDurableObjectAlarm(tenant())); n++);
}

/** `ms` goes by, for what this aspect keeps. */
async function later(ms: number): Promise<void> {
  await runInDurableObject(
    tenant(),
    async (_i: unknown, { storage }: DurableObjectState) => {
      storage.sql.exec(
        "UPDATE limit_lifted SET answered_at = answered_at - ?, tried_at = tried_at - ?, told_at = told_at - ?",
        ms,
        ms,
        ms,
      );
      storage.sql.exec(
        "UPDATE actor_queue SET scheduled = scheduled - ?, heldUntil = heldUntil - ?, payload = CASE type WHEN 'limit/look' " +
          "THEN json_set(payload, '$.at', json_extract(payload, '$.at') - ?) ELSE payload END WHERE type LIKE 'limit/%'",
        ms,
        ms,
        ms,
      );
      await storage.setAlarm(Date.now());
    },
  );
  await drain();
}

beforeEach(async () => {
  await applyDirectory(env.directory);
  await ok(tenant(), "DELETE", "/", await service("auth", "delete", null));
  await ok(tenant(), "POST", "/", await service("auth", "construct", null), {
    tenantId: A.person,
    kind: "User",
    firstOwner: null,
  });
  seqs = new Map([[A.person, 1]]);
  await deliver(A.person, [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: A.person,
      login: "mona",
      kind: "User",
      ownerId: null,
      name: "Mona",
    },
  ]);
  sent = [];
  type Queue = typeof env.SessionMovedQueue;
  vi.spyOn(env.SessionMovedQueue, "send").mockImplementation(async (body) => {
    sent.push(body as Inbound.LimitPassedMessage);
    return {} as Awaited<ReturnType<Queue["send"]>>;
  });
  vi.spyOn(env.SessionMovedQueue, "sendBatch").mockImplementation(
    async (batch) => {
      sent.push(...[...batch].map((m) => m.body as Inbound.LimitPassedMessage));
      return {} as Awaited<ReturnType<Queue["sendBatch"]>>;
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a Claude limit that may have lifted", () => {
  const until = Date.now() + 48 * HOUR;

  it("has one of those waiting try, and the others go on once Claude answers it", async () => {
    for (const n of [1, 2, 3]) await run(n, until);
    await run(9, null);
    const at = Date.now();
    await answered(9, null, MINE, at);
    expect(sent).toEqual([
      { kind: "limit/passed", agentId: FIRST + 1, until, at },
    ]);
    expect(told()).toEqual([1]);
    await run(1, null, { since: Date.now() });
    await answered(1, until);
    expect(told()).toEqual([]);
    await later(LimitLiftedActor.HOLDS_MS);
    expect(told()).toEqual([2, 3]);
    // Each of them says the same as it gets through: nobody is told again.
    await run(2, null, { since: Date.now() });
    await answered(2, until);
    await later(LimitLiftedActor.HOLDS_MS);
    expect(told()).toEqual([]);
  });

  it("tells nobody where the one Claude answered is asleep on its limit again by then", async () => {
    for (const n of [1, 2, 3]) await run(n, until);
    await run(1, null, { since: Date.now() });
    // A small model answered, and then its own was refused.
    await answered(1, until);
    await run(1, until, { since: Date.now() });
    await later(LimitLiftedActor.HOLDS_MS);
    expect(told()).toEqual([]);
  });

  it("tells them all the same where the first send fails", async () => {
    for (const n of [1, 2, 3]) await run(n, until);
    await run(1, null, { since: Date.now() });
    await answered(1, until);
    vi.spyOn(env.SessionMovedQueue, "sendBatch").mockRejectedValueOnce(
      new Error("the queue is away"),
    );
    await later(LimitLiftedActor.HOLDS_MS);
    expect(told()).toEqual([]);
    // It's tried again after its backoff.
    await later(5 * MINUTE);
    expect(told()).toEqual([2, 3]);
  });

  it("has one try at the hour's end, where another got through within an hour of all being told", async () => {
    for (const n of [1, 2, 3, 4]) await run(n, until);
    await run(1, null, { since: Date.now() });
    await answered(1, until);
    await later(LimitLiftedActor.HOLDS_MS);
    expect(told()).toEqual([2, 3, 4]);
    // All refused; then the limit lifts, and one that its person wrote to gets through.
    for (const n of [2, 3, 4]) await run(n, until, { since: Date.now() - 1 });
    await run(2, null, { since: Date.now() });
    await answered(2, until);
    await later(30 * MINUTE);
    expect(told()).toEqual([]);
    // An hour goes by for their waits as well, which began before that answer.
    for (const n of [3, 4])
      await run(n, until, { since: Date.now() - 62 * MINUTE });
    await later(31 * MINUTE);
    expect(told()).toEqual([3]);
  });

  it("has the others go on where the one Claude answered had waited as they do", async () => {
    for (const n of [1, 2, 3]) await run(n, until);
    await run(1, null, { since: Date.now() });
    await answered(1, until);
    await later(LimitLiftedActor.HOLDS_MS);
    expect(told()).toEqual([2, 3]);
  });

  it("is tried once an hour at most, and again at the hour's end for an answer that came meanwhile", async () => {
    for (const n of [1, 2]) await run(n, until);
    await run(9, null);
    await answered(9, null);
    expect(told()).toEqual([1]);
    // Refused: asleep again, on the same reset.
    await run(1, until, { since: Date.now() });
    await answered(9, null);
    expect(told()).toEqual([]);
    await later(30 * MINUTE);
    expect(told()).toEqual([]);
    await later(31 * MINUTE);
    // The one refused began its new wait after that answer.
    expect(told()).toEqual([2]);
    // Nothing answered since: not tried again.
    await later(2 * HOUR);
    expect(told()).toEqual([]);
  });

  it("goes by whose sign-in it is, and by the reset", async () => {
    const other = until + HOUR;
    await run(1, until);
    await run(2, other);
    await run(3, until, { about: LAPTOP });
    await run(9, null);
    // One for each reset, on that sign-in alone.
    await answered(9, null);
    expect(told().toSorted((a, b) => a - b)).toEqual([1, 2]);
    await run(1, null, { since: Date.now() });
    await answered(1, until);
    await later(LimitLiftedActor.HOLDS_MS);
    expect(told()).toEqual([]);
  });

  it("isn't kept from a week's limit by many that each wait an hour of their own", async () => {
    await run(1, until);
    for (let n = 2; n <= 7; n++) await run(n, Date.now() + HOUR + n * MINUTE);
    await run(9, null);
    await answered(9, null);
    expect(told()).toContain(1);
  });

  it("leaves those who began to wait after that answer, and a wait that's nearly over", async () => {
    const answer = Date.now() - 10 * MINUTE;
    await run(1, until, { since: Date.now() });
    await run(2, Date.now() + 3 * MINUTE);
    await run(9, null);
    await answered(9, null, MINE, answer);
    expect(told()).toEqual([]);
  });

  it("passes over one on a computer that's offline, and one that never came up, which don't count", async () => {
    await run(1, until, { offline: true });
    for (const n of [2, 3, 4]) await run(n, until);
    await run(9, null);
    await answered(9, null);
    expect(told()).toEqual([2]);
    await later(LimitLiftedActor.COMES_UP_MS + 1);
    expect(told()).toEqual([3]);
    // That one came up, and was refused: it's the hour's try.
    await run(3, until, { since: Date.now() + 1 });
    await later(LimitLiftedActor.COMES_UP_MS + 1);
    expect(told()).toEqual([]);
  });

  it("keeps nothing of a limit once its reset has passed, whoever is heard from next", async () => {
    await run(1, until);
    await run(9, null);
    await answered(9, null);
    const kept = (): Promise<number> =>
      runInDurableObject(
        tenant(),
        (_i: unknown, { storage }: DurableObjectState) =>
          storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM limit_lifted")
            .one().n,
      );
    expect(await kept()).toBe(1);
    await runInDurableObject(
      tenant(),
      (_i: unknown, { storage }: DurableObjectState) => {
        storage.sql.exec("UPDATE limit_lifted SET until = 1");
      },
    );
    // On a sign-in nobody waits on.
    await answered(9, null, LAPTOP);
    expect(await kept()).toBe(0);
  });

  it("tells any number of them, a page at a time", async () => {
    const count = LimitLiftedActor.PAGE + 3;
    for (let n = 1; n <= count; n++) await run(n, until);
    await run(99, null, { since: Date.now() });
    await answered(99, until);
    await later(LimitLiftedActor.HOLDS_MS);
    expect(new Set(told()).size).toBe(count);
  });
});
