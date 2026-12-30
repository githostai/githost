// The RunnerQueue Domain itself: every contract fixture replayed against it, and what the queue
// promises: jobs in order one at a time per agent, the capacity, a wake asked for many times queued
// once, leases that lapse and fail, sessions moved by answers and reconciles, every move the runner
// made reaching the outbox and sent in seq order (and kept when the send fails), the channel's
// ready frame, and who may call what.
//
// The ports are fakes, so each send and each Tenant read is visible. The world is built through the
// routes, except the fixtures' running session and queued wake, which only a runner's answers and a
// generated id could make: those two rows are written directly.
import type { CannotStart } from "@githost/lib/cannot-start";
import {
  COMMAND_STOPPED,
  GITHOST_AWAY,
  GOAL_UNASKED,
} from "@githost/lib/causes";
import type { DeletedWith } from "@githost/lib/codespace-deleted";
import { devcontainerStart } from "@githost/lib/devcontainer";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import * as KeyPlace from "@githost/lib/key-place";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  SqlStorage,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import * as BootActor from "../src/runner-queue/boot/boot-actor.ts";
import * as BootSql from "../src/runner-queue/boot/boot-sql.ts";
import * as RunnerSql from "../src/runner-queue/runner-queue-sql.ts";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as ForgetActor from "../src/runner-queue/boot/forget-actor.ts";
import * as AnswerActor from "../src/runner-queue/jobs/answer-actor.ts";
import * as JobsOps from "../src/runner-queue/jobs/jobs-ops.ts";
import * as JobsSql from "../src/runner-queue/jobs/jobs-sql.ts";
import * as UnansweredActor from "../src/runner-queue/jobs/unanswered-actor.ts";
import * as UntakenActor from "../src/runner-queue/jobs/untaken-actor.ts";
import * as LinkActor from "../src/runner-queue/link/link-actor.ts";
import * as LinkOps from "../src/runner-queue/link/link-ops.ts";
import * as ToldActor from "../src/runner-queue/link/told-actor.ts";
import * as RunnerQueueParse from "../src/runner-queue/runner-queue-parse.ts";
import * as RunnerQueueSql from "../src/runner-queue/runner-queue-sql.ts";
import type * as Ctx from "../src/runner-queue/runner-queue-context.ts";
import { portsFromEnv } from "../src/runner-queue/runner-queue-ports.ts";
import type { RunnerQueueDomain } from "../src/runner-queue/runner-queue-domain.ts";
import type * as RunnerQueue from "../src/runner-queue/runner-queue.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as OutboxActor from "../src/runner-queue/outbox/outbox-actor.ts";
import * as OutboxSql from "../src/runner-queue/outbox/outbox-sql.ts";
import * as SessionsOps from "../src/runner-queue/sessions/sessions-ops.ts";
import * as SessionsSql from "../src/runner-queue/sessions/sessions-sql.ts";
import { expectFixtureAnswer } from "./domain-replay.ts";
import { ACCOUNTS, type Caller } from "./fixtures/fixture.ts";
import { RUNNER_QUEUE_FIXTURES } from "./fixtures/runner-queue.ts";
import { TEST_KEYS } from "./keys.ts";
import { rowsOf } from "./rows-of.ts";
import { RUNNER_QUEUE_ROUTES } from "../src/runner-queue/runner-queue-routes.ts";
import { testSeal } from "./seal.ts";

const A = ACCOUNTS;

interface Fakes {
  readonly sent: Inbound.SessionMovedMessage[];
  /** Each send's message count, in turn. */
  readonly batches: number[];
  readonly disks: Inbound.RunnerDiskMessage[];
  readonly links: Inbound.RunnerLinkMessage[];
  readonly said: Inbound.RunnerSaidMessage[];
  readonly removed: Inbound.RunnerRemovedMessage[];
  readonly keys: Inbound.RunnerKeyMessage[];
  /** What a keys object was told of a key given: `a5.7 901 set`. */
  readonly there: string[];
  readonly backs: Inbound.RunnerBackMessage[];
  readonly helds: Inbound.RunnerHeldMessage[];
  /** The waiting starts whose agents' Accounts were asked whether they're still wanted. */
  readonly stands: Inbound.RunnerStandsMessage[];
  /** Whom its person's Stop holds in a codespace, each time that was said. */
  readonly holds: Inbound.RunnerCodespaceHeldMessage[];
  /** Whether its disk can be saved, each time that was said. */
  readonly unsaved: Inbound.RunnerCodespaceUnsavedMessage[];
  readonly machines: (
    | Inbound.RunnerMachineMessage
    | Inbound.RunnerCodespaceMessage
  )[];
  readonly reads: string[];
  readonly boots: Ctx.Boot[];
  readonly forgets: Ctx.Boot[];
  /** What was asked of a retired agent's downloads. */
  readonly lefts: (readonly ["read" | "drop", string, string | undefined])[];
  readonly idles: Ctx.Boot[];
  /** Whether the engine takes the next idle limits. */
  idleTaken: boolean;
  /** What the machine says to being asked to stop. */
  downSays: (() => Response) | undefined;
  /** Whether the engine takes the next forgets. */
  forgot: boolean;
  /** The end of its run the engine says then, when nobody has. */
  forgotRan: RunnerQueue.Ran | undefined;
  /** What the next boots answer. */
  booted: Ctx.Booted;
  failSends: boolean;
  orgOwners: Map<number, readonly number[]>;
  /** Minutes charged: the payer, and the charge. */
  charges: { tenantId: number; body: unknown }[];
  /** What the payer's Tenant says to a container's start: null, or why not. */
  minutesRefused: string | null;
  /** The refusal is the monthly limit on cloud machines: the Tenant says when it's lifted. */
  limited: boolean;
  /** When the Tenant says that limit is reached. */
  limitedAt: number | null;
  admits: number[];
  /** Whether the payer's places are all taken, or its Tenant doesn't answer; each ask, as it came. */
  placesFull: boolean;
  placesAway: boolean;
  placeAsks: { holds: boolean; wants: boolean }[];
  /** What else happens while an ask for a place is under way. */
  asksPlace: (() => Promise<void>) | undefined;
  /** The machine the last ask for a place named. */
  machineAsked: unknown;
}

function fakes(): Fakes & { readonly ports: Ctx.Ports } {
  const f: Fakes = {
    sent: [],
    batches: [],
    disks: [],
    links: [],
    said: [],
    removed: [],
    keys: [],
    there: [],
    backs: [],
    helds: [],
    stands: [],
    machines: [],
    holds: [],
    unsaved: [],
    reads: [],
    boots: [],
    forgets: [],
    lefts: [],
    idles: [],
    idleTaken: true,
    downSays: undefined,
    booted: { kind: "up", error: null },
    forgot: true,
    forgotRan: undefined,
    failSends: false,
    orgOwners: new Map(),
    charges: [],
    minutesRefused: null,
    limited: false,
    limitedAt: null,
    admits: [],
    placesFull: false,
    placesAway: false,
    asksPlace: undefined,
    placeAsks: [],
    machineAsked: undefined,
  };
  return {
    ...f,
    get failSends() {
      return f.failSends;
    },
    set failSends(v: boolean) {
      f.failSends = v;
    },
    get forgot() {
      return f.forgot;
    },
    set forgot(v: boolean) {
      f.forgot = v;
    },
    get forgotRan() {
      return f.forgotRan;
    },
    set forgotRan(v: RunnerQueue.Ran | undefined) {
      f.forgotRan = v;
    },
    get idleTaken() {
      return f.idleTaken;
    },
    set idleTaken(v: boolean) {
      f.idleTaken = v;
    },
    get booted() {
      return f.booted;
    },
    get machineAsked() {
      return f.machineAsked;
    },
    get asksPlace() {
      return f.asksPlace;
    },
    set asksPlace(v: (() => Promise<void>) | undefined) {
      f.asksPlace = v;
    },
    get placesAway() {
      return f.placesAway;
    },
    set placesAway(v: boolean) {
      f.placesAway = v;
    },
    get placesFull() {
      return f.placesFull;
    },
    set placesFull(v: boolean) {
      f.placesFull = v;
    },
    get minutesRefused() {
      return f.minutesRefused;
    },
    set minutesRefused(v: string | null) {
      f.minutesRefused = v;
    },
    get limited() {
      return f.limited;
    },
    set limited(v: boolean) {
      f.limited = v;
    },
    get limitedAt() {
      return f.limitedAt;
    },
    set limitedAt(v: number | null) {
      f.limitedAt = v;
    },
    set booted(v: Ctx.Booted) {
      f.booted = v;
    },
    set downSays(v: (() => Response) | undefined) {
      f.downSays = v;
    },
    ports: {
      async machine(runner, op) {
        if (op === "down" && f.downSays !== undefined) return f.downSays();
        return Response.json({ runner, op });
      },
      async left(runner, name) {
        f.lefts.push(["read", runner.runnerId, name]);
        return new Response("the zip");
      },
      async dropLeft(runner, name) {
        f.lefts.push(["drop", runner.runnerId, name]);
        return new Response(null, { status: 204 });
      },
      async forget(runner) {
        f.forgets.push(runner);
        return f.forgot ? { ran: f.forgotRan } : undefined;
      },
      async idle(runner) {
        f.idles.push(runner);
        return f.idleTaken;
      },
      async boot(runner) {
        f.boots.push(runner);
        return f.booted;
      },
      async sendMoves(messages) {
        if (f.failSends) throw new Error("queue unavailable");
        f.batches.push(messages.length);
        f.sent.push(...messages);
      },
      async sendDisk(message) {
        if (f.failSends) throw new Error("queue unavailable");
        f.disks.push(message);
      },
      async sendMachine(message) {
        if (f.failSends) throw new Error("queue unavailable");
        if (message.kind === "runner/codespace-held") f.holds.push(message);
        else if (message.kind === "runner/codespace-unsaved")
          f.unsaved.push(message);
        else f.machines.push(message);
      },
      async sendLink(message) {
        if (f.failSends) throw new Error("queue unavailable");
        f.links.push(message);
      },
      async tellName() {},
      async sendSaid(message) {
        if (f.failSends) throw new Error("queue unavailable");
        f.said.push(message);
      },
      async sendAnswer(message) {
        if (f.failSends) throw new Error("queue unavailable");
        if (message.kind === "runner/key") f.keys.push(message);
        else f.removed.push(message);
      },
      async keyThere(key, agentId, notSet) {
        if (f.failSends) throw new Error("keys object unavailable");
        f.there.push(
          [KeyPlace.formatKeyId(key), agentId, notSet ?? "set"].join(" "),
        );
      },
      async sendBacks(messages) {
        if (f.failSends) throw new Error("queue unavailable");
        f.backs.push(...messages);
      },
      async sendHelds(messages) {
        if (f.failSends) throw new Error("queue unavailable");
        f.helds.push(...messages);
      },
      async sendStands(messages) {
        if (f.failSends) throw new Error("queue unavailable");
        f.stands.push(...messages);
      },
      async orgOwners(orgId, ids) {
        f.reads.push("owners " + String(orgId));
        const owners = f.orgOwners.get(orgId) ?? [];
        return ids.filter((id) => owners.includes(id));
      },
      async askPlace(_tenantId, holder, ask) {
        f.placeAsks.push({ holds: ask.holds, wants: ask.wants });
        f.machineAsked = ask.machine;
        await f.asksPlace?.();
        if (f.placesAway) return undefined;
        return {
          granted: ask.wants && !f.placesFull ? [holder] : [],
          places: 2,
          taken: f.placesFull ? 2 : 1,
          until: Date.now() + 15 * 60_000,
          limitedAt: f.limitedAt,
        };
      },
      async admitMinutes(tenantId) {
        f.admits.push(tenantId);
        return f.minutesRefused === null
          ? null
          : new HttpError({
              status: 403,
              type: "over-limit",
              message: f.minutesRefused,
              planLimit: {
                code: f.limited ? "machine_time_limit" : "ci_minutes_limit",
                account: "ann",
                plan: null,
                setBy: f.limited ? "site" : "plan",
                used: 1,
                included: 1,
                refusedAt: 1,
                until: null,
                page: null,
              },
            });
      },
      async chargeMinutes(tenantId, body) {
        if (f.failSends) throw new Error("tenant unavailable");
        f.charges.push({ tenantId, body });
      },
    },
  };
}

const user = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});

const agentClaims = (
  id: number,
  owner: number,
  grantVersion: number,
): Sealed => ({
  kind: "claims",
  claims: {
    kind: "agent",
    id,
    login: "a" + String(id),
    owner,
    chain: [],
    token: null,
    credential: { kind: "token", id: "t-agent", expiresAt: null },
    session: null,
    grantVersion,
  },
});

/** Claims a test seals as they are, for what the fixture callers don't name. */
interface Sealed {
  readonly kind: "claims";
  readonly claims: Parameters<typeof testSeal>[0]["sub"];
}

async function sealOf(caller: Caller | Sealed): Promise<string | null> {
  if ("claims" in caller)
    return testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: caller.claims,
    });
  switch (caller.kind) {
    case "anonymous":
      return null;
    case "seal":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: user(A[caller.as]),
      });
    case "runner":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "runner",
          runner: caller.runner,
          owner: A[caller.owner],
          queues: [],
        },
      });
    case "service":
      return testSeal({
        iss: caller.iss,
        key:
          caller.iss === "repo" ? TEST_KEYS.repoPrivate : TEST_KEYS.authPrivate,
        sub: {
          kind: "service",
          purpose: caller.purpose,
          ...(caller.for === null
            ? { anonymous: true as const }
            : { for: A[caller.for] }),
        },
      });
    default:
      return null;
  }
}

async function call(
  object: string,
  method: string,
  path: string,
  caller: Caller | Sealed,
  body: unknown = null,
  headers: Record<string, string> = {},
): Promise<Response> {
  const seal = await sealOf(caller);
  return env.RunnerQueueDomain.getByName(object).fetch(
    "https://queue.local" + path,
    {
      method,
      headers: {
        ...headers,
        ...(seal === null ? {} : { Authorization: "Bearer " + seal }),
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    },
  );
}

async function ok(
  object: string,
  method: string,
  path: string,
  caller: Caller | Sealed,
  body: unknown = null,
): Promise<unknown> {
  const res = await call(object, method, path, caller, body);
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      method + " " + path + " → " + String(res.status) + " " + text,
    );
  return text === "" ? null : JSON.parse(text);
}

const runnerSeal: Caller = { kind: "runner", runner: "rn1", owner: "person" };
const person: Caller = { kind: "seal", as: "person" };
const session = (purpose: string): Caller => ({
  kind: "service",
  iss: "auth",
  purpose,
  for: null,
});
/** auth's seal for one account, by its id. */
const acting = (purpose: string, id: number): Sealed => ({
  kind: "claims",
  claims: { kind: "service", purpose, for: id },
});
const RN1 = "rrn1";

const agent: RunnerQueue.JobAgent = {
  login: "mona-agent",
  name: "mona-agent",
  email: "mona-agent@agents.githost.test",
  budget: false,
};

/** Wipe a queue and give it fresh fakes, before anything else touches it. */
async function fresh(name: string): Promise<ReturnType<typeof fakes>> {
  const f = fakes();
  const stub = env.RunnerQueueDomain.getByName(name);
  await runInDurableObject(
    stub,
    async (instance: RunnerQueueDomain, state: DurableObjectState) => {
      await state.storage.deleteAll();
      // A socket a test left open would be handed the next test's jobs. Marked gone as githost's own closes are
      // (link-ops.ts shut): one nobody holds is heard to close seconds later, and a later test's computer would
      // have left then, with the job it took back in line.
      for (const ws of state.getWebSockets())
        try {
          ws.serializeAttachment({
            ...Object(ws.deserializeAttachment()),
            gone: true,
          });
          ws.close(1000, "test over");
        } catch {
          // Closing already.
        }
      instance.context = undefined;
      instance.schema.forget();
      instance.ports = f.ports;
      instance.askedAt = undefined;
    },
  );
  return f;
}

/** auth's claim as a computer collects its credential: what constructs its queue (join-ops.ts). */
const joined = (owner: "person" | "org" = "person"): Caller => ({
  kind: "service",
  iss: "auth",
  purpose: "runner-joined",
  for: owner,
});

async function register(name: string, capacity: number): Promise<void> {
  await ok(name, "POST", "/", joined(), {
    runnerId: name.slice(1),
    ownerId: A.person,
    ownerType: "User",
    name: "studio",
    kind: "local",
    capacity,
  });
}

/** The fixtures' world: rn1 (capacity 2), s-1 running for person's agent, and the wake j-1 queued. */
async function buildWorld(): Promise<ReturnType<typeof fakes>> {
  await fresh("rrn2");
  const f = await fresh(RN1);
  await register(RN1, 2);
  await runInDurableObject(
    env.RunnerQueueDomain.getByName(RN1),
    (_instance: RunnerQueueDomain, state: DurableObjectState) => {
      const sql = state.storage.sql;
      SessionsSql.insertSession(sql, {
        id: "s-1",
        agentId: A.agent,
        agentLogin: "mona-agent",
        state: "running",
        since: 0,
        why: null,
      });
      SessionsSql.setNativeId(sql, "s-1", "n-1");
      JobsSql.insertJob(
        sql,
        {
          id: "j-1",
          agentId: A.agent,
          spec: { kind: "wake", agent, session: "s-1" },
        },
        0,
      );
    },
  );
  return f;
}

/** The rows a report writes in the object, alarm and outbox included. */
function written(report: RunnerQueue.Report): Promise<number> {
  return runInDurableObject(
    env.RunnerQueueDomain.getByName(RN1),
    (instance: RunnerQueueDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("no queue");
      const cursors: { readonly rowsWritten: number }[] = [];
      const sql = new Proxy(context.sql, {
        get(target, key, receiver) {
          if (key !== "exec")
            return Reflect.get(target, key, receiver) as unknown;
          return (query: string, ...bindings: unknown[]) => {
            const cursor = target.exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          };
        },
      });
      const counted = { ...context, sql };
      context.storage.transactionSync(() =>
        SessionsOps.reconcile(counted, report, Date.now()),
      );
      // What it heard, and the row as it now stands, it holds: the next request reads them.
      instance.context = {
        ...context,
        heard: counted.heard,
        reconciled: counted.reconciled,
        entity: counted.entity,
      };
      return cursors.reduce((n, c) => n + c.rowsWritten, 0);
    },
  );
}

describe("the RunnerQueue against its contract fixtures", () => {
  beforeEach(async () => {
    await buildWorld();
  });
  for (const [key, f] of Object.entries(RUNNER_QUEUE_FIXTURES))
    it(key + ": " + f.name, async () => {
      await expectFixtureAnswer(
        f,
        await call(f.object.name, f.method, f.path, f.caller, f.body),
      );
    });
});

const start = (
  sessionId: string,
  agentId: number,
  login: string,
): RunnerQueue.EnqueueBody => ({
  spec: {
    kind: "start",
    agent: { login, name: login, email: login + "@x.test", budget: false },
    session: sessionId,
  },
  agentId,
  ownerId: A.person,
});

async function take(): Promise<RunnerQueue.Job | null> {
  const answer = await ok(RN1, "POST", "/jobs/take", runnerSeal);
  const job: unknown = Reflect.get(Object(answer), "job");
  if (job === null) return null;
  const id: unknown = Reflect.get(Object(job), "id");
  const kind: unknown = Reflect.get(Object(job), "kind");
  const sessionId: unknown = Reflect.get(Object(job), "session");
  const askedAt: unknown = Reflect.get(Object(job), "asked_at");
  if (
    typeof id !== "string" ||
    typeof kind !== "string" ||
    typeof sessionId !== "string"
  )
    throw new Error("not a job: " + JSON.stringify(job));
  return {
    id,
    kind: kind === "start" ? "start" : kind === "stop" ? "stop" : "wake",
    agent,
    session: sessionId,
    lease_until: 0,
    ...(typeof askedAt === "string" ? { asked_at: askedAt } : {}),
  };
}

/** Run the queue's alarm now (the outbox's send). */
async function drain(): Promise<void> {
  await runInDurableObject(
    env.RunnerQueueDomain.getByName(RN1),
    async (instance: RunnerQueueDomain) => {
      await instance.alarm();
    },
  );
}

/** What a use cost is within what it declares. */
function within(
  type: string,
  used: { read: number; written: number },
  rows: { read: number; written: number } | undefined,
): void {
  console.log(type, used, "declared", rows);
  if (rows === undefined) throw new Error(type + " declares no rows");
  expect(used.read).toBeLessThanOrEqual(rows.read);
  expect(used.written).toBeLessThanOrEqual(rows.written);
}

/** As many copies of a table's first row as `many`, each changed by `change`. */
function copies(
  sql: SqlStorage,
  table: string,
  many: number,
  change: (i: number) => Record<string, SqlStorageValue>,
): void {
  const row = sql.exec("SELECT * FROM " + table + " LIMIT 1").one();
  for (let i = 0; i < many; i++) {
    const copy = { ...row, ...change(i) };
    const names = Object.keys(copy);
    sql.exec(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
      ...Object.values(copy),
    );
  }
}

/**
 * Done jobs and ended sessions past their keeping, as many as an answer's prunes can take and more:
 * copies of the queue's first job (done) and first session (ended a month and more ago).
 */
function pastKeeping(sql: SqlStorage): void {
  copies(sql, "jobs", JobsSql.KEEP_DONE + 60, (i) => ({
    seq: 1000 + i,
    job_id: "old-" + String(i),
    session: "old-" + String(i),
    state: "done",
    done_at: 1,
    lease_until: null,
  }));
  copies(sql, "sessions", 60, (i) => ({
    session_id: "old-" + String(i),
    agent_id: 5000 + i,
    state: "ended",
    since: 1,
  }));
}

describe("jobs", () => {
  it("runs an agent's jobs one at a time, and starts only while there's room", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("b-1", 902, "bob"),
    );
    const first = await take();
    expect(first?.session).toBe("a-1");
    // capacity 1, a start leased: bob's start waits.
    expect(await take()).toBeNull();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    // a-1 running fills the place.
    expect(await take()).toBeNull();
    // Ann's stop goes first, though bob's start was queued earlier, and his start only once a-1 has ended: until
    // then it runs there, and its runner would refuse another (githost/program#474).
    await ok(RN1, "POST", "/jobs", session("session"), {
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "a-1",
      },
      agentId: 901,
      ownerId: A.person,
    });
    const stop = await take();
    expect(stop?.kind).toBe("stop");
    expect(await take()).toBeNull();
    await ok(RN1, "POST", "/jobs/" + (stop?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
    });
    expect((await take())?.session).toBe("b-1");
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent.map((m) => [m.session, m.state])).toEqual([
      ["a-1", "running"],
      ["a-1", "ended"],
    ]);
    expect(f.sent.map((m) => m.seq)).toEqual(
      [...f.sent.map((m) => m.seq)].toSorted((x, y) => x - y),
    );
  });

  it("carries an agent's Remote Control and other models on its job, only when they're what they should be", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const ann = start("a-1", 901, "ann");
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...ann,
      spec: {
        ...ann.spec,
        agent: {
          ...ann.spec.agent,
          remote_control: true,
          small_model: "claude-sonnet-5-5",
          fallback_model: "claude-opus-5-5",
        },
      },
    });
    const bob = start("b-1", 902, "bob");
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...bob,
      spec: {
        ...bob.spec,
        agent: {
          ...bob.spec.agent,
          remote_control: "yes",
          small_model: "--dangerously-skip-permissions",
          fallback_model: "--dangerously-skip-permissions",
        },
      },
    });
    const agentOf = async (): Promise<unknown> =>
      Reflect.get(
        Object(
          Reflect.get(
            Object(await ok(RN1, "POST", "/jobs/take", runnerSeal)),
            "job",
          ),
        ),
        "agent",
      );
    expect(await agentOf()).toMatchObject({
      login: "ann",
      remote_control: true,
      small_model: "claude-sonnet-5-5",
      fallback_model: "claude-opus-5-5",
    });
    expect(await agentOf()).toEqual({
      login: "bob",
      name: "bob",
      email: "bob@x.test",
      budget: false,
    });
  });

  it("sets the machine's idle timeout as a job is taken: 0 under Remote Control, githostd's own otherwise", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const ann = start("a-1", 901, "ann");
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...ann,
      spec: {
        ...ann.spec,
        agent: { ...ann.spec.agent, remote_control: true },
        // A caller's own value is never taken: githost decides it from one rule (jobs/idle-timeout.ts).
        idle_timeout_minutes: 30,
      },
    });
    const bob = start("b-1", 902, "bob");
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...bob,
      spec: { ...bob.spec, idle_timeout_minutes: 0 },
    });
    const takeJob = async (): Promise<unknown> =>
      Reflect.get(
        Object(await ok(RN1, "POST", "/jobs/take", runnerSeal)),
        "job",
      );
    expect(await takeJob()).toMatchObject({
      agent: { login: "ann" },
      idle_timeout_minutes: 0,
    });
    expect(await takeJob()).not.toHaveProperty("idle_timeout_minutes");
  });

  it("queues a wake asked for many times once", async () => {
    await buildWorld();
    const wake = {
      spec: { kind: "wake", agent, session: "s-1" },
      agentId: A.agent,
      ownerId: A.person,
    };
    const one = await ok(RN1, "POST", "/jobs", session("wake"), wake);
    const two = await ok(RN1, "POST", "/jobs", session("wake"), wake);
    expect(one).toEqual({ jobId: "j-1" });
    expect(two).toEqual({ jobId: "j-1" });
  });

  it("refuses a second live session for an agent, and a job for another owner's agent", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const busy = await call(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-2", 901, "ann"),
    );
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ type: "busy" });
    const other = await call(RN1, "POST", "/jobs", session("session"), {
      ...start("c-1", 903, "cy"),
      ownerId: A.stranger,
    });
    expect(await other.json()).toMatchObject({ type: "wrong-owner" });
  });

  it("answers the same session's start asked again with its job, taken or with the queue full; another agent's is refused", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const first = await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    // Its sender's retry, after an answer lost on the way: the same job, nothing queued again.
    expect(
      await ok(
        RN1,
        "POST",
        "/jobs",
        session("session"),
        start("a-1", 901, "ann"),
      ),
    ).toEqual(first);
    expect(await take()).toMatchObject({ kind: "start", session: "a-1" });
    expect(
      await ok(
        RN1,
        "POST",
        "/jobs",
        session("session"),
        start("a-1", 901, "ann"),
      ),
    ).toEqual(first);
    // The first try counts toward the limits; its retry is never refused by them.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_instance: RunnerQueueDomain, state: DurableObjectState) => {
        for (let i = 0; i < JobsSql.MAX_OPEN_JOBS; i++)
          JobsSql.insertJob(
            state.storage.sql,
            {
              id: "seed-job-" + String(i),
              agentId: 10_000 + i,
              spec: { kind: "wake", agent, session: "seed-" + String(i) },
            },
            i,
          );
      },
    );
    expect(
      await ok(
        RN1,
        "POST",
        "/jobs",
        session("session"),
        start("a-1", 901, "ann"),
      ),
    ).toEqual(first);
    expect(
      await runInDurableObject(
        env.RunnerQueueDomain.getByName(RN1),
        (_instance: RunnerQueueDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec("SELECT job_id FROM jobs WHERE session = 'a-1'")
            .toArray().length,
      ),
    ).toBe(1);
    // The same session id for another agent isn't a retry.
    const other = await call(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 902, "bo"),
    );
    expect(other.status).toBe(409);
  });

  it("refuses by name, naming the cap, a start past MAX_LIVE_SESSIONS and a job past MAX_OPEN_JOBS", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const seed = (sessions: number, jobs: number): Promise<void> =>
      runInDurableObject(
        env.RunnerQueueDomain.getByName(RN1),
        (_instance: RunnerQueueDomain, state: DurableObjectState) => {
          const sql = state.storage.sql;
          for (let i = 0; i < sessions; i++)
            SessionsSql.insertSession(sql, {
              id: "seed-" + String(i),
              agentId: 10_000 + i,
              agentLogin: "seed-" + String(i),
              state: "asleep",
              since: i,
              why: null,
            });
          for (let i = 0; i < jobs; i++)
            JobsSql.insertJob(
              sql,
              {
                id: "seed-job-" + String(i),
                agentId: 10_000 + i,
                spec: { kind: "wake", agent, session: "seed-" + String(i) },
              },
              i,
            );
        },
      );
    await seed(SessionsSql.MAX_LIVE_SESSIONS, 0);
    const sessions = await call(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    expect(sessions.status).toBe(409);
    const sessionsBody: unknown = await sessions.json();
    expect(sessionsBody).toMatchObject({ type: "sessions-full" });
    expect(String(Reflect.get(Object(sessionsBody), "message"))).toContain(
      String(SessionsSql.MAX_LIVE_SESSIONS) + " sessions",
    );
    await seed(0, JobsSql.MAX_OPEN_JOBS);
    const jobs = await call(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "wake", agent, session: "seed-0" },
      agentId: 10_000,
      ownerId: A.person,
    });
    expect(jobs.status).toBe(409);
    const jobsBody: unknown = await jobs.json();
    expect(jobsBody).toMatchObject({ type: "jobs-full" });
    expect(String(Reflect.get(Object(jobsBody), "message"))).toContain(
      String(JobsSql.MAX_OPEN_JOBS) + " jobs waiting",
    );
    // A stop is never refused for them, and goes ahead of every other agent's jobs.
    const stop = await call(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "stop", agent, session: "seed-7" },
      agentId: 10_007,
      ownerId: A.person,
    });
    expect(stop.status).toBe(201);
    expect(await take()).toMatchObject({ kind: "stop", session: "seed-7" });
  });

  const ofAnn = (
    spec: Omit<RunnerQueue.JobSpec, "agent">,
  ): RunnerQueue.EnqueueBody => ({
    ...start("", 901, "ann"),
    spec: { agent: start("", 901, "ann").spec.agent, ...spec },
  });
  const send = (body: RunnerQueue.EnqueueBody): Promise<unknown> =>
    ok(RN1, "POST", "/jobs", session("session"), body);

  it("ends a session stopped before its start was taken, without starting it", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await send(ofAnn({ kind: "resume", session: "a-1", native_id: "n-9" }));
    await send(ofAnn({ kind: "stop", session: "a-1" }));
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "ended", why: "stopped", nativeId: "n-9" },
    ]);
  });

  it("stops the old session when a renewal is stopped before it was taken", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await send(start("a-1", 901, "ann"));
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-1",
    });
    await send(ofAnn({ kind: "fresh", session: "a-2", ends: "a-1" }));
    await send(ofAnn({ kind: "stop", session: "a-2" }));
    const stop = await take();
    expect(stop).toMatchObject({ kind: "stop", session: "a-1" });
    await ok(RN1, "POST", "/jobs/" + (stop?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
    });
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "running" },
      { session: "a-2", state: "ended", why: "stopped" },
      { session: "a-1", state: "ended", why: "stopped" },
    ]);
  });

  it("says whether a restarted session went on with the conversation it ended (githost#888)", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await send(start("a-1", 901, "ann"));
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-1",
    });
    const restart = async (
      session: string,
      ends: string,
      answer: { native_id: string; resumed?: boolean },
    ): Promise<void> => {
      await send(
        ofAnn({
          kind: "fresh",
          session,
          ends,
          resumes: ends,
          native_id: "n-1",
        }),
      );
      const taken = await ok(RN1, "POST", "/jobs/take", runnerSeal);
      expect(taken).toMatchObject({
        job: { kind: "fresh", session, ends, resumes: ends, native_id: "n-1" },
      });
      const id = String(
        Reflect.get(Object(Reflect.get(Object(taken), "job")), "id"),
      );
      await ok(RN1, "POST", "/jobs/" + id + "/ack", runnerSeal, {
        ok: true,
        ...answer,
      });
    };
    await restart("a-2", "a-1", { native_id: "n-1", resumed: true });
    // A runner too old to go on with it starts a new conversation, and doesn't say why.
    await restart("a-3", "a-2", { native_id: "n-2" });
    await drain();
    const running = f.sent.filter((one) => one.state === "running");
    expect(running).toMatchObject([
      { session: "a-1" },
      { session: "a-2", why: "resumed" },
      {
        session: "a-3",
        why: "fresh: the githost-runner there is too old to go on with a conversation it ends",
      },
    ]);
  });

  it("stops a sleeping session whose wake waits for room, once however often it's asked", async () => {
    await buildWorld();
    const stop = {
      spec: { kind: "stop", agent, session: "s-1" },
      agentId: A.agent,
      ownerId: A.person,
    };
    const one = await ok(RN1, "POST", "/jobs", session("session"), stop);
    expect(await ok(RN1, "POST", "/jobs", session("session"), stop)).toEqual(
      one,
    );
    expect(await take()).toMatchObject({ kind: "stop", session: "s-1" });
    expect(await take()).toBeNull();
  });

  it("tells a computer that's back that its agent moved, and a new session where the last one's work was saved (githost#237)", async () => {
    await buildWorld();
    const queue = (spec: Record<string, unknown>): Promise<unknown> =>
      ok(RN1, "POST", "/jobs", session("session"), {
        spec: { agent, ...spec },
        agentId: A.agent,
        ownerId: A.person,
      });
    // The job whole, as its runner reads it.
    const handed = async (): Promise<unknown> =>
      Reflect.get(
        Object(await ok(RN1, "POST", "/jobs/take", runnerSeal)),
        "job",
      );
    await queue({ kind: "stop", session: "s-1", moved: true });
    const stop = await handed();
    expect(stop).toMatchObject({ kind: "stop", moved: true });
    await ok(
      RN1,
      "POST",
      "/jobs/" + String(Reflect.get(Object(stop), "id")) + "/ack",
      runnerSeal,
      { ok: true },
    );
    const saved = [{ repo: "ann/site", ref: "ended/ann/scout/1" }];
    await queue({
      kind: "start",
      session: "s-2",
      stopped_on: { session: "s-1", saved, unsaved: true },
    });
    expect(await handed()).toMatchObject({
      kind: "start",
      stopped_on: { session: "s-1", saved, unsaved: true },
    });
  });

  it("says a stop its runner failed isn't confirmed", async () => {
    const f = await buildWorld();
    await ok(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "stop", agent, session: "s-1" },
      agentId: A.agent,
      ownerId: A.person,
    });
    const stop = await take();
    await ok(RN1, "POST", "/jobs/" + (stop?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "claude stop failed",
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "ended",
      why: "stopped, not confirmed: claude stop failed",
      cause: "stop-unconfirmed",
    });
  });

  it("tells the cause its runner names with a failed start, and its kind's own for one this table doesn't have (#209)", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-2", 902, "bob"),
    );
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "no space left on device",
      cause: "disk-full",
    });
    const second = await take();
    await ok(RN1, "POST", "/jobs/" + (second?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "it broke",
      cause: "a-cause-from-a-newer-runner",
    });
    await drain();
    expect(f.sent).toMatchObject([
      { session: first?.session, state: "ended", cause: "disk-full" },
      { session: second?.session, state: "ended", cause: "start-failed" },
    ]);
  });

  it("fails a job whose lease lapsed MAX_TRIES times, and ends its session", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec(
            "UPDATE jobs SET state = 'leased', lease_until = 1, tries = ? RETURNING seq",
            JobsSql.MAX_TRIES,
          )
          .toArray();
      },
    );
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent).toMatchObject([{ session: "a-1", state: "ended" }]);
    expect(f.sent[0]?.why).toContain("not acknowledged");
  });

  it("fails a taken job its runner never answered, however few times it was taken, and the stop behind it goes", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    // Taken once, and the runner went quiet holding it: no other take of it comes.
    expect(await take()).toMatchObject({ kind: "start", session: "a-1" });
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...start("a-1", 901, "ann"),
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "a-1",
      },
    });
    // Behind its agent's start, the stop waits while the start's lease is young.
    expect(await take()).toBeNull();
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec(
            "UPDATE jobs SET lease_until = ? WHERE kind = 'start' RETURNING seq",
            Date.now() - JobsSql.SILENT_MS - 1,
          )
          .toArray();
      },
    );
    expect(await take()).toMatchObject({ kind: "stop", session: "a-1" });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({ session: "a-1", state: "ended" });
    expect(f.sent.at(-1)?.why).toContain("never answered");
  });

  it("makes a renew of a start no runner took the agent's start, and ends the old one as renewed", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const renew = await ok(RN1, "POST", "/jobs", session("session"), {
      ...start("a-2", 901, "ann"),
      spec: {
        kind: "fresh",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "a-2",
        ends: "a-1",
      },
    });
    expect(typeof Reflect.get(Object(renew), "jobId")).toBe("string");
    expect(await take()).toMatchObject({ kind: "start", session: "a-2" });
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "ended", why: "renewed" },
    ]);
  });

  /** Ann's a-1 running, and a renewal of it (a-2) taken: its job. */
  const renewing = async (): Promise<RunnerQueue.Job | null> => {
    await register(RN1, 2);
    await send(start("a-1", 901, "ann"));
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-1",
    });
    await send(ofAnn({ kind: "fresh", session: "a-2", ends: "a-1" }));
    const renewal = await take();
    // take() reads a renewal as a wake: its session is what matters here.
    expect(renewal).toMatchObject({ session: "a-2" });
    return renewal;
  };

  it("ends a renewed session as renewed once its runner says it ended it, even when the new one failed", async () => {
    const f = await fresh(RN1);
    const renewal = await renewing();
    await ok(RN1, "POST", "/jobs/" + (renewal?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "claude didn't start",
      ended: { kind: "ended", kept: [] },
    });
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "running" },
      { session: "a-1", state: "ended", why: "renewed", cause: "renewed" },
      {
        session: "a-2",
        state: "ended",
        why: "failed: claude didn't start",
        cause: "start-failed",
      },
    ]);
  });

  it.each([
    { results: ["nothing", undefined], said: false },
    { results: [undefined, "failed"], said: true },
    { results: ["skipped"], said: true },
    { results: [undefined], said: true, left_out: 1 },
  ])(
    "says a folder that couldn't be saved only when some of the work is only there: $results",
    async ({ results, said, left_out }) => {
      const f = await fresh(RN1);
      await register(RN1, 2);
      await send(start("a-1", 901, "ann"));
      const first = await take();
      await ok(RN1, "POST", `/jobs/${first?.id ?? ""}/ack`, runnerSeal, {
        ok: true,
        native_id: "n-1",
      });
      await send(ofAnn({ kind: "stop", session: "a-1" }));
      const stop = await take();
      const kept = results.map((result, i) => ({
        repo: "r" + String(i),
        ...(result === undefined ? {} : { result }),
        ...(left_out === undefined ? {} : { left_out }),
      }));
      await ok(RN1, "POST", `/jobs/${stop?.id ?? ""}/ack`, runnerSeal, {
        ok: true,
        kept,
        saved: false,
        save_failed: "the disk is full",
      });
      await drain();
      const ended = f.sent.find((m) => m.state === "ended");
      expect(ended?.kept?.map((k) => k.repo)).toEqual([
        ...(said ? [Inbound.WHOLE_FOLDER] : []),
        ...kept.map((k) => k.repo),
      ]);
      if (said)
        expect(ended?.kept?.[0]).toMatchObject({
          result: "failed",
          notes: ["the disk is full"],
        });
    },
  );

  it("leaves a session running when its renewal failed before its runner ended it", async () => {
    const f = await fresh(RN1);
    const renewal = await renewing();
    await ok(RN1, "POST", "/jobs/" + (renewal?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "githostd failed on this job",
    });
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "running" },
      { session: "a-2", state: "ended" },
      { session: "a-1", state: "running", why: Inbound.NOT_RENEWED },
    ]);
  });

  it("leaves a session running when its renewal was never answered, for the reconcile to settle", async () => {
    const f = await fresh(RN1);
    await renewing();
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec(
            "UPDATE jobs SET lease_until = ? WHERE kind = 'fresh' RETURNING seq",
            Date.now() - JobsSql.SILENT_MS - 1,
          )
          .toArray();
      },
    );
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "running" },
      { session: "a-2", state: "ended" },
      { session: "a-1", state: "running", why: Inbound.NOT_RENEWED },
    ]);
    expect(f.sent.at(-2)?.why).toContain("never answered");
    // The runner no longer holds it: asleep, to be woken, rather than renewed and gone.
    await ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [],
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({ session: "a-1", state: "asleep" });
  });

  it("drops a wake no runner has taken when its session is renewed, so it never comes up as it was (githost#1185)", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await send(start("a-1", 901, "ann"));
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-1",
    });
    await ok(RN1, "PUT", "/sessions/a-1/state", runnerSeal, {
      state: "asleep",
    });
    await send(ofAnn({ kind: "wake", session: "a-1" }));
    await send(ofAnn({ kind: "fresh", session: "a-2", ends: "a-1" }));
    const renewal = await take();
    expect(renewal).toMatchObject({ session: "a-2" });
    await ok(RN1, "POST", "/jobs/" + (renewal?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-2",
    });
    expect(await take()).toBeNull();
    await drain();
    expect(
      f.sent.filter((m) => m.session === "a-1").map((m) => m.state),
    ).not.toContain("starting");
  });

  it("puts a session that was asleep back to sleep when its renewal is refused, never to work", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await send(start("a-1", 901, "ann"));
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-1",
    });
    await ok(RN1, "PUT", "/sessions/a-1/state", runnerSeal, {
      state: "asleep",
    });
    await send(ofAnn({ kind: "fresh", session: "a-2", ends: "a-1" }));
    const renewal = await take();
    await ok(RN1, "POST", "/jobs/" + (renewal?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "ann's budget can't be kept here",
    });
    await drain();
    expect(f.sent.slice(-2)).toMatchObject([
      { session: "a-2", state: "ended" },
      { session: "a-1", state: "asleep", why: Inbound.NOT_RENEWED },
    ]);
    // Its computer says it holds it running after all: running here too, so a wake can't start a second.
    await ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [{ session: "a-1", agent: "ann", state: "running" }],
      folders: [],
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({ session: "a-1", state: "running" });
  });

  it("refuses a renewal of a renewal not answered yet, so the first still settles the session under it", async () => {
    const f = await fresh(RN1);
    const renewal = await renewing();
    const again = await call(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      ofAnn({ kind: "fresh", session: "a-3", ends: "a-2" }),
    );
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ type: "no-session" });
    await ok(RN1, "POST", "/jobs/" + (renewal?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "no room",
    });
    await drain();
    expect(f.sent.slice(-2)).toMatchObject([
      { session: "a-2", state: "ended" },
      { session: "a-1", state: "running", why: Inbound.NOT_RENEWED },
    ]);
  });

  it("writes few rows for a job, and reads only those still open to find the next, however many are done", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const rows = await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_instance: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        const exec = sql.exec.bind(sql);
        const counted = (
          run: () => void,
        ): { read: number; written: number } => {
          const cursors: { rowsRead: number; rowsWritten: number }[] = [];
          Object.defineProperty(sql, "exec", {
            configurable: true,
            value: (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            },
          });
          try {
            run();
          } finally {
            Reflect.deleteProperty(sql, "exec");
          }
          return {
            read: cursors.reduce((n, c) => n + c.rowsRead, 0),
            written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
          };
        };
        const add = (id: string): void => {
          JobsSql.insertJob(
            sql,
            {
              id,
              agentId: A.agent,
              spec: { kind: "wake", agent, session: id },
            },
            0,
          );
        };
        const answer = (id: string): void => {
          JobsSql.markDone(sql, id, { ok: true }, 1);
        };
        for (let i = 0; i < 230; i++) {
          add("done-" + String(i));
          answer("done-" + String(i));
        }
        const asked = counted(() => {
          add("next");
        });
        let found: JobsSql.JobRow | undefined;
        const looked = counted(() => {
          found = JobsSql.selectNext(sql, 2, 1);
        });
        if (found === undefined) throw new Error("no job to take");
        const { seq } = found;
        const taken = counted(() => {
          JobsSql.lease(sql, seq, 100);
        });
        const answered = counted(() => {
          answer("next");
        });
        JobsSql.pruneDone(sql, seq);
        JobsSql.pruneDone(sql, seq);
        return {
          found: found.id,
          asked: asked.written,
          looked: looked.read <= 4,
          taken: taken.written,
          answered: answered.written,
          kept: sql.exec<{ n: number }>("SELECT count(*) AS n FROM jobs").one()
            .n,
        };
      },
    );
    expect(rows).toEqual({
      found: "next",
      // Its row, jobs_open, jobs_session, and jobs_open_agent, which finds an agent's earlier job in a
      // row.
      asked: 6,
      looked: true,
      // Its lease is found by jobs_leased too: one row more there, and jobs_open_agent's, whose
      // condition reads its state.
      taken: 4,
      answered: 1,
      kept: 200,
    });
  });

  it("answers a retried ack as the first, and 404 for a job that isn't this runner's", async () => {
    await buildWorld();
    await take();
    const first = await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, {
      ok: true,
      native_id: "n-2",
    });
    const again = await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, {
      ok: false,
      error: "late",
    });
    expect(again).toEqual(first);
    expect(first).toMatchObject({
      job: { id: "j-1", state: "done", tries: 1, result: { ok: true } },
    });
    const none = await call(RN1, "POST", "/jobs/nope/ack", runnerSeal, {
      ok: true,
    });
    expect(none.status).toBe(404);
  });
});

describe("the outbox", () => {
  it("keeps the moves when a send fails, and sends them in order once it works", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    await ok(RN1, "PUT", "/sessions/a-1/state", runnerSeal, {
      state: "asleep",
    });
    f.failSends = true;
    await drain();
    expect(f.sent).toEqual([]);
    f.failSends = false;
    // The failed send queued its successor at backoff; run it as the alarm would, later.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec("UPDATE actor_queue SET scheduled = 0 RETURNING messageId")
          .toArray();
      },
    );
    await drain();
    expect(
      f.sent.map((m) => [m.session, m.state, m.runner, m.agentId]),
    ).toEqual([
      ["a-1", "running", "rn1", 901],
      ["a-1", "asleep", "rn1", 901],
    ]);
    await drain();
    expect(f.sent).toHaveLength(2);
  });
});

describe("the outbox", () => {
  it("sends what fits a batch's bytes, the rest next, and cuts a move too large for one message", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    // Kept work at the parse caps, in a script of three bytes a character in JSON.
    const note = "字".repeat(300);
    const kept = (n: number): RunnerQueue.KeptWork[] =>
      Array.from({ length: n }, (_, i) => ({
        repo: "r" + String(i),
        repository: "ann/r" + String(i),
        ref: "refs/heads/main",
        sha: "a".repeat(40),
        notes: [note, note, note],
      }));
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        for (const [session, n] of [
          ["s-1", 30],
          ["s-2", 30],
          ["s-3", 30],
          ["s-4", 50],
        ] as const)
          OutboxSql.insertMove(sql, {
            session,
            agentId: 901,
            state: "ended",
            why: null,
            cause: null,
            nativeId: null,
            workdir: null,
            remoteControlUrl: null,
            ran: null,
            remoteControlLink: null,
            asking: null,
            setup: null,
            failedTurn: null,
            incident: null,
            kept: kept(n),
            until: null,
            work: null,
            deleted: null,
          });
        // As queueSend does: the mark, and the send.
        if (OutboxSql.markSend(sql))
          QueueSql.enqueue<OutboxActor.Message>(
            sql,
            { type: "outbox/send" },
            { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
          );
      },
    );
    for (let i = 0; i < 6; i++) await drain();
    const bytes = (m: unknown): number =>
      new TextEncoder().encode(JSON.stringify(m)).byteLength;
    // About 82 KB each for the first three: two fit 200 KB, so the third waits for the next send.
    expect(f.sent.map((m) => m.session)).toEqual(["s-1", "s-2", "s-3", "s-4"]);
    expect(f.batches.length).toBeGreaterThan(1);
    for (const m of f.sent) expect(bytes(m)).toBeLessThanOrEqual(100 * 1024);
    // The last was over a message: its kept work goes without notes, whole if that fits.
    const last = f.sent.at(-1);
    expect(last?.kept?.every((k) => k.notes.length === 0)).toBe(true);
    expect(last?.state).toBe("ended");
  });
});

describe("a session's Remote Control link", () => {
  it("tells a new link, from the ack or a later report, once, and drops anything that isn't one", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    // The start's ack, before the link printed: nothing to tell of it yet.
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
      remote_control_url: "https://evil.test/code/x",
    });
    const report = (link: string | undefined): Promise<unknown> =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [
          {
            session: "a-1",
            agent: "ann",
            state: "running",
            ...(link === undefined ? {} : { remote_control_url: link }),
          },
        ],
        folders: [],
      });
    const first = "https://claude.ai/code/session_01AbC-d_9";
    await report(first);
    // Said again on every report, and by a respawn: nobody hears it twice.
    await report(first);
    await report(undefined);
    await report("javascript:alert(1)");
    // A resume that couldn't reattach makes a new one.
    const second = "https://claude.ai/code/session_02XyZ";
    await report(second);
    await drain();
    expect(
      f.sent.map((m) => [m.session, m.state, m.remoteControlUrl ?? null]),
    ).toEqual([
      ["a-1", "running", null],
      ["a-1", "running", first],
      ["a-1", "running", second],
    ]);
  });

  it("tells the Account when a session's Remote Control link goes down and comes back, once each", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    const report = (link: unknown): Promise<unknown> =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [
          {
            session: "a-1",
            agent: "ann",
            state: "running",
            remote_control_link: link,
          },
        ],
        folders: [],
      });
    const up = { live: true, since: 1_000 };
    const down = { live: false, since: 2_000, cause: "disconnected" };
    const back = { live: true, since: 3_000 };
    for (const link of [up, up, "down", undefined, down, down, back])
      await report(link);
    await drain();
    expect(f.sent.map((m) => m.remoteControlLink)).toEqual([
      null,
      up,
      down,
      back,
    ]);
  });
});

describe("a question open in a session (githost#760)", () => {
  it("tells the Account when it opens and when it's gone, once each, and through a sleep that nobody answered it", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    const report = (state: string, asking?: unknown): Promise<unknown> =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [{ session: "a-1", agent: "ann", state, asking }],
        folders: [],
      });
    const open = { for: "permission prompt", since: 1_000 };
    await report("running");
    await report("running", open);
    await report("running", open);
    await report("asleep", open);
    await report("running");
    await report("running");
    await drain();
    expect(f.sent.map((m) => [m.state, m.asking])).toEqual([
      ["running", null],
      ["running", open],
      ["asleep", open],
      ["running", null],
    ]);
  });
});

describe("how the setup its repository asks for went", () => {
  it("tells how its machine's setup went each time a report changes it, and not again", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    const report = (state: string, setup?: unknown): Promise<unknown> =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [{ session: "a-1", agent: "ann", state, setup }],
        folders: [],
      });
    const failed = { failed: "postCreateCommand failed" };
    await report("running");
    await report("running", failed);
    await report("running", failed);
    await report("asleep", failed);
    await report("running");
    await report("running");
    await drain();
    expect(f.sent.map((m) => [m.state, m.setup])).toEqual([
      ["running", undefined],
      ["running", failed],
      ["asleep", failed],
      ["running", undefined],
    ]);
  });
});

describe("Claude refusing the last turn of a session that's still up (githost#915)", () => {
  it("is told once for each failure a report says, and that it's over", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    const report = (state: string, failed_turn?: unknown): Promise<unknown> =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [{ session: "a-1", agent: "ann", state, failed_turn }],
        folders: [],
      });
    const failed = {
      cause: "turn-refused",
      why: "its last turn failed: The model refused its last turn, and would refuse it again.",
      at: 5_000,
    };
    await report("running");
    await report("running", failed);
    await report("running", failed);
    // The next turn failed the same way: a later time makes it another.
    await report("running", { ...failed, at: 6_000 });
    await report("running");
    // What isn't one is no news, and doesn't lose the report.
    await report("running", { cause: "made-up", why: "", at: 7_000 });
    await report("running", failed);
    await report("asleep");
    await drain();
    expect(f.sent.map((m) => [m.state, m.failedTurn ?? null])).toEqual([
      ["running", null],
      ["running", failed],
      ["running", { ...failed, at: 6_000 }],
      ["running", null],
      ["running", failed],
      ["asleep", null],
    ]);
  });
});

describe("what a session really ran on", () => {
  it("tells each change a report says, once, and drops what isn't one", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    const report = (ran: unknown): Promise<unknown> =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [{ session: "a-1", agent: "ann", state: "running", ran }],
        folders: [],
      });
    const opus = { model: "claude-opus-5-5", effort: "medium" };
    const haiku = { model: "claude-haiku-4-5", effort: null };
    await report(undefined);
    await report(opus);
    await report(opus);
    await report({ model: "--print", effort: "high" });
    await report(haiku);
    await drain();
    expect(f.sent.map((m) => [m.session, m.state, m.ran])).toEqual([
      ["a-1", "running", null],
      ["a-1", "running", opus],
      ["a-1", "running", haiku],
    ]);
  });
});

describe("a runner that can't keep a budget", () => {
  const agentWith = (budget: boolean) => ({
    login: "ann",
    name: "ann",
    email: "ann@x.test",
    budget,
  });
  const report = (budgets?: boolean): Promise<unknown> =>
    ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [],
      budgets,
    });
  const open = (id: string, budget: boolean) =>
    call(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "start", agent: agentWith(budget), session: id },
      agentId: 901,
      ownerId: A.person,
    });

  it("is refused a start at once, and takes it once it can", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    await report(false);
    const refused = await open("a-1", true);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ type: "no-plugin" });
    // Saying nothing is saying it can't.
    await report();
    expect((await open("a-1", true)).status).toBe(409);
    await report(true);
    expect((await open("a-1", true)).status).toBe(201);
  });

  it("runs an agent with no budget, and a renew it refuses leaves the old session running", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    await report(false);
    expect((await open("a-1", false)).status).toBe(201);
    const job = await take();
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    const renew = await call(RN1, "POST", "/jobs", session("session"), {
      spec: {
        kind: "fresh",
        agent: agentWith(true),
        session: "a-2",
        ends: "a-1",
      },
      agentId: 901,
      ownerId: A.person,
    });
    expect(await renew.json()).toMatchObject({ type: "no-plugin" });
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      sessions: [{ id: "a-1", state: "running" }],
    });
  });

  it("a job kept without saying is read as an agent with a budget; one sent without is refused", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const silent = { login: "ann", name: "ann", email: "ann@x.test" };
    const sent = await call(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "start", agent: silent, session: "a-1" },
      agentId: 901,
      ownerId: A.person,
    });
    expect(sent.status).toBe(400);
    expect((await open("a-1", false)).status).toBe(201);
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec(
            "UPDATE jobs SET spec = json_remove(spec, '$.agent.budget') RETURNING job_id",
          )
          .toArray();
      },
    );
    expect(await ok(RN1, "POST", "/jobs/take", runnerSeal)).toMatchObject({
      job: { agent: { login: "ann", budget: true } },
    });
  });
});

describe("a wake the runner refused", () => {
  it("leaves its session asleep and says why, so it isn't taken for one that just went to sleep", async () => {
    const f = await buildWorld();
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
    });
    const wake = await take();
    expect(wake?.kind).toBe("wake");
    await ok(RN1, "POST", "/jobs/" + (wake?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "the disk is nearly full",
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "asleep",
      why: "failed: the disk is nearly full",
    });
  });
});

describe("a turn its computer stopped under", () => {
  /** The job githostd is handed next, as it sees it. */
  const handed = async (): Promise<unknown> =>
    Reflect.get(Object(await ok(RN1, "POST", "/jobs/take", runnerSeal)), "job");
  const ackOk = async (job: unknown): Promise<void> => {
    await ok(
      RN1,
      "POST",
      "/jobs/" + String(Reflect.get(Object(job), "id")) + "/ack",
      runnerSeal,
      { ok: true, native_id: "n-1" },
    );
  };
  const stopped = async (): Promise<void> => {
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
      cut: "machine-stopped",
    });
    await drain();
  };
  const HOW = "its machine stopped in the middle of its turn";

  it("a wake that waits says that somebody pressed for it, once somebody has (githost#844)", async () => {
    await buildWorld();
    const press = {
      agentId: A.agent,
      ownerId: A.person,
      spec: { kind: "wake", agent, session: "s-1", pressed: true },
    };
    // The one githost asked for is still in line: it's the same wake.
    expect(await ok(RN1, "POST", "/jobs", session("wake"), press)).toEqual({
      jobId: "j-1",
    });
    const job = await handed();
    expect(job).toMatchObject({ id: "j-1", kind: "wake", pressed: true });
    await ackOk(job);
  });

  it("a renewal's job says that its agent worked before, as the one that asked said (githost#913)", async () => {
    await buildWorld();
    await ackOk(await handed());
    const renewal = {
      agentId: A.agent,
      ownerId: A.person,
      spec: {
        kind: "fresh",
        agent,
        session: "s-2",
        ends: "s-1",
        worked_before: true,
      },
    };
    await ok(RN1, "POST", "/jobs", session("session"), renewal);
    expect(await handed()).toMatchObject({
      kind: "fresh",
      session: "s-2",
      worked_before: true,
    });
  });

  it("puts it to sleep saying how, for its Account to wake, and fails it the third time in a row", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    for (let i = 0; i < 2; i++) {
      await stopped();
      // The queue wakes nothing itself: only the Account knows what holds the agent.
      expect(await handed()).toBeNull();
      expect(f.sent.at(-1)).toMatchObject({
        session: "s-1",
        state: "asleep",
        why: null,
        cut: HOW,
      });
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "running",
      });
    }
    await stopped();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "asleep",
      why:
        "failed: stopped 3 times in a row while it worked, the last time because " +
        HOW,
    });
    expect(f.sent.at(-1)).not.toHaveProperty("cut");
  });

  it("starts the count again once it went to sleep at rest", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    await stopped();
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "running",
    });
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
    });
    await drain();
    expect(f.sent.at(-1)).not.toHaveProperty("cut");
    for (let i = 0; i < 2; i++) {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "running",
      });
      await stopped();
      expect(f.sent.at(-1)).toMatchObject({ state: "asleep", cut: HOW });
    }
  });

  it("does the same for Claude Code crashing in the middle of a turn, in its own words, counted in the same row", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    const crashed = async (): Promise<void> => {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "asleep",
        cut: "harness-failed",
      });
      await drain();
    };
    const CRASHED = "Claude Code crashed in the middle of its turn";
    await crashed();
    expect(await handed()).toBeNull();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "asleep",
      why: null,
      cut: CRASHED,
    });
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "running",
    });
    await stopped();
    expect(f.sent.at(-1)).toMatchObject({ state: "asleep", cut: HOW });
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "running",
    });
    await crashed();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "asleep",
      why:
        "failed: stopped 3 times in a row while it worked, the last time because " +
        CRASHED,
    });
    expect(f.sent.at(-1)).not.toHaveProperty("cut");
  });

  it("says a goal nobody could ask about as how its turn was cut off, and gives up on the third in a row (githost#777)", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    const unasked = async (): Promise<void> => {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "asleep",
        cut: "goal-unasked",
      });
      await drain();
    };
    const woken = async (): Promise<void> => {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "running",
      });
    };
    for (const _ of [1, 2]) {
      await unasked();
      expect(f.sent.at(-1)).toMatchObject({
        state: "asleep",
        why: null,
        cut: GOAL_UNASKED,
      });
      await woken();
    }
    await unasked();
    expect(f.sent.at(-1)).toMatchObject({
      state: "asleep",
      why: "failed: githost couldn't be reached as its turn ended, 3 times in a row, so its goal was never asked about: write to it and it goes on",
    });
    expect(f.sent.at(-1)).not.toHaveProperty("cut");
    await woken();
    // It went to sleep by itself, its goal asked about: the row is over.
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
    });
    await woken();
    await unasked();
    expect(f.sent.at(-1)).toMatchObject({ cut: GOAL_UNASKED });
  });

  it("says a turn kept from its model for want of githost as how it was cut off, and gives up on the third in a row (githost#1009)", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    const away = async (): Promise<void> => {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "asleep",
        cut: "githost-away",
        cause: "githost-away",
      });
      await drain();
    };
    for (const _ of [1, 2]) {
      await away();
      expect(f.sent.at(-1)).toMatchObject({
        state: "asleep",
        why: null,
        cut: GITHOST_AWAY,
        cause: "githost-away",
      });
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "running",
      });
    }
    await away();
    expect(f.sent.at(-1)).toMatchObject({
      state: "asleep",
      cause: "githost-away",
      why: `failed: ${GITHOST_AWAY}: write to it and it goes on`,
    });
    expect(f.sent.at(-1)).not.toHaveProperty("cut");
  });

  it("wakes an agent once for a command stopped at its limit, however long it had run, and leaves it asleep at the next (githost/program#474)", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    const sleeps = async (cut?: string): Promise<void> => {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "asleep",
        ...(cut === undefined ? {} : { cut, cause: cut }),
      });
      await drain();
    };
    /** Awake for two hours and more. */
    const woken = async (): Promise<void> => {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "running",
      });
      await runInDurableObject(
        env.RunnerQueueDomain.getByName(RN1),
        (_: RunnerQueueDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE sessions SET since = since - 7500000");
        },
      );
    };
    await sleeps("command-stopped");
    expect(f.sent.at(-1)).toMatchObject({
      state: "asleep",
      why: null,
      cut: COMMAND_STOPPED,
    });
    await woken();
    await sleeps("command-stopped");
    expect(f.sent.at(-1)).toMatchObject({
      state: "asleep",
      cause: "command-stopped",
      why: `failed: ${COMMAND_STOPPED}: write to it and it goes on`,
    });
    expect(f.sent.at(-1)).not.toHaveProperty("cut");
    // Somebody wrote to it, and what it ran then was stopped too: told again, once.
    await woken();
    await sleeps("command-stopped");
    expect(f.sent.at(-1)).toMatchObject({ cut: COMMAND_STOPPED });
    await woken();
    await sleeps("command-stopped");
    expect(f.sent.at(-1)).not.toHaveProperty("cut");
    await woken();
    await sleeps("command-stopped");
    expect(f.sent.at(-1)).toMatchObject({ cut: COMMAND_STOPPED });
    // Asleep by itself since, with nothing left running: the next is told again.
    await woken();
    await sleeps();
    await woken();
    await sleeps("command-stopped");
    expect(f.sent.at(-1)).toMatchObject({ cut: COMMAND_STOPPED });
  });

  it("starts the row again at a crash after a turn that ended, which an idle session never sleeps for", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    const CRASHED = "Claude Code crashed in the middle of its turn";
    const crashed = async (afterTurn: boolean): Promise<void> => {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "asleep",
        cut: "harness-failed",
        ...(afterTurn ? { after_turn: true } : {}),
      });
      await drain();
    };
    const woken = async (): Promise<void> => {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "running",
      });
    };
    await crashed(false);
    await woken();
    await crashed(false);
    await woken();
    // It finished a turn after that wake, then crashed in the next: the first of a new row.
    await crashed(true);
    expect(f.sent.at(-1)).toMatchObject({
      state: "asleep",
      why: null,
      cut: CRASHED,
    });
    await woken();
    await crashed(false);
    expect(f.sent.at(-1)).toMatchObject({
      state: "asleep",
      why: null,
      cut: CRASHED,
    });
    await woken();
    await crashed(false);
    expect(f.sent.at(-1)).toMatchObject({
      state: "asleep",
      why:
        "failed: stopped 3 times in a row while it worked, the last time because " +
        CRASHED,
    });
  });

  it("moves nothing for a session that isn't running", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
    });
    await drain();
    const told = f.sent.length;
    await stopped();
    expect(f.sent.length).toBe(told);
    expect(
      (
        await call(RN1, "PUT", "/sessions/nope/state", runnerSeal, {
          state: "asleep",
          cut: "machine-stopped",
        })
      ).status,
    ).toBe(404);
  });
});

describe("sessions", () => {
  it("reconciles: unknown reported back, ended told to stop, a running one left out is asleep", async () => {
    const f = await buildWorld();
    await take();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        SessionsSql.insertSession(state.storage.sql, {
          id: "s-old",
          agentId: 902,
          agentLogin: "bob",
          state: "ended",
          since: Date.now(),
          why: "stopped",
        });
      },
    );
    const answer = await ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [
        { session: "s-old", agent: "bob", state: "running" },
        { session: "s-new", agent: "cy", state: "running" },
      ],
      folders: [{ agent: "Mona-Agent", bytes: 10 }],
      disk_free: 5,
    });
    expect(answer).toEqual({ stop: ["s-old"], unknown: ["s-new"] });
    const view = await ok(RN1, "GET", "/", runnerSeal);
    expect(view).toMatchObject({
      sessions: [{ id: "s-1", state: "asleep" }],
      folders: [{ agent: "mona-agent", bytes: 10 }],
      runner: { diskFree: 5 },
    });
    await drain();
    expect(f.sent.map((m) => m.state)).toEqual(["asleep"]);
  });

  it("writes nothing for a report that changes nothing, and shows what it heard", async () => {
    const f = await buildWorld();
    await take();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    await drain();
    const told = f.sent.length;
    const body = (
      diskFree: number,
      bytes: number,
      conditions: readonly string[] = [],
    ): RunnerQueue.Report => ({
      sessions: [
        {
          session: "s-1",
          agent: "mona-agent",
          state: "running",
          native_id: "n-1",
        },
      ],
      folders: [{ agent: "mona-agent", bytes }],
      disk_free: diskFree,
      budgets: true,
      conditions,
    });
    // The first report since the object started writes what it heard.
    expect(await written(body(50e9, 10e6))).toBeGreaterThan(0);
    // Then the same, every minute: nothing.
    expect(await written(body(50e9, 10e6))).toBe(0);
    // Nor a disk and folder that moved a little, which the view shows all the same.
    expect(await written(body(50e9 - 1e6, 11e6))).toBe(0);
    const view = await ok(RN1, "GET", "/", runnerSeal);
    expect(view).toMatchObject({
      runner: { diskFree: 50e9 - 1e6 },
      folders: [{ agent: "mona-agent", bytes: 11e6 }],
      sessions: [{ id: "s-1", state: "running", nativeId: "n-1" }],
    });
    await drain();
    // Account heard nothing of a session that didn't move.
    expect(f.sent.length).toBe(told);
    // A disk that dropped by more than its step is written: it's what's read once the runner is gone.
    expect(await written(body(40e9, 11e6))).toBeGreaterThan(0);
    // What stands on the computer is written when it changes, and only then, and the view says it.
    const mode =
      "sessions here run in acceptEdits, not the auto this computer was set to";
    expect(await written(body(40e9, 11e6, [mode]))).toBeGreaterThan(0);
    expect(await written(body(40e9, 11e6, [mode]))).toBe(0);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      runner: { conditions: [mode] },
    });
    // And when it no longer stands, it's gone.
    expect(await written(body(40e9, 11e6))).toBeGreaterThan(0);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      runner: { conditions: [] },
    });
    // And an object started since writes its first report again.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (instance: RunnerQueueDomain) => {
        instance.context = undefined;
      },
    );
    expect(await written(body(40e9, 11e6))).toBeGreaterThan(0);
  });

  it("reads only its runner's row for a report that changes nothing, until something here does (#373)", async () => {
    const f = await buildWorld();
    await take();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    await drain();
    const told = f.sent.length;
    // As githostd says it every few minutes: its link, whether it's live, and what it ran on.
    const body: RunnerQueue.Report = {
      sessions: [
        {
          session: "s-1",
          agent: "mona-agent",
          state: "running",
          native_id: "n-1",
          remote_control_url:
            "https://claude.ai/code/session_01AbCdEfGhIjKlMnOpQrStUv",
          remote_control_link: { live: true, since: 1_000 },
          ran: { model: "claude-opus-5-5", effort: "high" },
        },
      ],
      folders: [{ agent: "mona-agent", bytes: 10e6 }],
      disk_free: 50e9,
      budgets: true,
      conditions: [],
    };
    const stub = env.RunnerQueueDomain.getByName(RN1);
    const report = () =>
      rowsOf(stub, () => ok(RN1, "POST", "/report", runnerSeal, body));
    // The first since the object started writes what it heard; the next, which finds it so, writes
    // nothing and reads each session; after that the same report reads only the runner's row.
    expect((await report()).written).toBeGreaterThan(0);
    expect((await report()).written).toBe(0);
    // Measured for #373: 12 R before (the runner's row twice, and for its one session: the row three
    // times, its open jobs, three updates that found nothing new, and the live sessions), 1 R since.
    expect(await report()).toEqual({ read: 1, written: 0 });
    expect(await report()).toEqual({ read: 1, written: 0 });
    // Anything written here since, such as the session asleep by another way, is reconciled again.
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
    });
    await drain();
    const moved = f.sent.length;
    expect(moved).toBeGreaterThan(told);
    const again = await report();
    expect(again.read).toBeGreaterThan(1);
    await drain();
    // It's running again, as the report says, and its Account hears that.
    expect(f.sent.length).toBeGreaterThan(moved);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      sessions: [{ id: "s-1", state: "running" }],
    });
  });

  it("keeps what the computer runs, writes it only when it changes, and shows it", async () => {
    await buildWorld();
    const body = (
      versions: RunnerQueue.Report["versions"],
    ): RunnerQueue.Report => ({
      sessions: [],
      folders: [],
      disk_free: 50e9,
      budgets: true,
      conditions: [],
      versions,
    });
    const said = { running: "0.1.0", installed: "0.2.0", claude: "2.1.350" };
    expect(await written(body(said))).toBeGreaterThan(0);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      runner: {
        runnerVersion: "0.1.0",
        runnerInstalledVersion: "0.2.0",
        claudeCodeVersion: "2.1.350",
      },
    });
    // The same again writes nothing.
    expect(await written(body(said))).toBe(0);
    // A change is written: the new one started, and the view says so.
    const started = { ...said, running: "0.2.0" };
    expect(await written(body(started))).toBeGreaterThan(0);
    expect(await written(body(started))).toBe(0);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      runner: { runnerVersion: "0.2.0", runnerInstalledVersion: "0.2.0" },
    });
    // Left out, as an older githostd does, none is known: written once, then nothing.
    expect(await written(body(undefined))).toBeGreaterThan(0);
    expect(await written(body(undefined))).toBe(0);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      runner: {
        runnerVersion: null,
        runnerInstalledVersion: null,
        claudeCodeVersion: null,
      },
    });
  });

  it("tells its owner's Account which githost-runner a computer has: the one installed, once each time that changes", async () => {
    const f = await buildWorld();
    const report = async (
      versions: RunnerQueue.Report["versions"],
    ): Promise<void> => {
      await ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [],
        folders: [],
        budgets: true,
        conditions: [],
        versions,
      });
      await drain();
    };
    await report({ running: "0.9.11" });
    await report({ running: "0.9.11", installed: "0.9.12" });
    // The running one goes on as the one installed: nothing its owner hadn't heard.
    await report({ running: "0.9.12", installed: "0.9.12" });
    expect(f.said.map((s) => s.version)).toEqual(["0.9.11", "0.9.12"]);
  });

  it("says a version its owner's Account dropped again with the next agent's start", async () => {
    const f = await buildWorld();
    await ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [],
      budgets: true,
      conditions: [],
      versions: { running: "0.9.12", installed: "0.9.12" },
    });
    await drain();
    // An Account still on the githost before took this, and kept no version.
    expect(f.said.at(-1)).toMatchObject({ version: "0.9.12" });
    const told = f.said.length;
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("t-1", 902, "tess"),
    );
    await drain();
    expect(f.said.slice(told)).toMatchObject([{ version: "0.9.12" }]);
  });

  it("tells its owner's Account whether Claude Code is signed in on a computer and what stands on it, once each time either changes", async () => {
    const f = await buildWorld();
    const report = async (
      said: Pick<
        RunnerQueue.Report,
        "conditions" | "claude_signed_in" | "cannot_start"
      >,
    ): Promise<void> => {
      await ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [],
        folders: [],
        budgets: true,
        ...said,
      });
      await drain();
    };
    const OUT = "Couldn't find a Claude Code sign-in on this computer";
    await report({ claude_signed_in: false, conditions: [OUT] });
    await report({ claude_signed_in: false, conditions: [OUT] });
    expect(f.said).toMatchObject([
      {
        kind: "runner/said",
        ownerId: 101,
        runner: "rn1",
        claudeSignedIn: false,
        conditions: [OUT],
      },
    ]);
    // Its queue couldn't be reached: told once it can, as things stand then.
    f.failSends = true;
    await report({ claude_signed_in: false, conditions: [] });
    f.failSends = false;
    await report({ claude_signed_in: true, conditions: [] });
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      },
    );
    await drain();
    expect(f.said.slice(1)).toMatchObject([
      { claudeSignedIn: true, conditions: [] },
    ]);
    // An older githostd that doesn't say: not known.
    await report({ conditions: [] });
    expect(f.said.at(-1)).toMatchObject({
      claudeSignedIn: null,
      cannotStart: null,
    });
    expect(f.said).toHaveLength(3);
    await report({ cannot_start: "signing-in", conditions: [] });
    expect(f.said.at(-1)).toMatchObject({ cannotStart: "signing-in" });
    expect(f.said).toHaveLength(4);
  });

  it("tells its owner's Account how many of its places are taken: running, starting and waking, none asleep or held", async () => {
    const f = await buildWorld();
    const report = async (): Promise<void> => {
      await ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [{ session: "s-1", agent: "mona-agent", state: "running" }],
        folders: [],
        budgets: true,
        conditions: [],
      });
      await drain();
    };
    const move = async (session: string, state: string): Promise<void> => {
      await ok(RN1, "PUT", "/sessions/" + session + "/state", runnerSeal, {
        state,
      });
      await drain();
    };
    const said = (): unknown => f.said.at(-1);
    // Running, with a wake for it in line: one place.
    await report();
    expect(said()).toMatchObject({ runner: "rn1", capacity: 2, taken: 1 });
    // A start takes one from when it's queued, so another word of the runner's meanwhile can't drop it.
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("t-1", 902, "tess"),
    );
    await drain();
    expect(said()).toMatchObject({ taken: 2 });
    const told = f.said.length;
    // Taken, and said to be running, it's the same place.
    const job = await take();
    const other = job?.session === "t-1" ? job : await take();
    await ok(RN1, "POST", "/jobs/" + (other?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-2",
    });
    await drain();
    expect(f.said).toHaveLength(told);
    await move("t-1", "asleep");
    expect(said()).toMatchObject({ taken: 1 });
  });

  it("takes a computer's capacity from what its config file says, telling its owner once, and a number out of range changes nothing", async () => {
    const f = await buildWorld();
    const report = async (capacity: unknown): Promise<void> => {
      await ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [],
        folders: [],
        budgets: true,
        conditions: [],
        claude_signed_in: true,
        capacity,
      });
      await drain();
    };
    const capacity = async (): Promise<unknown> =>
      ok(RN1, "GET", "/", runnerSeal);
    await report(7);
    await report(7);
    expect(await capacity()).toMatchObject({ runner: { capacity: 7 } });
    expect(f.said).toMatchObject([{ capacity: 7 }]);
    for (const no of [0, 65, 2.5, "8", null]) await report(no);
    expect(await capacity()).toMatchObject({ runner: { capacity: 7 } });
    expect(f.said).toHaveLength(1);
    await report(2);
    expect(await capacity()).toMatchObject({ runner: { capacity: 2 } });
    expect(f.said.at(-1)).toMatchObject({ capacity: 2 });
    expect(f.said).toHaveLength(2);
  });

  it("drops a version that isn't one from a report, and keeps the rest of it", async () => {
    await buildWorld();
    const answer = await ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [],
      disk_free: 7,
      versions: {
        running: "0.1.0-dev",
        installed: "<script>",
        claude: "2".repeat(41),
      },
    });
    expect(answer).toEqual({ stop: [], unknown: [] });
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      runner: {
        diskFree: 7,
        runnerVersion: "0.1.0-dev",
        runnerInstalledVersion: null,
        claudeCodeVersion: null,
      },
    });
    // Versions that aren't an object are none, and the report still stands.
    const odd = await call(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [],
      versions: "0.1.0",
    });
    expect(odd.status).toBe(200);
  });

  it("refuses a report past its caps", async () => {
    await buildWorld();
    const res = await call(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: Array.from({ length: 501 }, (_, i) => ({
        agent: "a" + String(i),
        bytes: 1,
      })),
    });
    expect(res.status).toBe(413);
    // A negative size, or a field past the wire's string bound, is a contract error.
    const negative = await call(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [{ agent: "a", bytes: -1 }],
    });
    expect(negative.status).toBe(400);
    const long = await call(RN1, "POST", "/report", runnerSeal, {
      sessions: [{ session: "s".repeat(65), agent: "a", state: "running" }],
      folders: [],
    });
    expect(long.status).toBe(400);
    const agent = await call(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [{ agent: "a".repeat(101), bytes: 1 }],
    });
    expect(agent.status).toBe(400);
  });

  it("holds an ack's fields to main's caps: identifiers refused, reported text cut", () => {
    const result = RunnerQueueParse.parseResult({
      ok: false,
      error: "e".repeat(5000),
      why: "w".repeat(600),
      kept: [{ repo: "r", notes: ["n".repeat(400), "b", "c", "d"] }],
      swept: [{ pid: 1, command: "c".repeat(600) }],
    });
    expect(result.error?.length).toBe(2000);
    expect(result.why?.length).toBe(500);
    expect(result.kept?.[0]?.notes).toEqual(["n".repeat(300), "b", "c"]);
    expect(result.swept?.[0]?.command.length).toBe(500);
    for (const body of [
      { ok: true, workdir: "/".repeat(1001) },
      { ok: true, native_id: "i".repeat(201) },
      { ok: true, kept: [{ repo: "r".repeat(301) }] },
      { ok: true, kept: [{ repo: "r", sha: "0".repeat(65) }] },
      { ok: true, kept: Array.from({ length: 51 }, () => ({ repo: "r" })) },
      { ok: true, reclaimed: { bytes: 1, path: "/".repeat(1001) } },
    ])
      expect(() => RunnerQueueParse.parseResult(body)).toThrow();
  });
});

describe("who may call", () => {
  it("takes the runner's seal only for this runner and its owner, and nothing but the view once revoked", async () => {
    await buildWorld();
    const other = await call(RN1, "POST", "/jobs/take", {
      kind: "runner",
      runner: "rn9",
      owner: "person",
    });
    expect(other.status).toBe(401);
    const wrongOwner = await call(RN1, "POST", "/jobs/take", {
      kind: "runner",
      runner: "rn1",
      owner: "stranger",
    });
    expect(wrongOwner.status).toBe(401);
    await ok(RN1, "POST", "/revoke", person);
    const taken = await call(RN1, "POST", "/jobs/take", runnerSeal);
    expect(taken.status).toBe(403);
    const view = await call(RN1, "GET", "/", runnerSeal);
    expect(view.status).toBe(200);
  });

  it("lets the runner revoke its own queue on its seal, and no other runner's seal", async () => {
    await buildWorld();
    for (const other of [
      { kind: "runner", runner: "rn9", owner: "person" },
      { kind: "runner", runner: "rn1", owner: "stranger" },
    ] as const)
      expect((await call(RN1, "POST", "/revoke", other)).status).toBe(401);
    expect((await call(RN1, "POST", "/jobs/take", runnerSeal)).status).toBe(
      200,
    );
    await ok(RN1, "POST", "/revoke", runnerSeal);
    const taken = await call(RN1, "POST", "/jobs/take", runnerSeal);
    expect(taken.status).toBe(403);
    // auth's removal may reach the queue before githostd's own leave does: the same 204.
    const again = await call(RN1, "POST", "/revoke", runnerSeal);
    expect(again.status).toBe(204);
  });

  it("is constructed by auth for the owner it names, and lets the owner and an owner of the owning org in, never an agent", async () => {
    const f = await fresh(RN1);
    const stranger = await call(
      RN1,
      "POST",
      "/",
      { kind: "seal", as: "stranger" },
      {
        runnerId: "rn1",
        ownerId: A.org,
        ownerType: "Organization",
        name: "ci",
        kind: "local",
        capacity: 1,
      },
    );
    expect(stranger.status).toBe(401);
    // A person, even its owner, constructs none: a computer's queue is made as it joins.
    expect(
      (
        await call(RN1, "POST", "/", person, {
          runnerId: "rn1",
          ownerId: A.person,
          ownerType: "User",
          name: "ci",
          kind: "local",
          capacity: 1,
        })
      ).status,
    ).toBe(401);
    // auth acting for another owner than the one named: not found.
    expect(
      (
        await call(RN1, "POST", "/", joined("person"), {
          runnerId: "rn1",
          ownerId: A.org,
          ownerType: "Organization",
          name: "ci",
          kind: "local",
          capacity: 1,
        })
      ).status,
    ).toBe(404);
    f.orgOwners.set(A.org, [A.person]);
    await ok(RN1, "POST", "/", joined("org"), {
      runnerId: "rn1",
      ownerId: A.org,
      ownerType: "Organization",
      name: "ci",
      kind: "local",
      capacity: 1,
    });
    // auth asked who owns the organization as the computer collected: the queue asks nobody.
    expect(f.reads).toEqual([]);
    // The org's own agent, and a person's agent: neither revokes or stops through it.
    for (const path of ["/revoke", "/jobs"]) {
      const agent = await call(
        RN1,
        "POST",
        path,
        agentClaims(A.orgAgent, A.org, 1),
        start("a-9", 902, "org"),
      );
      expect(agent.status).toBe(404);
    }
    expect(f.reads).toHaveLength(0);
    const elsewhere = await call(
      RN1,
      "POST",
      "/revoke",
      agentClaims(A.agent, A.person, 0),
      {},
    );
    expect(elsewhere.status).toBe(404);
  });
});

describe("the channel", () => {
  it("says at once what's ready, and again when a job is queued", async () => {
    await buildWorld();
    const res = await call(RN1, "GET", "/channel", runnerSeal, null, {
      Upgrade: "websocket",
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    if (ws === null) throw new Error("no socket");
    const frames: string[] = [];
    ws.addEventListener("message", (e) => {
      frames.push(typeof e.data === "string" ? e.data : "");
    });
    ws.accept();
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(frames.map((t): unknown => JSON.parse(t))).toEqual([
      { kind: "ready", queued: 1 },
      { kind: "ready", queued: 2 },
    ]);
    // The queue answers the close with its own, so the take that waited can end.
    const ended = new Promise<number>((r) => {
      ws.addEventListener("close", (e) => r(e.code));
    });
    ws.close(1000, "taken");
    expect(await ended).toBe(1000);
    const plain = await call(RN1, "GET", "/channel", runnerSeal);
    expect(plain.status).toBe(426);
  });
});

describe("a person's own computer's machine door, through its runner's own connection (link/computer-door.ts)", () => {
  const visitor: Sealed = {
    kind: "claims",
    claims: { kind: "service", purpose: "machine", for: 901 },
  };
  const by = (id: number): Record<string, string> => ({
    "x-githost-by": String(id),
  });
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 50));
  /** The runner's socket, and each `door` frame it's sent. */
  async function runner(): Promise<{
    readonly ws: WebSocket;
    readonly doors: { id: string; head: unknown }[];
  }> {
    const res = await call(RN1, "GET", "/socket", runnerSeal, null, {
      Upgrade: "websocket",
    });
    const ws = res.webSocket;
    if (ws === null) throw new Error("no socket");
    const doors: { id: string; head: unknown }[] = [];
    ws.addEventListener("message", (e) => {
      const frame: unknown = JSON.parse(
        typeof e.data === "string" ? e.data : "null",
      );
      if (Reflect.get(Object(frame), "kind") === "door")
        doors.push({
          id: String(Reflect.get(Object(frame), "id")),
          head: Reflect.get(Object(frame), "head"),
        });
    });
    ws.accept();
    await settle();
    return { ws, doors };
  }
  /** githost-runner dialing back for `id`, as door_bridge.rs does. */
  const dialBack = (id: string): Promise<Response> =>
    call(RN1, "GET", "/door/" + id, runnerSeal, null, { Upgrade: "websocket" });

  it("asks who first: anyone but its person learns nothing of it, not even whether it's connected", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    const typeOf = async (res: Response): Promise<[number, unknown]> => [
      res.status,
      Reflect.get(Object(await res.json()), "type"),
    ];
    const ask = (headers: Record<string, string>): Promise<Response> =>
      call(RN1, "GET", "/machine/ls?path=", visitor, null, headers);
    // Not connected: its person hears it's offline, and which computer; anyone else, only no.
    expect(await typeOf(await ask(by(A.org)))).toEqual([
      403,
      "machine-person-only",
    ]);
    const offline = await ask(by(A.person));
    expect(offline.status).toBe(409);
    expect(await offline.json()).toMatchObject({
      type: "offline",
      computer: { id: "rn1" },
    });
    const { ws } = await runner();
    expect(await typeOf(await ask(by(A.org)))).toEqual([
      403,
      "machine-person-only",
    ]);
    expect(await typeOf(await ask({}))).toEqual([403, "machine-person-only"]);
    ws.close();
  });

  it("carries a call to the door and its answer back, on a dial-back taken once", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    const { ws, doors } = await runner();
    const answer = call(
      RN1,
      "GET",
      "/machine/ls?path=src&cookie=no",
      visitor,
      null,
      { ...by(A.person), Authorization: "x", cookie: "githost_session=s" },
    );
    await settle();
    expect(doors).toHaveLength(1);
    const [door] = doors;
    if (door === undefined) throw new Error("no door frame");
    expect(door.id).toMatch(/^[0-9a-f]{64}$/);
    // The door's own path, from the engine's allow-list, and none of the page's credentials.
    expect(door.head).toMatchObject({
      method: "GET",
      path: "/ls?path=src",
      upgrade: false,
      body: false,
    });
    expect(JSON.stringify(door.head)).not.toMatch(
      /cookie|authorization|githost_session/i,
    );
    const back = await dialBack(door.id);
    expect(back.status).toBe(101);
    const bridge = back.webSocket;
    if (bridge === null) throw new Error("no dial-back");
    bridge.accept();
    bridge.send(
      JSON.stringify({
        status: 200,
        headers: [["content-type", "application/json"]],
      }),
    );
    bridge.send(new TextEncoder().encode('{"entries":'));
    bridge.send(new TextEncoder().encode("[]}"));
    bridge.send(JSON.stringify({ end: true }));
    const res = await answer;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ entries: [] });
    // Which computer answered, so an open page knows when the agent has moved.
    expect(res.headers.get("x-computer-id")).toBe("rn1");
    expect(res.headers.get("x-computer-name")).not.toBeNull();
    // Taken once: the same id again, or one nobody asked for, is refused.
    expect((await dialBack(door.id)).status).toBe(404);
    expect((await dialBack("0".repeat(64))).status).toBe(404);
    ws.close();
  });

  it("says its person's computer is offline when it doesn't dial back", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    const { ws } = await runner();
    const res = await call(
      RN1,
      "GET",
      "/machine/ls?path=",
      visitor,
      null,
      by(A.person),
    );
    expect(res.status).toBe(409);
    expect(Reflect.get(Object(await res.json()), "type")).toBe("offline");
    ws.close();
  });
});

describe("a computer's socket (docs/contributing/runners.md)", () => {
  /** A socket opened as the runner, with each frame it's sent, parsed. */
  async function connect(): Promise<{
    readonly ws: WebSocket;
    readonly frames: unknown[];
    readonly closes: number[];
  }> {
    const res = await call(RN1, "GET", "/socket", runnerSeal, null, {
      Upgrade: "websocket",
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    if (ws === null) throw new Error("no socket");
    const frames: unknown[] = [];
    const closes: number[] = [];
    ws.addEventListener("message", (e) => {
      frames.push(JSON.parse(typeof e.data === "string" ? e.data : "null"));
    });
    ws.addEventListener("close", (e) => {
      closes.push(e.code);
    });
    ws.accept();
    await settle();
    return { ws, frames, closes };
  }
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 50));
  const jobIds = (frames: readonly unknown[]): unknown[] =>
    frames.map((f): unknown =>
      Reflect.get(Object(Reflect.get(Object(f), "job")), "id"),
    );
  /** Rows the runner row and the jobs hold, read inside the object. */
  async function inside<T>(
    f: (instance: RunnerQueueDomain, state: DurableObjectState) => T,
  ): Promise<T> {
    return await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      async (instance: RunnerQueueDomain, state: DurableObjectState) =>
        f(instance, state),
    );
  }

  it("is handed what's ready as it connects, and each job as it's queued, with no take", async () => {
    await buildWorld();
    const { ws, frames } = await connect();
    // The fixture's queued wake: handed at once, held while connected (SILENT_MS, not a take's lease).
    expect(frames).toMatchObject([
      { kind: "job", job: { id: "j-1", kind: "wake" } },
    ]);
    const held = Number(
      Reflect.get(Object(Reflect.get(Object(frames[0]), "job")), "lease_until"),
    );
    expect(held - Date.now()).toBeGreaterThan(JobsSql.LEASE_MS);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await settle();
    expect(frames.at(-1)).toMatchObject({
      kind: "job",
      job: { kind: "start", session: "a-1" },
    });
    // Online is the socket being open, and connecting wrote no row: the runner row is as registered.
    const view = await ok(RN1, "GET", "/", runnerSeal);
    expect(view).toMatchObject({
      online: true,
      runner: { askedAt: null, leftAt: null },
    });
    ws.close(1000, "shutdown");
    await settle();
  });

  it("tells which githost-runner it has to an owner told before versions were said, though its report is the same as ever", async () => {
    // An object of its own: one with anything still open from another test can't be put out of memory.
    const f = await fresh("rrn9");
    await register("rrn9", 4);
    const queue = env.RunnerQueueDomain.getByName("rrn9");
    const caller: Caller = { kind: "runner", runner: "rn9", owner: "person" };
    const res = await call("rrn9", "GET", "/socket", caller, null, {
      Upgrade: "websocket",
    });
    res.webSocket?.accept();
    const report = async (): Promise<void> => {
      await ok("rrn9", "POST", "/report", caller, {
        sessions: [],
        folders: [],
        budgets: true,
        conditions: [],
        versions: { running: "0.9.12", installed: "0.9.12" },
      });
      await runInDurableObject(queue, async (instance: RunnerQueueDomain) => {
        await instance.alarm();
      });
    };
    await report();
    const told = f.said.length;
    // As the githost before left it. Its socket is open, so the report after a deploy has nothing to write.
    await runInDurableObject(queue, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE runner SET said_told = '[null,[],4,null,0]'",
      );
    });
    await evictDurableObject(queue);
    await runInDurableObject(queue, (instance: RunnerQueueDomain) => {
      instance.ports = f.ports;
    });
    await report();
    expect(f.said.slice(told)).toMatchObject([{ version: "0.9.12" }]);
    await report();
    expect(f.said).toHaveLength(told + 1);
    res.webSocket?.close(1000, "shutdown");
    await settle();
  });

  it("is told to update itself and nothing more, once at a time, by auth alone (githost#1177)", async () => {
    await buildWorld();
    const forUpdate = (owner: "person" | "org"): Caller => ({
      kind: "service",
      iss: "auth",
      purpose: "runner-update",
      for: owner,
    });
    const update = async (
      caller: Caller = forUpdate("person"),
    ): Promise<unknown> => {
      const res = await call(RN1, "POST", "/update", caller);
      return res.status === 204
        ? 204
        : [res.status, Reflect.get(Object(await res.json()), "type")];
    };
    const said = async (more: Record<string, unknown>): Promise<unknown> => {
      await ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [],
        folders: [],
        budgets: true,
        ...more,
      });
      return Reflect.get(
        Object(await ok(RN1, "GET", "/", runnerSeal)),
        "runner",
      );
    };
    const { ws, frames } = await connect();
    // One from before this, or that Homebrew installed, never says it can.
    await said({ versions: { running: "0.9.12" } });
    expect(await update()).toEqual([409, "cant-update"]);
    const versions = { running: "0.9.13", installed: "0.9.13", updates: true };
    expect(await said({ versions })).toMatchObject({
      canUpdate: true,
      updateAskedAt: null,
      updates: [],
    });
    // Nobody but auth asks it, and for this computer's owner: not the owner themselves here, nor the computer.
    for (const caller of [
      runnerSeal,
      session("session"),
      person,
      forUpdate("org"),
    ])
      expect(await update(caller)).not.toBe(204);
    const updates = () =>
      frames.filter((f) => Reflect.get(Object(f), "kind") === "update");
    expect(updates()).toEqual([]);
    expect(await update()).toBe(204);
    await settle();
    expect(updates()).toEqual([{ kind: "update" }]);
    expect(await update()).toEqual([409, "updating"]);
    // It says how it went in every report from then on: kept once, by githost's own clock.
    const failed = { at: 5, from: "0.9.13", failed: "couldn't download it" };
    for (let i = 0; i < 2; i++)
      expect(await said({ versions, update: failed })).toMatchObject({
        updateAskedAt: null,
        updates: [{ ...failed, at: expect.any(Number) as unknown, saidAt: 5 }],
      });
    expect(await update()).toEqual([409, "failed-lately"]);
    await inside((instance, state) => {
      state.storage.sql.exec(
        "UPDATE runner SET updates = json_set(updates, '$[0].at', 1)",
      );
      instance.context = undefined;
    });
    expect(await update()).toBe(204);
    expect(
      await said({ versions, update: { at: 6, from: "0.9.13", to: "0.9.14" } }),
    ).toMatchObject({
      updateAskedAt: null,
      updates: [{ to: "0.9.14" }, { failed: "couldn't download it" }],
    });
    // One it made by itself says so, from what's stored too (githost#1182), and one asked for never does.
    const alone = { at: 7, from: "0.9.14", to: "0.9.15", by_itself: true };
    await said({ versions, update: alone });
    await inside((instance) => {
      instance.context = undefined;
    });
    const stored: unknown = await said({ versions, update: alone });
    expect(Reflect.get(Object(stored), "updates")).toMatchObject([
      { to: "0.9.15", by_itself: true },
      { to: "0.9.14" },
      { failed: "couldn't download it" },
    ]);
    expect(JSON.stringify(stored).match(/by_itself/g)).toHaveLength(1);
    ws.close(1000, "shutdown");
    await settle();
    expect(await update()).toEqual([409, "offline"]);
  });

  it("hands a new socket what the runner holds, and closes the old one", async () => {
    await buildWorld();
    const first = await connect();
    expect(jobIds(first.frames)).toEqual(["j-1"]);
    const second = await connect();
    // githostd restarted: what it held and hadn't answered comes again (it ignores one it's running).
    expect(jobIds(second.frames)).toEqual(["j-1"]);
    expect(first.closes).toEqual([4001]);
    // The old one going isn't the runner leaving: the new one is open.
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      online: true,
      runner: { leftAt: null },
    });
    second.ws.close(1000, "shutdown");
    await settle();
  });

  it("a job says its idle timeout each time it's handed: pushed, and again to a new socket", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    const first = await connect();
    const ann = start("a-1", 901, "ann");
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...ann,
      spec: { ...ann.spec, agent: { ...ann.spec.agent, remote_control: true } },
    });
    await settle();
    const second = await connect();
    for (const { frames } of [first, second])
      expect(frames.at(-1)).toMatchObject({
        kind: "job",
        job: { session: "a-1", idle_timeout_minutes: 0 },
      });
    second.ws.close(1000, "shutdown");
    await settle();
  });

  it("an answer hands the next job, once there's room", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    const { ws, frames } = await connect();
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await ok(RN1, "POST", "/jobs", session("session"), start("b-1", 902, "bo"));
    await settle();
    // Capacity 1: the second start waits for a place.
    expect(jobIds(frames)).toHaveLength(1);
    const firstId = String(jobIds(frames)[0]);
    await ok(RN1, "POST", "/jobs/" + firstId + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    // Running now, so still no room.
    await settle();
    expect(jobIds(frames)).toHaveLength(1);
    await ok(RN1, "PUT", "/sessions/a-1/state", runnerSeal, {
      state: "asleep",
    });
    await settle();
    expect(frames.at(-1)).toMatchObject({
      kind: "job",
      job: { kind: "start", session: "b-1" },
    });
    ws.close(1000, "shutdown");
    await settle();
  });

  it("going silent past the watch is a failure, seen without a heartbeat row", async () => {
    await buildWorld();
    const { closes } = await connect();
    // The watch an alarm runs, as if STALE_MS passed with no ping.
    const next = await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return LinkOps.watch(context, Date.now() + LinkOps.STALE_MS + 1_000);
    });
    expect(next).toBeUndefined();
    await settle();
    expect(closes).toEqual([4002]);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      online: false,
      runner: { leftHow: "failed" },
    });
  });

  it("a silent computer is offline the moment it's asked", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const { closes } = await connect();
    const asked = await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return LinkOps.online(context, Date.now() + LinkOps.STALE_MS + 1_000);
    });
    expect(asked).toBe(false);
    await settle();
    expect(closes).toEqual([4002]);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      online: false,
      runner: { leftHow: "failed" },
    });
  });

  it("a computer running a session is watched every five minutes", async () => {
    await buildWorld();
    const { ws } = await connect();
    const alarm = await inside(
      async (_instance, state) => await state.storage.getAlarm(),
    );
    expect(alarm).not.toBeNull();
    expect(Number(alarm) - Date.now()).toBeLessThanOrEqual(LinkOps.WATCH_MS);
    ws.close(1000, "shutdown");
    await settle();
  });

  it("a short drop writes the leaving once, and coming back within the grace moves nothing", async () => {
    const f = await buildWorld();
    const { ws } = await connect();
    ws.close(4000, "network changed");
    await settle();
    const view = await ok(RN1, "GET", "/", runnerSeal);
    expect(view).toMatchObject({
      online: false,
      runner: { leftHow: "failed" },
    });
    const again = await connect();
    expect(jobIds(again.frames)).toEqual(["j-1"]);
    // The grace passes: it's back, so its sessions and what it holds stay as they are.
    await inside(async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = scheduled - ?",
        LinkActor.GRACE_MS,
      );
      instance.context = undefined;
      await instance.alarm();
    });
    expect(f.sent.filter((m) => m.state === "asleep")).toEqual([]);
    again.ws.close(1000, "shutdown");
    await settle();
  });

  /** Its agent asleep, then its computer gone `ms`, closed with `reason`; and what a wake asked for then says. */
  async function wokenWhileGone(ms: number, reason: string) {
    const f = await buildWorld();
    const { ws } = await connect();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
    });
    ws.close(1000, reason);
    await settle();
    await inside((instance, state) => {
      state.storage.sql.exec("UPDATE runner SET left_at = left_at - ?", ms);
      instance.context = undefined;
    });
    await drain();
    const wake = () =>
      ok(RN1, "POST", "/jobs", session("session"), {
        spec: { kind: "wake", agent, session: "s-1" },
        agentId: A.agent,
        ownerId: A.person,
      });
    const before = f.sent.length;
    await wake();
    await drain();
    // Asked again while the first still waits, as an Inbox does.
    await wake();
    await drain();
    return {
      said: f.sent.slice(before),
      placement: await ok(RN1, "GET", "/placement", session("session")),
      // Whose Account hears once the computer is back.
      hears: await inside((_instance, state) =>
        RunnerQueueSql.selectLost(state.storage.sql, 10).map((l) => l.agentId),
      ),
    };
  }

  it("an agent asleep as its computer went offline is said to wait for it once something wakes it, 15 minutes on (githost#926)", async () => {
    const { said, placement, hears } = await wokenWhileGone(
      LinkActor.SAY_GONE_MS + 1_000,
      "network changed",
    );
    expect(said).toMatchObject([
      {
        session: "s-1",
        state: "asleep",
        why: LinkActor.lostWhy("studio"),
        incident: expect.stringMatching(/^runner-lost:rn1:/) as unknown,
      },
    ]);
    expect(placement).toMatchObject({
      online: false,
      gone: { name: "studio", at: expect.any(Number) as unknown },
    });
    expect(hears).toEqual([A.agent]);
  });

  it("says so again the next time the computer goes, though nothing woke its agent in between (githost#944)", async () => {
    const f = await buildWorld();
    const first = await connect();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    first.ws.close(4003, "dropped");
    await settle();
    await inside(async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = scheduled - ?",
        LinkActor.GRACE_MS,
      );
      instance.context = undefined;
      await instance.alarm();
    });
    await drain();
    const told = f.sent.map((m) => m.incident).filter((i) => i !== undefined);
    expect(told).toHaveLength(1);
    // Back, with its session asleep there and its agent's Account told so. Then gone again, and written to twice.
    const back = await connect();
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
    });
    await inside((_instance, state) => {
      state.storage.sql.exec("DELETE FROM link_lost");
    });
    back.ws.close(4003, "dropped");
    await settle();
    await inside((instance, state) => {
      state.storage.sql.exec(
        "UPDATE runner SET left_at = left_at - ?",
        LinkActor.SAY_GONE_MS + 1_000,
      );
      instance.context = undefined;
    });
    await drain();
    const before = f.sent.length;
    for (const _ of [1, 2]) {
      await ok(RN1, "POST", "/jobs", session("session"), {
        spec: { kind: "wake", agent, session: "s-1" },
        agentId: A.agent,
        ownerId: A.person,
      });
      await drain();
    }
    const next = f.sent.slice(before).map((m) => m.incident);
    expect(next).toHaveLength(1);
    expect(next).not.toEqual(told);
  });

  it("says nothing of a computer gone for less, or one its person stopped (githost#926)", async () => {
    expect((await wokenWhileGone(60_000, "network changed")).said).toEqual([]);
    const stopped = await wokenWhileGone(
      LinkActor.SAY_GONE_MS + 1_000,
      "shutdown",
    );
    expect(stopped.said).toEqual([]);
    expect(stopped.placement).toMatchObject({ gone: { name: "studio" } });
  });

  it("a computer its person stops in the middle of an agent's turn has nothing running at once, and wakes the agent when it's back", async () => {
    const f = await buildWorld();
    const { ws, frames } = await connect();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    // githost-runner is stopping: it says the agent was cut off, and githost asks for the wake while
    // its socket is still open, so the wake goes down it with nobody left to take it.
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
      cut: "machine-stopped",
    });
    await ok(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "wake", agent, session: "s-1" },
      agentId: A.agent,
      ownerId: A.person,
    });
    await settle();
    expect(jobIds(frames)).toHaveLength(2);
    const wake = jobIds(frames).at(-1);
    ws.close(1000, "shutdown");
    await settle();
    const s = await inside(
      (_instance, state) =>
        SessionsSql.selectSession(state.storage.sql, "s-1")?.state,
    );
    expect(s).toBe("asleep");
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "asleep",
      why: LinkActor.stoppedWhy("studio"),
    });
    const back = await connect();
    expect(jobIds(back.frames)).toEqual([wake]);
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "running",
      why: null,
    });
    back.ws.close(1000, "shutdown");
    await settle();
  });

  it("gone past the grace, its running sessions are asleep and what it held waits for it", async () => {
    const f = await buildWorld();
    const { ws, frames } = await connect();
    // The wake answered: s-1 runs with nothing held. Then a start is handed and held.
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await settle();
    const held = jobIds(frames).at(-1);
    ws.close(4003, "dropped");
    await settle();
    await inside(async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = scheduled - ?",
        LinkActor.GRACE_MS,
      );
      instance.context = undefined;
      await instance.alarm();
    });
    await drain();
    expect(f.sent).toContainEqual(
      expect.objectContaining({ session: "s-1", state: "asleep" }),
    );
    // The start it held is queued again: handed when it comes back.
    const back = await connect();
    expect(jobIds(back.frames)).toEqual([held]);
    back.ws.close(1000, "shutdown");
    await settle();
  });

  it("an agent being woken on a computer that dropped is said to be asleep past the grace, and wakes when it's back", async () => {
    const f = await buildWorld();
    const { ws, frames } = await connect();
    expect(jobIds(frames)).toEqual(["j-1"]);
    ws.close(4003, "dropped");
    await settle();
    await inside(async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = scheduled - ?",
        LinkActor.GRACE_MS,
      );
      instance.context = undefined;
      await instance.alarm();
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "asleep",
      why: LinkActor.lostWhy("studio"),
    });
    const back = await connect();
    expect(jobIds(back.frames)).toEqual(["j-1"]);
    back.ws.close(1000, "shutdown");
    await settle();
  });

  it("a turn its computer stopped under, off past the grace, is still said cut off when it's back", async () => {
    const f = await buildWorld();
    const { ws } = await connect();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    ws.close(4003, "dropped");
    await settle();
    await inside(async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = scheduled - ?",
        LinkActor.GRACE_MS,
      );
      instance.context = undefined;
      await instance.alarm();
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "asleep",
      why: LinkActor.lostWhy("studio"),
    });
    const told = f.sent.length;
    const stopped = async (): Promise<void> => {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "asleep",
        cut: "machine-stopped",
      });
      await drain();
    };
    await stopped();
    expect(f.sent.slice(told)).toMatchObject([
      { session: "s-1", state: "running", why: null },
      {
        session: "s-1",
        state: "asleep",
        why: null,
        cut: "its machine stopped in the middle of its turn",
      },
    ]);
    // Said again (an answer lost on the way): settled, so it isn't woken twice.
    await stopped();
    expect(f.sent.length).toBe(told + 2);
  });

  it("a computer its person stopped, off past the grace, puts its sessions to sleep there, not lost (githost#237)", async () => {
    const f = await buildWorld();
    const { ws } = await connect();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    ws.close(1000, "shutdown");
    await settle();
    await inside(async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = scheduled - ?",
        LinkActor.GRACE_MS,
      );
      instance.context = undefined;
      await instance.alarm();
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "asleep",
      why: LinkActor.stoppedWhy("studio"),
    });
    expect(
      f.sent.some(
        (s) => Reflect.get(Object(s), "why") === LinkActor.lostWhy("studio"),
      ),
    ).toBe(false);
    // Nobody was told it went offline, so nobody is told it's back.
    expect(
      await inside(
        (_instance, state) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM link_lost")
            .one().n,
      ),
    ).toBe(0);
  });

  it("a job taken over HTTP before the socket came up is held, not failed when its lease lapses", async () => {
    const f = await buildWorld();
    // Taken over HTTP, and its two-minute lease lapsed while it runs: a stop saving its work, say.
    expect(await ok(RN1, "POST", "/jobs/take", runnerSeal)).toMatchObject({
      job: { id: "j-1" },
    });
    await inside((_instance, state) => {
      state.storage.sql.exec("UPDATE jobs SET lease_until = 1");
    });
    const { ws, frames } = await connect();
    // Handed again, for a githostd that restarted, and held as a pushed job is.
    expect(jobIds(frames)).toEqual(["j-1"]);
    const held = Number(
      Reflect.get(Object(Reflect.get(Object(frames[0]), "job")), "lease_until"),
    );
    expect(held - Date.now()).toBeGreaterThan(JobsSql.LEASE_MS);
    await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      LinkOps.watch(context, Date.now());
    });
    // Its answer is the one that counts.
    const answered = await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, {
      ok: true,
    });
    expect(answered).toMatchObject({
      job: { state: "done", result: { ok: true } },
    });
    expect(
      f.sent.filter((m) => m.why?.includes("never answered") === true),
    ).toEqual([]);
    ws.close(1000, "shutdown");
    await settle();
  });

  it("a take answered as the socket opens holds its job as a push does", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const { ws } = await connect();
    // Queued without the socket hearing: the take under way as it opened gets there first.
    await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      JobsOps.enqueue(context, start("a-1", 901, "ann"), Date.now());
    });
    const taken = await ok(RN1, "POST", "/jobs/take", runnerSeal);
    const until = Number(
      Reflect.get(Object(Reflect.get(Object(taken), "job")), "lease_until"),
    );
    expect(until - Date.now()).toBeGreaterThan(JobsSql.LEASE_MS);
    ws.close(1000, "shutdown");
    await settle();
  });

  it("pushes a held start the moment a report says agents can start there again (githost#639)", async () => {
    await buildWorld();
    const { frames } = await connect();
    const said = (cannot_start?: CannotStart): Promise<unknown> =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [],
        folders: [],
        budgets: true,
        conditions: [],
        ...(cannot_start === undefined ? {} : { cannot_start }),
      });
    await said("not-trusted");
    await ok(RN1, "POST", "/jobs", person, start("a-1", 901, "ann"));
    await settle();
    const starts = (): unknown[] =>
      frames.filter((x) => JSON.stringify(x).includes('"a-1"'));
    expect(starts()).toEqual([]);
    await said();
    await settle();
    expect(starts()).toHaveLength(1);
  });

  it("a computer removed is offline at once, its socket closed", async () => {
    await buildWorld();
    const { closes } = await connect();
    await ok(RN1, "POST", "/revoke", person);
    await settle();
    expect(closes).toEqual([4003]);
    const now = await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return { online: LinkOps.online(context), how: context.entity.leftHow };
    });
    expect(now).toEqual({ online: false, how: "shutdown" });
  });

  /** What was told of each session, newest last. */
  const toldOf = (f: ReturnType<typeof fakes>) =>
    f.sent.map(({ session: s, state, why, incident }) => ({
      session: s,
      state,
      why,
      incident,
    }));
  const incident = "computer-removed:rn1";
  const why = "its computer was removed";

  it("a computer removed ends every session on it at once: running, asleep and not yet started", async () => {
    const f = await buildWorld();
    // s-1 runs with a wake queued; two more wait to start, and one sleeps.
    await ok(RN1, "POST", "/jobs", person, start("a-1", 901, "ann"));
    await ok(RN1, "POST", "/jobs", person, start("b-1", 902, "bob"));
    await inside((_instance, state) => {
      SessionsSql.insertSession(state.storage.sql, {
        id: "c-1",
        agentId: 903,
        agentLogin: "cat",
        state: "asleep",
        since: 1,
        why: null,
      });
    });
    await ok(RN1, "POST", "/revoke", person);
    await drain();
    expect(
      toldOf(f).toSorted((a, b) => a.session.localeCompare(b.session)),
    ).toEqual(
      ["a-1", "b-1", "c-1", "s-1"].map((s) => ({
        session: s,
        state: "ended",
        why,
        incident,
      })),
    );
    expect(await ok(RN1, "GET", "/", person)).toMatchObject({
      sessions: [],
      openJobs: 0,
    });
    // Asked again, as auth's queue may: nobody hears twice.
    const told = f.sent.length;
    await ok(RN1, "POST", "/revoke", person);
    await drain();
    expect(f.sent).toHaveLength(told);
  });

  it("its person stops every session on it at once, each agent's Account told who, and Remove still has nothing to end (githost#245)", async () => {
    const f = await buildWorld();
    // s-1 runs; a-1 waits to start; c-1 sleeps; d-1 is stopping already, its stop its own.
    await ok(RN1, "POST", "/jobs", person, start("a-1", 901, "ann"));
    await inside((_instance, state) => {
      const sql = state.storage.sql;
      for (const [id, agentId, login, st] of [
        ["c-1", 903, "cat", "asleep"],
        ["d-1", 904, "dee", "stopping"],
      ] as const) {
        SessionsSql.insertSession(sql, {
          id,
          agentId,
          agentLogin: login,
          state: st,
          since: 1,
          why: null,
        });
        JobsSql.insertJob(
          sql,
          {
            id: "j-" + id,
            agentId,
            spec: {
              kind: "wake",
              agent: {
                login,
                name: login,
                email: login + "@x.test",
                budget: false,
              },
              session: id,
            },
          },
          1,
        );
      }
    });
    // Only its person: an agent of theirs, or a stranger, finds nothing.
    expect(
      (
        await call(
          RN1,
          "POST",
          "/sessions/stop",
          agentClaims(A.agent, A.person, 0),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(RN1, "POST", "/sessions/stop", {
          kind: "seal",
          as: "stranger",
        })
      ).status,
    ).toBe(404);
    // Those agents alone, where they're named (githost#1037): one with no session here stops nothing.
    expect(
      await ok(RN1, "POST", "/sessions/stop-agents", person, {
        agents: [987_654],
      }),
    ).toEqual({ stopped: 0 });
    for (const agents of [undefined, "all", ["1"], [0]])
      expect(
        (await call(RN1, "POST", "/sessions/stop-agents", person, { agents }))
          .status,
      ).toBe(400);
    f.sent.length = 0;
    expect(await ok(RN1, "POST", "/sessions/stop", person)).toEqual({
      stopped: 3,
    });
    await drain();
    const told = f.sent
      .map(({ session: s, state, why, by }) => ({ session: s, state, why, by }))
      .toSorted((a, b) => a.session.localeCompare(b.session));
    // Not yet taken, a-1 just ends; the others stop as an agent's own stop does, their work pushed.
    expect(told).toEqual([
      { session: "a-1", state: "ended", why: "stopped", by: undefined },
      { session: "c-1", state: "stopping", why: null, by: A.person },
      { session: "s-1", state: "stopping", why: null, by: A.person },
    ]);
    const stops = await inside((_instance, state) =>
      JobsSql.selectRecent(state.storage.sql, 20)
        .map(JobsSql.stored)
        .filter((j) => j.kind === "stop" && j.state !== "done")
        .map((j) => [j.spec.session, j.spec.by])
        .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    expect(stops).toEqual([
      ["c-1", "u" + String(A.person)],
      ["s-1", "u" + String(A.person)],
    ]);
    // Asked again: what's stopping is left to its stop, and nobody hears twice.
    const heard = f.sent.length;
    expect(await ok(RN1, "POST", "/sessions/stop", person)).toEqual({
      stopped: 0,
    });
    await drain();
    expect(f.sent).toHaveLength(heard);
  });

  it("stops the sessions of the agents named, and leaves the others at work (githost#1037)", async () => {
    await buildWorld();
    await ok(RN1, "POST", "/jobs", person, start("a-1", 901, "ann"));
    await ok(RN1, "POST", "/jobs", person, start("b-1", 902, "ben"));
    expect(
      await ok(RN1, "POST", "/sessions/stop-agents", person, {
        agents: [901],
      }),
    ).toEqual({ stopped: 1 });
    const live = await inside((_instance, state) =>
      SessionsSql.selectLive(state.storage.sql).map((s) => [s.id, s.state]),
    );
    expect(live.filter(([id]) => id === "a-1" || id === "b-1")).toEqual([
      ["b-1", "starting"],
    ]);
    // Only its person: an agent of theirs finds nothing.
    expect(
      (
        await call(
          RN1,
          "POST",
          "/sessions/stop-agents",
          agentClaims(A.agent, A.person, 0),
          { agents: [902] },
        )
      ).status,
    ).toBe(404);
  });

  it("a stop waiting on a removed computer stays the stop someone asked for, and a renewal's old session renewed", async () => {
    const f = await buildWorld();
    await ok(RN1, "POST", "/jobs", person, start("a-1", 901, "ann"));
    await ok(RN1, "POST", "/jobs", person, {
      ...start("s-2", A.agent, "mona-agent"),
      spec: { kind: "fresh", agent, session: "s-2", ends: "s-1" },
    });
    await inside((_instance, state) => {
      SessionsSql.insertSession(state.storage.sql, {
        id: "c-1",
        agentId: 903,
        agentLogin: "cat",
        state: "running",
        since: 1,
        why: null,
      });
    });
    await ok(RN1, "POST", "/jobs", person, {
      ...start("c-1", 903, "cat"),
      spec: {
        kind: "stop",
        agent: { ...agent, login: "cat", name: "cat" },
        session: "c-1",
      },
    });
    await ok(RN1, "POST", "/revoke", person);
    await drain();
    const ended = new Map(
      toldOf(f)
        .filter((m) => m.state === "ended")
        .map((m) => [m.session, m.why]),
    );
    expect(Object.fromEntries(ended)).toEqual({
      "a-1": why,
      "c-1": "stopped, not confirmed: " + why,
      "s-1": "renewed",
      "s-2": why,
    });
  });

  it("a computer that ended its sessions as it left has nothing more told when it's removed", async () => {
    const f = await buildWorld();
    await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      JobsSql.markDone(context.sql, "j-1", { ok: true }, Date.now());
    });
    await ok(RN1, "POST", "/report", runnerSeal, {
      budgets: true,
      folders: [],
      sessions: [
        {
          session: "s-1",
          agent: "mona-agent",
          state: "ended",
          why: "ended: its computer left githost",
        },
      ],
    });
    await drain();
    const told = f.sent.length;
    expect(told).toBeGreaterThan(0);
    await ok(RN1, "POST", "/revoke", runnerSeal);
    await drain();
    expect(f.sent).toHaveLength(told);
  });

  it("a removed computer reconnecting on its seal is refused, and handed nothing it held", async () => {
    await buildWorld();
    const first = await connect();
    // The fixture's wake, held by the runner while it's connected.
    expect(jobIds(first.frames)).toEqual(["j-1"]);
    await ok(RN1, "POST", "/revoke", person);
    await settle();
    const res = await call(RN1, "GET", "/socket", runnerSeal, null, {
      Upgrade: "websocket",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: "revoked" });
    expect(res.webSocket).toBeNull();
    expect(first.closes).toEqual([4003]);
    // The socket refuses it itself too, past the edge's check: nothing accepted, nothing handed.
    const direct = await inside((instance, state) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      let status: number | undefined;
      try {
        instance.socket(
          new Request("https://runner-queue.local/socket", {
            headers: { Upgrade: "websocket" },
          }),
          context,
        );
      } catch (error) {
        status = Number(Reflect.get(Object(error), "status"));
      }
      return { status, open: state.getWebSockets(LinkOps.PUSH).length };
    });
    expect(direct).toEqual({ status: 403, open: 0 });
  });

  it("an idle connected computer's reports write nothing, though its object slept between them", async () => {
    await buildWorld();
    await connect();
    const report = (diskFree: number): RunnerQueue.Report => ({
      sessions: [],
      folders: [{ agent: "mona-agent", bytes: 10e6 }],
      disk_free: diskFree,
      budgets: true,
      conditions: [],
    });
    /** The object starts again, remembering nothing it heard; its row last written `ago` before. */
    const wake = (ago: number): Promise<void> =>
      inside((instance, state) => {
        state.storage.sql.exec(
          "UPDATE runner SET seen_at = ? WHERE k = 1",
          Date.now() - ago,
        );
        instance.context = undefined;
      });
    await written(report(50e9));
    await settle();
    await wake(4 * 60_000);
    expect(await written(report(50e9))).toBe(0);
    // What its owner reads is when its socket was last heard, not the older row.
    const view = (await ok(RN1, "GET", "/", runnerSeal)) as {
      readonly runner: { readonly seenAt: number };
    };
    expect(view.runner.seenAt).toBeGreaterThan(Date.now() - 60_000);
    // A change is written, and so is the first report once the row is an hour old.
    await wake(4 * 60_000);
    expect(await written(report(40e9))).toBeGreaterThan(0);
    await wake(61 * 60_000);
    expect(await written(report(40e9))).toBeGreaterThan(0);
  });

  it("auth closes a removed computer's queue on its runner-removed seal, for its owner only, as often as it asks", async () => {
    await buildWorld();
    const { closes } = await connect();
    const removedFor = (
      who: "person" | "stranger",
      purpose = "runner-removed",
    ): Caller => ({ kind: "service", iss: "auth", purpose, for: who });
    // Another owner's, or another of auth's purposes, closes nothing.
    expect(
      (await call(RN1, "POST", "/revoke", removedFor("stranger"))).status,
    ).toBe(404);
    expect(
      (await call(RN1, "POST", "/revoke", removedFor("person", "session")))
        .status,
    ).toBe(401);
    await settle();
    expect(closes).toEqual([]);
    expect(
      (await call(RN1, "POST", "/revoke", removedFor("person"))).status,
    ).toBe(204);
    await settle();
    expect(closes).toEqual([4003]);
    const first = await inside((instance) => instance.initContext()?.entity);
    // Again, as auth's queue may: nothing changes, revokedAt still says when it first was.
    expect(
      (await call(RN1, "POST", "/revoke", removedFor("person"))).status,
    ).toBe(204);
    const again = await inside((instance) => instance.initContext()?.entity);
    expect(first?.revokedAt).not.toBeNull();
    expect(again?.revokedAt).toBe(first?.revokedAt);
  });

  it("a removed computer's queue pushes nothing, not even what it holds", async () => {
    await buildWorld();
    const { ws, frames } = await connect();
    expect(jobIds(frames)).toEqual(["j-1"]);
    const pushed = await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      // Revoked here and nowhere else: its socket is still open, as if the revoke's close were lost.
      RunnerQueueSql.revoke(context.sql, Date.now());
      const revoked = instance.initContext();
      if (revoked === undefined) throw new Error("not constructed");
      return {
        again: JobsOps.push(revoked, Date.now(), true),
        fresh: JobsOps.push(revoked, Date.now(), false),
      };
    });
    expect(pushed).toEqual({ again: [], fresh: [] });
    ws.close(1000, "shutdown");
    await settle();
  });

  it("a silent socket leaves once: its close, heard after, doesn't start the grace over", async () => {
    await buildWorld();
    const { ws } = await connect();
    const at = Date.now() + LinkOps.STALE_MS + 1_000;
    const left = await inside((instance, state) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      const socket = state.getWebSockets(LinkOps.PUSH)[0];
      if (socket === undefined) throw new Error("no socket");
      LinkOps.watch(context, at);
      LinkOps.closed(context, socket, 1006, "", at + 60_000);
      return {
        at: context.entity.leftAt,
        lost: state.storage.sql
          .exec(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'link/lost'",
          )
          .one()["n"],
      };
    });
    expect(left).toEqual({ at, lost: 1 });
    ws.close(1000, "");
    await settle();
  });

  /** Every message due within `ms`, run as the alarm runs them. */
  async function pass(ms: number): Promise<void> {
    await inside(async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = scheduled - ?",
        ms,
      );
      // As the runtime does when it fires.
      await state.storage.deleteAlarm();
      instance.context = undefined;
      await instance.alarm();
    });
  }

  /** As if it had left more than the grace ago. */
  async function leftLongAgo(): Promise<void> {
    await inside((instance, state) => {
      const ago = LinkActor.GRACE_MS + 1_000;
      state.storage.sql.exec("UPDATE runner SET left_at = left_at - ?", ago);
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = 0, payload = json_set(payload, '$.leftAt', json_extract(payload, '$.leftAt') - ?) WHERE type = 'link/lost'",
        ago,
      );
      instance.context = undefined;
    });
  }

  it("tells its owner's Account it's online once, however often it drops and comes back", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    let { ws } = await connect();
    await pass(ToldActor.TELL_MS);
    expect(f.links).toMatchObject([
      { kind: "runner/link", runner: "rn1", online: true },
    ]);
    for (let i = 0; i < 3; i++) {
      ws.close(4000, "network changed");
      await settle();
      ({ ws } = await connect());
    }
    await pass(LinkActor.GRACE_MS);
    expect(f.links).toHaveLength(1);
    // githostd restarts: a shutdown, and back before its owner is told.
    ws.close(1000, "shutdown");
    await settle();
    ({ ws } = await connect());
    await pass(LinkActor.GRACE_MS);
    expect(f.links).toHaveLength(1);
    ws.close(1000, "shutdown");
    await settle();
  });

  it("a computer is told online as it connects, and offline once when it shuts down", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    let { ws } = await connect();
    await pass(0);
    expect(f.links.map((l) => l.online)).toEqual([true]);
    ws.close(1000, "shutdown");
    await settle();
    await pass(ToldActor.TELL_MS);
    expect(f.links.map((l) => l.online)).toEqual([true, false]);
    // Back and gone again at once: online is told as it connects, so its going is told too.
    ({ ws } = await connect());
    // Sent before it goes, however busy this machine is.
    await pass(0);
    ws.close(1000, "shutdown");
    await settle();
    await pass(ToldActor.TELL_MS);
    expect(f.links.map((l) => l.online)).toEqual([true, false, true, false]);
    expect(f.links[3]?.at).toBeGreaterThanOrEqual(f.links[2]?.at ?? Infinity);
    await leftLongAgo();
    await pass(0);
    await pass(ToldActor.TELL_MS);
    expect(f.links).toHaveLength(4);
  });

  it("an idle computer that goes silent, with nobody asking, is told offline", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    const { closes } = await connect();
    await pass(ToldActor.TELL_MS);
    expect(f.links.map((l) => l.online)).toEqual([true]);
    // The slow watch is what looks: as it would with no ping since the socket opened.
    const silent = LinkOps.IDLE_WATCH_MS;
    await inside(async (instance, state) => {
      const at = Number(await state.storage.getAlarm()) - Date.now();
      expect(at).toBeGreaterThan(LinkOps.WATCH_MS);
      expect(at).toBeLessThanOrEqual(silent);
      for (const ws of state.getWebSockets(LinkOps.PUSH))
        ws.serializeAttachment({ since: Date.now() - silent });
      instance.context = undefined;
      await instance.alarm();
    });
    await settle();
    expect(closes).toEqual([4002]);
    // At once: it had been quiet for minutes already. Its sessions have their grace still.
    await pass(ToldActor.TELL_MS);
    expect(f.links.map((l) => l.online)).toEqual([true, false]);
    await leftLongAgo();
    await pass(0);
    await pass(ToldActor.TELL_MS);
    expect(f.links).toHaveLength(2);
  });

  it("a computer back while its leaving is being sent is told online after", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    const first = await connect();
    await pass(ToldActor.TELL_MS);
    const send = f.ports.sendLink.bind(f.ports);
    f.ports.sendLink = async (message) => {
      await send(message);
      f.ports.sendLink = send;
      await inside((instance) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("not constructed");
        LinkOps.accept(context, new WebSocketPair()[1], Date.now());
      });
    };
    first.ws.close(1000, "shutdown");
    await settle();
    await pass(ToldActor.TELL_MS);
    await pass(ToldActor.TELL_MS);
    expect(f.links.map((l) => l.online)).toEqual([true, false, true]);
  });

  it("holds a start at once for a computer its person stopped, and only past the grace for one that dropped (githost#200)", async () => {
    const f = await fresh(RN1);
    await register(RN1, 4);
    const queue = (id: string, agentId: number, login: string) =>
      ok(RN1, "POST", "/jobs", session("session"), start(id, agentId, login));
    await ok(RN1, "POST", "/report", runnerSeal, { sessions: [], folders: [] });
    const first = await connect();
    first.ws.close(4000, "network changed");
    await settle();
    await queue("a-1", 901, "ann");
    await pass(0);
    // It may be back in a moment, as a laptop that changed its network is.
    expect(f.helds).toEqual([]);
    const second = await connect();
    second.ws.close(1000, "shutdown");
    await settle();
    await queue("b-1", 902, "bob");
    await pass(0);
    expect(f.helds.filter((h) => h.agentId === 902)).toMatchObject([
      { ask: { on: "computer", reason: "offline" } },
    ]);
    // githost-runner runs there again.
    await connect();
    await pass(0);
    expect(f.helds.filter((h) => h.agentId === 902).slice(1)).toMatchObject([
      { ask: null },
    ]);
  });

  it("tells it offline at once on a shutdown, and only past the grace on a drop", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    const first = await connect();
    await pass(ToldActor.TELL_MS);
    first.ws.close(1000, "shutdown");
    await settle();
    // A send that fails is tried again.
    f.failSends = true;
    await pass(ToldActor.TELL_MS);
    expect(f.links.map((l) => l.online)).toEqual([true]);
    f.failSends = false;
    await pass(60_000);
    expect(f.links.map((l) => l.online)).toEqual([true, false]);

    const second = await connect();
    await pass(ToldActor.TELL_MS);
    expect(f.links.map((l) => l.online)).toEqual([true, false, true]);
    second.ws.close(4000, "network changed");
    await settle();
    await pass(ToldActor.TELL_MS);
    expect(f.links).toHaveLength(3);
    await leftLongAgo();
    await pass(0);
    await pass(ToldActor.TELL_MS);
    expect(f.links.map((l) => l.online)).toEqual([true, false, true, false]);
  });

  it("gone past the grace and back before its owner is told, it's told offline as of then, then online (githost#229)", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    const first = await connect();
    await pass(ToldActor.TELL_MS);
    first.ws.close(4000, "network changed");
    await settle();
    await leftLongAgo();
    const leftAt = await inside(
      (_instance, state) =>
        state.storage.sql
          .exec<{ at: number }>("SELECT left_at AS at FROM runner")
          .one().at,
    );
    // The grace is over: its sessions move, and its owner is to hear.
    await pass(0);
    // It's back before that's told.
    const second = await connect();
    await pass(ToldActor.TELL_MS);
    await pass(ToldActor.TELL_MS);
    expect(f.links.map((l) => [l.online, l.at])).toEqual([
      [true, f.links[0]?.at],
      [false, leftAt],
      [true, f.links[2]?.at],
    ]);
    expect(f.links[2]?.at).toBeGreaterThan(leftAt);
    second.ws.close(1000, "shutdown");
    await settle();
  });

  it("lost with a session running, then back: each agent it stopped is told, once, so its maker's line says so (githost#229)", async () => {
    const f = await buildWorld();
    const first = await connect();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    await pass(ToldActor.TELL_MS);
    first.ws.close(4003, "dropped");
    await settle();
    await leftLongAgo();
    await pass(0);
    const leftAt = await inside(
      (_instance, state) =>
        state.storage.sql
          .exec<{ at: number }>("SELECT left_at AS at FROM runner")
          .one().at,
    );
    const asleep = f.sent.find((m) => m.state === "asleep");
    expect(asleep?.why).toBe(LinkActor.lostWhy("studio"));
    await pass(ToldActor.TELL_MS);
    expect(f.backs).toEqual([]);
    // Its owner hears it went with an agent on it, for its person's line, and that it's back after.
    const stopped = { leftAt, count: 1, agents: [asleep?.agentId] };
    expect(f.links.at(-1)).toMatchObject({ online: false, stopped });
    const second = await connect();
    await pass(ToldActor.TELL_MS);
    await pass(0);
    expect(f.links.at(-1)).toMatchObject({ online: true, stopped });
    expect(f.backs).toEqual([
      {
        kind: "runner/back",
        agentId: asleep?.agentId,
        runner: "rn1",
        ownerId: expect.any(Number) as unknown,
        name: "studio",
        leftAt,
        at: expect.any(Number) as unknown,
      },
    ]);
    expect(
      await inside(
        (_instance, state) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM link_lost")
            .one().n,
      ),
    ).toBe(0);
    // Gone and back again with nothing running: nobody to tell.
    second.ws.close(1000, "shutdown");
    await settle();
    await pass(ToldActor.TELL_MS);
    const third = await connect();
    await pass(ToldActor.TELL_MS);
    await pass(0);
    expect(f.backs).toHaveLength(1);
    third.ws.close(1000, "shutdown");
    await settle();
  });

  it("is a computer's: a container takes over HTTP", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    const plain = await call(RN1, "GET", "/socket", runnerSeal);
    expect(plain.status).toBe(426);
  });
});

describe("a stop nobody answers", () => {
  /** As if `ms` had passed since everything was queued: the queue's messages, and its jobs. */
  async function later(ms: number): Promise<void> {
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      async (instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = scheduled - ?",
          ms,
        );
        state.storage.sql.exec(
          "UPDATE jobs SET created_at = created_at - ?",
          ms,
        );
        instance.context = undefined;
        await instance.alarm();
      },
    );
  }
  const agent = start("", 901, "ann").spec.agent;
  const stopOf = (sessionId: string): RunnerQueue.EnqueueBody => ({
    ...start("", 901, "ann"),
    spec: { kind: "stop", agent, session: sessionId },
  });
  const running = async (): Promise<void> => {
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-1",
    });
  };

  it("ends it, not confirmed, past its bound, and the agent may start again", async () => {
    const f = await fresh(RN1);
    await running();
    // The computer takes the stop and goes away with the session running: nothing answers it.
    await ok(RN1, "POST", "/jobs", session("session"), stopOf("a-1"));
    const stop = await take();
    expect(stop).toMatchObject({ kind: "stop", session: "a-1" });
    await later(JobsOps.STOP_BOUND_MS - 60_000);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      sessions: [{ id: "a-1", state: "stopping" }],
    });
    await later(60_000);
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "a-1",
      state: "ended",
      why: "stopped, not confirmed: its runner didn't answer within 25 minutes",
    });
    // The computer comes back and answers late: settled already, nothing moves again.
    const told = f.sent.length;
    await ok(RN1, "POST", "/jobs/" + (stop?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
    });
    await drain();
    expect(f.sent.length).toBe(told);
    const again = await call(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-2", 901, "ann"),
    );
    expect(again.status).toBe(201);
  });

  it("settles one asked again past its bound at once, as auth's own hour does", async () => {
    const f = await fresh(RN1);
    await running();
    await ok(RN1, "POST", "/jobs", session("session"), stopOf("a-1"));
    // A stop queued before its bound was: no message ends it.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "DELETE FROM actor_queue WHERE type = 'jobs/unanswered'",
        );
        state.storage.sql.exec(
          "UPDATE jobs SET created_at = created_at - ?",
          JobsOps.STOP_BOUND_MS,
        );
      },
    );
    await ok(RN1, "POST", "/jobs", session("session"), stopOf("a-1"));
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "a-1",
      state: "ended",
      why: "stopped, not confirmed: its runner didn't answer within 25 minutes",
    });
  });

  it("never runs a renewal whose session ended past its bound, nor ends the live one for it", async () => {
    // brand-lead, 17 Dec: its container took a renewal and went away; the renewal's session was
    // stopped and ended past its bound; the next container took the renewal again, ended the live
    // session for it and couldn't start the one that had ended.
    const f = await fresh(RN1);
    await running();
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...start("a-2", 901, "ann"),
      spec: { kind: "fresh", agent, session: "a-2", ends: "a-1" },
    });
    // (This file's take() names every kind but start and stop a wake.)
    expect(await take()).toMatchObject({ session: "a-2" });
    await ok(RN1, "POST", "/jobs", session("session"), stopOf("a-2"));
    await later(JobsOps.STOP_BOUND_MS);
    await drain();
    expect(f.sent.at(-1)).toMatchObject({ session: "a-2", state: "ended" });
    // What the container held goes back in line, as when it ends (JobsSql.releaseHeld).
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE jobs SET state = 'queued', lease_until = NULL WHERE state = 'leased'",
        );
      },
    );
    const told = f.sent.length;
    let next = await take();
    while (next !== null && next.kind === "stop") next = await take();
    expect(next).toBeNull();
    await drain();
    expect(f.sent.slice(told)).not.toContainEqual(
      expect.objectContaining({ session: "a-1", state: "ended" }),
    );
  });
});

describe("a remove", () => {
  it("is refused on a person's own computer: it's for a container's home", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const base = start("a-1", 901, "ann");
    const res = await call(RN1, "POST", "/jobs", session("session"), {
      ...base,
      spec: {
        kind: "remove",
        agent: base.spec.agent,
        session: "a-1",
        path: "program/.git",
      },
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ type: "not-a-container" });
  });
});

describe("a start no runner takes", () => {
  /** Run the queue's alarm as if `ms` had passed since everything was queued, `quiet` since the last report. */
  async function later(ms: number, quiet = ms): Promise<void> {
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      async (instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = scheduled - ?",
          ms,
        );
        state.storage.sql.exec(
          "UPDATE runner SET seen_at = seen_at - ? WHERE seen_at IS NOT NULL",
          quiet,
        );
        // The object restarted, so what a report told it is gone; it has been up a deadline, long
        // enough to have heard the computer's next report had there been one.
        instance.context = undefined;
        const context = instance.initContext();
        if (context !== undefined)
          instance.context = {
            ...context,
            startedAt: context.startedAt - UntakenActor.DEADLINE_MS,
          };
        await instance.alarm();
      },
    );
  }
  const report = (): Promise<unknown> =>
    ok(RN1, "POST", "/report", runnerSeal, { sessions: [], folders: [] });

  it("fails at its deadline when its computer is out of touch, and the agent's record hears it never started", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await later(UntakenActor.DEADLINE_MS - 60_000);
    expect(f.sent.filter((m) => m.state === "ended")).toEqual([]);
    await later(60_000);
    expect(f.sent.at(-1)).toMatchObject({
      session: "a-1",
      state: "ended",
      why: "failed: never started: no runner took it, and studio has never been in touch with githost",
    });
    // Its job is done: the computer, back, doesn't start it.
    expect(await take()).toBeNull();
  });

  it("waits on while its computer is in touch and full, and fails once it's gone quiet", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const first = await take();
    if (first === null) throw new Error("no job");
    await ok(RN1, "POST", "/jobs/" + first.id + "/ack", runnerSeal, {
      ok: true,
    });
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("b-1", 902, "bob"),
    );
    // It reported a minute before the deadline: in touch.
    await report();
    await later(UntakenActor.DEADLINE_MS, 60_000);
    expect(f.sent.filter((m) => m.session === "b-1")).toEqual([]);
    // Its computer last reported a deadline ago, and has said nothing since.
    await later(UntakenActor.DEADLINE_MS);
    const ended = f.sent.filter((m) => m.session === "b-1");
    expect(ended.map((m) => m.state)).toEqual(["ended"]);
    expect(ended[0]?.why).toMatch(
      /^failed: never started: no runner took it, and studio was offline$/,
    );
  });

  describe("that a person asked for (githost#1156)", () => {
    /** Asked for by a person, as auth notes it. */
    const asked = (
      sessionId: string,
      agentId: number,
      login: string,
      more: Partial<RunnerQueue.JobSpec> = {},
    ): RunnerQueue.EnqueueBody => {
      const body = start(sessionId, agentId, login);
      return { ...body, spec: { ...body.spec, lasts: true, ...more } };
    };
    const queue = (body: RunnerQueue.EnqueueBody): Promise<unknown> =>
      ok(RN1, "POST", "/jobs", session("session"), body);
    const answered = (
      m: Inbound.RunnerStandsMessage | undefined,
      body: RunnerQueue.StandsBody,
      agentId = m?.agentId ?? 0,
    ): Promise<Response> =>
      call(
        RN1,
        "POST",
        "/jobs/" + (m?.job ?? "none") + "/stands",
        {
          kind: "claims",
          claims: { kind: "service", purpose: "session", for: agentId },
        },
        body,
      );
    /** Its computer was off for `ms`, with everything due meanwhile run. */
    const off = async (ms = 3 * 24 * 3_600_000): Promise<void> => {
      await later(UntakenActor.IN_TOUCH_MS);
      await later(0);
      await later(ms);
      await later(0);
    };
    /** Its computer is on again. */
    const back = async (): Promise<void> => {
      await report();
      await later(0, 0);
      await later(0, 0);
    };

    it("waits for days while its computer is off, and says so, where an agent's ends at its deadline", async () => {
      const f = await fresh(RN1);
      await register(RN1, 2);
      await queue(asked("a-1", 901, "ann"));
      await queue(start("b-1", 902, "bob"));
      await off();
      expect(
        f.sent.filter((m) => m.state === "ended").map((m) => m.session),
      ).toEqual(["b-1"]);
      const held = f.helds
        .filter((h) => h.ask !== null)
        .toSorted((x, y) => x.agentId - y.agentId);
      expect(held).toMatchObject([
        { agentId: 901, ask: { reason: "offline", lasts: true } },
        { agentId: 902, ask: { reason: "offline" } },
      ]);
      expect(held[1]?.ask).not.toHaveProperty("lasts");
      // Nobody is asked anything while it's off.
      expect(f.stands).toEqual([]);
    });

    it("isn't handed over once its computer is back until its agent's Account says it's still wanted", async () => {
      const f = await fresh(RN1);
      await register(RN1, 1);
      await queue(asked("a-1", 901, "ann"));
      await off();
      await report();
      expect(await take()).toBeNull();
      await later(0, 0);
      await later(0, 0);
      expect(f.stands).toMatchObject([
        {
          kind: "runner/stands",
          agentId: 901,
          runner: "rn1",
          name: "studio",
          session: "a-1",
        },
      ]);
      expect(await take()).toBeNull();
      // Only the agent's own Account answers for it.
      expect((await answered(f.stands[0], { stands: true }, 902)).status).toBe(
        404,
      );
      expect(await take()).toBeNull();
      expect((await answered(f.stands[0], { stands: true })).status).toBe(204);
      const job = await take();
      expect(job).toMatchObject({ kind: "start", session: "a-1" });
      expect(job).not.toHaveProperty("asked_at");
      await later(0, 0);
      expect(f.helds.at(-1)).toMatchObject({ agentId: 901, ask: null });
      // Answered again, late: it's under way, and stays so.
      const late = { stands: false, why: "its issue was closed" } as const;
      expect((await answered(f.stands[0], late)).status).toBe(204);
      expect(f.sent.filter((m) => m.state === "ended")).toEqual([]);
    });

    it("says when it was asked for, handed over an hour or more later", async () => {
      const f = await fresh(RN1);
      await register(RN1, 1);
      await queue(asked("a-1", 901, "ann"));
      await off();
      const at = Date.now() - 3 * 24 * 3_600_000;
      await runInDurableObject(
        env.RunnerQueueDomain.getByName(RN1),
        (_: RunnerQueueDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE jobs SET created_at = ?", at);
        },
      );
      await back();
      await answered(f.stands[0], { stands: true });
      expect(await take()).toMatchObject({
        session: "a-1",
        asked_at: new Date(at).toISOString(),
      });
    });

    it("ends without running, and says why, where it isn't wanted any more", async () => {
      const f = await fresh(RN1);
      await register(RN1, 1);
      await queue(asked("a-1", 901, "ann"));
      await off();
      await back();
      await answered(f.stands[0], {
        stands: false,
        why: "its issue was closed while it waited",
      });
      expect(await take()).toBeNull();
      await later(0, 0);
      expect(f.sent.at(-1)).toMatchObject({
        session: "a-1",
        state: "ended",
        cause: "called-off",
        why: "failed: called off: its issue was closed while it waited",
      });
    });

    it("is asked about again until there's an answer, and waits on if its computer goes meanwhile", async () => {
      const f = await fresh(RN1);
      await register(RN1, 1);
      await queue(asked("a-1", 901, "ann"));
      await off();
      f.failSends = true;
      await back();
      f.failSends = false;
      expect(f.stands).toEqual([]);
      await later(60_000, 0);
      expect(f.stands).toHaveLength(1);
      // Never answered.
      await later(5 * 60_000, 0);
      expect(f.stands).toHaveLength(2);
      // Gone again before the answer: it isn't in line for a computer that's off.
      await off();
      const asks = f.stands.length;
      expect((await answered(f.stands[0], { stands: true })).status).toBe(204);
      await report();
      expect(await take()).toBeNull();
      await later(0, 0);
      await later(0, 0);
      expect(f.stands.length).toBeGreaterThan(asks);
      await answered(f.stands.at(-1), { stands: true });
      expect(await take()).toMatchObject({ kind: "start", session: "a-1" });
    });

    it("is called off by a stop while it waits, and by its computer's removal", async () => {
      const f = await fresh(RN1);
      await register(RN1, 2);
      await queue(asked("a-1", 901, "ann"));
      await queue(asked("b-1", 902, "bob"));
      await off();
      await queue({
        ...start("a-1", 901, "ann"),
        spec: { ...start("a-1", 901, "ann").spec, kind: "stop" },
      });
      await later(0);
      expect(f.sent.at(-1)).toMatchObject({
        session: "a-1",
        state: "ended",
        why: "stopped",
      });
      await ok(RN1, "POST", "/revoke", person);
      await later(0);
      expect(f.sent.at(-1)).toMatchObject({ session: "b-1", state: "ended" });
      expect(f.stands).toEqual([]);
    });

    it("a renewal waits so too, and the old session goes back to what it was where it isn't wanted", async () => {
      const f = await fresh(RN1);
      await register(RN1, 1);
      await report();
      await queue(asked("a-1", 901, "ann"));
      const first = await take();
      await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
        ok: true,
      });
      await ok(RN1, "PUT", "/sessions/a-1/state", runnerSeal, {
        state: "asleep",
      });
      await later(UntakenActor.IN_TOUCH_MS);
      await later(0);
      await queue(asked("a-2", 901, "ann", { kind: "fresh", ends: "a-1" }));
      await off();
      expect(f.sent.filter((m) => m.session === "a-2")).toEqual([]);
      await back();
      expect(f.stands).toMatchObject([{ session: "a-2" }]);
      await answered(f.stands[0], { stands: false, why: "it was stopped" });
      await later(0, 0);
      expect(f.sent.filter((m) => m.session === "a-2").at(-1)).toMatchObject({
        state: "ended",
        cause: "called-off",
      });
      expect(f.sent.filter((m) => m.session === "a-1").at(-1)).toMatchObject({
        state: "asleep",
        why: Inbound.NOT_RENEWED,
      });
    });
  });

  it("holds a computer's starts while no agent can start there, says why, and hands them once that's put right (githost#639)", async () => {
    const f = await fresh(RN1);
    await register(RN1, 4);
    const said = (cannot_start?: CannotStart): Promise<unknown> =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [],
        folders: [],
        budgets: true,
        conditions: [],
        ...(cannot_start === undefined ? {} : { cannot_start }),
      });
    const placement = (): Promise<unknown> =>
      ok(RN1, "GET", "/placement", session("session"));
    await said("claude-missing");
    expect(await placement()).toMatchObject({ cannotStart: "claude-missing" });
    for (const [id, agent, login] of [
      ["a-1", 901, "ann"],
      ["b-1", 902, "bob"],
    ] as const)
      await ok(
        RN1,
        "POST",
        "/jobs",
        session("session"),
        start(id, agent, login),
      );
    expect(await take()).toBeNull();
    await later(0);
    // Told in the order of their jobs' ids, which are made up.
    const byAgent = (from: number) =>
      f.helds.slice(from).toSorted((x, y) => x.agentId - y.agentId);
    expect(byAgent(0)).toMatchObject([
      { agentId: 901, ask: { on: "computer", reason: "claude-missing" } },
      { agentId: 902, ask: { on: "computer", reason: "claude-missing" } },
    ]);
    // Something else stops them now: each is told that instead.
    await said("signing-in");
    await later(0);
    expect(byAgent(2)).toMatchObject([
      { agentId: 901, ask: { reason: "signing-in" } },
      { agentId: 902, ask: { reason: "signing-in" } },
    ]);
    // A stop is never held.
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...start("b-1", 902, "bob"),
      spec: { ...start("b-1", 902, "bob").spec, kind: "stop" },
    });
    await later(0);
    expect(f.sent.at(-1)).toMatchObject({ session: "b-1", state: "ended" });
    // In touch, a held start outlives the deadline an offline computer's has.
    await said("signing-in");
    await later(UntakenActor.DEADLINE_MS, 60_000);
    expect(f.sent.filter((m) => m.session === "a-1")).toEqual([]);
    // Put right: it's handed, and its agent's ask is cleared.
    await said();
    expect(await placement()).toMatchObject({ cannotStart: null });
    await later(0);
    expect(f.helds.at(-1)).toMatchObject({ agentId: 901, ask: null });
    expect(await take()).toMatchObject({ kind: "start", session: "a-1" });
  });

  it("tells a start on an organization's computer out of touch that it waits for it, held on the organization, and clears it once it's back (githost#763)", async () => {
    const f = await fresh(RN1);
    await ok(RN1, "POST", "/", joined("org"), {
      runnerId: "rn1",
      ownerId: A.org,
      ownerType: "Organization",
      name: "laptop",
      kind: "local",
      capacity: 1,
    });
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...start("a-1", 901, "ann"),
      ownerId: A.org,
    });
    await later(UntakenActor.IN_TOUCH_MS);
    await later(0);
    expect(f.helds).toEqual([
      {
        kind: "runner/held",
        agentId: 901,
        runner: "rn1",
        ask: {
          account: A.org,
          on: "computer",
          reason: "offline",
          runner: { name: "laptop", displayName: "laptop" },
          at: expect.any(Number) as unknown,
        },
      },
    ]);
    await ok(
      RN1,
      "POST",
      "/report",
      { kind: "runner", runner: "rn1", owner: "org" },
      { sessions: [], folders: [] },
    );
    await later(0, 0);
    await later(0, 0);
    expect(f.helds.slice(1)).toEqual([
      { kind: "runner/held", agentId: 901, runner: "rn1", ask: null },
    ]);
  });

  it("tells a start on a full computer that it waits for room, and clears it once one there finishes (githost#763)", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    const queue = (id: string, agentId: number, login: string) =>
      ok(RN1, "POST", "/jobs", session("session"), start(id, agentId, login));
    await report();
    await queue("a-1", 901, "ann");
    // There's room: it's only waiting to be taken.
    await later(0);
    expect(f.helds).toEqual([]);
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
    });
    await later(0);
    expect(f.helds).toEqual([]);
    await queue("b-1", 902, "bob");
    await later(0);
    await later(0);
    expect(f.helds).toEqual([
      {
        kind: "runner/held",
        agentId: 902,
        runner: "rn1",
        ask: {
          account: A.person,
          on: "computer",
          reason: "full",
          runner: { name: "studio", displayName: "studio" },
          at: expect.any(Number) as unknown,
        },
      },
    ]);
    // Another behind it is told too, and the first isn't told again.
    await queue("c-1", 903, "cat");
    await later(0);
    await later(0);
    expect(f.helds.slice(1)).toMatchObject([
      { agentId: 903, ask: { reason: "full" } },
    ]);
    // The computer hears that one there is wanted for its place, and that none is while a place is free.
    const asked = () => ok(RN1, "POST", "/jobs/take", runnerSeal);
    expect(await asked()).toEqual({ job: null, wants_room: true });
    // Ann falls asleep: Bob is handed its place, and the last still waits for one.
    await ok(RN1, "PUT", "/sessions/a-1/state", runnerSeal, {
      state: "asleep",
    });
    expect(await asked()).toMatchObject({
      job: { kind: "start", session: "b-1" },
      wants_room: true,
    });
    await later(0);
    await later(0);
    expect(f.helds.slice(2)).toEqual([
      { kind: "runner/held", agentId: 902, runner: "rn1", ask: null },
    ]);
    // Ann, woken, waits for room as a start does.
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...start("a-1", 901, "ann"),
      spec: {
        kind: "wake",
        agent: start("a-1", 901, "ann").spec.agent,
        session: "a-1",
      },
    });
    await later(0);
    await later(0);
    expect(f.helds.slice(3)).toMatchObject([
      { agentId: 901, ask: { reason: "full" } },
    ]);
  });

  it("waits for a computer an object just started hasn't heard yet: its report is held in memory", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    // Each alarm finds an object that has just started, as one with nothing else to do is evicted.
    const started = (ms: number): Promise<void> =>
      runInDurableObject(
        env.RunnerQueueDomain.getByName(RN1),
        async (instance: RunnerQueueDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE actor_queue SET scheduled = scheduled - ?",
            ms,
          );
          instance.context = undefined;
          await instance.alarm();
        },
      );
    await started(UntakenActor.DEADLINE_MS);
    expect(f.sent.filter((m) => m.state === "ended")).toEqual([]);
    // It has had its time, and the computer said nothing: the start fails, however new the object is.
    await started(UntakenActor.IN_TOUCH_MS);
    expect(f.sent.at(-1)).toMatchObject({ session: "a-1", state: "ended" });
  });

  it("keeps when its runner last asked for work, for the engine's silence check, across a restart", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      askedAt: null,
    });
    const before = Date.now();
    await take();
    // The object restarts (a deploy): what it held in memory is gone, and what it stored isn't.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (instance: RunnerQueueDomain) => {
        instance.context = undefined;
        instance.askedAt = undefined;
      },
    );
    const view: unknown = await ok(RN1, "GET", "/", runnerSeal);
    expect(Reflect.get(Object(view), "askedAt")).toBeGreaterThanOrEqual(before);
  });

  it("costs no more than its declared rows, with jobs and sessions past their keeping to prune", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    const stub = env.RunnerQueueDomain.getByName(RN1);
    const base = start("a-1", 901, "ann");
    const first = await ok(RN1, "POST", "/jobs", session("session"), base);
    expect(first).toBeDefined();
    const taken = await take();
    if (taken === null) throw new Error("no job");
    await ok(RN1, "POST", "/jobs/" + taken.id + "/ack", runnerSeal, {
      ok: true,
    });
    await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        copies(sql, "jobs", JobsSql.KEEP_DONE + 60, (i) => ({
          seq: 1000 + i,
          job_id: "old-" + String(i),
          session: "old-" + String(i),
        }));
        copies(sql, "sessions", 60, (i) => ({
          session_id: "old-" + String(i),
          agent_id: 5000 + i,
          state: "ended",
          since: 1,
        }));
      },
    );
    // A renewal, which settles two sessions: the new one ends, and the old one goes back.
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...start("a-2", 901, "ann"),
      spec: { ...base.spec, kind: "fresh", session: "a-2", ends: "a-1" },
    });
    // Looked up before the count, which takes every statement in the object.
    const job = await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ id: string }>(
            "SELECT job_id AS id FROM jobs WHERE session = 'a-2'",
          )
          .one().id,
    );
    const receive = (): Promise<void> =>
      runInDurableObject(stub, async (instance: RunnerQueueDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no queue");
        await UntakenActor.receive(
          {
            context: {
              ...context,
              startedAt: context.startedAt - UntakenActor.DEADLINE_MS,
            },
          },
          { type: "jobs/untaken", job },
        );
      });
    const rows = UntakenActor.policies["jobs/untaken"].rows;
    if (rows === undefined) throw new Error("jobs/untaken declares no rows");
    const failed = await rowsOf(stub, receive);
    // What came of it, so the count is of a start that failed and of both prunes.
    const left = await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) => ({
        ...state.storage.sql
          .exec<{ state: string }>(
            "SELECT state FROM jobs WHERE session = 'a-2'",
          )
          .one(),
        jobs: state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM jobs WHERE job_id LIKE 'old-%'",
          )
          .one().n,
        sessions: state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM sessions WHERE session_id LIKE 'old-%'",
          )
          .one().n,
      }),
    );
    console.log("jobs/untaken", failed, "declared", rows);
    expect(left.state).toBe("done");
    expect(left.sessions).toBe(40);
    expect(left.jobs).toBeLessThan(JobsSql.KEEP_DONE + 60);
    const again = await rowsOf(stub, receive);
    console.log("jobs/untaken, the job already done", again);
    expect(failed.read).toBeLessThanOrEqual(rows.read);
    expect(failed.written).toBeLessThanOrEqual(rows.written);
  });

  it("leaves a start a runner took alone", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    expect(await take()).not.toBeNull();
    await later(UntakenActor.DEADLINE_MS);
    expect(f.sent.filter((m) => m.state === "ended")).toEqual([]);
  });
});

describe("a person's own codespace", () => {
  const CS = "rcs-1";
  const seal: Caller = { kind: "runner", runner: "cs-1", owner: "person" };
  const BODY: RunnerQueue.CodespaceBody = {
    runnerId: "cs-1",
    ownerId: A.person,
    name: "harbor-3",
    displayName: "harbor",
    capacity: 4,
    size: "standard-2",
    idleMinutes: 30,
    start: false,
    locked: false,
    standing: { on: false, choice: 0 },
  };
  const MACHINE = { codespace: "harbor-3", size: "standard-2" };
  const ASKED = {
    runnerId: "cs-1",
    ownerId: A.person,
    codespace: "harbor-3",
    idleMinutes: 30,
    size: "standard-2",
  };

  const put = (body: Partial<RunnerQueue.CodespaceBody> = {}) =>
    call(CS, "PUT", "/codespace", acting("codespace", A.person), {
      ...BODY,
      ...body,
    });
  const putOk = async (body: Partial<RunnerQueue.CodespaceBody> = {}) => {
    const res = await put(body);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    return JSON.parse(text) as unknown;
  };
  /** Standing by, and signed in to Claude there: what an agent needs to start. */
  const ready = async (): Promise<void> => {
    await putOk({ standing: { on: true, choice: 0 } });
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(CS),
      (_: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE codespace SET signed_in = 1");
      },
    );
  };
  const job = (id: string, agentId: number): RunnerQueue.EnqueueBody =>
    start(id, agentId, "a" + String(agentId));
  const takeOne = async (): Promise<unknown> =>
    Reflect.get(Object(await ok(CS, "POST", "/jobs/take", seal)), "job");
  const report = (body: Record<string, unknown> = {}) =>
    ok(CS, "POST", "/report", seal, { sessions: [], folders: [], ...body });
  /** One op in its machine, on auth's seal for `acts`, asked by `by`. */
  const enter = (
    op: string,
    acts: number,
    by: number | null,
    headers: Readonly<Record<string, string>> = {},
  ) =>
    call(
      CS,
      op === "ls" ? "GET" : "POST",
      "/machine/" + op,
      acting("machine", acts),
      null,
      by === null ? headers : { ...headers, "x-githost-by": String(by) },
    );

  /** Run whatever the queue holds as if `ms` had passed since it was queued. */
  async function later(ms: number): Promise<void> {
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(CS),
      async (instance: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec("UPDATE actor_queue SET scheduled = scheduled - ?", ms);
        sql.exec(
          "UPDATE boot SET since = since - ?, place_until = place_until - ?",
          ms,
          ms,
        );
        await instance.alarm();
      },
    );
  }
  const states = (f: Fakes): string[] => f.machines.map((m) => m.state);

  it("is made by auth for its person alone", async () => {
    await fresh(CS);
    const statuses: number[] = [];
    for (const caller of [
      person,
      seal,
      session("codespace"),
      acting("session", A.person),
      acting("codespace", A.stranger),
    ]) {
      const res = await call(CS, "PUT", "/codespace", caller, BODY);
      statuses.push(res.status);
      await res.body?.cancel();
    }
    expect(statuses.filter((s) => s < 400)).toEqual([]);
    expect((await call(CS, "GET", "/", person)).status).toBe(404);
    const wrong = await call(
      "rcs-2",
      "PUT",
      "/codespace",
      acting("codespace", A.person),
      BODY,
    );
    expect(wrong.status).toBe(400);
    await putOk();
    expect(await ok(CS, "GET", "/", seal)).toMatchObject({
      runner: { kind: "codespace", agentId: null, capacity: 4 },
    });
  });

  it("takes how many it runs at once from its own config file, as a computer does, and tells its person's Account", async () => {
    const f = await fresh(CS);
    await putOk();
    await report({ capacity: 6, budgets: true, conditions: [] });
    await later(0);
    expect(await ok(CS, "GET", "/", seal)).toMatchObject({
      runner: { kind: "codespace", capacity: 6 },
    });
    expect(f.said.at(-1)).toMatchObject({ runner: "cs-1", capacity: 6 });
  });

  it("starts nothing as it's made, and boots for its person with no job waiting", async () => {
    const f = await fresh(CS);
    await putOk();
    await later(0);
    expect(f.boots).toEqual([]);
    await putOk({ start: true });
    await later(0);
    expect(f.boots).toEqual([{ ...ASKED, pressed: true }]);
    expect(f.machineAsked).toMatchObject(MACHINE);
    expect(states(f)).toEqual(["Starting"]);
    // Its githostd asks for work: it's up, so nothing asks again.
    expect(await takeOne()).toBeNull();
    await report();
    await later(10 * 60_000);
    expect(f.boots).toHaveLength(1);
    expect(f.machines).toEqual([
      expect.objectContaining({ state: "Starting" }),
      expect.objectContaining({
        kind: "runner/codespace",
        ownerId: A.person,
        runner: "cs-1",
        state: "Available",
        why: null,
        signedIn: null,
      }),
    ]);
  });

  it("boots with the image its devcontainer.json named, and refuses one githost hasn't built", async () => {
    const image = "devcontainers/typescript-node";
    const f = await fresh(CS);
    await putOk({ start: true, image });
    await later(0);
    expect(f.boots).toEqual([{ ...ASKED, image, pressed: true }]);
    // Its later settings leave it out, and it stays.
    await putOk();
    expect(await ok(CS, "GET", "/", seal)).toMatchObject({ runner: { image } });
    const other = await call(
      CS,
      "PUT",
      "/codespace",
      acting("codespace", A.person),
      { ...BODY, image: "ubuntu:latest" },
    );
    expect(other.status).toBe(400);
    await other.body?.cancel();
  });

  it("says it's up again when its person starts one that is", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    await later(0);
    await takeOne();
    await report();
    const before = Date.now();
    await putOk({ start: true });
    expect(states(f)).toEqual(["Starting", "Available", "Available"]);
    expect(f.machines.at(-1)?.at).toBeGreaterThanOrEqual(before);
    // Settings alone say nothing.
    await putOk();
    expect(f.machines).toHaveLength(3);
  });

  it("starts again once by itself when it stopped with nobody asking, and says when its files are from", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    let start = Date.now() - 60 * 60_000;
    const up = async (): Promise<void> => {
      await later(0);
      await takeOne();
      await report();
      expect(states(f).at(-1)).toBe("Available");
    };
    const dies = async (
      ran: number,
      crash: boolean,
      failed = true,
    ): Promise<void> => {
      start += 1;
      await ok(CS, "POST", "/ended", seal, {
        ...(crash
          ? { cut: "exit 137", failed, crash: { savedAt: start + 5 } }
          : {}),
        ran: { start, from: start, to: start + ran },
      });
    };
    await up();
    await dies(40 * 60_000, true);
    expect(f.machines.at(-1)).toMatchObject({
      state: "Failed",
      why: null,
      crash: { at: start + 40 * 60_000, savedAt: start + 5 },
    });
    // By itself, and told once.
    await up();
    expect(f.boots).toHaveLength(2);
    expect(f.machines.filter((m) => "crash" in m)).toHaveLength(1);
    // Again soon after, without an error of its own: it's left, saying why.
    await dies(60_000, true, false);
    expect(f.machines.at(-1)).toMatchObject({
      state: "Failed",
      why: "it stopped unexpectedly, and did again soon after githost started it",
    });
    await later(0);
    expect(f.boots).toHaveLength(2);
    // Its person starts it: that's a new row of them.
    await putOk({ start: true });
    await up();
    await dies(60_000, true);
    await up();
    expect(f.boots).toHaveLength(4);
    // A stop somebody asked for starts nothing.
    await dies(60_000, false);
    expect(states(f).at(-1)).toBe("Shutdown");
    await later(0);
    expect(f.boots).toHaveLength(4);
    // One that comes as it dies is the last word.
    await putOk({ start: true });
    await up();
    let stops = 0;
    f.asksPlace = async () => {
      if (stops++ === 0)
        await (await enter("down", A.person, A.person)).body?.cancel();
    };
    await dies(40 * 60_000, true);
    await later(0);
    expect(stops).toBe(1);
    expect(f.boots).toHaveLength(5);
    // Up only to hand its work over, nobody is there to start it again for.
    f.asksPlace = undefined;
    const kept = await call(
      CS,
      "PUT",
      "/codespace/keep",
      acting("codespace", A.person),
      {
        id: "k-1",
        ref: "refs/heads/ended/mona/harbor-3/20261221T000000Z",
        token: "t",
        author: { name: "mona", email: "mona@example.com" },
      },
    );
    expect(kept.status).toBe(204);
    await up();
    expect(f.boots).toHaveLength(6);
    await dies(60_000, true);
    expect(f.machines.at(-1)).toMatchObject({ state: "Failed", why: null });
    await later(0);
    expect(f.boots).toHaveLength(6);
  });

  it("stays asleep after stopping with nobody asking, once the month's limit lets it start no more", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    await later(0);
    await takeOne();
    await report();
    f.minutesRefused = "The month's minutes are used up";
    const start = Date.now() - 60 * 60_000;
    await ok(CS, "POST", "/ended", seal, {
      cut: "exit 137",
      failed: true,
      crash: { savedAt: start + 5 },
      ran: { start, from: start, to: start + 40 * 60_000 },
    });
    await later(0);
    expect(f.boots).toHaveLength(1);
    // Told of the crash, then that it's asleep, which isn't a failure of its own.
    expect(f.machines.slice(-2)).toMatchObject([
      { state: "Failed", crash: { savedAt: start + 5 } },
      { state: "Shutdown", why: null },
    ]);
    // Its person starts it once they may.
    f.minutesRefused = null;
    await putOk({ start: true });
    await later(0);
    expect(f.boots).toHaveLength(2);
  });

  it("says whether it went down at the month's limit", async () => {
    const f = await fresh(CS);
    const limited = async (): Promise<unknown> => {
      await putOk({ start: true });
      await later(0);
      await takeOne();
      await report();
      await ok(CS, "POST", "/ended", seal, {});
      return Reflect.get(Object(f.machines.at(-1)), "limited");
    };
    expect(await limited()).toBe(false);
    f.limitedAt = Date.now() - 1;
    expect(await limited()).toBe(true);
  });

  it("asks again while its person waits, and says why when it gives up", async () => {
    const f = await fresh(CS);
    f.booted = { kind: "retry", error: "no room at the engine" };
    await putOk({ start: true });
    await later(0);
    await later(60_000);
    expect(f.boots.length).toBeGreaterThan(1);
    await later(24 * 60 * 60_000);
    expect(f.machines.at(-1)).toMatchObject({ state: "Failed" });
    expect(Reflect.get(Object(f.machines.at(-1)), "why")).toEqual(
      expect.any(String),
    );
    const asked = f.boots.length;
    await later(60_000);
    expect(f.boots).toHaveLength(asked);
  });

  it("isn't started past the month's limit, and says so to whoever pressed", async () => {
    const f = await fresh(CS);
    f.minutesRefused = "The month's machine time is used up";
    const res = await put({ start: true });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: "over-limit" });
    await later(0);
    expect(f.boots).toEqual([]);
  });

  it("takes its new size and idle time at its next start, and keeps its machine's own count of agents", async () => {
    const f = await fresh(CS);
    await putOk();
    await putOk({
      start: true,
      size: "standard-4",
      idleMinutes: 60,
      capacity: 9,
    });
    await later(0);
    expect(f.boots).toEqual([
      { ...ASKED, size: "standard-4", idleMinutes: 60, pressed: true },
    ]);
    expect(await ok(CS, "GET", "/", seal)).toMatchObject({
      runner: { capacity: 4 },
    });
  });

  it("wakes for an agent's job, and runs several agents side by side", async () => {
    const f = await fresh(CS);
    await ready();
    await ok(CS, "POST", "/jobs", session("session"), job("a-1", 901));
    await ok(CS, "POST", "/jobs", session("session"), job("b-1", 902));
    await later(0);
    expect(f.boots).toEqual([ASKED]);
    expect(await takeOne()).toMatchObject({ session: "a-1" });
    expect(await takeOne()).toMatchObject({ session: "b-1" });
  });

  it("says why to every agent held at the limit, past the 20 one call reads", async () => {
    const f = await fresh(CS);
    await ready();
    f.minutesRefused = "The month's minutes are used up";
    for (let i = 0; i < 25; i++)
      await ok(
        CS,
        "POST",
        "/jobs",
        session("session"),
        job("a-" + String(i), 901 + i),
      );
    for (let i = 0; i < 4; i++) await later(60_000);
    const view: unknown = await ok(CS, "GET", "/", seal);
    expect(JSON.stringify(view)).not.toContain('"state":"starting"');
  });

  it("stays up when the limit holds one more agent's start there", async () => {
    const f = await fresh(CS);
    await ready();
    await ok(CS, "POST", "/jobs", session("session"), job("a-1", 901));
    await later(0);
    const taken = String(Reflect.get(Object(await takeOne()), "id"));
    await ok(CS, "POST", "/jobs/" + taken + "/ack", seal, {
      ok: true,
      native_id: "n-1",
    });
    const running = {
      sessions: [{ session: "a-1", agent: "a901", state: "running" }],
    };
    await report(running);
    expect(states(f).at(-1)).toBe("Available");
    f.minutesRefused = "The month's minutes are used up";
    // Not taken before the ask: no room there, or its socket is down.
    await ok(CS, "POST", "/jobs", session("session"), job("b-1", 902));
    await later(0);
    await report(running);
    expect(states(f).at(-1)).toBe("Available");
  });

  /** Its repository's owner is to have its work: that brings it up, whatever holds its starts. */
  const keepWork = (): Promise<unknown> =>
    ok(CS, "PUT", "/codespace/keep", acting("codespace", A.person), {
      id: "k-1",
      ref: "refs/heads/ended/mona/harbor-3/20261221T000000Z",
      token: "t",
      author: { name: "mona", email: "mona@example.com" },
    });

  it("hands no held start to a machine started for its work to be kept", async () => {
    const f = await fresh(CS);
    await ready();
    f.minutesRefused = "The month's minutes are used up";
    await ok(CS, "POST", "/jobs", session("session"), job("a-1", 901));
    await later(0);
    expect(f.boots).toEqual([]);
    await keepWork();
    await later(0);
    expect(f.boots).toHaveLength(1);
    expect(await takeOne()).toMatchObject({ kind: "keep" });
    expect(await takeOne()).toBeNull();
    // Nothing it may be handed waits: it isn't kept awake for what the limit holds.
    expect(await ok(CS, "GET", "/", seal)).toMatchObject({ openJobs: 0 });
  });

  it("ends an agent there after its person's Stop, at the month's limit, and what the Stop held goes on only when they say", async () => {
    const f = await fresh(CS);
    await ready();
    await ok(CS, "POST", "/jobs", session("session"), job("a-1", 901));
    expect((await enter("down", A.person, A.person)).status).toBe(200);
    await report();
    f.boots.length = 0;
    f.minutesRefused = "The month's minutes are used up";
    const b = job("b-1", 902);
    await ok(CS, "POST", "/jobs", session("session"), {
      ...b,
      spec: { kind: "retire", agent: b.spec.agent, session: "b-1" },
    });
    await later(0);
    expect(f.boots).toHaveLength(1);
    const first = await takeOne();
    expect(first).toMatchObject({ kind: "retire" });
    await ok(
      CS,
      "POST",
      "/jobs/" + String(Reflect.get(Object(first), "id")) + "/ack",
      seal,
      { ok: true },
    );
    await later(0);
    expect(await takeOne()).toBeNull();
    expect(await ok(CS, "GET", "/", seal)).toMatchObject({ openJobs: 0 });
    // The limit lifting isn't its person's word.
    f.minutesRefused = null;
    await ok(
      CS,
      "POST",
      "/limit/lifted",
      { kind: "service", iss: "repo", purpose: "places", for: null },
      {},
    );
    await later(60_000);
    expect(await takeOne()).toBeNull();
    await putOk({ start: true, letGo: true });
    await later(0);
    expect(await takeOne()).toMatchObject({ kind: "start", session: "a-1" });
  });

  it("tells a githostd waiting for work once the limits let a held start go", async () => {
    const f = await fresh(CS);
    await ready();
    f.minutesRefused = "The month's minutes are used up";
    await ok(CS, "POST", "/jobs", session("session"), job("a-1", 901));
    await later(0);
    const res = await call(CS, "GET", "/channel", seal, undefined, {
      Upgrade: "websocket",
    });
    const ws = res.webSocket;
    if (ws === null) throw new Error("no socket");
    ws.accept();
    const heard: string[] = [];
    ws.addEventListener("message", (m) => heard.push(String(m.data)));
    await scheduler.wait(50);
    expect(heard).toEqual([]);
    f.minutesRefused = null;
    await ok(
      CS,
      "POST",
      "/limit/lifted",
      { kind: "service", iss: "repo", purpose: "places", for: null },
      {},
    );
    await later(0);
    await scheduler.wait(50);
    expect(heard.length).toBeGreaterThan(0);
    ws.close();
  });

  it("a container's end closes the wait its githostd left, so the next job goes to the next container", async () => {
    await fresh(CS);
    await ready();
    const wait = async (): Promise<{ heard: string[]; codes: number[] }> => {
      const res = await call(CS, "GET", "/channel", seal, undefined, {
        Upgrade: "websocket",
      });
      const ws = res.webSocket;
      if (ws === null) throw new Error("no socket");
      const heard: string[] = [];
      const codes: number[] = [];
      ws.addEventListener("message", (m) => heard.push(String(m.data)));
      ws.addEventListener("close", (e) => codes.push(e.code));
      ws.accept();
      return { heard, codes };
    };
    const start = Date.now() - 120_000;
    const ended = {
      cut: "exit 137",
      failed: true,
      ran: { start, from: start, to: start + 90_000 },
    };
    const dead = await wait();
    await ok(CS, "POST", "/ended", seal, ended);
    await scheduler.wait(50);
    expect(dead.codes).toEqual([4004]);
    // The next container's, which an end told again leaves open.
    const next = await wait();
    await ok(CS, "POST", "/ended", seal, ended);
    await ok(CS, "POST", "/jobs", session("session"), job("a-1", 901));
    await scheduler.wait(50);
    expect(dead.heard).toEqual([]);
    expect(next.codes).toEqual([]);
    expect(next.heard.length).toBeGreaterThan(0);
  });

  it("hands a start asked for after a machine came up to keep its work, once the limits let it", async () => {
    const f = await fresh(CS);
    await ready();
    await keepWork();
    await later(0);
    expect(f.boots).toHaveLength(1);
    f.minutesRefused = "The month's minutes are used up";
    await ok(CS, "POST", "/jobs", session("session"), job("a-1", 901));
    expect(await takeOne()).toMatchObject({ kind: "keep" });
    await later(60_000);
    expect(await takeOne()).toBeNull();
    f.minutesRefused = null;
    await ok(
      CS,
      "POST",
      "/limit/lifted",
      { kind: "service", iss: "repo", purpose: "places", for: null },
      {},
    );
    await later(0);
    expect(await takeOne()).toMatchObject({ kind: "start" });
  });

  it("hands no start that waits for a place to a machine started for its work to be kept", async () => {
    const f = await fresh(CS);
    await ready();
    f.placesFull = true;
    await ok(CS, "POST", "/jobs", session("session"), job("a-1", 901));
    await later(0);
    expect(f.boots).toEqual([]);
    // Let through on its first ask, and the month's minutes run out while it waits.
    f.minutesRefused = "The month's minutes are used up";
    await keepWork();
    await later(0);
    expect(f.boots).toHaveLength(1);
    expect(await takeOne()).toMatchObject({ kind: "keep" });
    expect(await takeOne()).toBeNull();
    // With minutes and a place again, it goes on.
    f.minutesRefused = null;
    f.placesFull = false;
    await later(60_000);
    expect(await takeOne()).toMatchObject({ kind: "start" });
  });

  it("adds what it may be handed to a queue built before it, and goes on handing out work", async () => {
    await fresh(CS);
    await ready();
    await ok(CS, "POST", "/jobs", session("session"), job("a-1", 901));
    await later(0);
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(CS),
      (_: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        expect(sql.exec("SELECT 1 FROM boot").toArray()).toHaveLength(1);
        sql.exec("ALTER TABLE boot DROP COLUMN ends_only");
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'boot' AND version = 4",
        );
        applyAspectMigrations(state.storage, BootSql.migrations);
        expect(BootSql.isEndsOnly(sql)).toBe(false);
      },
    );
    expect(await takeOne()).toMatchObject({ kind: "start" });
  });

  it("is always within reach, asleep too", async () => {
    await fresh(CS);
    await putOk();
    expect(await ok(CS, "GET", "/placement", session("session"))).toMatchObject(
      { online: true, room: 4 },
    );
  });

  it("tells whether Claude Code is signed in there when that changes, with its state, in one message", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    await later(0);
    await takeOne();
    await report({ claude_signed_in: false });
    await report({ claude_signed_in: false });
    await report({ claude_signed_in: true });
    await report();
    await report({ claude_signed_in: true });
    expect(
      f.machines.map((m): unknown[] => [m.state, Reflect.get(m, "signedIn")]),
    ).toEqual([
      ["Starting", null],
      ["Available", false],
      ["Available", true],
    ]);
    // It says so while it's asleep too.
    await ok(CS, "POST", "/ended", seal, {});
    expect(f.machines.at(-1)).toMatchObject({
      state: "Shutdown",
      signedIn: true,
    });
  });

  it("tells how its setup stands when that changes, whatever it was before", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    await later(0);
    await takeOne();
    const failed = { state: "failed", why: "no such branch", log: "/log" };
    const running = { state: "running", step: "postCreateCommand" };
    for (const setup of [
      { state: "cloning" },
      { state: "cloning" },
      failed,
      running,
      { state: "done" },
      // Its disk was never saved, so it's set up again.
      { state: "cloning" },
      "nonsense",
    ])
      await report({ setup });
    await report();
    expect(f.machines.map((m): unknown => Reflect.get(m, "setup"))).toEqual([
      null,
      { state: "cloning" },
      failed,
      running,
      { state: "done" },
      { state: "cloning" },
    ]);
  });

  it("tells what's unpushed there from its rest until it's up again, the machine's stop included", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    await later(0);
    await takeOne();
    const unpushed = { at: 7, clones: [], more: 0, unread: 1, cut: false };
    const last = (): unknown =>
      Reflect.get(Object(f.machines.at(-1)), "unpushed");
    await report({ unpushed: null });
    expect(last()).toBeNull();
    await report({ unpushed, machine: { state: "ShuttingDown" } });
    expect(last()).toEqual(unpushed);
    // Nothing said is no word of it; what can't be read is no longer known.
    await report({ machine: { state: "ShuttingDown" } });
    expect(last()).toEqual(unpushed);
    await report({ unpushed: "nothing", machine: { state: "ShuttingDown" } });
    expect(last()).toBeNull();
  });

  it("tells what its agents' folders hold as last said, up or down, and keeps it where nothing can be read", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    await later(0);
    await takeOne();
    const last = (): unknown =>
      Reflect.get(Object(f.machines.at(-1)), "folders");
    const folder = {
      agent: "ann/scout",
      path: "/work/ann/scout",
      bytes: 4096,
      last_used_at: 5,
      looked_at: 7,
      session: false,
      retired: true,
      loose: { files: 1, named: ["notes.txt"], whole: true },
      unpushed: null,
    };
    await report({ unpushed: null });
    expect(last()).toBeUndefined();
    await report({ agent_folders: { folders: [folder], more: 2 } });
    expect(last()).toEqual({ folders: [folder], more: 2 });
    const told = f.machines.length;
    await report({ agent_folders: { folders: [folder], more: 2 } });
    await report({ agent_folders: "none" });
    expect(f.machines).toHaveLength(told);
    await report({ machine: { state: "ShuttingDown" } });
    expect(last()).toEqual({ folders: [folder], more: 2 });
    await report({ agent_folders: { folders: [], more: 0 } });
    expect(last()).toEqual({ folders: [], more: 0 });
  });

  const enqueue = (id: string, agentId: number) =>
    ok(CS, "POST", "/jobs", session("session"), job(id, agentId));
  /** What was last told to its person's Account of it. */
  const told = (f: Fakes): unknown =>
    Reflect.get(Object(f.machines.at(-1)), "standing");

  it("holds a start until it stands by and somebody is signed in, saying every reason, and boots nothing for it", async () => {
    const f = await fresh(CS);
    await putOk();
    expect(await enqueue("a-1", 901)).toMatchObject({
      waits: ["sign-in", "not-standing-by"],
      standing: { on: false, choice: 0 },
    });
    await later(24 * 60 * 60_000);
    expect(f.boots).toEqual([]);
    // Pressed on its page, with nobody signed in: still held, for that alone.
    expect(await putOk({ press: true, start: true })).toEqual({
      on: true,
      choice: 1,
    });
    await later(0);
    expect(f.boots).toHaveLength(1);
    expect(await takeOne()).toBeNull();
    expect(await enqueue("b-1", 902)).toMatchObject({ waits: ["sign-in"] });
    await report({ claude_signed_in: false });
    expect(await takeOne()).toBeNull();
    await report({ claude_signed_in: true });
    expect(await takeOne()).toMatchObject({ session: "a-1" });
    expect(await takeOne()).toMatchObject({ session: "b-1" });
    expect(await enqueue("c-1", 903)).toMatchObject({ waits: [] });
  });

  it("keeps its work as its person's Account asks, booting for it however it stands, and hands that first", async () => {
    const f = await fresh(CS);
    await putOk();
    const KEEP = {
      id: "k-1",
      ref: "refs/heads/ended/mona/harbor-3/20261221T000000Z",
      token: "ghm_x",
      author: { name: "mona", email: "101+mona@noreply.githost.test" },
    };
    const keep = (acts: number, body: unknown = KEEP) =>
      call(CS, "PUT", "/codespace/keep", acting("codespace", acts), body);
    // Only for its own person, and only of a ref under ended/.
    expect((await keep(A.stranger)).status).toBe(404);
    expect(
      (await keep(A.person, { ...KEEP, ref: "refs/heads/main" })).status,
    ).toBe(400);
    expect((await keep(A.person)).status).toBe(204);
    // Not standing by, nobody signed in: it boots all the same, asking no minutes.
    await later(0);
    expect(f.boots).toHaveLength(1);
    // A start waits held behind it, and the keep goes first.
    await enqueue("a-1", 901);
    expect(await ok(CS, "POST", "/jobs/take", seal, {})).toMatchObject({
      job: { kind: "keep", ...KEEP },
    });
    // Handed once: its credential isn't kept here after.
    expect(await takeOne()).toBeNull();
  });

  it("boots to send what only it has as downloads, reads one to its person's Account, and drops them all at once (githost#925)", async () => {
    const f = await fresh(CS);
    await putOk();
    const LAST = {
      id: "l-1",
      downloads: "harbor",
      author: { name: "mona", email: "101+mona@noreply.githost.test" },
    };
    const put = (acts: number, body: unknown) =>
      call(CS, "PUT", "/codespace/keep", acting("codespace", acts), body);
    expect((await put(A.stranger, LAST)).status).toBe(404);
    for (const bad of [{ downloads: "" }, { downloads: 7 }, { author: null }])
      expect((await put(A.person, { ...LAST, ...bad })).status).toBe(400);
    expect((await put(A.person, LAST)).status).toBe(204);
    await later(0);
    expect(f.boots).toHaveLength(1);
    expect(await ok(CS, "POST", "/jobs/take", seal, {})).toMatchObject({
      job: { kind: "keep", ...LAST },
    });
    expect(await takeOne()).toBeNull();
    // Its downloads: one read, one dropped, then all. Only its person's Account asks.
    const left = (method: string, path: string, acts: number = A.person) =>
      call(CS, method, path, acting("left", acts));
    expect((await left("GET", "/left/left-0x2.zip", A.stranger)).status).toBe(
      404,
    );
    expect((await left("GET", "/left/left-0x2.zip")).status).toBe(200);
    expect((await left("DELETE", "/left/left-0x2.zip")).status).toBe(204);
    expect((await left("DELETE", "/left")).status).toBe(204);
    expect(f.lefts).toEqual([
      ["read", "cs-1", "left-0x2.zip"],
      ["drop", "cs-1", "left-0x2.zip"],
      ["drop", "cs-1", undefined],
    ]);
    expect(f.forgets).toEqual([]);
  });

  it("saves it whatever the month has left, and charges nobody for the machine it brought up for that (githost#925)", async () => {
    const f = await fresh(CS);
    await putOk();
    const author = { name: "mona", email: "101+mona@noreply.githost.test" };
    const keep = async (body: object) => {
      const put = await call(
        CS,
        "PUT",
        "/codespace/keep",
        acting("codespace", A.person),
        { id: "l-1", author, ...body },
      );
      expect(put.status).toBe(204);
      await later(0);
      expect(await ok(CS, "POST", "/jobs/take", seal, {})).toMatchObject({
        job: { kind: "keep" },
      });
      // The month is used up as it works, and it's up long enough to be asked about.
      f.limitedAt = Date.now() - 60_000;
      await later(20 * 60_000);
      await report({});
      expect(await ok(CS, "GET", "/", seal)).toMatchObject({ limitedAt: null });
    };
    const ran = () => {
      const to = Date.now();
      return { start: to - 30 * 60_000, from: to - 30 * 60_000, to };
    };

    await keep({ downloads: "harbor" });
    const first = ran();
    await ok(CS, "POST", "/ran", seal, { ran: first });
    await ok(CS, "POST", "/ended", seal, { ran: first });
    // Told again, as the engine does until it's heard.
    await ok(CS, "POST", "/ended", seal, { ran: first });
    expect(f.charges).toEqual([]);

    // One for whoever's repository it is, once its person's access ended: not stopped either, and charged as before.
    await later(60_000);
    await keep({ ref: "refs/heads/ended/mona/h/1", token: "ghm_x" });
    await ok(CS, "POST", "/ended", seal, { ran: ran() });
    expect(f.charges).toHaveLength(1);

    // What its person starts after is theirs, and the month's limit counts there.
    await later(60_000);
    f.limitedAt = null;
    await putOk({ press: true, start: true });
    await later(0);
    await ok(CS, "POST", "/jobs/take", seal, {});
    await ok(CS, "POST", "/ended", seal, { ran: ran() });
    expect(f.charges).toHaveLength(2);
  });

  it("charges the machine after one whose end was never heard (githost#925)", async () => {
    const f = await fresh(CS);
    await putOk();
    const put = await call(
      CS,
      "PUT",
      "/codespace/keep",
      acting("codespace", A.person),
      {
        id: "l-1",
        author: { name: "mona", email: "101+mona@noreply.githost.test" },
        downloads: "harbor",
      },
    );
    expect(put.status).toBe(204);
    await later(0);
    await ok(CS, "POST", "/jobs/take", seal, {});
    // The engine gave up on telling its end. The next machine asks for work, and there's no keep.
    await later(60 * 60_000);
    await ok(CS, "POST", "/jobs/take", seal, {});
    const to = Date.now();
    await ok(CS, "POST", "/ran", seal, {
      ran: { start: to - 60_000, from: to - 60_000, to },
    });
    expect(f.charges).toHaveLength(1);
  });

  it("tells each held start's agent what it waits on its person for, again as that changes, and clears it once nothing holds it (program#474)", async () => {
    const f = await fresh(CS);
    await putOk();
    await enqueue("a-1", 901);
    await later(0);
    expect(f.helds).toEqual([
      {
        kind: "runner/held",
        agentId: 901,
        runner: "cs-1",
        ask: {
          account: A.person,
          on: "codespace",
          reason: "runner",
          runner: { name: "harbor-3", displayName: "harbor" },
          at: expect.any(Number) as unknown,
        },
      },
    ]);
    const at: unknown = Reflect.get(Object(f.helds[0]?.ask), "at");
    // Nothing changed: nothing more is told.
    await later(60_000);
    await report({ claude_signed_in: false });
    await later(0);
    expect(f.helds).toHaveLength(1);
    // Standing by with nobody signed in: the sign-in holds it now, held since the same moment.
    await putOk({ press: true, start: true });
    await later(0);
    expect(f.helds.at(-1)).toMatchObject({
      agentId: 901,
      ask: { reason: "sign-in", at },
    });
    // A start held later is told for itself.
    await enqueue("b-1", 902);
    await later(0);
    expect(f.helds.at(-1)).toMatchObject({
      agentId: 902,
      ask: { reason: "sign-in" },
    });
    const before = f.helds.length;
    // Signed in: nothing holds either, and each is cleared once.
    await report({ claude_signed_in: true });
    await later(0);
    expect(f.helds.slice(before)).toEqual(
      expect.arrayContaining([
        { kind: "runner/held", agentId: 901, runner: "cs-1", ask: null },
        { kind: "runner/held", agentId: 902, runner: "cs-1", ask: null },
      ]),
    );
    expect(f.helds).toHaveLength(before + 2);
    expect(await takeOne()).toMatchObject({ session: "a-1" });
    await later(0);
    expect(f.helds).toHaveLength(before + 2);
  });

  it("holds a start asleep for the month's limit before what its person would do there, until it's lifted (githost#163)", async () => {
    const f = await fresh(CS);
    await putOk();
    f.minutesRefused = "The month's machine time is used up";
    f.limited = true;
    await enqueue("a-1", 901);
    await later(0);
    const held = (agentId: number, reason: string): unknown =>
      expect.objectContaining({
        agentId,
        ask: expect.objectContaining({ reason }) as unknown,
      });
    // Told once, and for that: nobody can sign in, or type anything, where it can't start.
    expect(f.helds).toEqual([held(901, "limit")]);
    expect(f.admits).toEqual([A.person]);
    expect(f.boots).toEqual([]);
    // Another start asks nothing more, while the Tenant is to say when it lifts.
    await enqueue("b-1", 902);
    await later(60_000);
    expect(f.helds.slice(1)).toEqual([held(902, "limit")]);
    expect(f.admits).toHaveLength(1);
    // Lifted, what its person does there is what it waits for.
    f.minutesRefused = null;
    await ok(
      CS,
      "POST",
      "/limit/lifted",
      { kind: "service", iss: "repo", purpose: "places", for: null },
      {},
    );
    await later(0);
    expect(f.helds.slice(2)).toHaveLength(2);
    expect(f.helds.slice(2)).toEqual(
      expect.arrayContaining([held(901, "runner"), held(902, "runner")]),
    );
    // Reached again since: a new start asks, and all of them hear.
    f.minutesRefused = "The month's machine time is used up";
    await enqueue("c-1", 903);
    await later(0);
    expect(f.admits).toHaveLength(2);
    expect(f.helds.slice(4)).toHaveLength(3);
    expect(f.helds.slice(4)).toEqual(
      expect.arrayContaining([
        held(901, "limit"),
        held(902, "limit"),
        held(903, "limit"),
      ]),
    );
  });

  it("holds it for the limit once its person is refused there, though it wasn't reached as the start was held", async () => {
    const { spec, ...rest } = job("a-1", 901);
    for (const press of [
      () => put({ start: true }),
      () =>
        call(CS, "POST", "/jobs", session("machine"), {
          ...rest,
          spec: { kind: "open", agent: spec.agent, session: "a-1", by: "mona" },
        }),
    ]) {
      const f = await fresh(CS);
      await putOk();
      await enqueue("a-1", 901);
      await later(0);
      expect(f.helds.at(-1)).toMatchObject({ ask: { reason: "runner" } });
      f.minutesRefused = "The month's machine time is used up";
      f.limited = true;
      expect((await press()).status).toBe(403);
      await later(0);
      expect(f.helds.at(-1)).toMatchObject({ ask: { reason: "limit" } });
    }
  });

  it("tells a start in a codespace that's still being set up so, and clears it when that's over (githost#763)", async () => {
    const f = await fresh(CS);
    await ready();
    await report({ setup: { state: "cloning" } });
    await enqueue("a-1", 901);
    await later(0);
    await later(0);
    expect(f.helds).toMatchObject([
      { agentId: 901, ask: { on: "codespace", reason: "setup" } },
    ]);
    // Its repository is there, and its commands run: still the same wait, told once.
    await report({ setup: { state: "running", step: "postCreateCommand" } });
    await later(0);
    expect(f.helds).toHaveLength(1);
    // Signed out meanwhile, that's what its person has to do first.
    await report({ claude_signed_in: false });
    await later(0);
    await later(0);
    expect(f.helds.at(-1)).toMatchObject({ ask: { reason: "sign-in" } });
    await report({ claude_signed_in: true });
    await later(0);
    await later(0);
    expect(f.helds.at(-1)).toMatchObject({ ask: { reason: "setup" } });
    // One that failed is over too: agents start then.
    await report({ setup: { state: "failed", why: "exit 1", log: "/log" } });
    await later(0);
    await later(0);
    expect(f.helds.at(-1)).toMatchObject({ agentId: 901, ask: null });
    expect(await takeOne()).toMatchObject({ session: "a-1" });
  });

  it("says a start in a codespace that's shut to its person waits for that, and why, before anything they'd do there (githost#851)", async () => {
    const f = await fresh(CS);
    await putOk();
    f.minutesRefused = "The month's machine time is used up";
    f.limited = true;
    await enqueue("a-1", 901);
    await later(0);
    expect(f.helds.at(-1)).toMatchObject({ ask: { reason: "limit" } });
    const last = async (): Promise<unknown> => {
      await later(0);
      return Reflect.get(Object(f.helds.at(-1)), "ask");
    };
    await putOk({ locked: true, shut: "locked", press: false });
    expect(await last()).toMatchObject({ reason: "locked" });
    // Shut for another reason since.
    await putOk({ locked: true, shut: "access-ended" });
    expect(await last()).toMatchObject({ reason: "access-ended" });
    // Its Account says that it's locked, and not why.
    await putOk({ locked: true });
    expect(await last()).toMatchObject({ reason: "locked" });
    const boots = f.boots.length;
    await enqueue("b-1", 902);
    expect(await last()).toMatchObject({ reason: "locked" });
    expect(f.helds.at(-1)).toMatchObject({ agentId: 902 });
    expect(f.boots).toHaveLength(boots);
    // Open again: what holds it is what did before.
    await putOk({ locked: false });
    expect(await last()).toMatchObject({ reason: "limit" });
    expect((await put({ locked: false, shut: "locked" })).status).toBe(400);
  });

  it("holds a start for its person where it's up, whatever the limit", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    await later(0);
    await takeOne();
    await report({ claude_signed_in: false });
    f.minutesRefused = "The month's machine time is used up";
    f.limited = true;
    const asked = f.admits.length;
    await enqueue("a-1", 901);
    await later(0);
    expect(f.helds.at(-1)).toMatchObject({ ask: { reason: "runner" } });
    expect(f.admits).toHaveLength(asked);
  });

  it("clears a held start's ask when the start ends while held, and never tells one it took at once", async () => {
    const f = await fresh(CS);
    await ready();
    await enqueue("a-1", 901);
    await later(0);
    expect(f.helds).toEqual([]);
    expect(await takeOne()).toMatchObject({ session: "a-1" });
    await report({ claude_signed_in: false });
    await enqueue("b-1", 902);
    await later(0);
    expect(f.helds).toEqual([
      expect.objectContaining({
        agentId: 902,
        ask: expect.objectContaining({ reason: "sign-in" }) as unknown,
      }),
    ]);
    await ok(CS, "POST", "/jobs", session("session"), {
      spec: {
        kind: "stop",
        agent: {
          login: "a902",
          name: "a902",
          email: "a902@x.test",
          budget: false,
        },
        session: "b-1",
      },
      agentId: 902,
      ownerId: A.person,
    });
    await later(0);
    expect(f.helds.at(-1)).toEqual({
      kind: "runner/held",
      agentId: 902,
      runner: "cs-1",
      ask: null,
    });
  });

  it("asleep, starts its container for what it held once it's let go", async () => {
    const f = await fresh(CS);
    await ready();
    await putOk({ standing: { on: true, choice: 0 }, press: false });
    await enqueue("a-1", 901);
    await later(0);
    expect(f.boots).toEqual([]);
    await putOk({ standing: { on: false, choice: 1 }, press: true });
    await later(0);
    expect(f.boots).toEqual([ASKED]);
    expect(await takeOne()).toMatchObject({ session: "a-1" });
  });

  it("says whom stopping its agents cut off mid-turn, until they may go on, and no other start that waits there", async () => {
    const f = await fresh(CS);
    await ready();
    await putOk({ standing: { on: true, choice: 0 } });
    await enqueue("a-1", 901);
    await later(0);
    const id = String(Reflect.get(Object(await takeOne()), "id"));
    await ok(CS, "POST", `/jobs/${id}/ack`, seal, { ok: true });
    await putOk({ press: false });
    // Its githostd stopped the agent in its turn, and its Account asks for it to go on.
    await report({ sessions: [], folders: [] });
    const wake = (cut?: string) =>
      ok(CS, "POST", "/jobs", session("session"), {
        ...job("a-1", 901),
        spec: { ...job("a-1", 901).spec, kind: "wake", cut },
      });
    await enqueue("b-1", 902);
    // A message woke it first, saying nothing of the cut.
    await wake();
    await later(0);
    expect(f.holds.at(-1)).toMatchObject({ held: { count: 0 } });
    await wake("its codespace's agents were stopped");
    await later(0);
    expect(f.holds.at(-1)).toMatchObject({
      held: { count: 1, names: [job("a-1", 901).spec.agent.login] },
    });
    await putOk({ press: true });
    await later(0);
    expect(f.holds.at(-1)).toMatchObject({ held: { count: 0, names: [] } });
  });

  it("keeps what it held when its container couldn't come, and a held start can be stopped", async () => {
    const f = await fresh(CS);
    await putOk();
    await enqueue("a-1", 901);
    f.booted = { kind: "refused", error: "no such image" };
    await putOk({ start: true });
    await later(0);
    expect(f.machines.at(-1)).toMatchObject({ state: "Failed" });
    expect(f.sent).toEqual([]);
    await ok(CS, "POST", "/jobs", session("session"), {
      ...job("a-1", 901),
      spec: { ...job("a-1", 901).spec, kind: "stop" },
    });
    await later(0);
    expect(f.sent.at(-1)).toMatchObject({ session: "a-1", state: "ended" });
  });

  it("says why each time its container couldn't come, the same as the last time or not", async () => {
    const f = await fresh(CS);
    f.booted = { kind: "refused", error: "no containers run here" };
    for (const time of [1, 2, 3]) {
      await putOk({ start: true });
      await later(0);
      expect(f.machines).toHaveLength(time);
      expect(f.machines.at(-1)).toMatchObject({
        state: "Failed",
        why: "no containers run here",
      });
    }
  });

  it("takes a choice made in its terminal, and tells it on", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    await later(0);
    await takeOne();
    expect(await report({ standing_by: { on: true, saw: 0 } })).toMatchObject({
      standing_by: { on: true, choice: 1 },
    });
    expect(told(f)).toEqual({ on: true, choice: 1 });
    expect(await report()).toMatchObject({
      standing_by: { on: true, choice: 1 },
    });
    expect(f.machines).toHaveLength(2);
  });

  it("said again after its answer was lost, it's the one choice, and the next names the new number", async () => {
    await fresh(CS);
    await putOk({ standing: { on: true, choice: 4 } });
    for (let i = 0; i < 2; i++)
      expect(
        await report({ standing_by: { on: false, saw: 4 } }),
      ).toMatchObject({ standing_by: { on: false, choice: 5 } });
    expect(await report({ standing_by: { on: true, saw: 5 } })).toMatchObject({
      standing_by: { on: true, choice: 6 },
    });
  });

  it("refuses a stop an old disk brings back after a press, and says what stands", async () => {
    const f = await fresh(CS);
    await putOk({ standing: { on: true, choice: 1 } });
    await putOk({ press: false });
    await putOk({ press: true });
    const before = f.machines.length;
    expect(await report({ standing_by: { on: false, saw: 1 } })).toMatchObject({
      standing_by: { on: true, choice: 3 },
    });
    expect(
      f.machines.slice(before).map((m): unknown => Reflect.get(m, "standing")),
    ).not.toContainEqual({ on: false, choice: 4 });
  });

  it("a press and a Ctrl-C at the same moment: one wins, and both hear which", async () => {
    await fresh(CS);
    await putOk({ standing: { on: true, choice: 1 } });
    const [pressed, stopped] = await Promise.all([
      putOk({ standing: { on: true, choice: 1 }, press: true }),
      report({ standing_by: { on: false, saw: 1 } }),
    ]);
    // Whichever came first: the press is the last word, since the stop named the number before it.
    expect(pressed).toMatchObject({ on: true });
    expect(await report()).toMatchObject({ standing_by: pressed });
    expect([
      { on: true, choice: 2 },
      { on: false, choice: 2 },
    ]).toContainEqual(Reflect.get(Object(stopped), "standing_by"));
  });

  it("made again, it goes on from its person's record of it, and never back to an older one", async () => {
    await fresh(CS);
    expect(await putOk({ standing: { on: true, choice: 7 } })).toEqual({
      on: true,
      choice: 7,
    });
    expect(await putOk({ standing: { on: false, choice: 6 } })).toEqual({
      on: true,
      choice: 7,
    });
    expect(await putOk({ standing: { on: false, choice: 9 } })).toEqual({
      on: false,
      choice: 9,
    });
  });

  it("an agent stopped by an expired sign-in is woken once somebody signs in again, and not before", async () => {
    const f = await fresh(CS);
    await ready();
    await putOk({ start: true });
    await enqueue("a-1", 901);
    await later(0);
    const id: unknown = Reflect.get(Object(await takeOne()), "id");
    await ok(CS, "POST", `/jobs/${String(id)}/ack`, seal, {
      ok: true,
      native_id: "n",
    });
    // As githostd says it: nobody is signed in, then the session's asleep, and why.
    const running = { session: "a-1", agent: "a901", state: "running" };
    await report({ claude_signed_in: false, sessions: [running] });
    await ok(CS, "PUT", "/sessions/a-1/state", seal, {
      state: "asleep",
      why: "its last turn failed: It has no working sign-in for the model.",
      cut: "credential",
    });
    await later(0);
    expect(f.sent.at(-1)).toMatchObject({
      session: "a-1",
      state: "asleep",
      why: null,
      cut: "nobody was signed in to Claude there any more",
    });
    // Its Account wakes it, as for any other cut.
    await ok(CS, "POST", "/jobs", session("wake"), {
      ...job("a-1", 901),
      spec: { ...job("a-1", 901).spec, kind: "wake", native_id: "n" },
    });
    expect(await takeOne()).toBeNull();
    const asleep = { ...running, state: "asleep" };
    await report({ claude_signed_in: true, sessions: [asleep] });
    expect(await takeOne()).toMatchObject({ kind: "wake", session: "a-1" });
  });

  it("a start that waits for a sign-in isn't work that keeps it awake", async () => {
    await fresh(CS);
    await ready();
    const open = async (): Promise<unknown> =>
      Reflect.get(Object(await ok(CS, "GET", "", seal)), "openJobs");
    await putOk({ start: true });
    await enqueue("a-1", 901);
    expect(await open()).toBe(1);
    await report({ claude_signed_in: false });
    expect(await open()).toBe(0);
    await report({ claude_signed_in: true });
    expect(await open()).toBe(1);
  });

  it("a githostd waiting for work hears a press at once", async () => {
    await fresh(CS);
    await putOk();
    const res = await call(CS, "GET", "/channel", seal, undefined, {
      Upgrade: "websocket",
    });
    const ws = res.webSocket;
    if (ws === null) throw new Error("no socket");
    ws.accept();
    const heard = new Promise<string>((resolve) => {
      ws.addEventListener("message", (m) => resolve(String(m.data)));
    });
    await putOk({ press: true });
    expect(JSON.parse(await heard)).toEqual({ kind: "ready", queued: 0 });
    expect(await ok(CS, "POST", "/jobs/take", seal)).toEqual({
      job: null,
      standing_by: { on: true, choice: 1 },
    });
    ws.close();
  });

  it("opens to its person alone: the seal acts for them, and they're who asked", async () => {
    await fresh(CS);
    await putOk();
    const mine = await enter("ls", A.person, A.person);
    expect(mine.status).toBe(200);
    expect(await mine.json()).toEqual({
      runner: { runnerId: "cs-1", user: A.person },
      op: "ls",
    });
    const refused: number[] = [];
    for (const [acts, by] of [
      // Someone else, by their own seal or on its person's.
      [A.stranger, A.stranger],
      [A.person, A.stranger],
      // An agent working in it, or one of its person's.
      [A.agent, A.person],
      [A.person, A.agent],
      // Nobody named.
      [A.person, null],
    ] as const) {
      for (const op of ["ls", "down"]) {
        const res = await enter(op, acts, by);
        refused.push(res.status);
        await res.body?.cancel();
      }
    }
    expect(new Set(refused)).toEqual(new Set([404]));
    expect((await call(CS, "GET", "/machine/ls", person)).status).toBe(401);
  });

  it("stops while it waits for a place, with no machine to ask", async () => {
    const f = await fresh(CS);
    f.placesFull = true;
    await putOk({ start: true });
    await later(0);
    expect(states(f)).toEqual(["Queued"]);
    const res = await enter("down", A.person, A.person);
    expect(await res.json()).toEqual({ stopping: false });
    expect(states(f)).toEqual(["Queued", "Shutdown"]);
    f.placesFull = false;
    await later(60_000);
    expect(f.boots).toEqual([]);
  });

  it("goes on saying it's shutting down after its person's Stop, whatever its githostd still says, until they want it back", async () => {
    const f = await fresh(CS);
    await ready();
    await putOk({ start: true });
    await later(0);
    await takeOne();
    const up = { state: "Available", since: 1, idle_timeout_minutes: 30 };
    await report({ machine: up });
    expect(states(f).at(-1)).toBe("Available");
    expect((await enter("down", A.person, A.person)).status).toBe(200);
    const before = states(f).length;
    // Saving its disk, it still answers, and says something else that's news.
    await report({ machine: up, claude_signed_in: false });
    await report({ machine: up, claude_signed_in: true });
    expect(new Set(states(f).slice(before))).toEqual(new Set(["ShuttingDown"]));
    await putOk({ start: true });
    await report({ machine: up, claude_signed_in: false });
    expect(states(f).at(-1)).toBe("Available");
  });

  it("is up as soon as its person's Start calls off their Stop, before its githostd says anything", async () => {
    const f = await fresh(CS);
    await ready();
    await putOk({ start: true });
    await later(0);
    await takeOne();
    await report({ machine: { state: "Available", since: 1 } });
    expect((await enter("down", A.person, A.person)).status).toBe(200);
    await report();
    const before = states(f).length;
    f.booted = { kind: "up", error: null, stays: true };
    await putOk({ start: true });
    await later(0);
    expect(states(f).slice(before)).toEqual(["Available"]);
  });

  it("stays stopped through what its agent had under way, and starts for its person alone (program#474)", async () => {
    const wake = (asked?: RunnerQueue.EnqueueBody["asked"]): Promise<unknown> =>
      ok(CS, "POST", "/jobs", session("wake"), {
        ...job("a-1", 901),
        spec: { ...job("a-1", 901).spec, kind: "wake" },
        ...(asked === undefined ? {} : { asked }),
      });
    /** Up, with its agent asleep in the middle of what it was asked, and its person's Stop pressed. */
    const stopped = async (): Promise<{ f: Fakes; at: number }> => {
      const f = await fresh(CS);
      await ready();
      await enqueue("a-1", 901);
      await later(0);
      const taken = await takeOne();
      await ok(
        CS,
        "POST",
        `/jobs/${String(Reflect.get(Object(taken), "id"))}/ack`,
        seal,
        {
          ok: true,
          native_id: "n-1",
        },
      );
      expect((await enter("down", A.person, A.person)).status).toBe(200);
      await report();
      const at = Date.now();
      f.boots.length = 0;
      // Its cut turn, what they had sent it before the Stop, and another agent's message since.
      await wake();
      await wake({ by: A.person, at: at - 60_000 });
      await wake({ by: 902, at: at + 1000 });
      await later(24 * 60 * 60_000);
      expect(f.boots).toEqual([]);
      expect(await takeOne()).toBeNull();
      return { f, at };
    };
    const pressed = await stopped();
    await putOk({ start: true, letGo: true });
    await later(0);
    expect(pressed.f.boots).toHaveLength(1);
    // Nothing was lost: it goes on where it was.
    expect(await takeOne()).toMatchObject({ kind: "wake", session: "a-1" });

    const asked = await stopped();
    await wake({ by: A.person, at: asked.at + 1000 });
    await later(0);
    expect(asked.f.boots).toHaveLength(1);
    expect(await takeOne()).toMatchObject({ kind: "wake", session: "a-1" });

    // Its agent started somewhere else: its session here ends without the machine, and the wake it held with it.
    const left = await stopped();
    await later(0);
    expect(left.f.helds.at(-1)).toMatchObject({
      agentId: 901,
      ask: { reason: "stopped" },
    });
    await ok(CS, "POST", "/jobs", session("session"), {
      ...job("a-1", 901),
      spec: { ...job("a-1", 901).spec, kind: "stop" },
    });
    await later(0);
    expect(left.f.boots).toEqual([]);
    expect(left.f.sent.at(-1)).toMatchObject({
      session: "a-1",
      state: "ended",
    });
    expect(left.f.helds.at(-1)).toMatchObject({ agentId: 901, ask: null });
    await putOk({ start: true, letGo: true });
    await later(0);
    expect(await takeOne()).toBeNull();

    // Another agent's start there waits too. Their own brings it up, and what else they stopped stays held.
    const another = await stopped();
    const start = (asked: RunnerQueue.EnqueueBody["asked"]) =>
      ok(CS, "POST", "/jobs", session("session"), {
        ...job("b-1", 902),
        asked,
      });
    await start({ by: 903, at: another.at + 1000 });
    await later(0);
    expect(another.f.boots).toEqual([]);
    const theirs = await stopped();
    await start({ by: A.person, at: theirs.at + 1000 });
    await later(0);
    expect(theirs.f.boots).toHaveLength(1);
    expect(await takeOne()).toMatchObject({ kind: "start", session: "b-1" });
    expect(await takeOne()).toBeNull();
  });

  it("goes on after every Stop its person makes in the middle of a turn, however many in a row (program#474)", async () => {
    const f = await fresh(CS);
    await ready();
    await enqueue("a-1", 901);
    await later(0);
    const run = async (): Promise<void> => {
      const taken = await takeOne();
      await ok(
        CS,
        "POST",
        `/jobs/${String(Reflect.get(Object(taken), "id"))}/ack`,
        seal,
        { ok: true, native_id: "n-1" },
      );
    };
    await run();
    const cut = (): Promise<unknown> =>
      ok(CS, "PUT", "/sessions/a-1/state", seal, {
        state: "asleep",
        cut: "machine-stopped",
      });
    const wake = (): Promise<unknown> =>
      ok(CS, "POST", "/jobs", session("wake"), {
        ...job("a-1", 901),
        spec: { ...job("a-1", 901).spec, kind: "wake" },
      });
    const said = (): unknown =>
      f.sent.findLast((m) => m.session === "a-1" && m.state === "asleep");
    const HOW = "its machine stopped in the middle of its turn";
    for (let stop = 1; stop <= 4; stop++) {
      expect((await enter("down", A.person, A.person)).status).toBe(200);
      await cut();
      await report();
      await later(0);
      // Said as a cut, which its Account wakes it from, and that wake is held for its person.
      expect(said(), String(stop)).toMatchObject({ cut: HOW });
      await wake();
      expect(await takeOne()).toBeNull();
      await putOk({ start: true, letGo: true });
      await later(1000);
      await run();
    }
    // Its machine stopping with nobody asking still counts, and the third in a row isn't gone on from.
    for (let crash = 1; crash <= 3; crash++) {
      await cut();
      await later(0);
      if (crash === 3) break;
      expect(said(), String(crash)).toMatchObject({ cut: HOW });
      await wake();
      await run();
    }
    expect(String(Reflect.get(Object(said()), "why"))).toContain(
      "stopped 3 times in a row",
    );
  });

  it("says how a turn was cut off, though a message asked for the wake first (program#474)", async () => {
    await fresh(CS);
    await ready();
    await enqueue("a-1", 901);
    await later(0);
    const first = await takeOne();
    await ok(
      CS,
      "POST",
      `/jobs/${String(Reflect.get(Object(first), "id"))}/ack`,
      seal,
      { ok: true, native_id: "n-1" },
    );
    await ok(CS, "PUT", "/sessions/a-1/state", seal, {
      state: "asleep",
      cut: "machine-stopped",
    });
    const HOW = "its machine stopped in the middle of its turn";
    const wake = (cut?: string): Promise<unknown> =>
      ok(CS, "POST", "/jobs", session("wake"), {
        ...job("a-1", 901),
        spec: {
          ...job("a-1", 901).spec,
          kind: "wake",
          ...(cut === undefined ? {} : { cut }),
        },
      });
    const asked = await wake();
    expect(await wake(HOW)).toEqual(asked);
    // The first reason said is the one it has.
    await wake("another reason");
    expect(await takeOne()).toMatchObject({ kind: "wake", cut: HOW });
  });

  it("stays asleep when an agent there is retired, whose work is kept at its next start (program#474)", async () => {
    const f = await fresh(CS);
    await ready();
    for (const [id, agent] of [
      ["a-1", 901],
      ["b-1", 902],
    ] as const) {
      await enqueue(id, agent);
      await later(0);
      const taken = String(Reflect.get(Object(await takeOne()), "id"));
      await ok(CS, "POST", `/jobs/${taken}/ack`, seal, {
        ok: true,
        native_id: "n-" + id,
      });
    }
    const end = (kind: "retire" | "stop", id: string, agent: number) =>
      ok(CS, "POST", "/jobs", session("session"), {
        ...job(id, agent),
        spec: { ...job(id, agent).spec, kind },
      });
    const gone = (id: string) =>
      f.sent.filter((m) => m.session === id && m.state === "ended");
    await report({
      sessions: ["a-1", "b-1"].map((id, i) => ({
        session: id,
        agent: job(id, 901 + i).spec.agent.login,
        state: "running",
      })),
    });
    expect((await enter("down", A.person, A.person)).status).toBe(200);
    // One as it goes to sleep, and both waiting once it has.
    await end("retire", "a-1", 901);
    const boots = f.boots.length;
    await later(0);
    const t = Date.now() - 60_000;
    await ok(CS, "POST", "/ended", seal, {
      ran: { start: t, from: t, to: t + 30_000 },
    });
    await later(0);
    await end("retire", "a-1", 901);
    await end("stop", "b-1", 902);
    await later(2 * JobsOps.STOP_BOUND_MS);
    expect(f.boots).toHaveLength(boots);
    expect(gone("a-1")).toEqual([]);
    // Nothing of a stop is left to do there.
    expect(gone("b-1")).toMatchObject([{ why: "stopped" }]);
    // Started by its person, it's handed the retire first.
    await putOk({ start: true });
    await later(0);
    expect(f.boots).toHaveLength(boots + 1);
    const retire = await takeOne();
    expect(retire).toMatchObject({ kind: "retire", session: "a-1" });
    const answer = (j: unknown, body: unknown): Promise<unknown> =>
      ok(
        CS,
        "POST",
        `/jobs/${String(Reflect.get(Object(j), "id"))}/ack`,
        seal,
        body,
      );
    const failed = { repo: "work", result: "failed", notes: ["refused"] };
    await answer(retire, {
      ok: false,
      error: "it wasn't all kept",
      kept: [failed],
    });
    await later(0);
    expect(gone("a-1")).toMatchObject([
      {
        why: "retired; its folder was kept: it wasn't all kept",
        work: "later",
      },
    ]);
    // Asked again, its agent's record hears what became of it, though the session ended before.
    await end("retire", "a-1", 901);
    await later(0);
    await answer(await takeOne(), { ok: true });
    await later(0);
    expect(gone("a-1").at(-1)).toMatchObject({ why: "retired", work: "saved" });
    expect(gone("a-1")).toHaveLength(2);
    // What its githostd says became of the work goes on as it said it, whatever each clone's result.
    const skipped = { repo: "work", result: "skipped", notes: ["unreadable"] };
    for (const [work, ok_, why] of [
      ["later", false, "retired; its folder was kept: it wasn't all kept"],
      ["left", false, "retired; its folder was kept: it wasn't all kept"],
      ["none", true, "retired; its folder wasn't in its codespace any more"],
    ] as const) {
      await end("retire", "a-1", 901);
      await later(0);
      await answer(await takeOne(), {
        ok: ok_,
        work,
        ...(ok_ ? {} : { error: "it wasn't all kept", kept: [skipped] }),
      });
      await later(0);
      expect(gone("a-1").at(-1), work).toMatchObject({ why, work });
    }
  });

  it("opened after a Stop, comes up with its agents' work still held, and lets one go or all (program#474)", async () => {
    const as = (id: number) => ({ by: id, at: Date.now() });
    const wake = (
      s: string,
      agent: number,
      asked?: RunnerQueue.EnqueueBody["asked"],
    ): Promise<unknown> =>
      ok(CS, "POST", "/jobs", session("wake"), {
        ...job(s, agent),
        spec: { ...job(s, agent).spec, kind: "wake" },
        ...(asked === undefined ? {} : { asked }),
      });
    const held = async (): Promise<unknown> => {
      const view = await ok(CS, "GET", "/", person);
      const sessions: unknown = Reflect.get(Object(view), "sessions");
      const all: readonly unknown[] = Array.isArray(sessions) ? sessions : [];
      return all
        .filter((x) => Reflect.get(Object(x), "held") === true)
        .map((x): unknown => Reflect.get(Object(x), "id"));
    };
    /** Two agents stopped in the middle of a turn, then the codespace opened to look. */
    const opened = async (): Promise<Fakes> => {
      const f = await fresh(CS);
      await ready();
      for (const [s, agent] of [
        ["a-1", 901],
        ["b-1", 902],
      ] as const) {
        await enqueue(s, agent);
        await later(0);
        const taken = await takeOne();
        await ok(
          CS,
          "POST",
          `/jobs/${String(Reflect.get(Object(taken), "id"))}/ack`,
          seal,
          {
            ok: true,
            native_id: "n-" + s,
          },
        );
      }
      expect((await enter("down", A.person, A.person)).status).toBe(200);
      await report();
      f.boots.length = 0;
      await wake("a-1", 901);
      await putOk({ start: true });
      // Cut off by the Stop too, and heard of only after they opened it.
      await wake("b-1", 902);
      await later(1000);
      expect(f.boots).toHaveLength(1);
      expect(await takeOne()).toBeNull();
      expect(await held()).toEqual(["a-1", "b-1"]);
      // Its person's list is told, then each agent.
      await later(1000);
      expect(f.helds.map((h) => h.ask?.reason)).toEqual(["stopped", "stopped"]);
      return f;
    };
    const one = await opened();
    // Another agent's word leaves it held; its person's lets it go, and it alone.
    await wake("a-1", 901, as(902));
    expect(await takeOne()).toBeNull();
    await wake("a-1", 901, as(A.person));
    expect(await takeOne()).toMatchObject({ kind: "wake", session: "a-1" });
    expect(await takeOne()).toBeNull();
    expect(await held()).toEqual(["b-1"]);
    await later(1000);
    await later(1000);
    expect(one.helds.at(-1)).toMatchObject({ agentId: 901, ask: null });

    // A start they didn't make waits there too, and counts among the held, until they write to its agent.
    const started = await opened();
    expect((await enter("down", A.person, A.person)).status).toBe(200);
    await report();
    await enqueue("c-1", 903);
    await putOk({ start: true });
    await later(1000);
    expect(await takeOne()).toBeNull();
    expect(await held()).toEqual(["a-1", "b-1", "c-1"]);
    await later(1000);
    expect(started.holds.at(-1)).toMatchObject({ held: { count: 3 } });
    await wake("c-1", 903, as(A.person));
    expect(await takeOne()).toMatchObject({ kind: "start", session: "c-1" });
    expect(await held()).toEqual(["a-1", "b-1"]);

    // All of them, on their Start or on letting agents work there, where that says so.
    for (const go of [
      { start: true, letGo: true },
      { press: true, letGo: true },
    ]) {
      const all = await opened();
      await later(1000);
      expect(all.holds.at(-1)).toMatchObject({
        held: { count: 2 },
      });
      await putOk({ start: true });
      await putOk({ press: true });
      expect(await takeOne()).toBeNull();
      await putOk(go);
      expect(await takeOne()).toMatchObject({ kind: "wake" });
      expect(await takeOne()).toMatchObject({ kind: "wake" });
      expect(await held()).toEqual([]);
      await later(1000);
      expect(all.holds.at(-1)).toMatchObject({
        held: { count: 0, names: [] },
      });
    }

    // Ended, what was held of it goes with it, and nothing is started for that: the machine is up, and ends it.
    const ended = await opened();
    await ok(CS, "POST", "/jobs", session("session"), {
      ...job("a-1", 901),
      spec: { ...job("a-1", 901).spec, kind: "stop" },
    });
    expect(await held()).toEqual(["b-1"]);
    expect(await takeOne()).toMatchObject({ kind: "stop", session: "a-1" });
    await later(1000);
    expect(ended.boots).toHaveLength(1);
  });

  it("tells its machine a new idle limit at once while it's up, and keeps the old one if that isn't taken", async () => {
    const f = await fresh(CS);
    await putOk();
    // Down: its next start says it.
    await putOk({ idleMinutes: 20 });
    expect(f.idles).toEqual([]);
    await putOk({ start: true, idleMinutes: 20 });
    await later(0);
    expect(f.boots.at(-1)).toMatchObject({ idleMinutes: 20 });
    await takeOne();
    await putOk({ idleMinutes: 20 });
    expect(f.idles).toEqual([]);
    f.idleTaken = false;
    expect((await put({ idleMinutes: 5 })).status).toBe(503);
    f.idleTaken = true;
    await putOk({ idleMinutes: 5 });
    const told = {
      runnerId: "cs-1",
      ownerId: A.person,
      codespace: "harbor-3",
      idleMinutes: 5,
    };
    expect(f.idles).toEqual([told, told]);
  });

  it("counts its minutes under its name, and the last of them after it's deleted", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    await later(0);
    await takeOne();
    await ok(CS, "POST", "/revoke", person);
    const t = Date.now() - 120_000;
    await ok(CS, "POST", "/ended", seal, {
      ran: { start: t, from: t, to: t + 90_000 },
    });
    expect(f.charges).toMatchObject([
      {
        tenantId: A.person,
        body: { seconds: 120, machine: { ...MACHINE, runnerId: "cs-1" } },
      },
    ]);
  });

  it("deleted, its agents' sessions end, its machine and its disk go, and it never comes back", async () => {
    const f = await fresh(CS);
    await ready();
    await putOk({ start: true });
    await ok(CS, "POST", "/jobs", session("session"), job("a-1", 901));
    await later(0);
    const taken = await takeOne();
    await ok(
      CS,
      "POST",
      `/jobs/${String(Reflect.get(Object(taken), "id"))}/ack`,
      seal,
      { ok: true, native_id: "n" },
    );
    const boots = f.boots.length;
    await ok(CS, "POST", "/revoke", person);
    await later(0);
    expect(f.sent.at(-1)).toMatchObject({
      session: "a-1",
      state: "ended",
    });
    expect(f.forgets).toEqual([
      {
        runnerId: "cs-1",
        ownerId: A.person,
        codespace: "harbor-3",
        idleMinutes: 30,
        deleted: true,
      },
    ]);
    const again = await put({ start: true });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ type: "revoked" });
    expect((await enter("ls", A.person, A.person)).status).toBe(404);
    expect((await call(CS, "POST", "/jobs/take", seal)).status).toBe(403);
    await later(60_000);
    expect(f.boots).toHaveLength(boots);
  });

  const A_MONTH = 30 * 86_400_000;

  /** A `boot/forget` as its queue may hold one from before, due `ms` from now. */
  const forgetWaits = (ms: number): Promise<void> =>
    runInDurableObject(
      env.RunnerQueueDomain.getByName(CS),
      (_: RunnerQueueDomain, state: DurableObjectState) => {
        QueueSql.enqueue<ForgetActor.Message>(
          state.storage.sql,
          { type: "boot/forget" },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: Date.now() + ms,
          },
        );
      },
    );

  for (const [how, result] of [
    ["its work kept", { ok: true }],
    ["its work not kept", { ok: false, error: "the push was refused" }],
  ] as const)
    it(`keeps its machine and its disk when an agent there is retired, ${how}`, async () => {
      const f = await fresh(CS);
      await ready();
      await putOk({ start: true });
      const ran = async (
        body: RunnerQueue.EnqueueBody,
        answer: RunnerQueue.JobResult,
      ): Promise<void> => {
        await ok(CS, "POST", "/jobs", session("session"), body);
        await later(0);
        const id = String(Reflect.get(Object(await takeOne()), "id"));
        await ok(CS, "POST", `/jobs/${id}/ack`, seal, answer);
      };
      const started = job("a-1", 901);
      await ran(started, { ok: true });
      await ran(
        { ...started, spec: { ...started.spec, kind: "retire" } },
        result,
      );
      await later(A_MONTH);
      expect(f.sent.at(-1)).toMatchObject({ session: "a-1", state: "ended" });
      expect(f.forgets).toEqual([]);
    });

  it("keeps its disk whatever its queue held, until its person deletes it", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    // A retired agent's account has no say over a person's own disk.
    for (const [method, path] of [
      ["GET", "/left/left-0.zip"],
      ["DELETE", "/left/left-0.zip"],
      ["DELETE", "/left"],
    ] as const)
      expect((await call(CS, method, path, session("left"))).status).toBe(404);
    expect(f.lefts).toEqual([]);
    await forgetWaits(0);
    await later(0);
    expect(f.forgets).toEqual([]);
    // Dropped, and not queued again.
    await later(A_MONTH);
    expect(f.forgets).toEqual([]);
    await forgetWaits(A_MONTH);
    await ok(CS, "POST", "/revoke", person);
    await later(0);
    expect(f.forgets).toHaveLength(1);
  });

  describe("locked", () => {
    const wake = (id: string, agentId: number): RunnerQueue.EnqueueBody => ({
      ...job(id, agentId),
      spec: { ...job(id, agentId).spec, kind: "wake" },
    });
    const end = (
      kind: "stop" | "retire" | "save",
      id: string,
      agentId: number,
    ): RunnerQueue.EnqueueBody => ({
      ...job(id, agentId),
      spec: { ...job(id, agentId).spec, kind },
    });
    const ask = (body: RunnerQueue.EnqueueBody) =>
      ok(CS, "POST", "/jobs", session("session"), body);
    /** Its machine has ended, as the engine says it. */
    const gone = () => {
      const t = Date.now() - 60_000;
      return ok(CS, "POST", "/ended", seal, {
        ran: { start: t, from: t, to: t + 30_000 },
      });
    };
    /** Up, with agent 901's session running there. */
    const running = async (): Promise<Fakes> => {
      const f = await fresh(CS);
      await ready();
      await putOk({ start: true, standing: { on: true, choice: 0 } });
      await ask(job("a-1", 901));
      await later(0);
      const id = String(Reflect.get(Object(await takeOne()), "id"));
      await ok(CS, "POST", `/jobs/${id}/ack`, seal, { ok: true });
      return f;
    };
    /** Locked, as its Account does it: told so, then asked to stop; and its machine has ended. */
    const lockedAndDown = async (): Promise<Fakes> => {
      const f = await running();
      await putOk({ locked: true, press: false });
      await enter("down", A.person, A.person);
      await gone();
      await later(0);
      return f;
    };
    const ends = (f: Fakes, id: string) =>
      f.sent.filter((m) => m.session === id && m.state === "ended");

    it("isn't brought up by a wake, a start, an end, or its person's own start", async () => {
      const f = await lockedAndDown();
      const boots = f.boots.length;
      await ask(wake("a-1", 901));
      await ask(job("b-1", 902));
      await ask(end("retire", "a-1", 901));
      await later(0);
      await putOk({ locked: true, start: true });
      await later(60 * 60_000);
      expect(f.boots).toHaveLength(boots);
    });

    it("says a wake asked of an agent asleep there waits for that, and why (githost#851)", async () => {
      const f = await running();
      await putOk({ locked: true, shut: "access-ended", press: false });
      await enter("down", A.person, A.person);
      await gone();
      await later(0);
      await ask(wake("a-1", 901));
      await later(0);
      expect(f.helds.at(-1)).toMatchObject({
        agentId: 901,
        ask: { on: "codespace", reason: "access-ended" },
      });
    });

    /** Its person's access ends with agent 901 at work, whose Account then has it woken for what was cut off. */
    /** Auth's own stop, once what was there is kept: nobody pressed it. */
    const shutKept = () =>
      enter("down", A.person, A.person, { "x-githost-shut": "access-ended" });
    const accessEnded = async (f: Fakes): Promise<Fakes> => {
      await putOk({ locked: true, shut: "access-ended" });
      await shutKept();
      await gone();
      await ask(wake("a-1", 901));
      await later(0);
      return f;
    };

    it("goes on by itself with what its person's access ending cut off, once that's back (githost#851)", async () => {
      const f = await accessEnded(await running());
      const boots = f.boots.length;
      await later(60 * 60_000);
      expect(f.boots).toHaveLength(boots);
      await putOk({ locked: false });
      await later(0);
      expect(f.boots).toHaveLength(boots + 1);
      expect(await takeOne()).toMatchObject({ kind: "wake", session: "a-1" });
    });

    it("goes on each time access comes back, however often it ended in the middle of a turn", async () => {
      const f = await running();
      for (let end = 1; end <= 4; end++) {
        await putOk({ locked: true, shut: "access-ended" });
        // Its machine says its turn was cut off before the stop is asked, as on githost.ai.
        await ok(CS, "PUT", "/sessions/a-1/state", seal, {
          state: "asleep",
          cut: "machine-stopped",
        });
        await later(0);
        expect(
          f.sent.findLast((m) => m.session === "a-1" && m.state === "asleep"),
          String(end),
        ).toMatchObject({
          cut: "its machine stopped in the middle of its turn",
        });
        await shutKept();
        await gone();
        await ask(wake("a-1", 901));
        await later(0);
        await putOk({ locked: false });
        await later(0);
        const taken = await takeOne();
        expect(taken, String(end)).toMatchObject({ kind: "wake" });
        const id = String(Reflect.get(Object(taken), "id"));
        await ok(CS, "POST", `/jobs/${id}/ack`, seal, {
          ok: true,
          native_id: "n-1",
        });
      }
    });

    it("leaves what its person stopped before their access ended as they left it", async () => {
      const f = await running();
      await enter("down", A.person, A.person);
      await gone();
      await ask(wake("a-1", 901));
      await later(0);
      // Up to have its work kept, and stopped once it is.
      await putOk({ locked: true, shut: "access-ended" });
      await shutKept();
      await gone();
      await later(0);
      const boots = f.boots.length;
      await putOk({ locked: false });
      await later(60_000);
      expect(f.boots).toHaveLength(boots);
      expect(f.helds.at(-1)).toMatchObject({ ask: { reason: "stopped" } });
    });

    it("keeps what its person stopped where its machine didn't take githost's stop at first", async () => {
      const f = await running();
      await enter("down", A.person, A.person);
      await gone();
      await putOk({ locked: true, shut: "access-ended" });
      f.downSays = () => new Response(null, { status: 503 });
      await (await shutKept()).body?.cancel();
      f.downSays = undefined;
      await shutKept();
      await gone();
      // What comes after is held by their Stop too.
      await ask(wake("a-1", 901));
      await later(0);
      const boots = f.boots.length;
      await putOk({ locked: false });
      await later(60_000);
      expect(f.boots).toHaveLength(boots);
      expect(f.helds.at(-1)).toMatchObject({ ask: { reason: "stopped" } });
    });

    it("goes on too where access is back before that stop is heard", async () => {
      const f = await running();
      await putOk({ locked: true, shut: "access-ended" });
      await putOk({ locked: false });
      await shutKept();
      await gone();
      await ask(wake("a-1", 901));
      const boots = f.boots.length;
      await later(0);
      expect(f.boots).toHaveLength(boots + 1);
      expect(await takeOne()).toMatchObject({ kind: "wake", session: "a-1" });
    });

    it("leaves what its person stopped while their access was ended as they left it", async () => {
      const f = await running();
      await putOk({ locked: true, shut: "access-ended" });
      await enter("down", A.person, A.person);
      await gone();
      await ask(wake("a-1", 901));
      await later(0);
      const boots = f.boots.length;
      await putOk({ locked: false });
      await later(60_000);
      expect(f.boots).toHaveLength(boots);
      expect(f.helds.at(-1)).toMatchObject({ ask: { reason: "stopped" } });
    });

    it("comes up for what githost keeps of it", async () => {
      const f = await lockedAndDown();
      const boots = f.boots.length;
      await ok(CS, "PUT", "/codespace/keep", acting("codespace", A.person), {
        id: "k-1",
        ref: "refs/heads/ended/harbor-3",
        token: "t",
        author: { name: "a", email: "a@example.com" },
      });
      await later(0);
      expect(f.boots).toHaveLength(boots + 1);
      expect(await takeOne()).toMatchObject({ kind: "keep" });
    });

    it("hands its keep to the machine that's up with an agent at work, and then no wake, start or end brings one up until it's unlocked", async () => {
      const f = await running();
      await putOk({ locked: true });
      await ok(CS, "PUT", "/codespace/keep", acting("codespace", A.person), {
        id: "k-1",
        ref: "refs/heads/ended/harbor-3",
        token: "t",
        author: { name: "a", email: "a@example.com" },
      });
      await ask(job("b-1", 902));
      await later(0);
      expect(await takeOne()).toMatchObject({ kind: "keep" });
      expect(await takeOne()).toBeNull();
      // Until it's taken, the keep asks for its machine, up or not.
      const boots = f.boots.length;
      await gone();
      await ask(wake("a-1", 901));
      await ask(end("retire", "b-1", 902));
      await later(0);
      await putOk({ locked: true, start: true });
      await later(60 * 60_000);
      expect(f.boots).toHaveLength(boots);
      await putOk({ locked: false });
      await later(0);
      expect(f.boots).toHaveLength(boots + 1);
    });

    it("has a stop done once its machine is off, and not before", async () => {
      const f = await running();
      await putOk({ locked: true, press: false });
      await ask(end("stop", "a-1", 901));
      await later(0);
      expect(ends(f, "a-1")).toEqual([]);
      await enter("down", A.person, A.person);
      await gone();
      await later(0);
      expect(ends(f, "a-1")).toMatchObject([{ why: "stopped" }]);
    });

    it("has a retire wait, past its bound, for its person to start it, and hands it then", async () => {
      const f = await lockedAndDown();
      await ask(end("retire", "a-1", 901));
      const age = (ms: number) =>
        runInDurableObject(
          env.RunnerQueueDomain.getByName(CS),
          (_: RunnerQueueDomain, state: DurableObjectState) => {
            state.storage.sql.exec(
              "UPDATE jobs SET created_at = created_at - ?",
              ms,
            );
            state.storage.sql.exec(
              "UPDATE codespace SET unlocked_at = unlocked_at - ?",
              ms,
            );
          },
        );
      await age(JobsOps.STOP_BOUND_MS + 60_000);
      await later(JobsOps.STOP_BOUND_MS + 60_000);
      // Asked again past its bound, it's the same one, still waiting.
      await ask(end("retire", "a-1", 901));
      expect(ends(f, "a-1")).toEqual([]);

      const boots = f.boots.length;
      await putOk({ locked: false, start: true });
      await ask(end("retire", "a-1", 901));
      expect(ends(f, "a-1")).toEqual([]);
      await later(0);
      expect(f.boots).toHaveLength(boots + 1);
      expect(await takeOne()).toMatchObject({
        kind: "retire",
        session: "a-1",
      });
    });

    /** Down, with agent 901's session there ended, and what it left asked for (githost#780). */
    const leftThere = async (): Promise<Fakes> => {
      const f = await running();
      await enter("down", A.person, A.person);
      await gone();
      await later(0);
      await ask(end("stop", "a-1", 901));
      await later(0);
      expect(ends(f, "a-1")).toHaveLength(1);
      const boots = f.boots.length;
      await ask(end("save", "a-1", 901));
      await later(JobsOps.STOP_BOUND_MS + 60_000);
      // Nothing brings it up for that, and nothing gives up on it.
      expect(f.boots).toHaveLength(boots);
      expect(ends(f, "a-1")).toHaveLength(1);
      return f;
    };

    it("saves what an agent left once its person starts it, and keeps the folder", async () => {
      const f = await leftThere();
      await putOk({ start: true });
      await later(0);
      const job = await takeOne();
      expect(job).toMatchObject({ kind: "save", session: "a-1" });
      const id = String(Reflect.get(Object(job), "id"));
      await ok(CS, "POST", `/jobs/${id}/ack`, seal, {
        ok: true,
        work: "saved",
        kept: [{ repo: "w", ref: "ended/a/1" }],
      });
      await later(0);
      // Said of the session, which stays as it ended: nobody retired it.
      expect(ends(f, "a-1").at(-1)).toMatchObject({
        why: null,
        work: "saved",
        kept: [{ repo: "w", ref: "ended/a/1", result: null }],
      });
      expect(ends(f, "a-1").at(-1)).not.toHaveProperty("cause");
      expect(f.forgets).toEqual([]);
    });

    it("has nothing to save once the agent starts there again", async () => {
      await leftThere();
      await ask(job("a-2", 901));
      await putOk({ start: true });
      await later(0);
      // Its start waits for its person to let it go on, and nothing else is there to take.
      expect(await takeOne()).toBeNull();
    });

    it("says what an agent left went with it, when it's deleted first", async () => {
      const f = await leftThere();
      await ok(CS, "POST", "/revoke", person);
      await later(0);
      expect(ends(f, "a-1").at(-1)).toMatchObject({ work: "gone" });
    });

    it("gives a retire that waited its whole bound from when its machine is up, and no longer", async () => {
      const f = await running();
      await enter("down", A.person, A.person);
      await gone();
      await later(0);
      await ask(end("retire", "a-1", 901));
      const age = (column: string, table: string) =>
        runInDurableObject(
          env.RunnerQueueDomain.getByName(CS),
          (_: RunnerQueueDomain, state: DurableObjectState) => {
            state.storage.sql.exec(
              `UPDATE ${table} SET ${column} = ${column} - ?`,
              JobsOps.STOP_BOUND_MS + 60_000,
            );
          },
        );
      await age("created_at", "jobs");
      await later(JobsOps.STOP_BOUND_MS + 60_000);
      await putOk({ start: true });
      await later(0);
      // On its way up, and then up: asked again, it has its time still.
      await ask(end("retire", "a-1", 901));
      expect(await takeOne()).toMatchObject({ kind: "retire" });
      await ask(end("retire", "a-1", 901));
      expect(ends(f, "a-1")).toEqual([]);
      // Never answered.
      await age("up_at", "codespace");
      await later(JobsOps.STOP_BOUND_MS + 60_000);
      expect(ends(f, "a-1")).toMatchObject([
        {
          why: "retired; its folder was kept: its runner didn't answer within 25 minutes",
          work: "later",
        },
      ]);
    });

    it("ends before it comes up again, when it's started as it goes down", async () => {
      const f = await running();
      await putOk({ locked: true, press: false });
      await enter("down", A.person, A.person);
      const boots = f.boots.length;
      await putOk({ locked: false, press: true, letGo: true, start: true });
      await ask(job("b-1", 902));
      await later(0);
      // Asked for, but not in a way that calls the stop off, however long that takes; and it's handed nothing.
      expect(f.boots).toHaveLength(boots + 1);
      expect(f.boots.at(-1)).not.toHaveProperty("pressed");
      expect(await takeOne()).toBeNull();
      await later(60 * 60_000);
      expect(f.machines.at(-1)).not.toMatchObject({ state: "Failed" });
      const before = f.boots.length;
      await gone();
      await later(0);
      expect(f.boots).toHaveLength(before + 1);
      expect(f.boots.at(-1)).toMatchObject({ pressed: true });
      expect(await takeOne()).not.toBeNull();
    });

    it("has given its place back before it asks for the next, when it's started as it goes down", async () => {
      const f = await running();
      await putOk({ locked: true, press: false });
      await enter("down", A.person, A.person);
      await putOk({ locked: false, press: true, letGo: true, start: true });
      await later(0);
      const boots = f.boots.length;
      let meanwhile: number | undefined;
      f.asksPlace = async () => {
        f.asksPlace = undefined;
        await later(0);
        meanwhile = f.boots.length;
      };
      await gone();
      expect(meanwhile).toBe(boots);
      await later(0);
      expect(f.boots).toHaveLength(boots + 1);
      expect(f.placeAsks.slice(-2)).toEqual([
        { holds: false, wants: false },
        { holds: false, wants: true },
      ]);
    });

    /** Unlocked and started, its next machine takes what waits there. */
    const nextWorks = async (f: Fakes): Promise<void> => {
      const boots = f.boots.length;
      await putOk({
        locked: false,
        press: true,
        letGo: true,
        start: true,
      });
      await ask(job("b-1", 902));
      await later(0);
      expect(f.boots).toHaveLength(boots + 1);
      expect(f.boots.at(-1)).toMatchObject({ pressed: true });
      expect(await takeOne()).not.toBeNull();
    };

    it("has its next machine work at once, when it had failed before it was locked", async () => {
      const f = await running();
      const t = Date.now() - 60 * 60_000;
      await ok(CS, "POST", "/ended", seal, {
        cut: "exit 137",
        failed: true,
        crash: { savedAt: t + 5 },
        ran: { start: t, from: t, to: t + 40 * 60_000 },
      });
      expect(f.machines.at(-1)).toMatchObject({ state: "Failed" });
      // Its Account asks no stop of one that's down.
      await putOk({ locked: true, press: false });
      await nextWorks(f);
    });

    it.each([
      ["says none is there", () => Response.json({ stopping: false })],
      ["is refused", () => new Response(null, { status: 404 })],
    ])(
      "has its next machine work at once, when its stop %s",
      async (_, says) => {
        const f = await running();
        await putOk({ locked: true, press: false });
        f.downSays = says;
        await (await enter("down", A.person, A.person)).body?.cancel();
        await nextWorks(f);
      },
    );

    it("isn't started again by itself when it stops unexpectedly", async () => {
      const f = await running();
      await putOk({ locked: true, press: false });
      const boots = f.boots.length;
      const t = Date.now() - 60 * 60_000;
      await ok(CS, "POST", "/ended", seal, {
        cut: "exit 137",
        failed: true,
        crash: { savedAt: t + 5 },
        ran: { start: t, from: t, to: t + 40 * 60_000 },
      });
      await later(0);
      expect(f.boots).toHaveLength(boots);
      expect(f.machines.at(-1)).toMatchObject({ state: "Failed" });
    });

    /** 45 sessions, each with a `kind` queued before the unlock, and what's past its keeping. */
    const many = (kind: "stop" | "retire") =>
      runInDurableObject(
        env.RunnerQueueDomain.getByName(CS),
        (_: RunnerQueueDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          pastKeeping(sql);
          copies(sql, "sessions", 45, (i) => ({
            session_id: "n-" + String(i),
            agent_id: 7000 + i,
            state: "stopping",
          }));
          for (let i = 0; i < 45; i++) {
            const { spec, agentId } = end(kind, "n-" + String(i), 7000 + i);
            JobsSql.insertJob(
              sql,
              { id: "n-" + String(i), agentId, spec },
              Date.now(),
            );
          }
        },
      );
    const stillOpen = () =>
      runInDurableObject(
        env.RunnerQueueDomain.getByName(CS),
        (_: RunnerQueueDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM jobs WHERE job_id LIKE 'n-%' AND state != 'done'",
            )
            .one().n,
      );
    const contextOf = async (
      act: (context: Ctx.Context) => Promise<void>,
    ): Promise<{ read: number; written: number }> => {
      const stub = env.RunnerQueueDomain.getByName(CS);
      return rowsOf(stub, () =>
        runInDurableObject(stub, async (instance: RunnerQueueDomain) => {
          const context = instance.initContext();
          if (context === undefined) throw new Error("no queue");
          await act(context);
        }),
      );
    };

    it("has every stop done a page at a time, each within its rows", async () => {
      await lockedAndDown();
      await many("stop");
      const used = await contextOf((context) =>
        BootActor.receive({ context }, { type: "boot/ask" }),
      );
      expect(await stillOpen()).toBe(25);
      within("boot/ask, stops", used, BootActor.policies["boot/ask"].rows);
      await later(0);
      await later(0);
      expect(await stillOpen()).toBe(0);
    });

    it("has every end that waited settled a page at a time once unlocked, and the unlock costs no more for them", async () => {
      await lockedAndDown();
      await many("retire");
      const unlocked = await rowsOf(env.RunnerQueueDomain.getByName(CS), () =>
        putOk({ locked: false, start: true }),
      );
      const declared = RUNNER_QUEUE_ROUTES.find(
        (r) => r.path === "/codespace",
      )?.rows;
      within("PUT /codespace, unlocked", unlocked, declared);
      await later(0);
      await report();
      await takeOne();
      await runInDurableObject(
        env.RunnerQueueDomain.getByName(CS),
        (_: RunnerQueueDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE jobs SET created_at = created_at - ?1",
            JobsOps.STOP_BOUND_MS,
          );
          state.storage.sql.exec(
            "UPDATE codespace SET unlocked_at = unlocked_at - ?1, up_at = up_at - ?1",
            JobsOps.STOP_BOUND_MS,
          );
        },
      );
      const used = await contextOf((context) =>
        UnansweredActor.receive({ context }, { type: "jobs/overdue" }),
      );
      expect(await stillOpen()).toBe(25);
      within(
        "jobs/overdue",
        used,
        UnansweredActor.policies["jobs/overdue"].rows,
      );
      await contextOf((context) =>
        UnansweredActor.receive({ context }, { type: "jobs/overdue" }),
      );
      await contextOf((context) =>
        UnansweredActor.receive({ context }, { type: "jobs/overdue" }),
      );
      expect(await stillOpen()).toBe(0);
    });

    it("costs what its route says as it's locked", async () => {
      await running();
      const locked = await rowsOf(env.RunnerQueueDomain.getByName(CS), () =>
        putOk({ locked: true, press: false }),
      );
      const declared = RUNNER_QUEUE_ROUTES.find(
        (r) => r.path === "/codespace",
      )?.rows;
      within("PUT /codespace, locked", locked, declared);
    });

    it("isn't offered to its agents from inside it", async () => {
      await running();
      const { choice } = (await putOk({ locked: true, press: false })) as {
        choice: number;
      };
      const said = await report({ standing_by: { on: true, saw: choice } });
      expect(said).toMatchObject({ standing_by: { on: false, choice } });
    });

    it("says a retire that waited in it ended with the codespace, once that's deleted", async () => {
      const f = await lockedAndDown();
      await ask(end("retire", "a-1", 901));
      await ok(CS, "POST", "/revoke", person);
      await later(0);
      expect(ends(f, "a-1")).toMatchObject([
        { why: "retired; its codespace was deleted", work: "gone" },
        // Nobody had looked in its folder.
        { why: null, deleted: { found: null } },
      ]);
    });
  });

  it("deleted while it's up, is charged to its end and gives its place back, though its machine can't say so", async () => {
    const f = await fresh(CS);
    await ready();
    await putOk({ start: true });
    await later(0);
    const at = Date.now();
    f.forgotRan = {
      start: at - 90 * 60_000,
      from: at - 30 * 60_000,
      to: at - 1_000,
    };
    await ok(CS, "POST", "/revoke", person);
    // Its account's ledger doesn't answer the first time: asked again, and said once.
    f.failSends = true;
    await later(0);
    expect(f.charges).toEqual([]);
    f.failSends = false;
    await later(ForgetActor.AGAIN_MS);
    expect(f.charges).toMatchObject([
      {
        tenantId: A.person,
        body: {
          seconds: 30 * 60,
          machine: {
            runnerId: "cs-1",
            codespace: "harbor-3",
            from: f.forgotRan.from,
            to: f.forgotRan.to,
            end: true,
          },
        },
      },
    ]);
    expect(f.placeAsks.at(-1)).toEqual({ holds: false, wants: false });
    await later(ForgetActor.AGAIN_MS);
    expect(f.charges).toHaveLength(1);
    expect(f.forgets).toHaveLength(2);
  });

  it("passes on that its disk can't be saved, and says so when it couldn't", async () => {
    const f = await fresh(CS);
    await ready();
    const unsaved = { since: 5, savedAt: null, stopping: false, keptUp: true };
    await ok(CS, "POST", "/unsaved", seal, { at: 9, unsaved });
    await ok(CS, "POST", "/unsaved", seal, { at: 10, unsaved: null });
    const told = { kind: "runner/codespace-unsaved", ownerId: A.person };
    expect(f.unsaved).toEqual([
      { ...told, runner: "cs-1", at: 9, unsaved },
      { ...told, runner: "cs-1", at: 10, unsaved: null },
    ]);
    const say = async (body: unknown): Promise<number> =>
      (await call(CS, "POST", "/unsaved", seal, body)).status;
    expect(await say({ at: 11, unsaved: { since: 5 } })).toBe(400);
    f.failSends = true;
    expect(await say({ at: 11, unsaved })).toBeGreaterThanOrEqual(500);
  });

  it("up for days, is charged as it goes, heard when it ends, and starts again", async () => {
    const f = await fresh(CS);
    await ready();
    await putOk({ start: true });
    await later(0);
    await takeOne();
    const HOUR = 60 * 60_000;
    const start = Date.now() - 72 * HOUR;
    const ran = { start, from: start + 25 * HOUR, to: start + 26 * HOUR };
    await ok(CS, "POST", "/ran", seal, { ran });
    // Hours githost hadn't taken come with its end, and that told twice has one key.
    const last = { start, from: ran.to, to: start + 72 * HOUR };
    for (let i = 0; i < 2; i++)
      await ok(CS, "POST", "/ended", seal, { ran: last });
    expect(f.charges).toMatchObject([
      { body: { seconds: 3600 } },
      { body: { seconds: 46 * 3600, machine: { end: true } } },
      { body: { seconds: 46 * 3600, machine: { end: true } } },
    ]);
    const keys = f.charges.map((c): unknown =>
      Reflect.get(Object(c.body), "chargeKey"),
    );
    expect(new Set(keys).size).toBe(2);
    expect(states(f).at(-1)).toBe("Shutdown");
    const boots = f.boots.length;
    await putOk({ start: true });
    await later(0);
    expect(f.boots).toHaveLength(boots + 1);
  });

  it("charges no run whose times can't be right", async () => {
    const f = await fresh(CS);
    await putOk();
    const now = Date.now();
    for (const ran of [
      { start: 0, from: 0, to: now },
      { start: now - 60_000, from: now - 60_000, to: now + 60 * 60_000 },
      { start: now - 60_000, from: now, to: now - 60_000 },
    ])
      expect((await call(CS, "POST", "/ran", seal, { ran })).status).toBe(400);
    expect(f.charges).toEqual([]);
  });

  it("asks its forget again until the engine takes it", async () => {
    const f = await fresh(CS);
    await putOk();
    f.forgot = false;
    await ok(CS, "POST", "/revoke", person);
    await later(0);
    f.forgot = true;
    await later(ForgetActor.AGAIN_MS);
    await later(ForgetActor.AGAIN_MS);
    expect(f.forgets).toHaveLength(2);
    // Said each time: an engine that wasn't told so refuses, and hears it at the next.
    for (const asked of f.forgets)
      expect(asked).toMatchObject({ runnerId: "cs-1", deleted: true });
  });

  it("deleted while an agent is at work there, says what a look found just then (githost#860)", async () => {
    const looks = {
      found: () =>
        Response.json({
          at: 9,
          clones: [
            {
              path: "/work/agents/ann/busy/site",
              repository: "ann/site",
              own: true,
              branch: "main",
              commits: 1,
              behind: 0,
              files: 1,
              stashes: 0,
              unsure: false,
            },
          ],
          more: 0,
          unread: 0,
          cut: false,
        }),
      refused: () => new Response("no", { status: 503 }),
      failed: () => {
        throw new Error("gone");
      },
    };
    for (const [how, look] of Object.entries(looks)) {
      const f = await fresh(CS);
      await putOk({ start: true });
      await later(0);
      await takeOne();
      await report({ machine: { state: "Available", since: 1 } });
      await runInDurableObject(
        env.RunnerQueueDomain.get(env.RunnerQueueDomain.idFromName(CS)),
        (_instance, state) => {
          SessionsSql.insertSession(state.storage.sql, {
            id: "busy-1",
            agentId: 930,
            agentLogin: "ann/busy",
            state: "running",
            since: Date.now(),
            why: null,
          });
        },
      );
      const asked: string[] = [];
      f.ports.machine = async (_runner, op, request) => {
        asked.push(op + new URL(request.url).search);
        return look();
      };
      f.sent.length = 0;
      await ok(CS, "POST", "/revoke", person);
      // Asked again, it's gone: there's nothing to look at.
      await ok(CS, "POST", "/revoke", person);
      await later(0);
      expect(asked).toEqual(["unpushed?auto=1"]);
      const said = f.sent.find((m) => m.session === "busy-1");
      expect(said?.cause).toBe("codespace-deleted");
      expect(said?.deleted?.found, how).toEqual(
        how === "found"
          ? {
              lookedAt: 9,
              commits: 1,
              files: 1,
              stashes: 0,
              loose: null,
              whole: false,
            }
          : null,
      );
    }
  });

  it("deleted, tells each agent there what of its own went with it, in numbers (githost#860)", async () => {
    const f = await fresh(CS);
    await putOk({ start: true });
    await later(0);
    await takeOne();
    const folder = (name: string, files: number, commits: number) => ({
      agent: "ann/" + name,
      path: "/work/" + name,
      bytes: 4096,
      last_used_at: 5,
      looked_at: 7,
      session: false,
      retired: false,
      loose: { files, named: files === 0 ? [] : ["diary.txt"], whole: true },
      unpushed: {
        at: 7,
        clones: [
          {
            path: "/work/" + name + "/site",
            repository: "ann/site",
            own: true,
            branch: "main",
            commits,
            behind: 0,
            files: 0,
            stashes: 0,
            unsure: false,
          },
        ],
        more: 0,
        unread: 0,
        cut: false,
      },
    });
    await report({
      agent_folders: {
        folders: [
          folder("asleep", 1, 1),
          folder("gone-on", 0, 2),
          folder("clean", 0, 0),
          folder("stopping", 0, 3),
        ],
        more: 0,
      },
    });
    await runInDurableObject(
      env.RunnerQueueDomain.get(env.RunnerQueueDomain.idFromName(CS)),
      (_instance, state) => {
        for (const [i, [name, at, nativeId]] of (
          [
            ["asleep", "asleep", "n-1"],
            ["gone-on", "ended", "n-2"],
            ["clean", "ended", "n-3"],
            ["asleep", "ended", "n-0"],
            ["unseen", "asleep", "n-4"],
            ["never-ran", "starting", null],
            ["stopping", "asleep", "n-6"],
            ["let-go", "ended", "n-7"],
          ] as const
        ).entries()) {
          const id = name + (nativeId === "n-0" ? "-0" : "-1");
          SessionsSql.insertSession(state.storage.sql, {
            id,
            agentId: nativeId === "n-0" ? 910 : 910 + i,
            agentLogin: "ann/" + name,
            state: at,
            since: Date.now(),
            why: null,
          });
          if (nativeId !== null)
            state.storage.sql
              .exec(
                "UPDATE sessions SET native_id = ? WHERE session_id = ? RETURNING session_id",
                nativeId,
                id,
              )
              .toArray();
        }
      },
    );
    // Its stop is still waiting for the codespace to answer.
    await ok(CS, "POST", "/jobs", person, {
      spec: {
        kind: "stop",
        agent: {
          login: "ann/stopping",
          name: "stopping",
          email: "s@x.test",
          budget: false,
        },
        session: "stopping-1",
      },
      agentId: 916,
      ownerId: A.person,
    });
    await later(0);
    f.sent.length = 0;
    const auth: Caller = {
      kind: "service",
      iss: "auth",
      purpose: "runner-removed",
      for: "person",
    };
    await ok(CS, "POST", "/revoke", auth, { deleted: "person" });
    await later(0);
    const began = Date.now() - 60_000;
    /** As it was said, its times since this test began as 0. */
    const timeless = (d: DeletedWith | undefined): unknown =>
      JSON.parse(JSON.stringify(d ?? null), (_k, v: unknown) =>
        typeof v === "number" && v > began ? 0 : v,
      );
    const why = "its codespace was deleted";
    const cause = "codespace-deleted";
    const nothing = { commits: 0, files: 0, stashes: 0 };
    expect(
      f.sent
        .map((m) => [m.session, m.why, m.cause, timeless(m.deleted)])
        .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      [
        "asleep-1",
        why,
        cause,
        {
          why: "person",
          at: 0,
          found: { ...nothing, lookedAt: 7, commits: 1, loose: 1, whole: true },
        },
      ],
      [
        "clean-1",
        null,
        undefined,
        {
          why: "person",
          at: 0,
          found: { ...nothing, lookedAt: 7, commits: 0, loose: 0, whole: true },
        },
      ],
      [
        "gone-on-1",
        null,
        undefined,
        {
          why: "person",
          at: 0,
          found: { ...nothing, lookedAt: 7, commits: 2, loose: 0, whole: true },
        },
      ],
      // Its folder was saved and let go before, so the look names none.
      [
        "let-go-1",
        null,
        undefined,
        {
          why: "person",
          at: 0,
          found: { ...nothing, lookedAt: 0, commits: 0, loose: 0, whole: true },
        },
      ],
      [
        "never-ran-1",
        why,
        cause,
        {
          why: "person",
          at: 0,
          found: { ...nothing, lookedAt: 0, commits: 0, loose: 0, whole: true },
        },
      ],
      [
        "stopping-1",
        "stopped, not confirmed: " + why,
        "stop-unconfirmed",
        null,
      ],
      [
        "stopping-1",
        null,
        undefined,
        {
          why: "person",
          at: 0,
          found: { ...nothing, lookedAt: 7, commits: 3, loose: 0, whole: true },
        },
      ],
      ["unseen-1", why, cause, { why: "person", at: 0, found: null }],
    ]);
    expect(JSON.stringify(f.sent)).not.toContain("diary");
    // Asked again, as auth's queue may: nothing more ends.
    f.sent.length = 0;
    await ok(CS, "POST", "/revoke", auth, { deleted: "person" });
    await later(0);
    expect(f.sent.filter((m) => m.why !== null)).toEqual([]);
  });

  it("tells the engine why it was deleted, each time it asks, as auth said and from nobody else", async () => {
    const auth: Caller = {
      kind: "service",
      iss: "auth",
      purpose: "runner-removed",
      for: "person",
    };
    const why = async (
      by: Caller,
      body?: Record<string, unknown>,
    ): Promise<readonly unknown[]> => {
      const f = await fresh(CS);
      await putOk();
      f.forgot = false;
      await ok(CS, "POST", "/revoke", by, body);
      await later(0);
      f.forgot = true;
      await later(ForgetActor.AGAIN_MS);
      return f.forgets.map((asked) => Reflect.get(asked, "why"));
    };
    expect(await why(auth, { deleted: "person" })).toEqual([
      "person",
      "person",
    ]);
    expect(await why(auth, { deleted: "unused" })).toEqual([
      "unused",
      "unused",
    ]);
    const none = [undefined, undefined];
    expect(await why(auth)).toEqual(none);
    expect(await why(auth, { deleted: "a fault" })).toEqual(none);
    expect(await why(person, { deleted: "person" })).toEqual(none);
  });

  it("costs what its route says", async () => {
    await fresh(CS);
    // The tables come with the object's first request, whichever it is, and aren't the route's own.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(CS),
      (instance: RunnerQueueDomain) => instance.schema.build(),
    );
    const declared = RUNNER_QUEUE_ROUTES.find(
      (r) => r.path === "/codespace",
    )?.rows;
    if (declared === undefined) throw new Error("no rows declared");
    const stub = env.RunnerQueueDomain.getByName(CS);
    const used = [
      await rowsOf(stub, () => putOk()),
      await rowsOf(stub, () => putOk({ start: true, size: "standard-4" })),
    ];
    console.log("rows PUT /codespace", used, "declared", declared);
    for (const u of used) {
      expect(u.read).toBeLessThanOrEqual(declared.read);
      expect(u.written).toBeLessThanOrEqual(declared.written);
    }
  });
});

describe("a container runner", () => {
  const CN = "rc0ffee";
  const seal: Caller = { kind: "runner", runner: "c0ffee", owner: "person" };
  const firstJob = (
    sessionId: string,
    agentId = 901,
  ): RunnerQueue.EnqueueBody => ({
    ...start(sessionId, agentId, "ann"),
    container: { runnerId: "c0ffee", ownerType: "User", name: "ann" },
  });

  /** Run whatever the queue holds as if `ms` had passed since it was queued. */
  async function later(ms: number): Promise<void> {
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(CN),
      async (instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = scheduled - ?",
          ms,
        );
        state.storage.sql.exec(
          "UPDATE boot SET since = since - ?, place_until = place_until - ?",
          ms,
          ms,
        );
        state.storage.sql.exec(
          "UPDATE jobs SET lease_until = lease_until - ? WHERE lease_until IS NOT NULL",
          ms,
        );
        await instance.alarm();
      },
    );
  }

  const takeAs = async (): Promise<unknown> =>
    Reflect.get(Object(await ok(CN, "POST", "/jobs/take", seal)), "job");
  const idOf = (job: unknown): string => String(Reflect.get(Object(job), "id"));

  it("is made by its first job, for that agent alone, and boots its container", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(f.boots).toEqual([
      {
        runnerId: "c0ffee",
        ownerId: A.person,
        agentId: 901,
        image: "standard",
      },
    ]);
    const view = await ok(CN, "GET", "/", seal);
    expect(view).toMatchObject({
      runner: { kind: "container", capacity: 1, agentId: 901 },
    });
    const other = await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      firstJob("c-2", 902),
    );
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ type: "wrong-agent" });
  });

  it("boots at the size its start chose, kept for its later boots, and only its agent's starts change it", async () => {
    const f = await fresh(CN);
    const sized = (
      sessionId: string,
      size: "standard-2" | "standard-4",
      agentId = 901,
    ): RunnerQueue.EnqueueBody => {
      const job = firstJob(sessionId, agentId);
      return job.container === undefined
        ? job
        : { ...job, container: { ...job.container, size } };
    };
    await ok(
      CN,
      "POST",
      "/jobs",
      session("session"),
      sized("c-1", "standard-4"),
    );
    await later(0);
    expect(f.boots).toEqual([
      {
        runnerId: "c0ffee",
        ownerId: A.person,
        agentId: 901,
        size: "standard-4",
        image: "standard",
      },
    ]);
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      sized("c-2", "standard-2", 902),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { size: "standard-4" },
    });
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      sized("c-3", "standard-2"),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { size: "standard-2" },
    });
  });

  it("holds a session's job back from a container of another size while nothing runs there, so the next is that size", async () => {
    const f = await fresh(CN);
    const job = firstJob("c-1");
    await ok(
      CN,
      "POST",
      "/jobs",
      session("session"),
      job.container === undefined
        ? job
        : { ...job, container: { ...job.container, size: "standard-4" } },
    );
    const takeSized = async (size: string): Promise<unknown> =>
      Reflect.get(
        Object(await ok(CN, "POST", "/jobs/take", seal, { size })),
        "job",
      );
    // The container running is the old size, and nothing runs there: nothing to take, so it ends.
    expect(await takeSized("standard-1")).toBeNull();
    // Its end boots the next for the job still waiting, at the size asked.
    await later(0);
    const before = f.boots.length;
    const start = Date.now();
    await ok(CN, "POST", "/ended", seal, {
      ran: { start, from: start, to: start + 60_000 },
    });
    await later(0);
    expect(f.boots.slice(before)).toEqual([
      expect.objectContaining({ size: "standard-4" }),
    ]);
    // One of the size asked takes it.
    expect(idOf(await takeSized("standard-4"))).not.toBe("undefined");
  });

  it("gives a held job to the container running once it has waited long enough", async () => {
    await fresh(CN);
    const job = firstJob("c-1");
    await ok(
      CN,
      "POST",
      "/jobs",
      session("session"),
      job.container === undefined
        ? job
        : { ...job, container: { ...job.container, size: "standard-4" } },
    );
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(CN),
      (_: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE jobs SET created_at = created_at - ?",
          3 * 60_000,
        );
      },
    );
    // Past the wait, the container running takes it at the size it has.
    const taken: unknown = Reflect.get(
      Object(await ok(CN, "POST", "/jobs/take", seal, { size: "standard-1" })),
      "job",
    );
    expect(taken).not.toBeNull();
  });

  it("boots with the image its start chose, kept for its later boots, and a size asked meanwhile keeps it", async () => {
    const f = await fresh(CN);
    const chose = (
      sessionId: string,
      container: { image?: "web"; size?: "standard-4" },
    ): RunnerQueue.EnqueueBody => {
      const job = firstJob(sessionId);
      return job.container === undefined
        ? job
        : { ...job, container: { ...job.container, ...container } };
    };
    await ok(
      CN,
      "POST",
      "/jobs",
      session("session"),
      chose("c-1", { image: "web" }),
    );
    await later(0);
    expect(f.boots[0]).toMatchObject({ image: "web" });
    expect(f.boots[0]).not.toHaveProperty("size");
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      chose("c-2", { size: "standard-4" }),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { image: "web", size: "standard-4" },
    });
  });

  it("runs its repository's base while the file asks for it, then what a start chose, then the standard image", async () => {
    const f = await fresh(CN);
    const say = async (
      sessionId: string,
      container: {
        image?: "web";
        base?: "devcontainers/python" | "devcontainers/go" | null;
      },
    ): Promise<unknown> => {
      const job = firstJob(sessionId);
      await call(
        CN,
        "POST",
        "/jobs",
        session("session"),
        job.container === undefined
          ? job
          : { ...job, container: { ...job.container, ...container } },
      );
      return Reflect.get(
        Object(Reflect.get(Object(await ok(CN, "GET", "/", seal)), "runner")),
        "image",
      );
    };
    expect(await say("c-1", { base: "devcontainers/python" })).toBe(
      "devcontainers/python",
    );
    // Nobody read the file.
    expect(await say("c-2", {})).toBe("devcontainers/python");
    // It names a Dockerfile now: said to the engine, which keeps the last image it heard.
    expect(await say("c-3", { base: null })).toBeNull();
    await later(0);
    expect(f.boots.at(-1)).toMatchObject({ image: "standard" });
    expect(await say("c-4", { image: "web" })).toBe("web");
    expect(await say("c-5", { base: "devcontainers/go" })).toBe(
      "devcontainers/go",
    );
    expect(await say("c-6", { base: null })).toBe("web");
  });

  it("takes an agent's base from the image kept before the two were apart, and leaves the rest", async () => {
    await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(CN),
      (_: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        const moved = (kind: string, image: string | null): unknown => {
          sql.exec("ALTER TABLE runner DROP COLUMN base");
          sql.exec("UPDATE runner SET kind = ?, image = ?", kind, image);
          sql.exec("DELETE FROM _migrations WHERE aspect = 'runner-base'");
          applyAspectMigrations(state.storage, RunnerSql.migrations);
          return sql.exec("SELECT image, base FROM runner").one();
        };
        const python = "devcontainers/python";
        expect(moved("codespace", python)).toEqual({
          image: python,
          base: null,
        });
        expect(moved("container", "web")).toEqual({ image: "web", base: null });
        expect(moved("container", null)).toEqual({ image: null, base: null });
        expect(moved("container", python)).toEqual({
          image: null,
          base: python,
        });
      },
    );
  });

  it("boots with no size when no start chose one, so the engine keeps its own", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(f.boots[0]).not.toHaveProperty("size");
  });

  it("raises its size to what a devcontainer needs at least, and never lowers it", async () => {
    await fresh(CN);
    const needs = (
      sessionId: string,
      container: {
        sizeAtLeast: "standard-2" | "standard-3";
        size?: "standard-4";
      },
    ): RunnerQueue.EnqueueBody => {
      const job = firstJob(sessionId);
      return job.container === undefined
        ? job
        : { ...job, container: { ...job.container, ...container } };
    };
    await ok(
      CN,
      "POST",
      "/jobs",
      session("session"),
      needs("c-1", { sizeAtLeast: "standard-2" }),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { size: "standard-2" },
    });
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      needs("c-2", { sizeAtLeast: "standard-3" }),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { size: "standard-3" },
    });
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      needs("c-3", { sizeAtLeast: "standard-2", size: "standard-4" }),
    );
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      needs("c-4", { sizeAtLeast: "standard-2" }),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { size: "standard-4" },
    });
  });

  it("carries a start's devcontainer to the runner as it was made, and refuses one that isn't", async () => {
    await fresh(CN);
    const { devcontainer } = await devcontainerStart(
      ".devcontainer.json",
      "d".repeat(40),
      '{"containerEnv": {"A": "1"}, "postStartCommand": ["serve"]}',
    );
    const job = firstJob("c-1");
    const bad = await call(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { ...job.spec, devcontainer: { ...devcontainer, waitFor: "x" } },
    });
    expect(bad.status).toBe(400);
    await ok(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { ...job.spec, devcontainer },
    });
    expect(await takeAs()).toMatchObject({ devcontainer });
  });

  it("takes an agent with a budget whatever its last container said of its plugin", async () => {
    await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n-1",
    });
    // A container from an older image, that couldn't keep a budget, and its session ended.
    await ok(CN, "POST", "/report", seal, {
      sessions: [{ session: "c-1", agent: "ann", state: "ended" }],
      folders: [],
      budgets: false,
    });
    const next = await call(CN, "POST", "/jobs", session("session"), {
      ...start("c-2", 901, "ann"),
      spec: {
        kind: "start",
        agent: { login: "ann", name: "ann", email: "ann@x.test", budget: true },
        session: "c-2",
      },
    });
    expect(next.status, await next.clone().text()).toBe(201);
    await next.body?.cancel();
  });

  it("charges the minutes its container ran to its owner, once a run, before anything moves", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n-1",
    });
    const from = Date.UTC(2025, 11, 31, 23, 58, 0);
    // Three minutes and a second, ending in the new year: charged there, as four minutes.
    const ran = { ran: { from, to: from + 3 * 60_000 + 1_000 } };
    f.failSends = true;
    const failed = await call(CN, "POST", "/ended", seal, ran);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    await failed.body?.cancel();
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-1", state: "running" }],
    });
    f.failSends = false;
    await ok(CN, "POST", "/ended", seal, ran);
    expect(f.charges).toEqual([
      {
        tenantId: A.person,
        body: {
          chargeKey: "container:c0ffee:" + String(from) + ":" + String(from),
          period: "2026-01",
          seconds: 240,
          // In money too: the stretch, at the size an agent gets when nobody asked for one.
          machine: {
            runnerId: "c0ffee",
            agentId: 901,
            size: "standard-1",
            from,
            to: from + 3 * 60_000 + 1_000,
            end: true,
          },
        },
      },
    ]);
    // An engine that says nothing of when charges nothing; nonsense is refused.
    await ok(CN, "POST", "/ended", seal, {});
    expect(f.charges).toHaveLength(1);
    const wrong = await call(CN, "POST", "/ended", seal, {
      ran: { from, to: from - 1 },
    });
    expect(wrong.status).toBe(400);
    await wrong.body?.cancel();
  });

  it("charges a running container each hour, and its end only the rest, up to a whole minute", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const start = Date.UTC(2026, 11, 16, 6, 0, 0);
    const hour = start + 60 * 60_000 + 500;
    await ok(CN, "POST", "/ran", seal, {
      ran: { start, from: start, to: hour },
    });
    // Told again, the same key: the Tenant counts it once.
    await ok(CN, "POST", "/ran", seal, {
      ran: { start, from: start, to: hour },
    });
    await ok(CN, "POST", "/ended", seal, {
      ran: { start, from: hour, to: hour + 10 * 60_000 },
    });
    expect(f.charges.map((c) => c.body)).toMatchObject([
      {
        chargeKey: "container:c0ffee:" + String(start) + ":" + String(start),
        period: "2026-12",
        seconds: 3601,
      },
      {
        chargeKey: "container:c0ffee:" + String(start) + ":" + String(start),
        period: "2026-12",
        seconds: 3601,
      },
      {
        chargeKey: "container:c0ffee:" + String(start) + ":" + String(hour),
        period: "2026-12",
        // 70 minutes and half a second in all: 71 minutes, less the hour and a second charged.
        seconds: 71 * 60 - 3601,
      },
    ]);
  });

  it("stops at the month's limit asleep, waits without asking, and goes on when it's lifted", async () => {
    const f = await fresh(CN);
    const limit = "this account's cloud machines have reached their limit";
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n-1",
    });
    const at = Date.now();
    f.limitedAt = at - 60_000;
    f.minutesRefused = limit;
    f.limited = true;
    // A renewal brings the time, which the engine reads each minute.
    await later(6 * 60_000);
    await ok(CN, "POST", "/report", seal, {
      sessions: [{ session: "c-1", agent: "ann", state: "running" }],
      folders: [],
      budgets: true,
    });
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      limitedAt: at - 60_000,
    });
    const boots = f.boots.length;
    await ok(CN, "POST", "/ended", seal, {
      ran: { start: at - 3600_000, from: at - 3600_000, to: at },
    });
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-1", state: "asleep" }],
      openJobs: 1,
    });
    for (let i = 0; i < 3; i++) await later(60_000);
    expect(f.boots).toHaveLength(boots);
    expect(JSON.stringify(f.sent)).toContain("cloud machines reached their");
    const asked = f.admits.length;
    for (let i = 0; i < 3; i++) await later(60 * 60_000);
    expect(f.admits).toHaveLength(asked);
    f.minutesRefused = null;
    f.limitedAt = null;
    const tenant: Caller = {
      kind: "service",
      iss: "repo",
      purpose: "places",
      for: null,
    };
    await ok(CN, "POST", "/limit/lifted", tenant, {});
    await later(0);
    expect(f.boots).toHaveLength(boots + 1);
    expect(await takeAs()).toMatchObject({ kind: "wake", session: "c-1" });
  });

  const LIMIT = "this account's cloud machines have reached their limit";
  const report = (id: string) =>
    ok(CN, "POST", "/report", seal, {
      sessions: [{ session: id, agent: "ann", state: "running" }],
      folders: [],
      budgets: true,
    });
  /** `c-1` is at work in its container. */
  async function atWork(): Promise<Fakes> {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n-1",
    });
    return f;
  }

  it("goes by the new time once the limit is raised, and keeps the first while it's reached", async () => {
    const f = await atWork();
    const reached = Date.now() - 60_000;
    const limitedAt = async (): Promise<unknown> =>
      Reflect.get(Object(await ok(CN, "GET", "/", seal)), "limitedAt");
    f.limitedAt = reached;
    await later(6 * 60_000);
    await report("c-1");
    expect(await limitedAt()).toBe(reached);
    // Said a little later: its ten minutes don't start again.
    f.limitedAt = reached + 30_000;
    await later(6 * 60_000);
    await report("c-1");
    expect(await limitedAt()).toBe(reached);
    // Raised, to be reached later this month.
    const next = Date.now() + 100 * 3600_000;
    f.limitedAt = next;
    await later(6 * 60_000);
    await report("c-1");
    expect(await limitedAt()).toBe(next);
  });

  it("keeps a wake that got its place after the limit, says why, and goes on when it's lifted", async () => {
    const f = await atWork();
    await ok(CN, "POST", "/ended", seal, {
      ran: {
        start: Date.now() - 60_000,
        from: Date.now() - 60_000,
        to: Date.now(),
      },
    });
    const boots = f.boots.length;
    f.placesFull = true;
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: { kind: "wake", agent: firstJob("c-1").spec.agent, session: "c-1" },
    });
    await later(0);
    // Its first ask was let through, and it waits for a place. The limit is reached meanwhile.
    f.placesFull = false;
    f.limitedAt = Date.now() - 1;
    f.minutesRefused = LIMIT;
    f.limited = true;
    await later(60_000);
    expect(f.boots).toHaveLength(boots);
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      openJobs: 0,
      jobs: [
        { kind: "wake", state: "queued" },
        { kind: "start", state: "done" },
      ],
    });
    expect(JSON.stringify(f.sent)).toContain("reached their limit");
    // The place it was given went back.
    expect(f.placeAsks.at(-1)).toEqual({ holds: false, wants: false });
    f.minutesRefused = null;
    f.limitedAt = null;
    await ok(
      CN,
      "POST",
      "/limit/lifted",
      { kind: "service", iss: "repo", purpose: "places", for: null },
      {},
    );
    await later(0);
    expect(f.boots).toHaveLength(boots + 1);
  });

  it("goes on when the limit is lifted though its container died just before it was reached", async () => {
    const f = await atWork();
    // Died ten seconds ago, the limit reached since, and heard of only now.
    const died = Date.now() - 10_000;
    f.limitedAt = died + 5_000;
    f.minutesRefused = LIMIT;
    f.limited = true;
    await later(6 * 60_000);
    await report("c-1");
    await ok(CN, "POST", "/ended", seal, {
      ran: {
        start: Date.now() - 60_000,
        from: Date.now() - 60_000,
        to: died,
      },
    });
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-1", state: "asleep" }],
      openJobs: 1,
    });
  });

  /** Its container ended, and the session sleeps: what's said of it from here on. */
  async function asleep(): Promise<{ f: Fakes; said: number }> {
    const f = await atWork();
    await ok(CN, "POST", "/ended", seal, {});
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-1", state: "asleep" }],
    });
    // What was said of it so far has gone.
    await later(0);
    expect(f.sent.at(-1)).toMatchObject({ session: "c-1", state: "asleep" });
    return { f, said: f.sent.length };
  }

  const wake = (): Promise<unknown> =>
    ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: { kind: "wake", agent: firstJob("c-1").spec.agent, session: "c-1" },
    });

  it("puts a session back to sleep when its renewal is refused at the limit, though its own wake waits", async () => {
    const { f } = await asleep();
    f.minutesRefused = LIMIT;
    f.limited = true;
    await wake();
    await later(0);
    const first = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...first,
      spec: { ...first.spec, kind: "fresh", session: "c-2", ends: "c-1" },
    });
    await later(0);
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-1", state: "asleep" }],
    });
  });

  it("tells the cause the engine named for a container it couldn't start (githost#712)", async () => {
    const { f, said } = await asleep();
    f.booted = {
      kind: "refused",
      error: "its secrets couldn't be read: githost answered 404",
      cause: "secrets-unread",
    };
    await wake();
    await later(0);
    await later(0);
    expect(f.sent.slice(said)).toMatchObject([
      {
        session: "c-1",
        state: "asleep",
        why: "failed: githost couldn't run it: its secrets couldn't be read: githost answered 404",
        cause: "secrets-unread",
      },
    ]);
  });

  it("says why an asleep session's container couldn't start to wake it, once, and it can be woken again", async () => {
    const { f, said } = await asleep();
    f.booted = { kind: "refused", error: "no containers run here" };
    await wake();
    await later(0);
    await later(0);
    expect(f.sent.slice(said)).toMatchObject([
      {
        session: "c-1",
        state: "asleep",
        why: "failed: githost couldn't run it: no containers run here",
      },
    ]);
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({ openJobs: 0 });
    // Refused the same again: said again, so its Account hears that this wake is over too.
    await wake();
    await later(0);
    await later(0);
    expect(f.sent.slice(said + 1)).toMatchObject([
      { session: "c-1", state: "asleep", why: f.sent[said]?.why },
    ]);
    // Once a container comes up, the wake runs it.
    f.booted = { kind: "up", error: null };
    await wake();
    await later(0);
    expect(await takeAs()).toMatchObject({ kind: "wake", session: "c-1" });
  });

  it("says why an asleep session wasn't woken when no container asks for its work in ten minutes", async () => {
    const { f, said } = await asleep();
    f.booted = {
      kind: "retry",
      error: "the container couldn't start (no image)",
    };
    await wake();
    await later(0);
    await later(9 * 60_000);
    expect(f.sent).toHaveLength(said);
    await later(2 * 60_000);
    await later(0);
    expect(f.sent.slice(said)).toMatchObject([
      {
        session: "c-1",
        state: "asleep",
        why: "failed: githost couldn't run it: the container couldn't start (no image)",
      },
    ]);
  });

  it("forgets its place and the limit as its container ends, though the Tenant doesn't answer", async () => {
    const f = await atWork();
    f.limitedAt = Date.now() + 3600_000;
    await later(6 * 60_000);
    await report("c-1");
    f.placesAway = true;
    await ok(CN, "POST", "/ended", seal, {
      ran: {
        start: Date.now() - 60_000,
        from: Date.now() - 60_000,
        to: Date.now(),
      },
    });
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({ limitedAt: null });
  });

  it("refuses to open a codespace at the limit as it's asked", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    f.minutesRefused = "this account's cloud machines have reached their limit";
    f.limited = true;
    const { spec, ...rest } = firstJob("c-1");
    const res = await call(CN, "POST", "/jobs", session("machine"), {
      ...rest,
      spec: { kind: "open", agent: spec.agent, session: "c-1", by: "ann" },
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("over-limit");
  });

  it("hands no held wake to a machine started to remove a folder", async () => {
    const { f } = await asleep();
    f.minutesRefused = LIMIT;
    f.limited = true;
    await wake();
    await later(0);
    const boots = f.boots.length;
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: {
        kind: "remove",
        agent: firstJob("c-1").spec.agent,
        session: "c-1",
        path: "program/.git",
      },
    });
    await later(0);
    expect(f.boots).toHaveLength(boots + 1);
    expect(await takeAs()).toMatchObject({ kind: "remove" });
  });

  it("leaves a renewal asked for after the limit lifted, though a page is still to run", async () => {
    await asleep();
    const first = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...first,
      spec: { ...first.spec, kind: "fresh", session: "c-2", ends: "c-1" },
    });
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(CN),
      (_: RunnerQueueDomain, state: DurableObjectState) => {
        QueueSql.enqueue<BootActor.Message>(
          state.storage.sql,
          {
            type: "boot/limited",
            why: BootActor.LIMITED,
            cause: "machine-limit",
            after: 0,
          },
          { priority: Queue.PRIORITY_BACKGROUND, scheduled: Date.now() },
        );
      },
    );
    await later(0);
    await later(1000);
    await later(1000);
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({ openJobs: 1 });
  });

  /** The Tenant's word that a limit for the month holds it back no more. */
  const lifted = (): Promise<unknown> =>
    ok(
      CN,
      "POST",
      "/limit/lifted",
      { kind: "service", iss: "repo", purpose: "places", for: null },
      {},
    );

  const MINUTES =
    "ann has used 2,100 minutes of machine time and CI in December";
  for (const [limit, cause, refusal, why] of [
    // What the account may spend is its owners' to know, and more may read its agents' sessions.
    [
      "what its machines may cost",
      "machine-limit",
      LIMIT + " for the month, $20.00",
      "failed: githost couldn't run it: its account's cloud machines reached their limit for the month",
    ],
    ["its plan's minutes", "machine-minutes", MINUTES, MINUTES],
  ] as const) {
    it(`holds a new start at ${limit}, asleep and saying why, until the limit lifts`, async () => {
      const f = await fresh(CN);
      f.minutesRefused = refusal;
      f.limited = cause === "machine-limit";
      await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
      await later(0);
      expect(f.admits).toEqual([A.person]);
      expect(f.boots).toEqual([]);
      expect(f.sent.at(-1)).toMatchObject({
        session: "c-1",
        state: "asleep",
        cause,
      });
      expect(JSON.stringify(f.sent.at(-1))).toContain(why);
      expect(JSON.stringify(f.sent)).not.toContain("$");
      // It asks no more meanwhile: the Tenant says when.
      for (let i = 0; i < 3; i++) await later(60 * 60_000);
      expect(f.admits).toHaveLength(1);
      expect(await ok(CN, "GET", "/", seal)).toMatchObject({
        sessions: [{ id: "c-1", state: "asleep" }],
        // Kept, and nothing for a machine to stay up for.
        openJobs: 0,
        jobs: [{ kind: "start", state: "queued" }],
      });
      f.minutesRefused = null;
      await lifted();
      await later(0);
      expect(f.boots).toHaveLength(1);
      expect(await takeAs()).toMatchObject({ kind: "start", session: "c-1" });
    });
  }

  it("starts a held start once, though a message wakes it meanwhile", async () => {
    const f = await fresh(CN);
    f.minutesRefused = LIMIT;
    f.limited = true;
    const first = firstJob("c-1");
    const started = await ok(CN, "POST", "/jobs", session("session"), first);
    await later(0);
    const woken = await ok(CN, "POST", "/jobs", session("session"), {
      ...first,
      spec: { kind: "wake", agent: first.spec.agent, session: "c-1" },
    });
    expect(Reflect.get(Object(woken), "jobId")).toBe(
      Reflect.get(Object(started), "jobId"),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      openJobs: 0,
      jobs: [{ kind: "start", state: "queued" }],
    });
  });

  it("ends a held start when it's renewed, and the renewal waits in its place", async () => {
    const f = await fresh(CN);
    f.minutesRefused = LIMIT;
    f.limited = true;
    const first = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), first);
    await later(0);
    await ok(CN, "POST", "/jobs", session("session"), {
      ...first,
      spec: { ...first.spec, kind: "fresh", session: "c-2", ends: "c-1" },
    });
    await later(0);
    f.minutesRefused = null;
    await lifted();
    await later(0);
    expect(f.boots).toHaveLength(1);
    expect(await takeAs()).toMatchObject({ kind: "start", session: "c-2" });
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-2" }],
    });
  });

  it("puts a renewed session to sleep, not to work, when no container comes up to renew it", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await ok(CN, "POST", "/jobs/" + idOf(await takeAs()) + "/ack", seal, {
      ok: true,
      native_id: "n-1",
    });
    // Renewed while it runs; then its container is gone, and its owner's minutes with it.
    const first = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...first,
      spec: { ...first.spec, kind: "fresh", session: "c-2", ends: "c-1" },
    });
    await ok(CN, "POST", "/ended", seal, {});
    f.minutesRefused = "ann has used 2,100 minutes in December";
    await later(0);
    // With no container there's no report, so nothing would ever correct a "running".
    expect(f.sent.slice(-2)).toMatchObject([
      { session: "c-2", state: "ended" },
      { session: "c-1", state: "asleep", why: Inbound.NOT_RENEWED },
    ]);
  });

  it("waits for a place among its owner's agents running at once, renews it, and gives it back", async () => {
    const f = await fresh(CN);
    f.placesFull = true;
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(f.boots).toEqual([]);
    // Waiting for a place is never given up on, however long: an hour, asking each minute.
    for (let i = 0; i < 60; i++) await later(60_000);
    expect(f.boots).toEqual([]);
    expect(JSON.stringify(f.sent)).not.toContain("couldn't run it");
    // A Tenant that doesn't answer is waited out too, so nothing boots past the cap meanwhile.
    f.placesFull = false;
    f.placesAway = true;
    for (let i = 0; i < 5; i++) await later(60_000);
    expect(f.boots).toEqual([]);
    f.placesAway = false;
    await later(60_000);
    expect(f.boots).toHaveLength(1);
    expect(f.placeAsks.at(-1)).toEqual({ holds: false, wants: true });
    // Its reports renew it only as it nears its end; its end gives it back.
    const asks = f.placeAsks.length;
    await ok(CN, "POST", "/report", seal, {
      sessions: [],
      folders: [],
      budgets: true,
    });
    expect(f.placeAsks).toHaveLength(asks);
    await ok(CN, "POST", "/ended", seal, {});
    expect(f.placeAsks.at(-1)).toEqual({ holds: false, wants: false });
  });

  it("takes no place past the cap for a container that runs without one, and renews only one it has", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(f.boots).toHaveLength(1);
    expect(f.placeAsks.at(-1)).toEqual({ holds: false, wants: true });
    const report = { sessions: [], folders: [], budgets: true };
    // Near its end, a place it has is renewed.
    await later(6 * 60_000);
    await ok(CN, "POST", "/report", seal, report);
    expect(f.placeAsks.at(-1)).toEqual({ holds: true, wants: false });
    // Its lease lapses unrenewed while the Tenant doesn't answer: the place is gone, and the
    // container runs on without one. Its reports may then only take a free place, never claim one,
    // since the Tenant keeps whatever is claimed.
    f.placesAway = true;
    await later(16 * 60_000);
    await ok(CN, "POST", "/report", seal, report);
    f.placesAway = false;
    f.placesFull = true;
    const asks = f.placeAsks.length;
    await ok(CN, "POST", "/report", seal, report);
    await ok(CN, "POST", "/report", seal, report);
    expect(f.placeAsks.slice(asks)).toEqual([
      { holds: false, wants: true },
      { holds: false, wants: true },
    ]);
    // Once one is free it has it, and from then on renews it.
    f.placesFull = false;
    await ok(CN, "POST", "/report", seal, report);
    expect(f.placeAsks.at(-1)).toEqual({ holds: false, wants: true });
    await later(6 * 60_000);
    await ok(CN, "POST", "/report", seal, report);
    expect(f.placeAsks.at(-1)).toEqual({ holds: true, wants: false });
  });

  it("is made by auth only, and never registered", async () => {
    await fresh(CN);
    const byRepo: Caller = {
      kind: "service",
      iss: "repo",
      purpose: "dispatch",
      for: null,
    };
    for (const caller of [byRepo, person]) {
      const res = await call(CN, "POST", "/jobs", caller, firstJob("c-1"));
      expect(res.status).toBe(404);
      await res.body?.cancel();
    }
    const registered = await call(CN, "POST", "/", joined(), {
      runnerId: "c0ffee",
      ownerId: A.person,
      ownerType: "User",
      name: "mine",
      kind: "container",
      capacity: 1,
    });
    expect(registered.status).toBe(400);
    await registered.body?.cancel();
  });

  it("asks again while the job waits, and stops once it's taken and answered", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await later(5_000);
    await later(10_000);
    expect(f.boots.length).toBe(3);
    const job = await takeAs();
    // Held: nothing to ask for until its lease lapses.
    await later(60_000);
    expect(f.boots.length).toBe(3);
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n",
    });
    await later(600_000);
    expect(f.boots.length).toBe(3);
    expect(f.sent.map((m) => m.state)).toEqual(["running"]);
  });

  it("boots again when a lease lapses: the container died holding the job", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await takeAs();
    await later(60_000);
    expect(f.boots.length).toBe(1);
    await later(61_000);
    expect(f.boots.length).toBe(2);
  });

  it("boots for a stop too: the container may be asleep with its session kept", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n",
    });
    await later(0);
    const before = f.boots.length;
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "c-1",
      },
    });
    await later(0);
    expect(f.boots.length).toBe(before + 1);
    expect(await takeAs()).toMatchObject({ kind: "stop", session: "c-1" });
  });

  it("tells auth when a session asleep on its owner's Claude limit may wake, and only with no why", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, { ok: true });
    const until = Date.now() + 3_600_000;
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      until,
    });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    // A why is a failure for good, whatever else is said; an until that isn't a time is none.
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      why: "API Error: 400",
      until,
    });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      until: "soon",
    });
    // A limit that names no reset: tried again in an hour, never a failure for good, which nothing would wake.
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    const before = Date.now();
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      why: "The model provider's usage limit was reached: it wakes when the limit resets.",
      cause: "limit",
    });
    await later(0);
    const sent = f.sent.map((m) => [m.state, m.why, m.until]);
    expect(sent.slice(0, 6)).toEqual([
      ["running", null, null],
      ["asleep", null, until],
      ["running", null, null],
      [
        "asleep",
        "failed: its last turn failed: Claude's API refused the turn",
        null,
      ],
      ["running", null, null],
      ["asleep", null, null],
    ]);
    expect(sent.slice(7)).toEqual([["asleep", null, expect.any(Number)]]);
    const hour = Number(sent[7]?.[2]);
    expect(hour).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(hour).toBeLessThan(before + 3_700_000);
  });

  it("stops waiting on the usage limit after a day of tries", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, { ok: true });
    const limited = { state: "asleep", cause: "limit" };
    // An hourly wake that meets the limit again, 24 times in a row: then its maker hears, once.
    f.sent.length = 0;
    for (let i = 0; i < 24; i++) {
      await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
      await ok(CN, "PUT", "/sessions/c-1/state", seal, limited);
    }
    await later(0);
    const asleep = f.sent.filter((m) => m.state === "asleep");
    expect(asleep).toHaveLength(24);
    expect(
      asleep.slice(0, 23).every((m) => m.why === null && m.until !== null),
    ).toBe(true);
    expect(asleep[23]?.why).toMatch(
      /^failed: still on its owner's Claude usage limit after 24 waits in a row/,
    );
    // Asleep for anything else starts the count again.
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "asleep" });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, limited);
    await later(0);
    const last = f.sent.at(-1);
    expect([last?.why, last?.until !== null]).toEqual([null, true]);
  });

  it("passes on why a turn failed as a cause in githost's words, never anything else a runner says", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, { ok: true });
    const turn = "its last turn failed: ";
    const refused = "Claude's API refused the turn";
    const sentence =
      "The model refused its last turn, and would refuse it again.";
    const cases = [
      ["API Error: 400 words-of-the-run", refused],
      ["words-of-the-run", refused],
      [sentence, sentence],
      [sentence + " words-of-the-run", refused],
    ] as const;
    for (const [why] of cases) {
      await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
      await ok(CN, "PUT", "/sessions/c-1/state", seal, {
        state: "asleep",
        why: turn + why,
      });
    }
    await later(0);
    expect(
      f.sent.filter((m) => m.state === "asleep").map((m) => m.why),
    ).toEqual(cases.map(([, cause]) => "failed: " + turn + cause));
    expect(JSON.stringify(f.sent)).not.toContain("words-of-the-run");
  });

  it("takes a stop as done when the engine won't run a container for it", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n",
    });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      why: "API Error: 400",
    });
    f.booted = { kind: "refused", error: "This agent is revoked" };
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "c-1",
      },
    });
    await later(0);
    await later(0);
    expect(f.sent.map((m) => [m.state, m.why])).toEqual([
      ["running", null],
      // Its last turn failed for good: it says so, and nothing wakes it.
      ["asleep", "failed: its last turn failed: Claude's API refused the turn"],
      ["ended", "stopped"],
    ]);
  });

  it("tells a stopped session's end with what was kept of its work, as auth accepts it", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const started = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(started) + "/ack", seal, { ok: true });
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "c-1",
      },
    });
    const stop = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(stop) + "/ack", seal, {
      ok: true,
      kept: [
        { repo: "clean", result: "nothing" },
        {
          repo: "site",
          repository: "ann/site",
          ref: "ended/ann/1",
          sha: "a".repeat(40),
          left_out: 2,
          again: true,
        },
        { repo: "odd", repository: "../etc", result: "failed" },
      ],
    });
    await later(0);
    const end: unknown = JSON.parse(JSON.stringify(f.sent.at(-1)));
    expect(end).toMatchObject({ session: "c-1", state: "ended" });
    expect(Inbound.isSessionMovedMessage(end)).toBe(true);
    expect(end).toMatchObject({
      kept: [
        {
          repo: "clean",
          repository: null,
          ref: null,
          sha: null,
          result: "nothing",
          notes: [],
        },
        {
          repo: "site",
          repository: "ann/site",
          ref: "ended/ann/1",
          result: null,
          notes: [],
          leftOut: 2,
          again: true,
        },
        // A name that isn't a repository's shape is dropped, not passed on as a link.
        { repo: "odd", repository: null, result: "failed" },
      ],
    });
  });

  it("never boots for a start stopped before its container took it", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "c-1",
      },
    });
    await later(0);
    await later(0);
    expect(f.boots).toEqual([]);
    expect(await takeAs()).toBeNull();
    expect(f.sent).toMatchObject([{ session: "c-1", state: "ended" }]);
  });

  it("fails the start, saying why, when the engine never can", async () => {
    const f = await fresh(CN);
    f.booted = { kind: "refused", error: "no containers run here" };
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await later(0);
    expect(f.sent).toMatchObject([
      {
        session: "c-1",
        state: "ended",
        why: "failed: githost couldn't run it: no containers run here",
      },
    ]);
  });

  it("fails the start after ten minutes nobody asks for work, with the last refusal", async () => {
    const f = await fresh(CN);
    f.booted = { kind: "retry", error: "every container is in use" };
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await later(9 * 60_000);
    expect(f.sent).toEqual([]);
    await later(2 * 60_000);
    await later(0);
    expect(f.sent).toMatchObject([
      {
        state: "ended",
        why: "failed: githost couldn't run it: every container is in use",
      },
    ]);
    // The agent is free: it starts again, and the wait begins afresh.
    f.booted = { kind: "up", error: null };
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-2"));
    await later(0);
    expect(await takeAs()).toMatchObject({ session: "c-2" });
  });

  /** The agent started, then retired, its runner answering `ok` or not. */
  async function retired(ok_: boolean): Promise<Fakes> {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const ack = async (answer: object): Promise<void> => {
      const id: unknown = Reflect.get(Object(await takeAs()), "id");
      await ok(CN, "POST", `/jobs/${String(id)}/ack`, seal, answer);
    };
    await ack({ ok: true, native_id: "n" });
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: { ...firstJob("c-1").spec, kind: "retire" },
    });
    await ack(ok_ ? { ok: true } : { ok: false, error: "push refused" });
    return f;
  }

  it("has a retired agent's folder deleted, asking until the engine takes it", async () => {
    const f = await retired(true);
    f.forgot = false;
    // The first turn has the calls of what was queued before it.
    await later(0);
    await later(0);
    expect(f.forgets).toEqual([
      { runnerId: "c0ffee", ownerId: A.person, agentId: 901 },
    ]);
    f.forgot = true;
    await later(11 * 60_000);
    await later(24 * 60 * 60_000);
    expect(f.forgets.length).toBe(2);
  });

  it("asked again of an agent whose folder is gone already, says there was none, not that it wasn't saved (githost/githost#1036)", async () => {
    const f = await retired(true);
    await later(0);
    await later(0);
    const again = async (forgotten: true | undefined): Promise<unknown> => {
      f.booted = {
        kind: "refused",
        error: "this agent is retired, and its saved folder deleted",
        ...(forgotten === undefined ? {} : { forgotten }),
      };
      await ok(CN, "POST", "/jobs", session("session"), {
        ...firstJob("c-1"),
        spec: { ...firstJob("c-1").spec, kind: "retire" },
      });
      await later(0);
      await later(0);
      return f.sent.at(-1);
    };
    expect(await again(true)).toMatchObject({
      state: "ended",
      cause: "retired",
      work: "none",
    });
    // Refused for anything else, its folder is there still.
    expect(await again(undefined)).toMatchObject({ work: "later" });
  });

  it("keeps a folder whose work couldn't be pushed until the agent's account says it may go", async () => {
    const f = await retired(false);
    await later(365 * 24 * 60 * 60_000);
    expect(f.forgets).toEqual([]);
    expect((await call(CN, "DELETE", "/left", session("session"))).status).toBe(
      401,
    );
    const others = acting("left", 902);
    expect((await call(CN, "DELETE", "/left", others)).status).toBe(404);
    await later(0);
    expect(f.forgets).toEqual([]);
    const its = acting("left", 901);
    for (let i = 0; i < 2; i++)
      expect((await call(CN, "DELETE", "/left", its)).status).toBe(202);
    await later(0);
    expect(f.forgets).toHaveLength(1);
  });

  it("reads and deletes a retired agent's download by its name, for the agent's account alone", async () => {
    const f = await retired(false);
    const path = "/left/left-0.zip";
    const its = acting("left", 901);
    for (const other of [acting("left", 902), acting("left", A.person)])
      for (const method of ["GET", "DELETE"])
        expect((await call(CN, method, path, other)).status).toBe(404);
    expect(f.lefts).toEqual([]);
    const read = await call(CN, "GET", path, its);
    expect([read.status, await read.text()]).toEqual([200, "the zip"]);
    expect((await call(CN, "DELETE", path, its)).status).toBe(204);
    expect(f.lefts).toEqual([
      ["read", "c0ffee", "left-0.zip"],
      ["drop", "c0ffee", "left-0.zip"],
    ]);
    // Nothing else of its folder can be named.
    for (const name of ["manifest", "left-0.zip%2F..%2Fmanifest", "LEFT.zip"])
      expect((await call(CN, "GET", "/left/" + name, its)).status).toBe(404);
    for (const other of [session("session"), seal, person])
      expect((await call(CN, "GET", path, other)).status).toBe(401);
    expect(f.lefts).toHaveLength(2);
  });

  /** The engine's word that a container ended; `start`, the start of the container that ran. */
  const endReport = async (cut?: string, start?: number): Promise<void> => {
    await ok(CN, "POST", "/ended", seal, {
      cut,
      ...(start === undefined
        ? {}
        : { ran: { start, from: start, to: start + 120_000 } }),
    });
  };

  it("wakes nothing for a report that says it was cut off, which code in the container can send", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const boots = f.boots.length;
    await ok(CN, "POST", "/report", seal, {
      sessions: [],
      folders: [],
      cut: "x",
    });
    await later(0);
    expect(await takeAs()).toBeNull();
    expect(f.boots.length).toBe(boots);
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-1", state: "asleep" }],
    });
  });

  /** Its next job taken and answered ok; the job. */
  async function answered(): Promise<unknown> {
    const job = await takeAs();
    const id: unknown = Reflect.get(Object(job), "id");
    await ok(CN, "POST", `/jobs/${String(id)}/ack`, seal, {
      ok: true,
      native_id: "n",
    });
    return job;
  }

  it("tells its machine's state on each transition, and nothing while it's the same", async () => {
    const f = await fresh(CN);
    const said = (): (string | number | null)[][] =>
      f.machines.map((m) => [
        m.state,
        "idleMinutes" in m ? m.idleMinutes : null,
      ]);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(said()).toEqual([["Starting", null]]);
    await answered();
    const report = (machine?: unknown) =>
      ok(CN, "POST", "/report", seal, {
        sessions: [{ session: "c-1", agent: "mona/a", state: "running" }],
        folders: [],
        ...(machine === undefined ? {} : { machine }),
      });
    // A githostd that doesn't say is up: it reports.
    await report();
    await report();
    expect(said()).toEqual([
      ["Starting", null],
      ["Available", null],
    ]);
    const up = { state: "Available", since: 1, idle_timeout_minutes: 10 };
    await report(up);
    // Its own clock moving isn't a transition.
    await report({ ...up, since: 2 });
    await report({ ...up, state: "ShuttingDown" });
    await ok(CN, "POST", "/ended", seal, {});
    await ok(CN, "POST", "/ended", seal, {});
    expect(said().slice(2)).toEqual([
      ["Available", 10],
      ["ShuttingDown", 10],
      ["Shutdown", 10],
    ]);
    expect(f.machines.at(-1)).toMatchObject({
      kind: "runner/machine",
      agentId: 901,
      runner: "c0ffee",
    });
    const wrong = await call(CN, "POST", "/report", seal, {
      sessions: [],
      folders: [],
      machine: { state: "Shutdown" },
    });
    expect(wrong.status).toBe(400);
  });

  it("says it's queued, once, while it waits for a place, and starting when it has one", async () => {
    const f = await fresh(CN);
    const said = (): string[] => f.machines.map((m) => m.state);
    f.placesFull = true;
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    for (let i = 0; i < 5; i++) await later(60_000);
    expect(said()).toEqual(["Queued"]);
    // A report of the container before this one, arriving late, doesn't count.
    const report = () =>
      ok(CN, "POST", "/report", seal, {
        sessions: [],
        folders: [],
        machine: { state: "Available", since: 1, idle_timeout_minutes: 10 },
      });
    await report();
    expect(said()).toEqual(["Queued"]);
    f.placesFull = false;
    await later(60_000);
    expect(said()).toEqual(["Queued", "Starting"]);
    await answered();
    await report();
    expect(said()).toEqual(["Queued", "Starting", "Available"]);
  });

  it("doesn't say it's queued while it's up, though its place has lapsed and none is free", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await answered();
    await ok(CN, "POST", "/report", seal, { sessions: [], folders: [] });
    f.placesFull = true;
    await later(16 * 60_000);
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: { kind: "wake", agent: firstJob("c-1").spec.agent, session: "c-1" },
    });
    await later(0);
    expect(f.machines.map((m) => m.state)).toEqual(["Starting", "Available"]);
  });

  it("isn't queued any more once it's revoked as it waits for a place", async () => {
    const f = await fresh(CN);
    f.placesFull = true;
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await ok(CN, "POST", "/revoke", person);
    await later(60_000);
    expect(f.machines.map((m) => m.state)).toEqual(["Queued", "Shutdown"]);
  });

  it("takes no report once its container is gone, until it's asked up again", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const report = (state: string) =>
      ok(CN, "POST", "/report", seal, {
        sessions: [],
        folders: [],
        machine: { state, since: 1, idle_timeout_minutes: 10 },
      });
    await report("Available");
    // The engine's word that it's gone, then githostd's own last report arriving late, and a retry.
    await ok(CN, "POST", "/ended", seal, {});
    await report("ShuttingDown");
    await report("Available");
    expect(f.machines.map((m) => m.state).slice(-2)).toEqual([
      "Available",
      "Shutdown",
    ]);
    // A new githostd asking for work, its boot's answer lost: up again, and its reports count.
    await ok(CN, "POST", "/jobs/take", seal);
    await report("Available");
    expect(f.machines.map((m) => m.state).slice(-3)).toEqual([
      "Shutdown",
      "Starting",
      "Available",
    ]);
  });

  it("says its machine shut down when it went idle or was stopped, though nobody asked its session to end", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await ok(CN, "POST", "/report", seal, { sessions: [], folders: [] });
    await ok(CN, "POST", "/ended", seal, { cut: "its container stopped" });
    expect(f.machines.map((m) => m.state).slice(-2)).toEqual([
      "Available",
      "Shutdown",
    ]);
  });

  it("says its machine failed when it ended with an error", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await ok(CN, "POST", "/report", seal, { sessions: [], folders: [] });
    await ok(CN, "POST", "/ended", seal, {
      cut: "it ran out of memory",
      failed: true,
    });
    expect(f.machines.map((m) => m.state).slice(-2)).toEqual([
      "Available",
      "Failed",
    ]);
  });

  it("tells a transition again when its send failed, dated when it happened", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const before = f.machines.length;
    f.failSends = true;
    const at = Date.now();
    await ok(CN, "POST", "/report", seal, { sessions: [], folders: [] });
    f.failSends = false;
    expect(f.machines.length).toBe(before);
    await later(60_000);
    const [told, ...more] = f.machines.slice(before);
    expect(more).toEqual([]);
    expect(told?.state).toBe("Available");
    expect(told?.at).toBeGreaterThanOrEqual(at);
    expect(told?.at).toBeLessThan(at + 30_000);
  });

  it("tells its agent once as its disk drops past each mark, and again only once there's room", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const disk = 8e9; // standard-1's, the default
    const free = async (fraction: number): Promise<void> => {
      await ok(CN, "POST", "/report", seal, {
        sessions: [],
        folders: [],
        disk_free: Math.round(disk * fraction),
      });
    };
    const told = (): number[] =>
      f.disks.filter((d) => d.says !== "room").map((d) => d.free / d.total);
    await free(0.5);
    expect(f.disks).toEqual([]);
    // The send fails: told on the next report, a minute on.
    f.failSends = true;
    await free(0.14);
    f.failSends = false;
    expect(f.disks).toEqual([]);
    await free(0.14);
    expect(f.disks).toMatchObject([
      { kind: "runner/disk", agentId: 901, runner: "c0ffee", total: disk },
    ]);
    await free(0.13);
    await free(0.16); // not clearly clear of 15%: still told
    await free(0.14);
    expect(told()).toEqual([0.14]);
    await free(0.04);
    await free(0.06);
    await free(0.04);
    expect(told()).toEqual([0.14, 0.04]);
    await free(0.1); // clear of 5% (past 8%), and under 15% still
    await free(0.04);
    expect(told()).toEqual([0.14, 0.04, 0.04]);
    await free(0.3);
    await free(0.12);
    expect(told()).toEqual([0.14, 0.04, 0.04, 0.12]);
  });

  it("says its disk is still low once its agent has had 10 minutes, and when there's room again", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const free = async (fraction: number): Promise<void> => {
      await ok(CN, "POST", "/report", seal, {
        sessions: [],
        folders: [],
        disk_free: Math.round(8e9 * fraction),
      });
    };
    const passes = (ms: number): Promise<void> =>
      runInDurableObject(
        env.RunnerQueueDomain.getByName(CN),
        (_instance: RunnerQueueDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE runner SET disk_low_since = disk_low_since - ?",
            ms,
          );
        },
      );
    const said = (): string[] =>
      f.disks.splice(0).map((d) => d.says + " " + String(d.free / d.total));
    // Freed within the 10 minutes, it never says it's still low.
    await free(0.06);
    await passes(2 * 60_000);
    await free(0.32);
    await passes(10 * 60_000);
    await free(0.32);
    expect(said()).toEqual(["low 0.06", "room 0.32"]);
    // Not freed: once, with what's free then, counted from the first mark.
    await free(0.14);
    await passes(9 * 60_000);
    await free(0.04);
    expect(said()).toEqual(["low 0.14", "low 0.04"]);
    await passes(60_000);
    f.failSends = true;
    await free(0.03);
    f.failSends = false;
    expect(said()).toEqual([]);
    await free(0.03);
    await passes(20 * 60_000);
    await free(0.03);
    expect(said()).toEqual(["still-low 0.03"]);
    // Next to nothing left waits for nobody.
    await free(0.005);
    await passes(10 * 60_000);
    await free(0.005);
    await free(0.5);
    await free(0.5);
    expect(said()).toEqual(["full 0.005", "room 0.5"]);
  });

  it("measures its disk against the total githostd reads, and the size's nominal disk without one", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const report = (body: Record<string, unknown>) =>
      ok(CN, "POST", "/report", seal, { sessions: [], folders: [], ...body });
    // 2 GB free is 25% of standard-1's nominal 8 GB, but 10% of the 20 GB disk it really has.
    await report({ disk_free: 2e9, disk_total: 20e9 });
    expect(f.disks).toMatchObject([{ free: 2e9, total: 20e9 }]);
    // What takes the most of it goes along, where githostd has counted that.
    const largest = [{ path: "~/harbor/target", bytes: 5e9 }];
    await report({ disk_free: 1e8, disk_total: 20e9, disk_largest: largest });
    expect(f.disks.splice(1)).toMatchObject([{ says: "full", largest }]);
    await report({ disk_free: 19e9, disk_total: 20e9, disk_largest: largest });
    expect(f.disks[1]).not.toHaveProperty("largest");
    // A total of 0 (unread) or under what's free isn't the disk's: the nominal one stands in.
    const g = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await report({ disk_free: 1e9, disk_total: 0 });
    await report({ disk_free: 1e9, disk_total: 5e8 });
    expect(g.disks).toMatchObject([{ free: 1e9, total: 8e9 }]);
  });

  it("stops a session asleep at once, with no container booted for it", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "asleep" });
    await later(0);
    const boots = f.boots.length;
    const job = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { kind: "stop", agent: job.spec.agent, session: "c-1" },
    });
    await later(0);
    expect(f.boots.length).toBe(boots);
    expect(await takeAs()).toBeNull();
    expect(f.sent.at(-1)).toMatchObject({
      session: "c-1",
      state: "ended",
      why: "stopped",
    });
  });

  it("a session asleep in a container that's up ends once githostd has ended it, and its agent starts after that", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "asleep" });
    await ok(CN, "POST", "/report", seal, { sessions: [], folders: [] });
    await later(0);
    const job = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { kind: "stop", agent: job.spec.agent, session: "c-1" },
    });
    await later(0);
    const ends = (): unknown[] =>
      f.sent.filter((m) => m.session === "c-1" && m.state === "ended");
    expect(ends()).toEqual([]);
    // githostd holds the session still, and would refuse this start for good.
    const soon = await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      firstJob("c-2"),
    );
    expect(soon.status).toBe(409);
    const stop = await takeAs();
    expect(stop).toMatchObject({ kind: "stop", session: "c-1" });
    await ok(CN, "POST", "/jobs/" + idOf(stop) + "/ack", seal, { ok: true });
    await later(0);
    expect(ends()).toMatchObject([{ why: "stopped", cause: "stopped" }]);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-2"));
    await later(0);
    expect(await takeAs()).toMatchObject({ kind: "start", session: "c-2" });
  });

  it("stopped asleep and then retired, boots to save its work, and says what became of it (githost#780)", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "asleep" });
    await later(0);
    const job = firstJob("c-1");
    const end = (kind: "stop" | "retire"): Promise<unknown> =>
      ok(CN, "POST", "/jobs", session("session"), {
        ...job,
        spec: { kind, agent: job.spec.agent, session: "c-1" },
      });
    await end("stop");
    await later(0);
    const sent = f.sent.length;
    await end("retire");
    await later(0);
    const retire = await takeAs();
    expect(retire).toMatchObject({ kind: "retire", session: "c-1" });
    await ok(
      CN,
      "POST",
      `/jobs/${String(Reflect.get(Object(retire), "id"))}/ack`,
      seal,
      {
        ok: true,
        work: "saved",
        kept: [{ repo: "work", ref: "ended/a/t", sha: "0".repeat(40) }],
      },
    );
    await later(0);
    expect(f.sent.slice(sent)).toMatchObject([
      {
        session: "c-1",
        state: "ended",
        why: "retired",
        cause: "retired",
        work: "saved",
        kept: [{ ref: "ended/a/t" }],
      },
    ]);
  });

  it("has a stop its ended container took done, with no container booted to do it again", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const start = Date.now();
    await answered();
    const job = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { kind: "stop", agent: job.spec.agent, session: "c-1" },
    });
    await later(0);
    expect(await takeAs()).toMatchObject({ kind: "stop", session: "c-1" });
    const boots = f.boots.length;
    await endReport("its container stopped", start);
    await later(0);
    expect(f.boots.length).toBe(boots);
    expect(await takeAs()).toBeNull();
    expect(f.sent.at(-1)).toMatchObject({
      session: "c-1",
      state: "ended",
      why: "stopped",
    });
  });

  it("removes a folder from the agent's home, and tells its answer to whoever asked", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const job = firstJob("c-1");
    const remove = (path: string): Promise<Response> =>
      call(CN, "POST", "/jobs", session("session"), {
        ...job,
        spec: {
          kind: "remove",
          agent: job.spec.agent,
          session: "c-1",
          path,
          by: "ann",
          by_id: 101,
        },
      });
    for (const path of ["", "/etc", ".", "./", "../x", "a/../../b", "a\0b"])
      expect((await remove(path)).status, path).toBe(400);
    expect((await remove("program/./.git/")).status).toBe(201);
    await later(0);
    const taken = await takeAs();
    expect(taken).toMatchObject({
      kind: "remove",
      session: "c-1",
      path: "program/.git",
    });
    await ok(CN, "POST", "/jobs/" + idOf(taken) + "/ack", seal, {
      ok: true,
      reclaimed: { bytes: 5_000_000_000, path: "/home/<user>/program/.git" },
      saved: false,
      why: "disk full",
    });
    await later(0);
    expect(f.removed).toEqual([
      expect.objectContaining({
        kind: "runner/removed",
        agentId: 901,
        job: idOf(taken),
        by: 101,
        path: "program/.git",
        ok: true,
        bytes: 5_000_000_000,
        saved: false,
        why: "disk full",
      }),
    ]);
    // The session is as it was: a remove moves none.
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-1", state: "running" }],
    });
  });

  it("sets a key given to its agent in the machine that's running, and tells its Account how that went", async () => {
    const f = await fresh(CN);
    const job = firstJob("c-1");
    const give = (name: string, asked = true, id = "a5.7"): Promise<Response> =>
      call(CN, "POST", "/jobs", session("session"), {
        ...job,
        spec: {
          kind: "key",
          agent: job.spec.agent,
          session: "c-1",
          key: { id, name, asked },
        },
      });
    await ok(CN, "POST", "/jobs", session("session"), job);
    await later(0);
    const start = Date.now();
    await answered();
    expect((await give("lower")).status).toBe(400);
    expect((await give("OTHER", true, "a5:NAME")).status).toBe(400);
    // Two given together are two jobs.
    for (const name of ["ONE", "TWO", "THREE"])
      expect((await give(name, name !== "THREE")).status).toBe(201);
    await later(0);
    const answer = async (result: object): Promise<unknown> => {
      const taken = await takeAs();
      await ok(CN, "POST", "/jobs/" + idOf(taken) + "/ack", seal, result);
      await later(0);
      return taken;
    };
    expect(await answer({ ok: true, key: "set" })).toMatchObject({
      kind: "key",
      session: "c-1",
      key: { id: "a5.7", name: "ONE" },
    });
    await answer({ ok: false, key: "name-taken" });
    // There as its session started, or from its next start: it didn't ask, so it hears of neither.
    await answer({ ok: true, key: "already" });
    expect((await give("FOUR", false)).status).toBe(201);
    await answer({ ok: false, key: "next-start" });
    expect(f.keys.map((k) => [k.agentId, k.name, k.notSet])).toEqual([
      [901, "ONE", null],
      [901, "TWO", "name-taken"],
    ]);
    // Whoever gave them sees each.
    expect(f.there).toEqual([
      "a5.7 901 set",
      "a5.7 901 name-taken",
      "a5.7 901 set",
      "a5.7 901 next-start",
    ]);
    // One a githostd from before these jobs refuses, and those the machine stopped before.
    expect((await give("OLD")).status).toBe(201);
    await answer({ ok: false, error: "doesn't know job kind" });
    expect((await give("TAKEN")).status).toBe(201);
    expect((await give("WAITING")).status).toBe(201);
    await takeAs();
    const boots = f.boots.length;
    await endReport(undefined, start);
    await later(0);
    expect(f.keys.slice(2).map((k) => [k.name, k.notSet])).toEqual([
      ["OLD", "next-start"],
      ["TAKEN", "next-start"],
      ["WAITING", "next-start"],
    ]);
    // None starts a machine, nor is there to set one in now.
    expect(f.boots.length).toBe(boots);
    const down = await give("LATE");
    expect([down.status, await down.json()]).toMatchObject([
      409,
      { type: "not-up" },
    ]);
    expect(await takeAs()).toBeNull();
  });

  /** The wake c-1's Account sends once it's heard the session was cut off, taken and answered. */
  const wokenByAccount = async (how: string): Promise<unknown> => {
    const job = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { kind: "wake", agent: job.spec.agent, session: "c-1", cut: how },
    });
    await later(0);
    return await answered();
  };

  it("leaves a session cut off in the middle for its Account to wake, saying how, and gives up after three in a row", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const how = "its container stopped (exit code 137)";
    for (let i = 0; i < 2; i++) {
      await endReport(how);
      await later(0);
      // Nothing woken here: only the Account knows what holds the agent.
      expect(await takeAs()).toBeNull();
      expect(f.sent.at(-1)).toMatchObject({
        session: "c-1",
        state: "asleep",
        why: null,
        cut: how,
      });
      expect(await wokenByAccount(how)).toMatchObject({
        kind: "wake",
        session: "c-1",
        cut: how,
      });
    }
    await endReport(how);
    await later(0);
    expect(await takeAs()).toBeNull();
    expect(f.sent.at(-1)).toMatchObject({
      session: "c-1",
      state: "asleep",
      why: `failed: stopped 3 times in a row while it worked, the last time because ${how}`,
    });
    expect(f.sent.at(-1)?.cut).toBeUndefined();
  });

  /** c-1 asleep, and a wake for it taken by its container, started at the time this returns. */
  const wakeTaken = async (): Promise<{
    readonly f: ReturnType<typeof fakes>;
    readonly wake: unknown;
    readonly start: number;
  }> => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "asleep" });
    const job = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { kind: "wake", agent: job.spec.agent, session: "c-1" },
    });
    await later(0);
    const start = Date.now();
    const wake = await takeAs();
    expect(wake).toMatchObject({ kind: "wake", session: "c-1" });
    return { f, wake, start };
  };

  it("offers a job its ended container had taken again at once, with a container booted for it", async () => {
    const { f, wake, start } = await wakeTaken();
    // Everything in the container killed as it woke the session: nothing answers the wake, and the
    // engine hears the end only when githostd hasn't asked for work for SILENT_BUSY_MS (10 minutes)
    // and a check (1): past the wake's lease, and short of its boot ask's give-up.
    await later(11 * 60_000);
    const boots = f.boots.length;
    await endReport(
      "githostd stopped reporting, and its container was ended",
      start,
    );
    await later(0);
    expect(f.boots.length).toBe(boots + 1);
    // The next container gets its own while to boot: it asks for work 9 minutes on.
    await later(9 * 60_000);
    // Its first take is that wake, not its failure.
    expect(await takeAs()).toMatchObject({
      id: idOf(wake),
      kind: "wake",
      session: "c-1",
    });
    expect(
      f.sent.filter((m) => m.why?.includes("never answered") === true),
    ).toEqual([]);
    expect(f.sent.filter((m) => m.why?.startsWith("failed") === true)).toEqual(
      [],
    );
  });

  it("frees what an ended container took once, however often its end is told", async () => {
    const { f, wake, start } = await wakeTaken();
    await later(3 * 60_000);
    await endReport(
      "githostd stopped reporting, and its container was ended",
      start,
    );
    await later(0);
    // The next container takes the wake; the engine, not having heard an answer, tells the end again.
    expect(idOf(await takeAs())).toBe(idOf(wake));
    const boots = f.boots.length;
    await endReport(
      "githostd stopped reporting, and its container was ended",
      start,
    );
    await later(0);
    expect(f.boots.length).toBe(boots);
    // The wake stays with the container that took it: nobody takes it twice.
    expect(await takeAs()).toBeNull();
    // That container's own end frees it.
    await endReport("its container stopped", start + 60_000);
    await later(0);
    expect(idOf(await takeAs())).toBe(idOf(wake));
  });

  it("counts afresh once the session has gone to sleep by itself", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    for (let i = 0; i < 4; i++) {
      await endReport("it stopped");
      await later(0);
      expect(f.sent.at(-1)).toMatchObject({
        state: "asleep",
        cut: "it stopped",
      });
      expect(await wokenByAccount("it stopped")).toMatchObject({
        cut: "it stopped",
      });
      await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "asleep" });
      await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    }
  });

  it("wakes nothing that was asleep, or that githost stopped", async () => {
    await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await endReport();
    expect(await takeAs()).toBeNull();
    const view = await ok(CN, "GET", "/", seal);
    expect(view).toMatchObject({ sessions: [{ id: "c-1", state: "asleep" }] });
    await endReport("it stopped");
    expect(await takeAs()).toBeNull();
  });

  it("opens its agent's machine to auth alone, and says when the runner is someone's own computer", async () => {
    const visitor = (id: number): Sealed => ({
      kind: "claims",
      claims: { kind: "service", purpose: "machine", for: id },
    });
    const f = await fresh(CN);
    f.limitedAt = 1_800_000_000_000;
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    expect(await ok(CN, "GET", "/machine/ls?path=", visitor(901))).toEqual({
      runner: { runnerId: "c0ffee", user: 901 },
      op: "ls",
    });
    // Once it has its place, its answers say when the month's limit stops it.
    await later(0);
    const limited = await call(CN, "GET", "/machine/ls?path=", visitor(901));
    expect(limited.headers.get("x-limited-at")).toBe("1800000000000");
    await limited.body?.cancel();
    await fresh(RN1);
    await register(RN1, 1);
    const answers: [number, unknown][] = [];
    for (const [queue, caller] of [
      [CN, visitor(902)],
      [RN1, visitor(901)],
      [RN1, person],
    ] as const) {
      const res = await call(queue, "GET", "/machine/ls?path=", caller);
      answers.push([res.status, Reflect.get(Object(await res.json()), "type")]);
    }
    expect(answers).toEqual([
      [404, "not-found"],
      // A person's own computer opens for that person alone (computer-door.ts), and auth named nobody here.
      [403, "machine-person-only"],
      [401, "unauthenticated"],
    ]);
  });

  it("carries a file's digest to the container, and the container's answer back as it came", async () => {
    const digest = "sha-256=:EUvRUfj7DFhkLSFw2krn18V5dyYKwsyJBTBsq2sqyrw=:";
    const sent: (string | null)[] = [];
    const ContainerDomain = {
      getByName: () => ({
        fetch: async (_url: string, init: RequestInit) => {
          sent.push(new Headers(init.headers).get("content-digest"));
          return Response.json(
            { type: "damaged" },
            { status: 422, headers: { "content-digest": digest } },
          );
        },
      }),
    };
    // Only the container's binding is a stand-in: the port and its seal are the Worker's own.
    const ports = portsFromEnv(Object.assign({}, env, { ContainerDomain }));
    const res = await ports.machine(
      { runnerId: "c0ffee", user: 901 },
      "file",
      new Request("https://queue.local/machine/file?path=x", {
        method: "PUT",
        body: "2x4",
        headers: { "content-digest": digest },
      }),
    );
    expect(sent).toEqual([digest]);
    expect(res.status).toBe(422);
    expect(res.headers.get("content-digest")).toBe(digest);
    expect(await res.json()).toEqual({ type: "damaged" });
  });

  it("never boots for a registered computer", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(RN1, "POST", "/jobs", session("session"), start("a-1", 901, "a"));
    await drain();
    expect(f.boots).toEqual([]);
  });
});

describe("the queue's other messages, within their declared rows", () => {
  const CN = "rc0ffee";
  const seal: Caller = { kind: "runner", runner: "c0ffee", owner: "person" };
  const firstJob = (sessionId: string): RunnerQueue.EnqueueBody => ({
    ...start(sessionId, 901, "ann"),
    container: { runnerId: "c0ffee", ownerType: "User", name: "ann" },
  });
  const jobOf = (answer: unknown): string =>
    String(Reflect.get(Object(Reflect.get(Object(answer), "job")), "id"));
  /** Run `act` on the object's context, as its alarm would, and count the rows. */
  const measured = (
    name: string,
    act: (context: Ctx.Context) => Promise<void>,
  ): Promise<{ read: number; written: number }> => {
    const stub = env.RunnerQueueDomain.getByName(name);
    return rowsOf(stub, () =>
      runInDurableObject(stub, async (instance: RunnerQueueDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no queue");
        await act(context);
      }),
    );
  };
  it("boot/forget costs no more than its declared rows, when the engine doesn't take it and it asks again", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    f.forgot = false;
    const used = await measured(CN, (context) =>
      ForgetActor.receive({ context }, { type: "boot/forget" }),
    );
    expect(f.forgets).toHaveLength(1);
    within("boot/forget", used, ForgetActor.policies["boot/forget"].rows);
  });

  it("jobs/answer costs no more than its declared rows, when the send fails and it's tried again", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    f.failSends = true;
    const used = await measured(CN, (context) =>
      AnswerActor.receive(
        { context },
        {
          type: "jobs/answer",
          attempt: 3,
          answer: {
            kind: "runner/removed",
            agentId: 901,
            runner: "c0ffee",
            job: "j",
            by: 101,
            path: "program/.git",
            ok: true,
            bytes: 5_000_000_000,
            saved: true,
            why: null,
            at: Date.now(),
          },
        },
      ),
    );
    expect(f.removed).toEqual([]);
    within("jobs/answer", used, AnswerActor.policies["jobs/answer"].rows);
  });

  it("jobs/unanswered costs no more than its declared rows, failing a container's retire, with jobs and sessions past their keeping to prune", async () => {
    await fresh(CN);
    const stub = env.RunnerQueueDomain.getByName(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const taken = await ok(CN, "POST", "/jobs/take", seal);
    await ok(CN, "POST", "/jobs/" + jobOf(taken) + "/ack", seal, {
      ok: true,
      native_id: "n",
    });
    const retire = await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: { ...firstJob("c-1").spec, kind: "retire" },
    });
    const job = String(Reflect.get(Object(retire), "jobId"));
    await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        pastKeeping(state.storage.sql);
        state.storage.sql.exec(
          "UPDATE jobs SET created_at = created_at - ? WHERE job_id = ?",
          JobsOps.STOP_BOUND_MS,
          job,
        );
      },
    );
    const used = await measured(CN, (context) =>
      UnansweredActor.receive({ context }, { type: "jobs/unanswered", job }),
    );
    const left = await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ state: string; sessions: number; forgets: number }>(
            "SELECT (SELECT state FROM sessions WHERE session_id = 'c-1') AS state, " +
              "(SELECT count(*) FROM sessions WHERE session_id LIKE 'old-%') AS sessions, " +
              "(SELECT count(*) FROM actor_queue WHERE type = 'boot/forget') AS forgets",
          )
          .one(),
    );
    // Its session ended, both prunes ran, and its folder stays until the agent's account says it may go (githost#780).
    expect(left).toEqual({ state: "ended", sessions: 40, forgets: 0 });
    within(
      "jobs/unanswered",
      used,
      UnansweredActor.policies["jobs/unanswered"].rows,
    );
  });

  it("link/lost costs no more than its declared rows, its computer gone with the most live sessions running", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const stub = env.RunnerQueueDomain.getByName(RN1);
    const leftAt = Date.now() - LinkActor.GRACE_MS - 1_000;
    await runInDurableObject(
      stub,
      (instance: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        for (let i = 0; i < SessionsSql.MAX_LIVE_SESSIONS; i++)
          SessionsSql.insertSession(sql, {
            id: "s-" + String(i),
            agentId: 5000 + i,
            agentLogin: "a" + String(i),
            state: "running",
            since: i,
            why: null,
          });
        sql.exec("UPDATE runner SET left_at = ?, left_how = 'failed'", leftAt);
        instance.context = undefined;
      },
    );
    const used = await measured(RN1, (context) =>
      LinkActor.receive({ context }, { type: "link/lost", leftAt }),
    );
    const left = await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ asleep: number; told: number }>(
            "SELECT (SELECT count(*) FROM sessions WHERE state = 'asleep') AS asleep, " +
              "(SELECT count(*) FROM outbox) AS told",
          )
          .one(),
    );
    expect(left).toEqual({
      asleep: SessionsSql.MAX_LIVE_SESSIONS,
      told: SessionsSql.MAX_LIVE_SESSIONS,
    });
    within("link/lost", used, LinkActor.policies["link/lost"].rows);
  });

  /**
   * A container whose agent has `open` jobs open: its first start taken and two more leases held, the
   * rest starts queued, none of them ending a session. Asked for twice, as its alarm would: its wait's
   * first ask (its minutes, a place) and the next.
   */
  const askedWith = async (
    open: number,
  ): Promise<{ read: number; written: number }[]> => {
    const f = await fresh(CN);
    const stub = env.RunnerQueueDomain.getByName(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await ok(CN, "POST", "/jobs/take", seal);
    const held = Date.now() + JobsSql.LEASE_MS;
    await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        copies(state.storage.sql, "jobs", open - 1, (i) => ({
          seq: 2000 + i,
          job_id: "q-" + String(i),
          state: i < 2 ? "leased" : "queued",
          lease_until: i < 2 ? held : null,
        }));
      },
    );
    const ask = (context: Ctx.Context): Promise<void> =>
      BootActor.receive({ context }, { type: "boot/ask" });
    const used = [await measured(CN, ask), await measured(CN, ask)];
    expect(f.admits).toHaveLength(1);
    expect(f.boots).toHaveLength(2);
    return used;
  };

  it("boot/ask costs no more than its declared rows, however many jobs are open, asking and giving up", async () => {
    const few = await askedWith(20);
    const many = await askedWith(900);
    console.log("boot/ask with 20 open", few, "with 900 open", many);
    // What it reads of the jobs is a row or two each, however many are open.
    expect(many).toEqual(few);
    const rows = BootActor.policies["boot/ask"].rows;
    for (const used of many) within("boot/ask", used, rows);
    // Given up on with 900 starts waiting: 20 fail, each pruning as an answer does.
    await fresh(CN);
    const stub = env.RunnerQueueDomain.getByName(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        pastKeeping(sql);
        copies(sql, "jobs", 899, (i) => ({
          seq: 2000 + i,
          job_id: "q-" + String(i),
        }));
        sql.exec(
          "UPDATE boot SET since = ?, asks = 3",
          Date.now() - BootActor.GIVE_UP_MS - 1_000,
        );
      },
    );
    const used = await measured(CN, (context) =>
      BootActor.receive({ context }, { type: "boot/ask" }),
    );
    within("boot/ask", used, rows);
    const left = await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ open: number; failed: number; sessions: number }>(
            "SELECT (SELECT count(*) FROM jobs WHERE state != 'done') AS open, " +
              "(SELECT count(*) FROM jobs WHERE state = 'done' AND done_at > 1) AS failed, " +
              "(SELECT count(*) FROM sessions WHERE session_id LIKE 'old-%') AS sessions",
          )
          .one(),
    );
    // A pass fails 20 of them; the rest get an ask of their own. Both prunes ran each time while there
    // was any to take: the first start and every job and session past keeping are gone.
    expect(left).toEqual({ open: 880, failed: 19, sessions: 0 });
  });

  it("boot/limited costs no more than its declared rows with 900 held, and leaves a stop its turn", async () => {
    await fresh(CN);
    const stub = env.RunnerQueueDomain.getByName(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        copies(sql, "jobs", 899, (i) => ({
          seq: 2000 + i,
          job_id: "q-" + String(i),
          session: "s-" + String(i),
          kind: i === 0 ? "stop" : "start",
        }));
        copies(sql, "sessions", 899, (i) => ({
          session_id: "s-" + String(i),
          agent_id: 2000 + i,
        }));
      },
    );
    const used = await measured(CN, (context) =>
      BootActor.receive(
        { context },
        {
          type: "boot/limited",
          why: BootActor.LIMITED,
          cause: "machine-limit",
          after: 0,
        },
      ),
    );
    within("boot/limited", used, BootActor.policies["boot/limited"].rows);
    const left = await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ open: number; asleep: number; next: number }>(
            "SELECT (SELECT count(*) FROM jobs WHERE state = 'queued') AS open, " +
              "(SELECT count(*) FROM sessions WHERE state = 'asleep') AS asleep, " +
              "(SELECT count(*) FROM actor_queue WHERE type = 'boot/limited') AS next",
          )
          .one(),
    );
    // All still wait, the stop among them; the 19 starts of this page say why, and the next page is queued.
    expect(left).toEqual({ open: 900, asleep: 19, next: 1 });
  });

  it("says whether any job is open, waits, or ends a session, and when the next lease lapses, as counting them would", async () => {
    await fresh(CN);
    const stub = env.RunnerQueueDomain.getByName(CN);
    const agentOf = firstJob("c-1").spec.agent;
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        const specs: RunnerQueue.JobSpec[] = [
          { kind: "stop", agent: agentOf, session: "c-1" },
          { kind: "wake", agent: agentOf, session: "c-1" },
          { kind: "start", agent: agentOf, session: "c-2" },
          {
            kind: "remove",
            agent: agentOf,
            session: "c-2",
            path: "program/.git",
            by: "ann",
            by_id: 101,
          },
          { kind: "retire", agent: agentOf, session: "c-2" },
        ];
        specs.forEach((spec, i) =>
          JobsSql.insertJob(
            sql,
            { id: "m-" + String(i), agentId: 901, spec },
            Date.now(),
          ),
        );
      },
    );
    /** Each answer against a count, now and either side of each lease's end. */
    const agree = (why: string): Promise<void> =>
      runInDurableObject(
        stub,
        (_i: RunnerQueueDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const ends = sql
            .exec<{ at: number }>(
              "SELECT lease_until AS at FROM jobs WHERE lease_until IS NOT NULL",
            )
            .toArray()
            .flatMap((r) => [r.at - 1, r.at, r.at + 1]);
          for (const now of [Date.now(), ...ends]) {
            const endsWaiting = sql
              .exec<{ n: number }>(
                "SELECT count(*) AS n FROM jobs WHERE state != 'done' AND kind IN ('stop', 'retire', 'remove') " +
                  "AND (state = 'queued' OR (state = 'leased' AND lease_until <= ?))",
                now,
              )
              .one().n;
            const at = why + " at " + String(now);
            expect(JobsSql.anyOpen(sql), at).toBe(JobsSql.countOpen(sql) > 0);
            expect(JobsSql.anyQueued(sql, now), at).toBe(
              JobsSql.countQueued(sql, now) > 0,
            );
            expect(JobsSql.anyQueuedEnd(sql, now), at).toBe(endsWaiting > 0);
            expect(JobsSql.anyQueuedRun(sql, now), at).toBe(
              JobsSql.countQueued(sql, now) > endsWaiting,
            );
          }
          const first = sql
            .exec<{ at: number | null }>(
              "SELECT min(lease_until) AS at FROM jobs WHERE state = 'leased'",
            )
            .one().at;
          expect(JobsSql.selectNextLapse(sql), why).toBe(first ?? undefined);
        },
      );
    const setLease = (id: string, until: number): Promise<void> =>
      runInDurableObject(
        stub,
        (_i: RunnerQueueDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE jobs SET state = 'leased', lease_until = ? WHERE job_id = ?",
            until,
            id,
          );
        },
      );
    const takeAndAnswer = async (why: string): Promise<boolean> => {
      const job: unknown = Reflect.get(
        Object(await ok(CN, "POST", "/jobs/take", seal)),
        "job",
      );
      if (job === null) return false;
      await agree(why + ": taken");
      // Failed there, so no session it starts holds the container's one place from the next.
      await ok(CN, "POST", "/jobs/" + jobOf({ job }) + "/ack", seal, {
        ok: false,
        error: "failed there",
      });
      await agree(why + ": answered");
      return true;
    };
    await agree("all queued");
    // The start taken and held; a stop's lease run out, and the retire's still held.
    const taken = await ok(CN, "POST", "/jobs/take", seal);
    await agree("the start taken");
    await setLease("m-0", Date.now() - 1_000);
    await agree("a stop's lease run out");
    await setLease("m-4", Date.now() + JobsSql.LEASE_MS);
    await agree("the retire held");
    await setLease("m-3", Date.now() + 2 * JobsSql.LEASE_MS);
    await agree("the remove held, none queued that ends a session");
    await setLease("m-0", Date.now() + 3 * JobsSql.LEASE_MS);
    await agree("every ending held");
    await ok(CN, "POST", "/jobs/" + jobOf(taken) + "/ack", seal, {
      ok: true,
      native_id: "n",
    });
    await agree("the start answered");
    // Every lease run out: each is offered again, and taken and answered in turn. The retire goes back in line first:
    // it's never taken before what its agent has waiting, and taken it would keep the one place that waits for.
    await runInDurableObject(
      stub,
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE jobs SET state = 'queued', lease_until = NULL WHERE job_id = 'm-4'",
        );
        state.storage.sql.exec(
          "UPDATE jobs SET lease_until = ? WHERE state = 'leased'",
          Date.now() - 1_000,
        );
      },
    );
    await agree("every lease run out");
    let turn = 0;
    while (await takeAndAnswer("turn " + String(turn))) turn++;
    // Each of the five was taken and answered, and nothing is open.
    expect(turn).toBe(5);
    await agree("all done");
  });
});

describe("what agents' folders hold on a person's computer", () => {
  const holds = (name: string) => ({
    folders: [
      {
        agent: "mona/scout",
        path: "/work/mona/scout",
        bytes: 4096,
        last_used_at: 5,
        looked_at: 7,
        session: false,
        retired: true,
        loose: { files: 1, named: [name], whole: true },
        unpushed: null,
      },
    ],
    more: 0,
  });
  const orgRunner: Caller = { kind: "runner", runner: "rn1", owner: "org" };
  const report = (caller: Caller, said: object): Promise<unknown> =>
    ok(RN1, "POST", "/report", caller, { sessions: [], folders: [], ...said });
  /** The whole answer `caller` gets, as text beside its folders: a name must be nowhere in it. */
  async function seen(caller: Caller | Sealed): Promise<{
    readonly has: boolean;
    readonly folders: unknown;
    readonly text: string;
  }> {
    const view = await ok(RN1, "GET", "/", caller);
    if (typeof view !== "object" || view === null) throw new Error("no view");
    return {
      has: "agentFolders" in view,
      folders: Reflect.get(view, "agentFolders"),
      text: JSON.stringify(view),
    };
  }
  const as = (sub: Partial<Principal>): Sealed => ({
    kind: "claims",
    claims: { ...user(A.person), ...sub },
  });

  it("are shown to the person who added it, as themselves, and to no other owner, token or the computer", async () => {
    const f = await fresh(RN1);
    f.orgOwners.set(A.org, [A.person, A.stranger]);
    await ok(RN1, "POST", "/", joined("org"), {
      runnerId: "rn1",
      ownerId: A.org,
      ownerType: "Organization",
      name: "ci",
      kind: "local",
      capacity: 1,
    });
    expect((await seen(person)).has).toBe(false);
    await report(orgRunner, {
      agent_folders: holds("diary.txt"),
      added_by: A.person,
    });
    expect((await seen(person)).folders).toEqual(holds("diary.txt"));
    const token = { kind: "token", id: "t1", expiresAt: null } as const;
    expect((await seen(as({ credential: token }))).folders).toEqual(
      holds("diary.txt"),
    );
    // Another owner of the organization sees the computer without them, and so does the computer's own seal.
    for (const other of [
      { kind: "seal", as: "stranger" } as const,
      orgRunner,
    ]) {
      const got = await seen(other);
      expect(got.has).toBe(false);
      expect(got.text).not.toContain("diary");
    }
    // A narrowed token of the person's own is refused the computer, or reads it without them.
    const narrowed = await call(
      RN1,
      "GET",
      "/",
      as({
        credential: token,
        token: {
          id: "t1",
          scopes: { contents: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      }),
    );
    expect(await narrowed.text()).not.toContain("diary");
  });

  it("stay as last said until they're said again, are kept only with who they're for, and go with the computer", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    // Without who added it, there's nobody they're for.
    await report(runnerSeal, { agent_folders: holds("a.txt") });
    expect((await seen(person)).has).toBe(false);
    const said = { agent_folders: holds("a.txt"), added_by: A.person };
    await report(runnerSeal, said);
    await report(runnerSeal, { added_by: A.person });
    await report(runnerSeal, { agent_folders: "none", added_by: A.person });
    expect((await seen(person)).folders).toEqual(holds("a.txt"));
    const stub = env.RunnerQueueDomain.getByName(RN1);
    expect((await rowsOf(stub, () => report(runnerSeal, said))).written).toBe(
      0,
    );
    const none = { folders: [], more: 0 };
    await report(runnerSeal, { agent_folders: none, added_by: A.person });
    expect((await seen(person)).folders).toEqual(none);
    await report(runnerSeal, said);
    await ok(RN1, "POST", "/revoke", person);
    expect((await seen(person)).has).toBe(false);
  });
});

describe("a computer's routes, within their declared rows, beside little and at the caps", () => {
  /**
   * A computer with `live` sessions running (one an agent), `folders` folders and `open` jobs open,
   * `leased` of them handed out. At the caps it holds all a runner keeps: MAX_LIVE_SESSIONS (200),
   * REPORT_MAX_FOLDERS (500), MAX_OPEN_JOBS (1,000), MAX_CAPACITY (64) of them leased.
   */
  async function computer(size: {
    live: number;
    folders: number;
    open: number;
    leased: number;
  }): Promise<void> {
    await fresh(RN1);
    await register(RN1, Math.max(2, size.leased));
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        for (let i = 0; i < size.live; i++)
          SessionsSql.insertSession(sql, {
            id: "s-" + String(i),
            agentId: 5000 + i,
            agentLogin: "agent-" + String(i),
            state: "running",
            since: 0,
            why: null,
          });
        SessionsSql.replaceFolders(
          sql,
          Array.from({ length: size.folders }, (_, i) => ({
            agent: "agent-" + String(i),
            bytes: 1000,
          })),
          0,
        );
        for (let i = 0; i < size.open; i++)
          JobsSql.insertJob(
            sql,
            {
              id: "j-" + String(i),
              agentId: 5000 + i,
              spec: {
                kind: i % 2 === 0 ? "wake" : "stop",
                agent,
                session: "s-" + String(i % Math.max(1, size.live)),
              },
            },
            0,
          );
        sql.exec(
          "UPDATE jobs SET state = 'leased', lease_until = ?, tries = 1 WHERE seq IN (SELECT seq FROM jobs ORDER BY seq LIMIT ?)",
          Date.now() + JobsSql.LEASE_MS,
          size.leased,
        );
      },
    );
    // In touch, and each start waiting for room there told so already.
    await ok(RN1, "GET", "/", runnerSeal);
    for (let i = 0; i < 6; i++) await drain();
  }
  const declared = (method: string, path: string) =>
    RUNNER_QUEUE_ROUTES.find((r) => r.method === method && r.path === path)
      ?.rows;
  const stub = () => env.RunnerQueueDomain.getByName(RN1);
  const upgrade = { Upgrade: "websocket" };
  /** What each of the computer's own routes costs, at this size. */
  async function measure(size: string): Promise<void> {
    const rows: Record<string, { read: number; written: number }> = {};
    rows["GET /"] = await rowsOf(stub(), () => ok(RN1, "GET", "/", person));
    rows["GET /channel"] = await rowsOf(stub(), async () => {
      const r = await call(RN1, "GET", "/channel", runnerSeal, null, upgrade);
      expect(r.status).toBe(101);
      r.webSocket?.accept();
      r.webSocket?.close();
    });
    rows["GET /socket"] = await rowsOf(stub(), async () => {
      const r = await call(RN1, "GET", "/socket", runnerSeal, null, upgrade);
      expect(r.status).toBe(101);
      r.webSocket?.accept();
      await new Promise((done) => setTimeout(done, 50));
      r.webSocket?.close();
    });
    rows["POST /jobs/take"] = await rowsOf(stub(), () =>
      ok(RN1, "POST", "/jobs/take", runnerSeal),
    );
    rows["POST /jobs/:jobId/ack"] = await rowsOf(stub(), () =>
      ok(RN1, "POST", "/jobs/j-0/ack", runnerSeal, { ok: true }),
    );
    // With its socket open: each of these offers it what's ready, up to PUSH_BURST jobs.
    const open = await call(RN1, "GET", "/socket", runnerSeal, null, upgrade);
    open.webSocket?.accept();
    await new Promise((done) => setTimeout(done, 50));
    rows["POST /jobs"] = await rowsOf(stub(), () =>
      ok(RN1, "POST", "/jobs", session("session"), {
        spec: { kind: "stop", agent, session: "s-0" },
        agentId: 5000,
        ownerId: A.person,
      }),
    );
    rows["PUT /sessions/:sessionId/state"] = await rowsOf(stub(), () =>
      ok(RN1, "PUT", "/sessions/s-0/state", runnerSeal, { state: "asleep" }),
    );
    // Its computer's own number raised to the most: what's ready is offered to its socket too.
    rows["POST /report"] = await rowsOf(stub(), () =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [],
        folders: [],
        budgets: true,
        capacity: 64,
        agent_folders: { folders: [], more: 0 },
        added_by: A.person,
      }),
    );
    rows["POST /jobs/:jobId/ack (socket open)"] = await rowsOf(stub(), () =>
      ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true }),
    );
    open.webSocket?.close();
    rows["GET /placement"] = await rowsOf(stub(), () =>
      ok(RN1, "GET", "/placement", session("session")),
    );
    rows["POST /sessions/stop"] = await rowsOf(stub(), () =>
      ok(RN1, "POST", "/sessions/stop", person),
    );
    rows["POST /sessions/stop-agents"] = await rowsOf(stub(), () =>
      ok(RN1, "POST", "/sessions/stop-agents", person, {
        agents: Array.from({ length: 200 }, (_, i) => i + 1),
      }),
    );
    rows["POST /revoke"] = await rowsOf(stub(), () =>
      ok(RN1, "POST", "/revoke", person),
    );
    for (const [key, used] of Object.entries(rows)) {
      const [method = "", path = ""] = key.split(" ");
      console.log("rows", size, key, used, "declared", declared(method, path));
    }
    for (const [key, used] of Object.entries(rows)) {
      const [method = "", path = ""] = key.split(" ");
      const most = declared(method, path);
      if (most === undefined) throw new Error(key + " declares no rows");
      expect(used.read, size + " " + key).toBeLessThanOrEqual(most.read);
      expect(used.written, size + " " + key).toBeLessThanOrEqual(most.written);
    }
  }

  it("beside little: a session, its folder and two jobs", async () => {
    await computer({ live: 1, folders: 1, open: 2, leased: 0 });
    await measure("little");
  });

  it("at the caps: 200 sessions running, 500 folders, 1,000 jobs open and 64 leased", async () => {
    await computer({ live: 200, folders: 500, open: 1000, leased: 64 });
    await measure("caps");
  });
});
