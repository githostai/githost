// Sessions beyond their fixtures: a start on the owner's pick, undone when its runner refuses; a
// renew and a resume; a stop that bumps its version before the runner's stop job; goal and role set
// anew, each recast strictly later; moves applied in seq order, asleep told to the Inbox; the wake
// check's author rule; a runner's session token and the hour a retired agent's keeps; the list's
// pages; the owner told where it runs; usage let go with pruned sessions; the queue consumers; and
// each route's calls counted against its row in routes.ts.
import { GITHOST_AWAY, GOAL_UNASKED } from "@githost/lib/causes";
import { reads } from "@githost/directory/d1";
import { putAgent } from "@githost/directory/accounts";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type {
  DurableObjectNamespace,
  Message,
  MessageBatch,
} from "@cloudflare/workers-types";
import {
  getAuthClaims,
  importIssuerKeys,
  type Principal,
} from "@githost/lib/claims";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import type * as Agents from "../../src/agents/agents.ts";
import * as AgentsOps from "../../src/agents/agents-ops.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as StreamOps from "../../src/stream/stream-ops.ts";
import * as StreamSql from "../../src/stream/stream-sql.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import * as Budget from "../../src/budget/budget.ts";
import * as Money from "./money.ts";
import { makePast } from "./past-sessions.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as CredentialOps from "../../src/credential/credential-ops.ts";
import type { Env } from "../../src/cloudflare.ts";
import type { Caller } from "../../src/route-guard.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import * as MachineLimitOps from "../../src/plan/machine-limit-ops.ts";
import * as RunnerOps from "../../src/runner/runner-ops.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as Session from "../../src/session/session.ts";
import * as Ending from "../../src/session/ending.ts";
import * as SessionClient from "../../src/session/session-client.ts";
import * as GoalSql from "../../src/goal/goal-sql.ts";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import * as Codespace from "../../src/codespace/codespace.ts";
import * as LeftSql from "../../src/left/left-sql.ts";
import * as OwedOps from "../../src/session/owed-ops.ts";
import * as SessionActor from "../../src/session/session-actor.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as TellingOps from "../../src/session/telling-ops.ts";
import * as SessionQueue from "../../src/session/session-queue.ts";
import type * as Place from "../../src/place/place.ts";
import * as PlaceSql from "../../src/place/place-sql.ts";
import { withBrief, withEarlierStart } from "@githost/lib/start-words";
import type { RemoteControlCause } from "@githost/lib/remote-control";
import * as SessionSql from "../../src/session/session-sql.ts";
import { mintTunnelToken } from "../../src/session/tunnel-token.ts";
import type * as Stop from "../../src/stop/stop.ts";
import * as StopOps from "../../src/stop/stop-ops.ts";
import * as StopSql from "../../src/stop/stop-sql.ts";
import * as TranscriptOps from "../../src/transcript/transcript-ops.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  rawToken,
  runnerSeal,
  sentTo,
  serviceSeal,
  setChain,
  setMembers,
  stubOf,
  storeRunner,
} from "./replay.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";
import { callsWithin, expectWithin, spentBy } from "./rows-spent.ts";
import { turnId } from "../../../../packages/lib/test/turn-id.ts";

/** Matchers, typed (vitest types them `any`). */
const anyNumber: unknown = expect.any(Number);
const anyString: unknown = expect.any(String);
const having = (some: object): unknown => expect.objectContaining(some);
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const AGENT = ACCOUNTS.agent;

/** The world: the agent, its person owner (with runner r1), and an administrator; r1's queue empty. */
async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  await runInDurableObject(
    env.RunnerQueueDomain.getByName("rr1"),
    async (_instance, state) => {
      await state.storage.deleteAll();
    },
  );
  await program({ lead: "Lead it.", scout: "Scout ahead." });
}

/** `mona/program` in the directory, and its Repo's roles (or hidden from the caller, or down). */
const PROGRAM = 901;
async function program(
  how: Readonly<Record<string, string>> | "hidden" | "down",
): Promise<void> {
  await env.directory
    .prepare(
      "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) " +
        "VALUES (?, ?, 'program', 'program', 0, 'ready', 0) RETURNING id",
    )
    .bind(PROGRAM, ACCOUNTS.person)
    .all();
  await runInDurableObject(
    env.RepoDomain.getByName("r" + String(PROGRAM)),
    async (_instance, state) => {
      await state.storage.deleteAll();
      if (typeof how === "string") await state.storage.put(how, true);
      else await state.storage.put("roles", how);
    },
  );
}

/** The principal a seal from auth names, a stopped one's too. */
async function principalIn(bearer: string): Promise<Principal> {
  const opened = await getAuthClaims(
    new Request("https://auth/", {
      headers: { Authorization: "Bearer " + bearer },
    }),
    {
      keys: await importIssuerKeys(
        env.PRINCIPAL_PUBLIC_KEYS,
        env.SERVICE_PUBLIC_KEYS,
      ),
      self: "auth",
      whileStopped: () => true,
    },
  );
  if (opened?.claims.kind !== "agent") throw new Error("not an agent's seal");
  return opened.claims;
}

const seal = (as: FixtureAccount): Promise<string> =>
  principalSeal(as, "session");

/** The caller a route's guard makes of `bearer`. */
async function callerOf(bearer: string): Promise<Caller> {
  return { kind: "claims", opened: await open(bearer), seal: bearer };
}

/** A call to one of the world's Accounts with `bearer`, answered as status and JSON. */
async function call(
  account: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: account }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

function text(value: unknown, ...path: string[]): string {
  const at = field(value, ...path);
  if (typeof at !== "string")
    throw new Error(path.join(".") + ": " + JSON.stringify(value));
  return at;
}

function num(value: unknown, ...path: string[]): number {
  const at = field(value, ...path);
  if (typeof at !== "number")
    throw new Error(path.join(".") + ": " + JSON.stringify(value));
  return at;
}

const startBody = (
  over: Partial<Session.StartBody> = {},
): Session.StartBody => ({
  runner: null,
  goal: { repo: "mona/site", number: 7 },
  message: null,
  fresh: false,
  resume: false,
  ...over,
});

/**
 * The person starts the agent's session: its view, as the start answered it (202: recorded, still
 * preparing). Then the agent's queue runs what's due, so its guide is read and its job queued
 * (session/prepare), as the alarm does moments after.
 */
async function start(
  over: Partial<Session.StartBody> = {},
): Promise<{ status: number; body: unknown }> {
  const answer = await call(AGENT, await seal("person"), "POST", "/session", {
    ...startBody(over),
  });
  if (answer.status === 202) await runDurableObjectAlarm(stubOf("agent"));
  return answer;
}

async function started(over: Partial<Session.StartBody> = {}): Promise<string> {
  const answer = await start(over);
  expect(answer.status, JSON.stringify(answer.body)).toBe(202);
  return text(answer.body, "id");
}

/** The agent's newest session, as its owner reads it. */
async function newest(): Promise<unknown> {
  const answer = await call(
    AGENT,
    await seal("person"),
    "GET",
    "/session",
    null,
  );
  expect(answer.status).toBe(200);
  return answer.body;
}

/** The jobs r1's queue was sent, in order. */
async function jobs(): Promise<unknown[]> {
  return (await sentTo(env.RunnerQueueDomain, "rr1"))
    .filter((s) => s.method === "POST" && s.path === "/jobs")
    .map((s) => s.body);
}

/** Make r1's queue's next enqueue answer `how`. */
async function nextEnqueue(
  how: { refuse: string } | { status: number } | "down",
): Promise<void> {
  await runInDurableObject(
    env.RunnerQueueDomain.getByName("rr1"),
    async (_instance, state) => {
      if (how === "down") await state.storage.put("down", true);
      else if ("status" in how) await state.storage.put("status", how.status);
      else await state.storage.put("refuse", how.refuse);
    },
  );
}

const moveOf = (
  session: string,
  seq: number,
  state: Inbound.SessionState,
  over: Partial<Inbound.SessionMovedMessage> = {},
): Inbound.SessionMovedMessage => ({
  kind: "session/moved",
  agentId: AGENT,
  session,
  runner: "r1",
  seq,
  state,
  why: null,
  nativeId: "n-" + session,
  workdir: "/work/scout",
  kept: null,
  until: null,
  remoteControlUrl: null,
  remoteControlLink: null,
  asking: null,
  ran: null,
  ...over,
});

/** The session-moved consumer's call: a runner moved the session. */
/**
 * The agent's runner moves a session, and its home is told as the agent's queue tells it moments
 * after (session/told).
 */
async function move(message: Inbound.SessionMovedMessage): Promise<void> {
  await moveOnly(message);
  await inAccount(AGENT, (c) => {
    c.sql.exec("DELETE FROM actor_queue WHERE type = 'session/told'");
    SessionOps.tellMoved(c, Date.now());
  });
  await owedSent();
}

/** What the agent's queue holds to tell whoever answers for it (owed-ops.ts), told; what fails stays for later. */
async function owedSent(): Promise<void> {
  await inAccount(AGENT, async (c) => {
    const held = c.sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'session/owed' RETURNING payload",
      )
      .toArray();
    for (const { payload } of held) {
      const m = JSON.parse(payload) as {
        readonly to: number;
        readonly attempt?: number;
      };
      await OwedOps.tell(c, m.to, m.attempt ?? 0);
    }
    // What an end left where it ran, said for the first time.
    const lines = c.sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'session/about' AND json_extract(payload, '$.about.attempt') = 0 RETURNING payload",
      )
      .toArray();
    for (const { payload } of lines)
      await TellingOps.tellAboutAgain(
        c,
        (JSON.parse(payload) as { readonly about: Session.About }).about,
      );
  });
}

/** The runner's move, its request alone. */
async function moveOnly(message: Inbound.SessionMovedMessage): Promise<void> {
  const answer = await call(
    AGENT,
    await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
    "POST",
    "/session/moved",
    message,
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(204);
}

/** What the agent's Inbox was told of its sessions' sleeps and ends, once the agent's queue has sent it. */
async function asleepSent(): Promise<{ path: string; body: unknown }[]> {
  await runDurableObjectAlarm(stubOf("agent"));
  return (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter(
    (s) => s.path === "/asleep",
  );
}

/** The agent's session came up long enough ago for nothing taking its messages to count (COMING_UP_MS). */
async function longUp(): Promise<void> {
  await inAccount(AGENT, (c) => {
    c.sql.exec(
      "UPDATE Session SET since = since - ? WHERE accountId = ? AND state = 'running'",
      Session.COMING_UP_MS,
      AGENT,
    );
  });
}

/** The looks its queue holds for later at a session nothing took for, run now as the queue would run them. */
async function lookNow(): Promise<void> {
  const looks = await inAccount(AGENT, (c) =>
    c.sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'session/coming-up' RETURNING payload",
      )
      .toArray(),
  );
  for (const { payload } of looks) {
    const m = JSON.parse(payload) as { session: string; wake: number | null };
    await inAccount(AGENT, (c) => SessionOps.lookUnheard(c, m, Date.now()));
  }
}

/** The wake consumer's check, as it calls it. */
async function wakeCheck(
  body: Partial<Session.WakeCheckBody>,
): Promise<unknown> {
  const answer = await call(
    AGENT,
    await serviceSeal("auth", "inbox/wake", { for: AGENT }),
    "POST",
    "/session/wake-check",
    {
      authors: [ACCOUNTS.person],
      at: Date.now(),
      ...body,
    },
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
}

/** Let `who` start agents on the person's computer, r1, as the person would on its page. */
async function allowOnLaptop(who: number): Promise<void> {
  await inAccount(ACCOUNTS.person, (context) => {
    RunnerSql.changeAllowed(
      context.sql,
      { accountId: ACCOUNTS.person, id: "r1" },
      {
        allowedId: who,
        change: "added",
        changedBy: ACCOUNTS.person,
        at: Date.now(),
      },
    );
  });
}

/** Run `change` as an act by nobody, as a step no caller began: what a stop's audit entry needs. */
function acted<T>(context: Account.Context, change: () => T): T {
  return AuditSql.act(
    context.storage,
    { actor: Audit.NOBODY, now: Date.now() },
    change,
  );
}

function inAccount<R>(
  id: number,
  run: (context: Account.Context) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: id })),
    async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      return await run(context);
    },
  );
}

/** An ended session `id` in the agent's record, started at `at`. */
function endedSession(context: Account.Context, id: string, at: number): void {
  const ref = { accountId: AGENT, id };
  SessionSql.insert(
    context.sql,
    {
      ...ref,
      runner: "r1",
      runnerOwnerId: ACCOUNTS.person,
      startedBy: ACCOUNTS.person,
      goal: null,
      message: null,
      renews: null,
      resumes: null,
      metered: false,
      place: "computer",
    },
    at,
  );
  SessionSql.move(context.sql, ref, "ended", at, { why: "stopped" });
}

/** What the agent's maker has been told about it, by title. */
async function makerHeard(
  /** Also what only says that an earlier line is over, which makes none of its own (owed-ops.ts). */
  over: boolean = false,
): Promise<string[]> {
  return (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
    .filter(
      (s) =>
        s.path === "/deliver" &&
        (over || Reflect.get(Object(s.body), "settled") !== true),
    )
    .map((s) =>
      String(
        Reflect.get(Object(Reflect.get(Object(s.body), "subject")), "title"),
      ),
    );
}

/** The agent's account/run events, or its other ones of `type`, told its home or still to be, oldest first. */
async function runEvents(type = "account/run"): Promise<unknown[]> {
  const sent = (
    await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
  ).flatMap((s): readonly unknown[] => {
    const events = field(s.body, "events");
    return Array.isArray(events) ? events : [];
  });
  const waiting = await inAccount(AGENT, (context) =>
    context.sql
      .exec<{ event: string }>("SELECT event FROM StreamEvent ORDER BY seq")
      .toArray()
      .map((r): unknown => JSON.parse(r.event)),
  );
  // One told and not yet let go is in both.
  const bySeq = new Map(
    [...sent, ...waiting]
      .filter(
        (e) => field(e, "type") === type && field(e, "accountId") === AGENT,
      )
      .map((e) => [Number(field(e, "seq")), e]),
  );
  return [...bySeq].sort(([a], [b]) => a - b).map(([, e]) => e);
}

/**
 * The agent's runs, told its home or still to be, oldest first, each once however often it's told:
 * the state, why it isn't working, and the session that ended when none is live.
 */
async function toldRuns(): Promise<
  { state: unknown; cause: unknown; last: unknown }[]
> {
  return (await runEvents())
    .map((e) => ({
      state: field(e, "state"),
      cause: field(e, "cause"),
      last: field(e, "last"),
    }))
    .filter(
      (run, i, all) => JSON.stringify(run) !== JSON.stringify(all[i - 1]),
    );
}

/** What the agent's queue holds to tell its Inbox of why a message waits (githost#200), oldest first. */
const waitsTold = (): Promise<unknown[]> =>
  inAccount(AGENT, (c) =>
    c.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = 'session/waits' ORDER BY messageId",
      )
      .toArray()
      .map((r) => (JSON.parse(r.payload) as { waits: unknown }).waits),
  );

describe("an agent's own seal at its Account", () => {
  it("is refused once its version moved past it, as at its home", async () => {
    await world();
    const sealed = await seal("agent");
    expect(
      (await call(ACCOUNTS.agent, sealed, "GET", "/budget", null)).status,
    ).toBe(200);
    // Its token revoked or it stopped: the version moves on.
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      state.storage.sql
        .exec(
          "UPDATE AgentStanding SET version = version + 1 WHERE accountId = ? RETURNING version",
          ACCOUNTS.agent,
        )
        .toArray();
    });
    const stale = await call(ACCOUNTS.agent, sealed, "GET", "/budget", null);
    expect(stale.status).toBe(401);
    expect(stale.body).toMatchObject({ type: "grant-stale" });
    // Not at another account: a person's seal there has no version to compare.
    expect(
      (await call(ACCOUNTS.agent, await seal("person"), "GET", "/budget", null))
        .status,
    ).toBe(200);
  });
});

describe("a fine-grained token", () => {
  it("starts, steers and wakes no session: the runner would hold more than it does", async () => {
    await world();
    for (const as of ["person", "admin"] as const) {
      const narrow = await principalSeal(as, "fine-grained");
      for (const [method, path, body] of [
        ["POST", "/session", startBody()],
        ["PUT", "/session/goal", { goal: null, message: "go" }],
        ["POST", "/session/wake", null],
      ] as const)
        expect(
          (await call(ACCOUNTS.agent, narrow, method, path, body)).status,
          as + " " + method + " " + path,
        ).toBe(403);
    }
  });
});

describe("what a session was told as it started", () => {
  it("is read, as its transcript is, with a full credential: its owner's fine-grained token gets the session without it", async () => {
    await world();
    const id = await started({ message: "the words it began with" });
    const full = await seal("person");
    const narrow = await principalSeal("person", "fine-grained");
    for (const [bearer, message] of [
      [full, "the words it began with"],
      [narrow, null],
    ] as const) {
      const one = await call(AGENT, bearer, "GET", "/session", null);
      const byId = await call(AGENT, bearer, "GET", "/session/" + id, null);
      const list = await call(AGENT, bearer, "GET", "/session/list", null);
      expect([one.status, byId.status, list.status]).toEqual([200, 200, 200]);
      expect(one.body).toMatchObject({ id, message });
      expect(byId.body).toMatchObject({ id, message });
      expect(list.body).toMatchObject({ sessions: [{ id, message }] });
    }
  });
});

describe("a session's principal", () => {
  it("makes, rotates and revokes no token, and the agent unbound may; it writes its own bio, not its name", async () => {
    await world();
    const bound = await principalSeal("agent", "session", false, "s-bound");
    const body = {
      name: "ci",
      full: false,
      permissions: { contents: "read" },
      repositories: [7],
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    };
    const made = await call(ACCOUNTS.agent, bound, "POST", "/tokens", body);
    expect(made).toMatchObject({ status: 403 });
    for (const [method, path, b] of [
      ["DELETE", "/tokens/t1", null],
      ["POST", "/tokens/t1/rotate", null],
    ] as const)
      expect((await call(ACCOUNTS.agent, bound, method, path, b)).status).toBe(
        403,
      );
    const profile = (change: object) =>
      call(ACCOUNTS.agent, bound, "PATCH", "/", change);
    expect(await profile({ name: "renamed" })).toMatchObject({ status: 422 });
    expect(await profile({ bio: "Reads the logs" })).toMatchObject({
      status: 200,
      body: { bio: "Reads the logs" },
    });
    // The same agent, not bound to a session, still makes its own.
    const own = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "POST",
      "/tokens",
      body,
    );
    expect(own.status).toBe(201);
  });
});

/** The agent's budget, $20, with nothing left: `allotted` handed to agents it made, the rest spent. */
function spendAll(context: Account.Context, allotted = 0): void {
  Money.given(context, 20_000_000);
  Money.spent(context, 20_000_000 - allotted);
  if (allotted === 0) return;
  const other = AGENT + 900;
  LedgerSql.append(
    context,
    Ledger.moneyEntry({
      id: "fund:" + crypto.randomUUID(),
      kind: "open",
      at: Date.now(),
      microUsd: -allotted,
      agentId: other,
      otherId: other,
      byId: AGENT,
    }),
  );
}

/** The person funds the agent with a dollar more. */
async function fund(): Promise<void> {
  const answer = await call(
    AGENT,
    await seal("person"),
    "POST",
    "/budget/fund",
    { amount: 1_000_000 },
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}

const SPENT = {
  status: 422,
  body: {
    type: "budget",
    message: "mona/scout has nothing left of its $20.00 budget: fund it first",
  },
};

/**
 * The person starts the agent, and `meanwhile` happens to it while the owner picks its runner, where
 * the start awaits: what the start threw. Nothing may be left live.
 */
async function startDuringPick(
  meanwhile: (context: Account.Context) => void,
): Promise<unknown> {
  return await inAccount(AGENT, async (context) => {
    const AccountDomain: DurableObjectNamespace = new Proxy(
      context.env.AccountDomain,
      {
        get(target, prop): unknown {
          if (prop !== "getByName") {
            const value: unknown = Reflect.get(target, prop);
            return value;
          }
          return (name: string) => {
            meanwhile(context);
            return target.getByName(name);
          };
        },
      },
    );
    const access: Account.ContextAccess = {
      context: { ...context, env: { ...context.env, AccountDomain } },
      caller: { kind: "claims", opened: await open(await seal("person")) },
      rid: "test",
      admitted: { onlyAsAdmin: false, reason: undefined },
    };
    try {
      await SessionOps.startSession(access, startBody(), Date.now());
      return undefined;
    } catch (error) {
      return error;
    } finally {
      expect(SessionSql.selectLive(context.sql, AGENT)).toBeUndefined();
      expect(SessionSql.list(context.sql, AGENT, null, 10)).toEqual([]);
    }
  });
}

describe("an agent with nothing left of its budget", () => {
  it("isn't started, by anyone who may start it, until it's funded", async () => {
    await world();
    await inAccount(AGENT, (c) => {
      spendAll(c);
    });
    expect(await start()).toMatchObject(SPENT);
    // Naming the runner skips the owner's pick, not the check.
    expect(await start({ runner: "r1" })).toMatchObject(SPENT);
    expect(
      await call(AGENT, await seal("admin"), "POST", "/session", startBody()),
    ).toMatchObject(SPENT);
    expect(await jobs()).toEqual([]);
    expect(
      (await call(AGENT, await seal("person"), "GET", "/session", null)).status,
    ).toBe(404);
    await fund();
    await started();
    expect(await jobs()).toHaveLength(1);
  });

  it("is told apart when it handed its budget on rather than spent it", async () => {
    await world();
    await inAccount(AGENT, (context) => {
      spendAll(context, 18_000_000);
    });
    expect(await start()).toMatchObject({
      status: 422,
      body: {
        type: "budget",
        message:
          "mona/scout has nothing left of its $20.00 budget (it handed $18.00 to agents it made): fund it first",
      },
    });
    expect(await jobs()).toEqual([]);
  });

  it("isn't resumed, renewed or woken; its live session stays as it was", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    await inAccount(AGENT, (c) => {
      spendAll(c);
    });
    const count = (await jobs()).length;
    expect(await start({ fresh: true })).toMatchObject(SPENT);
    const wake = async (): Promise<{ status: number; body: unknown }> =>
      await call(AGENT, await seal("person"), "POST", "/session/wake", null);
    expect(await wake()).toMatchObject(SPENT);
    expect(await jobs()).toHaveLength(count);
    expect(await newest()).toMatchObject({ id, state: "asleep" });
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await start({ resume: true })).toMatchObject(SPENT);
    expect(await jobs()).toHaveLength(count);
  });

  it("sets no goal under a version its transcript holds, after its account is recovered", async () => {
    await world();
    await started();
    const set = async (number: number): Promise<unknown> =>
      field(
        (
          await call(AGENT, await seal("person"), "PUT", "/session/goal", {
            goal: { repo: "mona/site", number },
            message: null,
          })
        ).body,
        "goalVersion",
      );
    expect(await set(8)).toBe(1);
    // Gone back to before that goal.
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Session SET goalVersion = 0");
    });
    const admin = await serviceSeal("api", "admin", { for: ACCOUNTS.admin });
    const ended = await call(AGENT, admin, "POST", "/pitr/ended", {
      at: Date.now(),
    });
    expect(ended.status).toBe(204);
    expect(await set(9)).toBeGreaterThan(1);
  });

  it("keeps a goal or role set meanwhile, and isn't woken for it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    await inAccount(AGENT, (c) => {
      spendAll(c);
    });
    const count = (await jobs()).length;
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/goal",
      { goal: { repo: "mona/site", number: 8 }, message: null },
    );
    expect(set).toMatchObject({
      status: 200,
      body: { goal: { repo: "mona/site", number: 8 }, goalVersion: 1 },
    });
    expect(await jobs()).toHaveLength(count);
    // With headroom again, the same change wakes it.
    await fund();
    await call(AGENT, await seal("person"), "PUT", "/session/goal", {
      goal: { repo: "mona/site", number: 9 },
      message: null,
    });
    expect(await jobs()).toHaveLength(count + 1);
    // Each in the agent's audit log as the person's, by version: never the goal's words.
    const goals = await inAccount(AGENT, (c) =>
      AuditSql.selectAfter(c.sql, 0, 50)
        .map((r) => r.entry)
        .filter((e) => e.what === "goal"),
    );
    expect(
      goals.map((e) => [
        e.before?.["version"],
        e.after?.["version"],
        e.after?.["set"],
      ]),
    ).toEqual([
      [0, 1, true],
      [1, 2, true],
    ]);
    expect(JSON.stringify(goals)).not.toContain("mona/site");
  });

  it("with none of its own, isn't started or woken while the budget it spends from is spent", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const HOLDER = 1_099_511_799_999;
    await Money.holder(HOLDER, 5_000_000);
    await inAccount(HOLDER, (c) => {
      Money.spent(c, 5_000_000);
    });
    await inAccount(AGENT, (c) => {
      Money.spendsFrom(c, HOLDER);
    });
    const above = {
      status: 422,
      body: {
        type: "budget",
        message:
          "mona/scout has no budget of its own, and the budget above it that it spends from is spent: fund that one, or give mona/scout a budget of its own",
      },
    };
    const count = (await jobs()).length;
    expect(
      await call(AGENT, await seal("person"), "POST", "/session/wake", null),
    ).toMatchObject(above);
    expect(await start({ fresh: true })).toMatchObject(above);
    expect(await jobs()).toHaveLength(count);
    // A budget of its own, and it goes on.
    await fund();
    expect(
      (await call(AGENT, await seal("person"), "POST", "/session/wake", null))
        .status,
    ).toBe(204);
  });

  it("a raise above wakes it only when money stopped it: not one a person stopped or retired", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const HOLDER = 1_099_511_799_999;
    await Money.holder(HOLDER, 5_000_000);
    await inAccount(AGENT, (c) => {
      Money.spendsFrom(c, HOLDER);
    });
    const spentAbove = (): Promise<void> =>
      inAccount(HOLDER, (c) => {
        const { budget, spent } = Money.stateOf(c);
        Money.spent(c, (budget ?? 0) - spent, { agentId: AGENT });
      });
    const raise = async (): Promise<void> => {
      await inAccount(HOLDER, (c) => {
        Money.given(c, 4_000_000);
      });
      const answer = await call(
        AGENT,
        await serviceSeal("auth", "budget", { for: HOLDER }),
        "POST",
        "/budget/above",
        { budgetId: HOLDER, left: 4_000_000, at: Date.now() },
      );
      expect(answer.status).toBe(204);
    };
    const funded = async (): Promise<number> =>
      (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter(
        (s) =>
          s.path === "/deliver" &&
          JSON.stringify(s.body).includes(
            "the budget you spend from was raised",
          ),
      ).length;
    // Stopped for money, then raised: told, and the delivery may wake it.
    await spentAbove();
    expect(await wakeCheck({})).toEqual({ wake: false, why: "budget" });
    await raise();
    expect(await funded()).toBe(1);
    expect(await wakeCheck({})).toMatchObject({ wake: true, session: id });
    // Stopped by a person, and the money runs out meanwhile: a raise tells it, but nothing it hears
    // wakes it, as it has no live session; only a start lifts the stop.
    await spentAbove();
    const stop = await call(AGENT, await seal("person"), "PUT", "/stop", null);
    expect(stop.status).toBe(200);
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    await raise();
    expect(await wakeCheck({})).toEqual({ wake: false, why: "no-session" });
    // Retired: not even told.
    await spentAbove();
    const told = await funded();
    await inAccount(AGENT, (c) => {
      AccountSql.update(c.sql, { accountId: AGENT, retiredAt: Date.now() });
    });
    await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
      (instance) => {
        if (instance instanceof AccountDomain) {
          instance.context = undefined;
          instance.schema.forget();
        }
      },
    );
    await raise();
    expect(await funded()).toBe(told);
  });

  it("is refused when the spend lands during the owner's pick", async () => {
    await world();
    const refused = await startDuringPick(spendAll);
    expect(refused).toMatchObject({ status: 422, type: "budget" });
    expect(await jobs()).toEqual([]);
  });
});

/** r1 gone a day and its queue saying offline; desk, r3, on now when `desk`. */
const laptopGone = async (desk: boolean): Promise<void> => {
  await inAccount(ACCOUNTS.person, (context) => {
    const { person } = ACCOUNTS;
    RunnerSql.touch(
      context.sql,
      { accountId: person, id: "r1" },
      Date.now() - 24 * 3600_000,
    );
    if (!desk) return;
    RunnerSql.insert(context.sql, {
      accountId: person,
      id: "r3",
      name: "desk",
      kind: "local",
      capacity: 4,
      hash: "hash-r3",
      agentId: null,
      createdBy: person,
    });
    RunnerSql.touch(context.sql, { accountId: person, id: "r3" }, Date.now());
  });
  await runInDurableObject(
    env.RunnerQueueDomain.getByName("rr1"),
    async (_i, state) => {
      await state.storage.put("placement", {
        online: false,
        room: 2,
        cannotStart: null,
        gone: null,
      });
    },
  );
};

describe("starting", () => {
  it("takes a goal in words, alone or with an issue, and passes them to the runner", async () => {
    await world();
    const words = "Make the login page load in under a second.";
    const answer = await start({ goal: { text: words } });
    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    expect(answer.body).toMatchObject({ goal: { text: words } });
    const [job] = await jobs();
    expect(job).toMatchObject({
      spec: { kind: "start", goal: { text: words } },
    });
    // Words alone name no repository, so the runner clones none of its own accord.
    expect(field(job, "spec", "repos")).toBeUndefined();
    // Set again: an issue with words.
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/goal",
      {
        goal: { repo: "mona/site", number: 8, text: "Only the mobile half." },
        message: null,
      },
    );
    expect(set).toMatchObject({
      status: 200,
      body: {
        goal: { repo: "mona/site", number: 8, text: "Only the mobile half." },
      },
    });
    // Keys: what an agent's list says it's on.
    expect(Session.goalKey({ text: "  Make it\n fast " })).toBe(
      '"Make it fast"',
    );
    expect(
      Session.goalKey({
        repo: "mona/site",
        number: 8,
        text: "Only the mobile half.",
      }),
    ).toBe("mona/site#8");
    // Words that are empty, or past the most, aren't a goal.
    for (const goal of [
      { text: "  " },
      { text: "x".repeat(Session.MAX_GOAL_TEXT + 1) },
    ]) {
      const refused = await call(
        AGENT,
        await seal("person"),
        "PUT",
        "/session/goal",
        {
          goal,
          message: null,
        },
      );
      expect(refused.status).toBe(422);
    }
  });

  it("starts on the owner's pick, records it starting, and queues the start on that runner", async () => {
    await world();
    const answer = await start();
    expect(answer.status).toBe(202);
    expect(answer.body).toMatchObject({
      runner: "r1",
      runnerOwnerId: ACCOUNTS.person,
      state: "starting",
      startedBy: ACCOUNTS.person,
      goal: { repo: "mona/site", number: 7 },
    });
    const [job] = await jobs();
    expect(job).toMatchObject({
      spec: {
        kind: "start",
        session: text(answer.body, "id"),
        by: "mona",
        agent: { login: "mona/scout", budget: false },
        goal: { repo: "mona/site", number: 7 },
      },
      agentId: AGENT,
      ownerId: ACCOUNTS.person,
    });
    expect(text(job, "spec", "agent", "email")).toMatch(
      new RegExp("^" + String(AGENT) + "\\+mona\\.scout@noreply\\."),
    );
    // The same start asked again answers the session it started, queueing nothing more; another
    // start is busy while that one is live.
    const again = await start();
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      id: text(answer.body, "id"),
      again: true,
    });
    expect((await start({ message: "Another." })).status).toBe(409);
    expect(await jobs()).toHaveLength(1);
  });

  it("a job says its agent has a budget, so a runner that can't keep one refuses it", async () => {
    await world();
    await inAccount(AGENT, (c) => {
      Money.given(c, 5_000_000);
    });
    expect((await start()).status).toBe(202);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "start", agent: { login: "mona/scout", budget: true } },
    });
  });

  it("a stranger is told there's no such agent; a site administrator may start it, on a computer that lets them", async () => {
    await world();
    const stranger = await call(
      AGENT,
      await seal("stranger"),
      "POST",
      "/session",
      startBody(),
    );
    expect(stranger.status).toBe(404);
    // Not on the person's laptop, which takes only those the person adds.
    const refused = await call(
      AGENT,
      await seal("admin"),
      "POST",
      "/session",
      startBody(),
    );
    expect(refused.status).toBe(422);
    expect(refused.body).toEqual({
      type: "not-allowed",
      message:
        "laptop is mona's computer, whose list doesn't have " +
        "ada" +
        " on it. Ask mona to add " +
        "ada" +
        " on laptop's page",
    });
    await allowOnLaptop(ACCOUNTS.admin);
    const admin = await call(
      AGENT,
      await seal("admin"),
      "POST",
      "/session",
      startBody(),
    );
    expect(admin.status).toBe(202);
    expect(admin.body).toMatchObject({ startedBy: ACCOUNTS.admin });
  });

  it("fails when its runner refuses for good, tries again while it may pass, and never stays starting", async () => {
    await world();
    // Refused for good: answered 202 as recorded, then its queue fails it, saying why.
    await nextEnqueue({ refuse: "busy" });
    const refused = await start();
    expect(refused.status).toBe(202);
    expect(refused.body).toMatchObject({
      state: "starting",
      pending: ["runner"],
      again: false,
    });
    expect(await newest()).toMatchObject({
      id: text(refused.body, "id"),
      state: "ended",
      endedWhy: matching(/^failed: /),
    });
    await nextEnqueue({ refuse: "wrong-owner" });
    expect((await start()).status).toBe(202);
    expect(await newest()).toMatchObject({ state: "ended" });
    // Down: still starting, tried again with backoff, and queued once it's back.
    await nextEnqueue("down");
    const down = text((await start()).body, "id");
    expect(await newest()).toMatchObject({ id: down, state: "starting" });
    const tries = async (): Promise<number> =>
      (await jobs()).filter((j) => field(j, "spec", "session") === down).length;
    expect(await tries()).toBe(1);
    const due = (): Promise<void> =>
      inAccount(AGENT, (c) => {
        c.sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/prepare'",
        );
      });
    await due();
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await tries()).toBe(2);
    expect(await newest()).toMatchObject({ id: down, state: "starting" });
    expect(
      await inAccount(AGENT, (c) =>
        SessionSql.selectPrepare(c.sql, { accountId: AGENT, id: down }),
      ),
    ).toBeUndefined();
    // The two refused for good were told; the one that got through on a retry tells nobody. (A retry
    // whose first try reached the queue is answered its job again there: runner-queue-domain.test.)
    expect(await makerHeard()).toHaveLength(2);
  });

  it("no start stays starting: one still failing ten minutes on ends failed, its maker hears, and the next start goes", async () => {
    await world();
    await nextEnqueue("down");
    const id = text((await start()).body, "id");
    expect(await newest()).toMatchObject({ id, state: "starting" });
    // Ten minutes on, its next try is its last.
    await nextEnqueue("down");
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE SessionPrepare SET giveUpAt = ?", Date.now());
      c.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/prepare'",
      );
    });
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await newest()).toMatchObject({
      id,
      state: "ended",
      endedWhy: "failed: The queue is down",
    });
    // Its maker hears, and its supervisors' timeline has it, as a start its runner refuses.
    expect(await makerHeard()).toEqual([
      "mona/scout didn't start: githost couldn't run it just now",
    ]);
    expect((await toldRuns()).at(-1)).toEqual({
      state: "none",
      cause: "start-failed",
      last: id,
    });
    expect(
      await inAccount(AGENT, (c) => ({
        prepare: SessionSql.selectPrepare(c.sql, { accountId: AGENT, id }),
        queued: c.sql
          .exec(
            "SELECT messageId FROM actor_queue WHERE type = 'session/prepare'",
          )
          .toArray().length,
      })),
    ).toEqual({ prepare: undefined, queued: 0 });
    // A guide that can't be read is the same: the start fails, saying why.
    await program("down");
    const role = { role: "lead", program: "mona/program" };
    const guided = text((await start({ role })).body, "id");
    // The check passed; the read came back down, and is tried again.
    expect(await newest()).toMatchObject({ id: guided, state: "starting" });
    // Nothing live after a failure: the next start goes.
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE SessionPrepare SET giveUpAt = ?", Date.now());
      c.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/prepare'",
      );
    });
    await program("down");
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await newest()).toMatchObject({
      id: guided,
      state: "ended",
      endedWhy: matching(/^failed: mona\/program didn't answer/),
    });
    expect((await start()).status).toBe(202);
    expect(await newest()).toMatchObject({ state: "starting" });
  });

  it("refuses a start whose agent is revoked or retired during the owner's pick, leaving nothing live", async () => {
    await world();
    for (const column of ["revokedAt", "retiredAt"] as const) {
      const refused = await startDuringPick((context) => {
        AccountSql.update(context.sql, {
          accountId: AGENT,
          [column]: Date.now(),
        });
      });
      await inAccount(AGENT, (context) => {
        AccountSql.update(context.sql, { accountId: AGENT, [column]: null });
      });
      expect(refused, column).toMatchObject({ status: 422, type: "revoked" });
    }
    expect(await jobs()).toEqual([]);
  });

  it("begins afresh where a fresh session was asked for after a restart that failed (githost#1014)", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const renewal = async (resume: boolean): Promise<string> =>
      text((await start({ fresh: true, resume, goal: null })).body, "id");
    const failed = { why: "failed: it never answered", nativeId: null };
    // A restart that's never answered: the first goes on.
    await move(moveOf(await renewal(true), 1, "ended", failed));
    await move(moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED }));
    // Then a fresh session is asked for, which ends the first and fails too.
    const fresh = await renewal(false);
    await move(moveOf(first, 3, "ended", { why: "renewed", cause: "renewed" }));
    await move(moveOf(fresh, 1, "ended", failed));
    const next = await start({ resume: true, goal: null });
    expect(next.status).toBe(202);
    expect(field(next.body, "resumes")).toBeNull();
  });

  it("doesn't say what a restart was given once somebody stopped that restart (githost#1014)", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const restart = text(
      (
        await start({
          fresh: true,
          resume: true,
          goal: null,
          message: "Try the tides.",
        })
      ).body,
      "id",
    );
    await call(AGENT, await seal("person"), "DELETE", "/session", null);
    await move(moveOf(first, 2, "ended", { why: "renewed", cause: "renewed" }));
    await move(moveOf(restart, 1, "ended", { why: "stopped", nativeId: null }));
    const again = await start({ resume: true, goal: null });
    expect(again.body).toMatchObject({ resumes: first });
    expect(JSON.stringify((await jobs()).at(-1))).not.toContain("tides");
  });

  it("restarts the live session on its runner, going on with its conversation (githost#888)", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running", { nativeId: "n-1" }));
    const again = await start({ fresh: true, resume: true, goal: null });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    const second = text(again.body, "id");
    expect(again.body).toMatchObject({
      renews: first,
      resumes: first,
      goal: { repo: "mona/site", number: 7 },
    });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: {
        kind: "fresh",
        session: second,
        ends: first,
        resumes: first,
        native_id: "n-1",
      },
    });
    await move(moveOf(first, 2, "ended", { why: "renewed" }));
    await move(moveOf(second, 1, "running", { why: "resumed" }));
    expect(await newest()).toMatchObject({
      id: second,
      state: "running",
      resumed: true,
    });
  });

  it("renews the live session on its runner, keeping its goal and role, and resumes a stopped one", async () => {
    await world();
    const first = await started({
      runner: "r1",
      role: { role: "lead", program: "mona/program" },
    });
    // Its first start: it has worked under its name nowhere yet.
    expect(field((await jobs()).at(-1), "spec")).not.toHaveProperty(
      "worked_before",
    );
    await move(moveOf(first, 1, "running"));
    // A renew needs a live session, on its own runner.
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status).toBe(202);
    const second = text(renew.body, "id");
    // Its guide is read from its queue: pending in the answer, the session's once read.
    expect(renew.body).toMatchObject({
      renews: first,
      goal: { repo: "mona/site", number: 7 },
      guide: null,
      pending: ["guide", "runner"],
    });
    expect(await newest()).toMatchObject({
      id: second,
      guide: { role: "lead", program: "mona/program" },
    });
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(list.body, "sessions")).toMatchObject([
      { id: second, state: "starting" },
      { id: first, state: "stopping" },
    ]);
    // By id: the renewed session names what renewed it; neither has reported usage yet.
    const renewed = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + first,
      null,
    );
    expect(renewed.status).toBe(200);
    expect(renewed.body).toMatchObject({
      id: first,
      usage: null,
      renewedBy: { id: second, startedBy: ACCOUNTS.person },
    });
    expect(
      (
        await call(
          AGENT,
          await seal("stranger"),
          "GET",
          "/session/" + first,
          null,
        )
      ).status,
    ).toBe(404);
    expect(
      (await call(AGENT, await seal("person"), "GET", "/session/nope", null))
        .status,
    ).toBe(404);
    expect((await jobs()).at(-1)).toMatchObject({
      // Told that what stands under its name is its own (githost#913).
      spec: {
        kind: "fresh",
        session: second,
        ends: first,
        worked_before: true,
      },
    });
    // The renewed one ends; the new one runs, then stops as asked.
    await move(moveOf(first, 2, "ended", { why: "renewed" }));
    await move(moveOf(second, 1, "running"));
    const stop = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session",
      null,
    );
    expect(stop.status).toBe(204);
    await move(moveOf(second, 2, "ended", { why: "stopped" }));
    // Resumed: its conversation, on its runner.
    const resumed = await start({ resume: true });
    expect(resumed.status).toBe(202);
    expect(resumed.body).toMatchObject({ resumes: second, runner: "r1" });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "resume", resumes: second, native_id: "n-" + second },
    });
    expect(field((await jobs()).at(-1), "spec")).not.toHaveProperty(
      "worked_before",
    );
    // It crashes, and a start begins without that conversation: told the same as a renewed one.
    const third = text(resumed.body, "id");
    await move(moveOf(third, 1, "running"));
    await move(moveOf(third, 2, "ended", { why: "it crashed" }));
    expect((await start({})).status).toBe(202);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "start", worked_before: true },
    });
  });

  it("starts on a computer named by its name, resumes there by name, and refuses a name that's none of the owner's, listing theirs", async () => {
    await world();
    const first = await started({ runner: "Laptop" });
    expect(await newest()).toMatchObject({
      id: first,
      runner: "r1",
      place: "computer",
    });
    await move(moveOf(first, 1, "running"));
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    const unknown = await start({ runner: "studio" });
    expect(unknown.status).toBe(422);
    expect(unknown.body).toMatchObject({ type: "no-runner" });
    expect(text(unknown.body, "message")).toContain("on: laptop");
    const resumed = await start({ resume: true, runner: " LAPTOP " });
    expect(resumed.status).toBe(202);
    expect(resumed.body).toMatchObject({ resumes: first, runner: "r1" });
  });

  it("goes on with the conversation of a session that ended for a restart that never ran, and not for a fresh one (githost#1014)", async () => {
    await world();
    const first = await started({
      runner: "r1",
      message: "Begin with the harbor.",
    });
    await move(moveOf(first, 1, "running"));
    const failsToStart = async (resume: boolean, of: string): Promise<void> => {
      const renew = await start(
        resume
          ? { fresh: true, resume: true, goal: null, message: "Try the tides." }
          : { fresh: true, goal: null },
      );
      expect(renew.status).toBe(202);
      await move(moveOf(of, 2, "ended", { why: "renewed", cause: "renewed" }));
      await move(
        moveOf(text(renew.body, "id"), 1, "ended", {
          why: "failed: Claude Code didn't answer",
          nativeId: null,
        }),
      );
    };
    // Its runner ended it, then couldn't start the restart: the conversation is still on the computer.
    await failsToStart(true, first);
    const again = await start({ resume: true, goal: null });
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ resumes: first, runner: "r1" });
    // What the restart was given to say, that conversation hears now.
    expect((await jobs()).at(-1)).toMatchObject({
      spec: {
        kind: "resume",
        resumes: first,
        message: matching(/Try the tides\.$/),
      },
    });
    const second = text(again.body, "id");
    await move(moveOf(second, 1, "running", { why: "resumed" }));
    // Stopped and started again, it isn't told that twice.
    await call(AGENT, await seal("person"), "DELETE", "/session", null);
    await move(moveOf(second, 2, "ended", { why: "stopped" }));
    const third = await start({ resume: true, goal: null });
    expect(third.body).toMatchObject({ resumes: second });
    expect(JSON.stringify((await jobs()).at(-1))).not.toContain("tides");
    await move(
      moveOf(text(third.body, "id"), 1, "running", { why: "resumed" }),
    );
    // Asked for a fresh session instead, whoever starts it next gets one.
    await failsToStart(false, text(third.body, "id"));
    const afresh = await start({ resume: true });
    expect(afresh.status).toBe(202);
    expect(field(afresh.body, "resumes")).toBeNull();
  });

  it("puts a renewed session back to work when its runner never answered the renewal, unless it was stopped since", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status).toBe(202);
    const second = text(renew.body, "id");
    // The renewal is never answered: its queue says the old one may still run, and the new one failed.
    // The queue sends the new one's end first, but a retry can put it behind: the old one's move is
    // refused, retryably, until that end lands (an agent has one live session).
    const early = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/moved",
      moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED }),
    );
    expect(early.status).toBe(503);
    await move(
      moveOf(second, 1, "ended", {
        why: "failed: its runner took it and never answered",
      }),
    );
    await move(moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED }));
    // Whoever made it hears the renewal didn't start, and that the old session goes on.
    expect(await makerHeard(true)).toEqual([
      expect.stringContaining("didn't start"),
      "mona/scout is back at work in its session: its renewal didn't start, so that one goes on",
    ]);
    expect((await toldRuns()).at(-1)).toMatchObject({
      state: "running",
      cause: null,
    });
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(list.body, "sessions")).toMatchObject([
      // The one it's back on leads: open, though the renewal's began after it.
      {
        id: first,
        state: "running",
        // What a page says of the restart that failed (#981).
        renewedBy: {
          id: second,
          ended: {
            why: "failed: its runner took it and never answered",
          },
        },
      },
      { id: second, state: "ended" },
    ]);
    // It's the agent's session again: what acts on "its session" by id finds it.
    const current = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session",
      null,
    );
    expect(current.body).toMatchObject({ id: first, state: "running" });
    // Its agent stopped meanwhile, a session isn't put back.
    expect(
      (await call(AGENT, await seal("person"), "PUT", "/stop", null)).status,
    ).toBe(200);
    const stopped = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + first,
      null,
    );
    expect(stopped.body).toMatchObject({ id: first, state: "stopping" });
    await move(moveOf(first, 3, "running", { why: Inbound.NOT_RENEWED }));
    const after = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + first,
      null,
    );
    expect(after.body).toMatchObject({ id: first, state: "stopping" });
  });

  it("says one that hears nothing still does, once restarting it has failed (#981)", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const at = Date.now() - 60_000;
    await inAccount(AGENT, (c) => {
      SessionSql.markUnheard(c.sql, { accountId: AGENT, id: first }, at);
    });
    const unheard = async (): Promise<unknown> => {
      const { body } = await call(
        AGENT,
        await seal("person"),
        "GET",
        "/session/" + first,
        null,
      );
      return [field(body, "state"), field(body, "unheardAt")];
    };
    expect(await unheard()).toEqual(["running", at]);
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status).toBe(202);
    // While it's asked to stop, that's all that's said of it.
    expect(await unheard()).toEqual(["stopping", null]);
    await move(
      moveOf(text(renew.body, "id"), 1, "ended", {
        why: "failed: session " + first + " is still running",
      }),
    );
    await move(moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED }));
    expect(await unheard()).toEqual(["running", at]);
  });

  /** Its open session is ended by a person, with no stop left on the agent. */
  const endIt = async (): Promise<void> => {
    const answer = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session",
      null,
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(204);
  };

  const stateOf = async (id: string): Promise<unknown> =>
    field(
      (await call(AGENT, await seal("person"), "GET", "/session/" + id, null))
        .body,
      "state",
    );

  it("leaves a renewed session stopping when somebody ended its renewal before the runner refused that", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const second = text((await start({ fresh: true, goal: null })).body, "id");
    // The runner has the renewal already, so the stop is told after it.
    await endIt();
    await move(moveOf(second, 1, "ended", { why: "failed: no room here" }));
    await move(moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED }));
    expect(await stateOf(first)).toBe("stopping");
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "stop", session: first },
    });
  });

  it("doesn't put a session back for a late refusal, once its renewal was ended and another start has failed", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const second = text((await start({ fresh: true, goal: null })).body, "id");
    await endIt();
    await move(moveOf(second, 1, "ended", { why: "stopped" }));
    const third = await started({
      runner: "r1",
      goal: null,
      message: "Go on.",
    });
    await move(moveOf(third, 1, "ended", { why: "failed: no room here" }));
    await move(moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED }));
    expect(await stateOf(first)).toBe("stopping");
  });

  it("a retire while a renewal is prepared retires the old session first, whose folder it is", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const renew = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/session",
      startBody({ fresh: true, goal: null }),
    );
    expect(
      (await call(AGENT, await seal("person"), "POST", "/retire", {})).status,
    ).toBeLessThan(300);
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).slice(1)).toMatchObject([
      { spec: { kind: "retire", session: first } },
      { spec: { kind: "retire", session: text(renew.body, "id") } },
    ]);
  });

  // Its runner can take the job, and somebody can end the agent's work, before the enqueue is answered.
  it.each([
    { state: "running", told: ["start"] },
    { state: "asleep", told: ["start"] },
    { state: "stopping", told: ["start", "stop"] },
  ] as const)(
    "a start that's $state by the time its job is queued is told: $told",
    async ({ state, told }) => {
      await world();
      const asked = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session",
        startBody({ runner: "r1" }),
      );
      const id = text(asked.body, "id");
      await inAccount(AGENT, async (c) => {
        let moved = false;
        const RunnerQueueDomain = afterAnswer(c.env.RunnerQueueDomain, () => {
          if (moved) return;
          moved = true;
          SessionSql.move(
            c.sql,
            { accountId: AGENT, id },
            state,
            Date.now(),
            {},
          );
        });
        await SessionOps.tellPrepare(
          { ...c, env: { ...c.env, RunnerQueueDomain } },
          { session: id },
        );
      });
      expect((await jobs()).map((j) => field(j, "spec", "kind"))).toEqual(told);
      expect(await stateOf(id)).toBe(state);
    },
  );

  it("tells the runner of an end again when it didn't get the first word, with nobody asking again", async () => {
    await world();
    const id = await started({ runner: "r1" });
    await move(moveOf(id, 1, "running"));
    await nextEnqueue({ status: 500 });
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBeLessThan(300);
    expect(await stateOf(id)).toBe("stopping");
    const told = (await jobs()).length;
    await inAccount(AGENT, (c) =>
      c.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/stop'",
      ),
    );
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).slice(told)).toMatchObject([
      { spec: { kind: "stop", session: id } },
    ]);
  });

  it("says an agent is stopped though its runner didn't get the word, which is sent again (githost#858)", async () => {
    await world();
    const id = await started({ runner: "r1" });
    await move(moveOf(id, 1, "running"));
    await nextEnqueue({ status: 500 });
    const stopped = await call(AGENT, await seal("person"), "PUT", "/stop", {
      why: "",
    });
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    expect(stopped.body).toMatchObject({ session: { id, state: "stopping" } });
    expect(
      await inAccount(AGENT, (c) => QueueSql.pending(c.sql, "session/stop")),
    ).toBe(true);
  });

  it("a goal or a cleared role is set though the wake it asks for fails, and its line wakes it (githost#858)", async () => {
    await world();
    const id = await started({ runner: "r1" });
    await move(moveOf(id, 1, "asleep"));
    for (const [path, body] of [
      [
        "/session/goal",
        { goal: { repo: "mona/site", number: 8 }, message: "this next" },
      ],
      ["/session/role", { role: null }],
    ] as const) {
      await nextEnqueue({ status: 500 });
      const set = await call(AGENT, await seal("person"), "PUT", path, body);
      expect(set.status, path + JSON.stringify(set.body)).toBe(200);
      expect(
        await inAccount(AGENT, (c) => QueueSql.pending(c.sql, "session/line")),
        path,
      ).toBe(true);
      await runDurableObjectAlarm(stubOf("agent"));
    }
  });

  it("stops the renewed session too when its renewal is ended before its runner heard of it", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const renew = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/session",
      startBody({ fresh: true, goal: null }),
    );
    expect(renew.status).toBe(202);
    // Its job isn't queued yet: the runner's queue knows of no such session.
    await nextEnqueue({ refuse: "no-session" });
    await endIt();
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await stateOf(text(renew.body, "id"))).toBe("ended");
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "stop", session: first },
    });
  });

  it("puts a session back to work though its renewal was itself renewed meanwhile", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const second = text((await start({ fresh: true, goal: null })).body, "id");
    // Its own words: the same start said again is taken as a retry of the second.
    const third = text(
      (await start({ fresh: true, goal: null, message: "Again." })).body,
      "id",
    );
    expect(third).not.toBe(second);
    await move(moveOf(second, 1, "ended", { why: "failed: no answer" }));
    // The third, which the runner's queue refuses, is still starting here: the move comes back later.
    const back = moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED });
    const early = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/moved",
      back,
    );
    expect(early.status).toBe(503);
    await move(moveOf(third, 1, "ended", { why: "failed: refused" }));
    await move(back);
    const after = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + first,
      null,
    );
    expect(after.body).toMatchObject({ id: first, state: "running" });
  });

  it("puts a session that was asleep back to sleep when its renewal didn't start: no word of work, what it waits on kept, its Inbox told", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const until = Date.now() + 60_000;
    await move(moveOf(first, 2, "asleep", { until }));
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status).toBe(202);
    const told = async (): Promise<number> => (await asleepSent()).length;
    const before = await told();
    await move(
      moveOf(text(renew.body, "id"), 1, "ended", {
        why: "failed: no room here",
      }),
    );
    const heard = (await makerHeard()).length;
    await move(moveOf(first, 3, "asleep", { why: Inbound.NOT_RENEWED }));
    expect(await makerHeard()).toHaveLength(heard);
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + first,
      null,
    );
    expect(list.body).toMatchObject({ id: first, state: "asleep" });
    const kept = await runInDurableObject(stubOf("agent"), (_i, state) =>
      state.storage.sql
        .exec("SELECT waitsUntil, wakeRefused FROM Session WHERE id = ?", first)
        .one(),
    );
    expect(kept).toEqual({ waitsUntil: until, wakeRefused: null });
    expect(await told()).toBe(before + 1);
    // Still held until its limit resets, as before its renewal.
    expect(await wakeCheck({})).toEqual({ wake: false, why: "waiting" });
  });

  it("tries once when its person writes while it waits for a Claude limit, and never for an agent (#1049)", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const until = Date.now() + 3 * 86_400_000;
    await move(moveOf(first, 2, "asleep", { until }));
    const waiting = { wake: false, why: "waiting" };
    const wrote = (by: number, at: number) => wakeCheck({ asked: { by, at } });
    const { person } = ACCOUNTS;
    // Written before it slept, or by anybody else: it waits for the date.
    expect(await wrote(person, Date.now() - 60_000)).toEqual(waiting);
    expect(await wrote(ACCOUNTS.stranger, Date.now() + 1000)).toEqual(waiting);
    // Nor for the agent that made it, though it answers to that one too.
    const maker = 1_073_745_066;
    await inAccount(AGENT, (c) =>
      c.sql.exec(
        "UPDATE AgentTree SET chain = ?",
        JSON.stringify([maker, person]),
      ),
    );
    expect(await wrote(maker, Date.now() + 1000)).toEqual(waiting);
    // Its person writes, and then the agent above it, before githost judges either: the person still counts.
    const both = (by: number, on: { repoId: number; number: number } | null) =>
      wakeCheck({
        asked: { by: maker, at: Date.now() + 2000 },
        wrote: [
          { by: maker, at: Date.now() + 2000, on: null },
          { by, at: Date.now() + 1000, on },
        ],
      });
    expect(await both(ACCOUNTS.stranger, null)).toEqual(waiting);
    expect(await both(person, { repoId: 1, number: 7 })).toEqual(waiting);
    expect(await both(person, null)).toMatchObject({ wake: true });
    const at = Date.now() + 1000;
    expect(await wrote(person, at)).toMatchObject({
      wake: true,
      session: first,
    });
    // Refused again: it sleeps until the date Claude gives now, and the same words don't wake it again.
    await move(moveOf(first, 3, "running"));
    await vi.waitUntil(() => Date.now() > at, { timeout: 5000 });
    await move(moveOf(first, 4, "asleep", { until: until + 1000 }));
    expect(await wrote(person, at)).toEqual(waiting);
    expect(await wrote(person, Date.now() + 1000)).toMatchObject({
      wake: true,
    });
  });

  it("renews a session still starting, whose runner never answered, though a plain start over it is busy", async () => {
    await world();
    const first = await started();
    expect((await start({ message: "Another." })).status).toBe(409);
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status, JSON.stringify(renew.body)).toBe(202);
    const second = text(renew.body, "id");
    expect(renew.body).toMatchObject({
      renews: first,
      state: "starting",
      goal: { repo: "mona/site", number: 7 },
    });
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(list.body, "sessions")).toMatchObject([
      { id: second, state: "starting" },
      { id: first, state: "stopping", endedBy: ACCOUNTS.person },
    ]);
    expect(await jobs()).toMatchObject([
      { spec: { kind: "start", session: first } },
      { spec: { kind: "fresh", session: second, ends: first } },
    ]);
    // The new one is live and starting: a plain start over it is still busy.
    expect((await start({ message: "Another." })).status).toBe(409);
  });

  it("an undo of a renew of a session that never started puts it back starting, and a refused renew leaves it so", async () => {
    await world();
    const first = await started();
    // Refused by its runner, the renew fails, and the session it renewed is put back starting.
    await nextEnqueue({ refuse: "busy" });
    const refused = text((await start({ fresh: true, goal: null })).body, "id");
    const sessions = async (): Promise<unknown> =>
      field(
        (await call(AGENT, await seal("person"), "GET", "/session/list", null))
          .body,
        "sessions",
      );
    expect(await sessions()).toMatchObject([
      { id: first, state: "starting" },
      { id: refused, state: "ended", endedWhy: matching(/^failed: /) },
    ]);
  });

  it("resumes the last conversation past starts since that never ran", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    // A start given up before its container came: ended, with no conversation of its own.
    const refused = await started({ resume: true });
    await move(
      moveOf(refused, 1, "ended", {
        why: "githost couldn't run it",
        nativeId: null,
      }),
    );
    const resumed = await start({ resume: true });
    expect(resumed.status).toBe(202);
    expect(resumed.body).toMatchObject({ resumes: first, runner: "r1" });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "resume", resumes: first, native_id: "n-" + first },
    });
    // What the first took in was the refused one's to answer for: it's this one's now (githost#742).
    const next = { to: field(resumed.body, "id") };
    expect(await leftTold()).toMatchObject([
      { sessionId: first, next: { to: refused } },
      { sessionId: first, next },
      { sessionId: refused, next },
    ]);
  });

  /** What the agent's Inbox was told of a session another went on from, oldest first. */
  const leftTold = async (): Promise<unknown[]> => {
    await runDurableObjectAlarm(stubOf("agent"));
    return (await sentTo(env.InboxDomain, "i" + String(AGENT)))
      .filter((x) => x.path === "/left")
      .map((x) => x.body);
  };

  it("a session that goes on because its restart didn't start is heard by its Inbox again (#1018)", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const second = text(
      (await start({ fresh: true, resume: true, goal: null })).body,
      "id",
    );
    // The restart is told as it's asked, before anything of it runs.
    const told = [{ sessionId: first }];
    expect(await leftTold()).toMatchObject(told);
    await move(
      moveOf(second, 1, "ended", {
        why: "failed: it couldn't stop the old one",
        nativeId: null,
      }),
    );
    await move(moveOf(first, 2, "running", { why: Inbound.NOT_RENEWED }));
    const back = [...told, { sessionId: second, next: { to: first } }];
    expect(await leftTold()).toMatchObject(back);

    // What was said at the restart, tried again only now, would have the one at work refused: it isn't said.
    const again = async (): Promise<void> => {
      await inAccount(AGENT, (c) =>
        SessionOps.tellLeft(c, {
          type: "session/left",
          session: first,
          at: 1,
          next: { to: second },
          attempt: 1,
        }),
      );
    };
    await again();
    expect(await leftTold()).toHaveLength(back.length);
    // Nor once it's restarted for good: what it took in is that one's to answer for, not the failed one's.
    await start({
      fresh: true,
      resume: true,
      goal: null,
      message: "Again.",
    });
    const since = (await leftTold()).length;
    expect(since).toBeGreaterThan(back.length);
    await again();
    expect(await leftTold()).toHaveLength(since);
  });

  it("a new conversation is given what was taken in since githost's last copy, the resumed one's before it included", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    await call(AGENT, await seal("person"), "DELETE", "/session", null);
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    const SAID_AT = Date.UTC(2026, 11, 21, 12);
    await inAccount(AGENT, (c) =>
      c.sql
        .exec(
          "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts, lastSaidAt) VALUES (?, ?, 10, 0, 1, ?) " +
            "ON CONFLICT DO UPDATE SET bytes = 10, parts = 1, lastSaidAt = excluded.lastSaidAt RETURNING session",
          AGENT,
          first,
          SAID_AT,
        )
        .toArray(),
    );
    // It went on with that conversation, and its computer was gone before githost had any more of it.
    const second = await started({ resume: true });
    await move(moveOf(second, 1, "running"));
    await laptopReplaced();
    await move(
      moveOf(second, 2, "ended", {
        why: "its computer was removed",
        incident: "computer-removed:r1",
      }),
    );
    const next = await start({ resume: true, goal: null });
    expect(next.body).toMatchObject({ runner: "r3", resumes: null });
    expect((await leftTold()).at(-1)).toMatchObject({
      sessionId: second,
      next: { since: SAID_AT - 2 * 60_000 },
    });
  });

  /** The person's r1 taken off githost, and another computer of theirs, r3, registered. */
  const laptopReplaced = (): Promise<void> =>
    inAccount(ACCOUNTS.person, (context) => {
      const { person } = ACCOUNTS;
      RunnerSql.revoke(
        context.sql,
        { accountId: person, id: "r1" },
        Date.now(),
        "owner",
      );
      RunnerSql.insert(context.sql, {
        accountId: person,
        id: "r3",
        name: "desk",
        kind: "local",
        capacity: 4,
        hash: "hash-r3",
        agentId: null,
        createdBy: person,
      });
    });

  it("a start after its computer was removed begins a new conversation on another, with its goal and role", async () => {
    await world();
    const first = await started({
      runner: "r1",
      role: { role: "lead", program: "mona/program" },
    });
    await move(moveOf(first, 1, "running"));
    await laptopReplaced();
    await move(
      moveOf(first, 2, "ended", {
        why: "its computer was removed",
        incident: "computer-removed:r1",
      }),
    );
    const next = await start({ resume: true, goal: null });
    expect(next.status, JSON.stringify(next.body)).toBe(202);
    expect(next.body).toMatchObject({
      runner: "r3",
      resumes: null,
      goal: { repo: "mona/site", number: 7 },
    });
    expect(await newest()).toMatchObject({
      guide: { role: "lead", program: "mona/program" },
    });
  });

  it("a start after its codespace was deleted begins a new conversation that's told what went with it, and saves nothing there (githost#860)", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Session SET place = 'codespace' WHERE id = ?", first);
    });
    await laptopReplaced();
    const deleted = {
      why: "person" as const,
      at: 9,
      found: {
        lookedAt: 7,
        commits: 1,
        files: 0,
        stashes: 0,
        loose: 2,
        whole: true,
      },
    };
    const ends = moveOf(first, 2, "ended", {
      why: "its codespace was deleted",
      cause: "codespace-deleted",
      deleted,
    });
    expect(Inbound.isSessionMovedMessage(ends)).toBe(true);
    await move(ends);
    expect(await newest()).toMatchObject({
      state: "ended",
      stopCause: "codespace-deleted",
      deletedWith: deleted,
    });
    const next = await start({ resume: true, goal: null });
    expect(next.status, JSON.stringify(next.body)).toBe(202);
    expect(next.body).toMatchObject({
      runner: "r3",
      resumes: null,
      goal: { repo: "mona/site", number: 7 },
    });
    await runDurableObjectAlarm(stubOf("agent"));
    const asked = (await sentTo(env.RunnerQueueDomain, "rr3")).filter(
      (x) => x.path === "/jobs",
    );
    const from = field(asked.at(-1)?.body, "spec", "moved_from");
    expect(from).toMatchObject({ session: first, deleted });
    expect(field(from, "saves")).toBeUndefined();
    expect(
      await inAccount(
        AGENT,
        (c) =>
          SessionSql.select(c.sql, { accountId: AGENT, id: first })
            ?.retiredWork,
      ),
    ).toBeNull();
  });

  it("a resume whose computer is offline begins a new conversation on another that's on, and says why (githost#237)", async () => {
    await world();
    const first = await started({
      runner: "r1",
      role: { role: "lead", program: "mona/program" },
    });
    await move(moveOf(first, 1, "running"));
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    // r1 last heard from a day ago; desk, r3, on now.
    await inAccount(ACCOUNTS.person, (context) => {
      const { person } = ACCOUNTS;
      RunnerSql.touch(
        context.sql,
        { accountId: person, id: "r1" },
        Date.now() - 24 * 3600_000,
      );
      RunnerSql.insert(context.sql, {
        accountId: person,
        id: "r3",
        name: "desk",
        kind: "local",
        capacity: 4,
        hash: "hash-r3",
        agentId: null,
        createdBy: person,
      });
      RunnerSql.touch(context.sql, { accountId: person, id: "r3" }, Date.now());
    });
    const next = await start({ resume: true });
    expect(next.status, JSON.stringify(next.body)).toBe(202);
    expect(next.body).toMatchObject({
      runner: "r3",
      resumes: null,
      overflowed: "offline",
    });
    expect(await newest()).toMatchObject({
      runner: "r3",
      overflowed: "offline",
      guide: { role: "lead", program: "mona/program" },
    });
  });

  /** As if its computer had been found offline `ms` earlier. */
  const offlineFor = async (id: string, ms: number): Promise<void> => {
    await inAccount(AGENT, (c) => {
      c.sql
        .exec(
          "UPDATE Session SET since = since - ?, offlineAt = offlineAt - ? WHERE accountId = ? AND id = ? RETURNING id",
          ms,
          ms,
          AGENT,
          id,
        )
        .toArray();
    });
  };

  /** How long after a computer left githost gives up what ran there. */
  const GIVEN_UP_AFTER = 5 * 60_000;

  /**
   * A session started on r1 by the person, running, then asleep as its computer went offline: `ago` ago, else
   * long enough that it needn't wait for it any more.
   */
  const lostOnLaptop = async (ago = 15 * 60_000): Promise<string> => {
    const id = await started({
      runner: "r1",
      role: { role: "lead", program: "mona/program" },
    });
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "machine-lost: laptop went offline",
        incident: "runner-lost:r1:" + String(Date.now() - GIVEN_UP_AFTER),
      }),
    );
    await offlineFor(id, ago);
    return id;
  };

  /** What its sessions' list says of the computer it waits for. */
  const lostSaid = async (): Promise<unknown> => {
    const { body } = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    return Reflect.get(Object(body), "lost");
  };

  /** Its queue's turn to move it, and what that sent. */
  const moveAsker = (session: string) => {
    const sent: unknown[] = [];
    const ask = async (): Promise<void> => {
      await inAccount(AGENT, async (c) => {
        const { WakeQueue } = c.env;
        const kept = new Proxy(WakeQueue, {
          get(target, prop): unknown {
            if (prop === "send")
              return async (m: unknown) => {
                sent.push(m);
                await Promise.resolve();
              };
            const value: unknown = Reflect.get(target, prop);
            return value;
          },
        });
        await SessionOps.askMove(
          { ...c, env: { ...c.env, WakeQueue: kept } },
          { session },
        );
      });
    };
    return { sent, ask };
  };

  it("names a person's computer that's offline to that person alone (githost#994)", async () => {
    await world();
    await lostOnLaptop(60_000);
    await runInDurableObject(
      env.RunnerQueueDomain.getByName("rr1"),
      (_i, state) =>
        state.storage.put("placement", {
          online: false,
          room: 2,
          cannotStart: null,
          gone: { name: "laptop", at: 1_000 },
        }),
    );
    const read = async (as: FixtureAccount): Promise<unknown> =>
      (await call(AGENT, await seal(as), "GET", "/session/list", null)).body;
    const computer = { account: ACCOUNTS.person, computer: "laptop" };
    expect(await read("person")).toMatchObject({
      lost: computer,
      offline: computer,
      sessions: [{ wakeRefused: "machine-lost: laptop went offline" }],
    });
    // The agent itself hears whose it is, and that it's gone.
    const unnamed = { ...computer, computer: null };
    const heard = await read("agent");
    expect(heard).toMatchObject({
      lost: unnamed,
      offline: unnamed,
      sessions: [{ wakeRefused: "machine-lost: its computer went offline" }],
    });
    expect(JSON.stringify(heard)).not.toContain("laptop");
    // One whose name is in githost's own words too: kept back all the same.
    for (const [why, unnamed] of [
      [
        "machine-lost: machine went offline",
        "machine-lost: its computer went offline",
      ],
      [
        "machine was stopped by its person",
        "its computer was stopped by its person",
      ],
    ] as const) {
      await inAccount(AGENT, (c) =>
        c.sql.exec("UPDATE Session SET wakeRefused = ?", why),
      );
      expect(await read("person")).toMatchObject({
        sessions: [{ wakeRefused: why }],
      });
      expect(await read("agent")).toMatchObject({
        sessions: [{ wakeRefused: unnamed }],
      });
      expect(
        await inAccount(
          AGENT,
          (c) => SessionOps.currentSession(c)?.wakeRefused,
        ),
      ).toBe(unnamed);
    }
  });

  it("something that wakes an agent whose computer has just gone offline waits for it 15 minutes, then moves it, as woken by whoever did (githost#237)", async () => {
    await world();
    const lost = await lostOnLaptop(60_000);
    await laptopGone(true);
    // Nothing has woken it: it only waits.
    expect(await lostSaid()).toMatchObject({
      computer: "laptop",
      movesAt: null,
    });
    const woken = { authors: [ACCOUNTS.person] };
    expect(await wakeCheck(woken)).toMatchObject({
      wake: true,
      runner: "r1",
      session: lost,
    });
    expect(await wakeCheck(woken)).toMatchObject({ wake: true, session: lost });
    const { offlineAt } = await inAccount(AGENT, (c) => {
      const s = SessionSql.select(c.sql, { accountId: AGENT, id: lost });
      if (s === undefined) throw new Error("gone");
      return s;
    });
    expect(await lostSaid()).toEqual({
      account: ACCOUNTS.person,
      computer: "laptop",
      // Both from when the computer left, not from when githost gave the session up (githost#926).
      since: offlineAt,
      movesAt: (offlineAt ?? 0) + 15 * 60_000,
    });
    // The wake waits in the gone computer's queue: `lost` says it all, so nobody is asked to turn that computer on.
    expect(
      (
        await call(
          AGENT,
          await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
          "PUT",
          "/session/machine-ask",
          {
            ask: {
              account: ACCOUNTS.person,
              on: "computer",
              reason: "offline",
              runner: { name: "laptop", displayName: "laptop" },
              at: Date.now(),
            },
          },
        )
      ).status,
    ).toBe(204);
    const waiting = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(waiting.body, "held")).toBeNull();
    // Its own queue asks again once, then, and not before.
    const { sent, ask } = moveAsker(lost);
    await ask();
    expect(sent).toEqual([]);
    await offlineFor(lost, 15 * 60_000);
    await ask();
    expect(sent).toEqual([
      expect.objectContaining({
        kind: "wake",
        agentId: AGENT,
        authors: [ACCOUNTS.person],
      }),
    ]);
    expect(sent.every(Inbound.isWakeQueueMessage)).toBe(true);
    expect(await wakeCheck(woken)).toEqual({ wake: false, why: "started" });
    expect(await newest()).toMatchObject({
      runner: "r3",
      wokenBy: ACCOUNTS.person,
    });
    expect(await lostSaid()).toBeNull();
    // It moved: asked again, there's nothing to move.
    await ask();
    expect(sent).toHaveLength(1);
  });

  it("an agent already asleep as its computer went is moved once something wakes it, and its maker isn't told it stopped (githost#926)", async () => {
    await world();
    const id = await started({ runner: "r1" });
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    await offlineFor(id, 24 * 3600_000);
    await laptopGone(true);
    const gone = { name: "laptop", at: 1_000 };
    await runInDurableObject(
      env.RunnerQueueDomain.getByName("rr1"),
      async (_i, state) => {
        await state.storage.put("placement", {
          online: false,
          room: 2,
          cannotStart: null,
          gone,
        });
      },
    );
    const said = async (): Promise<unknown> => {
      const { body } = await call(
        AGENT,
        await seal("person"),
        "GET",
        "/session/list",
        null,
      );
      return Reflect.get(Object(body), "offline");
    };
    // Nothing has woken it, and its page can say why a message will wait.
    expect(await said()).toEqual({
      account: ACCOUNTS.person,
      computer: "laptop",
      since: 1_000,
    });
    expect(await lostSaid()).toBeNull();
    // Woken, and its computer's queue says why nothing came of that.
    await move(
      moveOf(id, 3, "asleep", {
        why: "machine-lost: laptop went offline",
        incident: "runner-lost:r1:1000",
      }),
    );
    // Since the computer left, not since the agent went to rest.
    expect(await lostSaid()).toMatchObject({
      computer: "laptop",
      since: 1_000,
    });
    const owed = await inAccount(AGENT, (c) =>
      c.sql
        .exec<{ payload: string }>("SELECT payload FROM actor_queue")
        .toArray()
        .map((r) => r.payload),
    );
    expect(owed.filter((p) => p.includes("went offline. "))).toEqual([]);
    expect(await wakeCheck({ authors: [ACCOUNTS.person] })).toEqual({
      wake: false,
      why: "started",
    });
    expect(await newest()).toMatchObject({ runner: "r3" });
    expect(await said()).toBeNull();
  });

  it("one still open says that its computer is offline, before it's put to sleep for that (githost#926)", async () => {
    await world();
    const id = await started({ runner: "r1" });
    await move(moveOf(id, 1, "running"));
    const said = async (
      online: boolean,
      gone: { name: string; at: number } | null,
    ): Promise<unknown> => {
      await runInDurableObject(
        env.RunnerQueueDomain.getByName("rr1"),
        (_i, state) =>
          state.storage.put("placement", {
            online,
            room: 2,
            cannotStart: null,
            gone,
          }),
      );
      const { body } = await call(
        AGENT,
        await seal("person"),
        "GET",
        "/session/list",
        null,
      );
      return Reflect.get(Object(body), "offline");
    };
    expect(await said(true, null)).toBeNull();
    expect(await said(false, { name: "laptop", at: 1_000 })).toEqual({
      account: ACCOUNTS.person,
      computer: "laptop",
      since: 1_000,
    });
  });

  it("one written to while its computer is offline is never called unheard: a restart would do nothing (githost#926)", async () => {
    await world();
    const id = await started({ runner: "r1" });
    await move(moveOf(id, 1, "running"));
    await longUp();
    const online = async (is: boolean): Promise<void> => {
      await runInDurableObject(
        env.RunnerQueueDomain.getByName("rr1"),
        (_i, state) =>
          state.storage.put("placement", {
            online: is,
            room: 2,
            cannotStart: null,
            gone: is ? null : { name: "laptop", at: 1_000 },
          }),
      );
    };
    const state = async (): Promise<string> =>
      (await inAccount(AGENT, (c) => SessionOps.compactOf(c))).state;
    const written = Date.now();
    await wakeCheck({ at: written });
    // Nobody can know yet whether the computer is there, so nothing is said.
    expect(await state()).toBe("running");
    const [look] = await inAccount(AGENT, (c) =>
      c.sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = 'session/coming-up'",
        )
        .toArray(),
    );
    expect(look?.scheduled).toBeGreaterThanOrEqual(
      written + Session.COMPUTER_SILENT_MS,
    );
    await online(false);
    await lookNow();
    expect(await state()).toBe("running");
    // Written to again with the computer back, and still nothing takes it: now a restart is what helps.
    await online(true);
    await wakeCheck({ at: Date.now() + 1 });
    await lookNow();
    expect(await state()).toBe("unheard");
  });

  it("its home is told it waits for its computer, not that it stopped, and that it rests once the computer is back (githost#944)", async () => {
    await world();
    const id = await started({ runner: "r1" });
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "machine-lost: laptop went offline",
        cause: "machine-lost",
        incident: "runner-lost:r1:1000",
      }),
    );
    const last = async (): Promise<unknown> => (await runEvents()).at(-1);
    expect(await last()).toMatchObject({
      state: "asleep",
      cause: "machine-lost",
      // It waits for that computer, and nothing stopped it.
      stopped: null,
      offline: { account: ACCOUNTS.person, computer: "laptop", since: 1_000 },
    });
    // Written to since, its wake is held in that computer's queue: that asks nobody for anything (githost#926).
    const held = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "PUT",
      "/session/machine-ask",
      {
        ask: {
          account: ACCOUNTS.person,
          on: "computer",
          reason: "offline",
          runner: { name: "laptop", displayName: "laptop" },
          at: Date.now(),
        },
      },
    );
    expect(held.status).toBe(204);
    expect(await last()).toMatchObject({
      offline: { computer: "laptop" },
      asks: null,
      asksOn: null,
    });
    const back = async (runner: string, leftAt: number): Promise<void> => {
      const { status } = await call(
        AGENT,
        await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
        "POST",
        "/session/back",
        {
          kind: "runner/back",
          agentId: AGENT,
          runner,
          ownerId: ACCOUNTS.person,
          name: "laptop",
          leftAt,
          at: 2_000,
        },
      );
      expect(status).toBe(204);
    };
    // Another computer's return says nothing of it, nor does this one's from before it went again.
    await back("r3", 1_000);
    await back("r1", 999);
    expect(await last()).toMatchObject({ offline: { computer: "laptop" } });
    await back("r1", 1_000);
    expect(await last()).toMatchObject({
      state: "asleep",
      cause: null,
      stopped: null,
      offline: null,
    });
    expect(await newest()).toMatchObject({ id, wakeRefused: null });
  });

  it("its maker hears its computer went offline only where that cut something off (githost#944)", async () => {
    const lead = AGENT + 1;
    for (const [activity, waits, tells] of [
      ["working", null, true],
      ["idle", null, false],
      // Between turns, with a build it started still running there.
      ["idle", "started", true],
    ] as const) {
      await world();
      const id = await started({ runner: "r1" });
      await move(moveOf(id, 1, "running"));
      await inAccount(AGENT, (c) => {
        const now = Date.now();
        // Another agent made it, on the person's own computer: they hear too.
        c.sql.exec(
          "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ?",
          lead,
          JSON.stringify([lead, ACCOUNTS.person]),
          AGENT,
        );
        c.sql
          .exec(
            "UPDATE Session SET activity = ?, activityWaits = ?, activitySince = ?, activityAt = ? WHERE id = ? RETURNING id",
            activity,
            waits,
            now,
            now,
            id,
          )
          .toArray();
      });
      await move(
        moveOf(id, 2, "asleep", {
          why: "machine-lost: laptop went offline",
          incident: "runner-lost:r1:1000",
        }),
      );
      const owed = await inAccount(AGENT, (c) =>
        Session.owedOf(SessionSql.selectState(c.sql, AGENT)?.owed ?? null).map(
          (o) => [o.to, o.title],
        ),
      );
      const title = "laptop went offline. mona/scout goes on when it's back";
      expect(owed, activity + String(waits)).toEqual(
        tells
          ? [
              [ACCOUNTS.person, title],
              [lead, title],
            ]
          : [],
      );
    }
  });

  it("nothing is moved when its computer came back and went again, and nothing woke it since", async () => {
    await world();
    const lost = await lostOnLaptop(60_000);
    await laptopGone(true);
    await wakeCheck({ authors: [ACCOUNTS.person] });
    await inAccount(AGENT, (c) => {
      c.sql
        .exec(
          "UPDATE Session SET since = since - 900000, wokenAt = since - 900001 WHERE id = ? RETURNING id",
          lost,
        )
        .toArray();
    });
    const { sent, ask } = moveAsker(lost);
    await ask();
    expect(sent).toEqual([]);
    expect(await newest()).toMatchObject({ id: lost, state: "asleep" });
  });

  it("its person's Start waits too, unless it names somewhere else or gives it something new (githost#237)", async () => {
    await world();
    const lost = await lostOnLaptop(60_000);
    await laptopGone(true);
    const bare = { goal: null, message: null, role: undefined };
    const waits = await start(bare);
    expect(waits.status, JSON.stringify(waits.body)).toBe(202);
    expect(waits.body).toMatchObject({ id: lost, waits: "offline" });
    expect(await lostSaid()).toMatchObject({
      movesAt: expect.any(Number) as number,
    });
    const told = await start({ ...bare, message: "Read the logs." });
    expect(told.status).toBe(409);
    expect(told.body).toMatchObject({ type: "waits-for-computer" });
    expect(text(told.body, "message")).toContain("name where in `runner`");
    const named = await start({ ...bare, runner: "r3" });
    expect(named.status, JSON.stringify(named.body)).toBe(202);
    expect(named.body).toMatchObject({ runner: "r3" });
  });

  it("a start that doesn't wait moves it at once wherever it may go, and says so where that's nowhere (githost#470)", async () => {
    await world();
    const lost = await lostOnLaptop(60_000);
    await laptopGone(false);
    const bare = { goal: null, message: null, role: undefined, wait: false };
    const nowhere = await start(bare);
    expect(nowhere.status).toBe(409);
    expect(nowhere.body).toMatchObject({ type: "waits-for-computer" });
    expect(await newest()).toMatchObject({ id: lost, state: "asleep" });
    await laptopGone(true);
    const moved = await start(bare);
    expect(moved.status, JSON.stringify(moved.body)).toBe(202);
    expect(moved.body).toMatchObject({ runner: "r3", overflowed: "offline" });
    expect(await newest()).toMatchObject({
      guide: { role: "lead", program: "mona/program" },
      goal: { repo: "mona/site", number: 7 },
    });
    expect(await lostSaid()).toBeNull();
  });

  it("an agent on a computer its person stopped stays there, unless a start names somewhere else (githost#237)", async () => {
    await world();
    const id = await started({ runner: "r1" });
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", { why: "laptop was stopped by its person" }),
    );
    await offlineFor(id, 60 * 60_000);
    await laptopGone(true);
    const bare = { goal: null, message: null, role: undefined };
    const woken = { authors: [ACCOUNTS.person] };
    expect(await wakeCheck(woken)).toMatchObject({ wake: true, runner: "r1" });
    expect((await start(bare)).body).toMatchObject({ type: "busy" });
    const back = await start({ ...bare, runner: "r1" });
    expect(back.body).toMatchObject({ type: "waits-for-computer" });
    expect(await newest()).toMatchObject({ id, state: "asleep" });
    const named = await start({ ...bare, runner: "r3" });
    expect(named.status, JSON.stringify(named.body)).toBe(202);
    expect(named.body).toMatchObject({ runner: "r3", resumes: null });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "stop", session: id },
    });
  });

  it("a start that doesn't wait leaves a computer its person stopped, for wherever else it may go (githost#470)", async () => {
    await world();
    const id = await started({ runner: "r1" });
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", { why: "laptop was stopped by its person" }),
    );
    await laptopGone(true);
    const moved = await start({
      goal: null,
      message: null,
      role: undefined,
      wait: false,
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(202);
    expect(moved.body).toMatchObject({ runner: "r3", resumes: null });
  });

  it("an agent asleep on a computer that's gone starts on another when started, and its old session stops there once it's back (githost#237)", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(true);
    const next = await start({});
    expect(next.status, JSON.stringify(next.body)).toBe(202);
    expect(next.body).toMatchObject({
      runner: "r3",
      resumes: null,
      overflowed: "offline",
    });
    expect(await newest()).toMatchObject({
      runner: "r3",
      guide: { role: "lead", program: "mona/program" },
      goal: { repo: "mona/site", number: 7 },
    });
    const old = await inAccount(AGENT, (c) =>
      SessionSql.select(c.sql, { accountId: AGENT, id: lost }),
    );
    expect(old).toMatchObject({ state: "stopping" });
    // Its stop waits in the gone computer's queue, so what it hadn't pushed goes when it's back.
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "stop", session: lost },
    });
    // Its computer is back and ends it: it moved, and nobody stopped it, on the page or in that terminal.
    expect(
      Reflect.get(Object((await jobs()).at(-1)), "spec"),
    ).not.toHaveProperty("by");
    await move(
      moveOf(lost, 9, "ended", {
        why: "stopped by githost",
        cause: "stopped",
      }),
    );
    const ended = await inAccount(AGENT, (c) =>
      SessionSql.select(c.sql, { accountId: AGENT, id: lost }),
    );
    expect(ended).toMatchObject({
      state: "ended",
      endedBy: null,
      stopCause: "moved",
      endedWhy: "moved: its computer was offline",
    });
  });

  it("the computer an agent was moved off is back: the agent at work elsewhere, and its person, hear where its work there is", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(true);
    expect(await wakeCheck({})).toEqual({ wake: false, why: "started" });
    const about = async (
      to: number,
      kind: string,
    ): Promise<{ readonly subject: unknown; readonly settled: unknown }[]> =>
      (await sentTo(env.InboxDomain, "i" + String(to)))
        .filter((s) => String(field(s.body, "event")).startsWith(kind + ":"))
        .map((s) => ({
          subject: field(s.body, "subject"),
          settled: field(s.body, "settled"),
        }));
    const [went] = await about(ACCOUNTS.person, "lost-moved");
    const branch = "ended/mona/scout/20261223T170400Z in mona/site";
    await move(
      moveOf(lost, 9, "ended", {
        why: "stopped by githost",
        cause: "stopped",
        kept: [
          {
            repo: "site",
            repository: "mona/site",
            ref: "ended/mona/scout/20261223T170400Z",
            sha: "0".repeat(40),
            result: null,
            notes: [],
          },
        ],
      }),
    );
    expect(await about(AGENT, "left-work")).toMatchObject([
      {
        subject: {
          title:
            "What you hadn't pushed on laptop, where you worked before, is saved, and not merged anywhere: " +
            branch,
        },
      },
    ]);
    // In place of the line that said it would be.
    expect(await about(ACCOUNTS.person, "moved-saved")).toMatchObject([
      {
        subject: {
          id: field(went, "subject", "id"),
          title:
            "laptop is back, and what mona/scout hadn't pushed there is saved, and not merged anywhere: " +
            branch,
          url: "/agents/mona/scout/sessions/" + lost,
        },
        settled: false,
      },
    ]);
    expect(await newest()).toMatchObject({ runner: "r3" });
  });

  it("moved, an agent has the repositories it was started with, and its old computer is told it moved", async () => {
    await world();
    const lost = await started({
      runner: "r1",
      // Its goal is in mona/site, which another of that name would keep out of its folder.
      repos: ["mona/tools", "hubot/site"],
    });
    await move(moveOf(lost, 1, "running"));
    await move(
      moveOf(lost, 2, "asleep", {
        why: "machine-lost: laptop went offline",
        incident: "runner-lost:r1:1000",
      }),
    );
    await offlineFor(lost, 15 * 60_000);
    await laptopGone(true);
    expect(await wakeCheck({})).toEqual({ wake: false, why: "started" });
    // Its start goes to desk, from its own queue (session/prepare), and its stop to laptop.
    await runDurableObjectAlarm(
      env.AccountDomain.getByName("a" + String(AGENT)),
    );
    const began = (await sentTo(env.RunnerQueueDomain, "rr3"))
      .filter((s) => s.method === "POST" && s.path === "/jobs")
      .map((s) => field(s.body, "spec"));
    expect(began.at(-1)).toMatchObject({
      kind: "start",
      repos: [
        { url: matching(/\/mona\/site\.git$/) },
        { url: matching(/\/mona\/tools\.git$/) },
      ],
    });
    expect(field(began.at(-1), "repos")).toHaveLength(2);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "stop", session: lost, moved: true },
    });
  });

  it("the computer an agent was moved off is back, and its save left files out: both hear that those are only there", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(true);
    await wakeCheck({});
    await move(
      moveOf(lost, 9, "ended", {
        why: "stopped by githost",
        cause: "stopped",
        kept: [
          {
            repo: "site",
            repository: "mona/site",
            ref: "ended/mona/scout/1",
            sha: "0".repeat(40),
            result: null,
            notes: ["2 file(s) left out"],
            leftOut: 2,
          },
          {
            repo: "docs",
            ref: null,
            sha: null,
            result: "nothing",
            notes: [],
            leftOut: 1,
          },
        ],
      }),
    );
    const told = async (to: number, kind: string): Promise<unknown> =>
      (await sentTo(env.InboxDomain, "i" + String(to)))
        .map((s) => s.body)
        .filter((b) => String(field(b, "event")).startsWith(kind + ":"))
        .at(-1);
    expect(field(await told(AGENT, "left-work"), "subject", "title")).toContain(
      "in mona/site. 3 files couldn't be saved, and are only in your folder there",
    );
    const said = await told(ACCOUNTS.person, "moved-saved");
    expect(said).toMatchObject({ settled: false });
    expect(field(said, "subject", "title")).toContain(
      "in mona/site. 3 files couldn't be saved, and are only in its folder there",
    );
  });

  it("the computer an agent was moved off is back with nothing to save: its person's line about the move is done", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(true);
    await wakeCheck({});
    await move(
      moveOf(lost, 9, "ended", {
        why: "stopped by githost",
        cause: "stopped",
        kept: [],
      }),
    );
    const said = (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .map((s) => s.body)
      .filter((b) => String(field(b, "event")).startsWith("moved-saved:"));
    expect(said).toMatchObject([{ settled: true }]);
  });

  it("an agent asleep on a computer that's gone keeps its session when the start elsewhere fails after the pick", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(true);
    const before = (await jobs()).length;
    // A size is for githost's container, and the pick put it on desk: refused after the pick.
    const refused = await start({ size: "standard-4" });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ type: "no-size" });
    expect(await newest()).toMatchObject({ id: lost, state: "asleep" });
    expect((await jobs()).slice(before)).toEqual([]);
  });

  /** As if the agent's stopping session had begun to stop `ms` earlier. */
  const stoppedEarlier = async (id: string, ms: number): Promise<void> => {
    await inAccount(AGENT, (c) => {
      c.sql
        .exec(
          "UPDATE Session SET since = since - ?, stopsBy = stopsBy - ? WHERE accountId = ? AND id = ? RETURNING id",
          ms,
          ms,
          AGENT,
          id,
        )
        .toArray();
    });
  };

  it("a computer that's back within the day gets the token to push its old session's work with, and it stands", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(true);
    expect((await start({})).status).toBe(202);
    const asked = async (): Promise<unknown> =>
      (
        await call(
          AGENT,
          await runnerSeal("r1", "person"),
          "GET",
          "/session/token?session=" + lost,
          null,
        )
      ).body;
    const verified = (token: string): Promise<{ status: number }> =>
      call(AGENT, token, "POST", "/verify", {
        aud: ["auth"],
        rid: "test",
        meter: null,
      });
    // Past the hour an ordinary stop has, and still waiting.
    await stoppedEarlier(lost, 23 * 3600_000);
    await inAccount(AGENT, (c) => SessionOps.tellStop(c, { session: lost }));
    const held = text(await asked(), "token");
    expect((await verified(held)).status).toBe(200);
    await stoppedEarlier(lost, 3600_000);
    expect(await asked()).toEqual({ refused: "ended" });
    expect((await verified(held)).status).toBe(401);
  });

  it("stopping the agent leaves the session it left on a gone computer its day: a stop isn't a revoke", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(true);
    expect((await start({})).status).toBe(202);
    const kept = (): Promise<number | null | undefined> =>
      inAccount(
        AGENT,
        (c) =>
          SessionSql.select(c.sql, { accountId: AGENT, id: lost })?.stopsBy,
      );
    const before = await kept();
    expect(before).toBeGreaterThan(Date.now() + 23 * 3600_000);
    const person = await seal("person");
    expect(
      (await call(AGENT, person, "PUT", "/stop", { why: "enough" })).status,
    ).toBeLessThan(300);
    expect(await kept()).toBe(before);
    await stoppedEarlier(lost, 2 * 3600_000);
    expect(
      (
        await call(
          AGENT,
          await runnerSeal("r1", "person"),
          "GET",
          "/session/token?session=" + lost,
          null,
        )
      ).body,
    ).toHaveProperty("token");
  });

  it("a session that came back from a computer going offline has only the hour once it's stopped", async () => {
    await world();
    const id = await lostOnLaptop();
    await move(moveOf(id, 3, "running"));
    const seal = await runnerSeal("r1", "person");
    await inAccount(AGENT, (c) => {
      SessionSql.move(
        c.sql,
        { accountId: AGENT, id },
        "stopping",
        Date.now() - Session.LAST_HOUR_MS,
        {},
      );
    });
    expect(
      (await call(AGENT, seal, "GET", "/session/token?session=" + id, null))
        .body,
    ).toEqual({ refused: "ended" });
  });

  it("a session left on a computer that's gone ends a day on, with its token, if the computer hasn't come back", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(true);
    expect((await start({})).status).toBe(202);
    await stoppedEarlier(lost, 24 * 3600_000);
    await inAccount(AGENT, (c) => SessionOps.tellStop(c, { session: lost }));
    await owedSent();
    const old = await inAccount(AGENT, (c) =>
      SessionSql.select(c.sql, { accountId: AGENT, id: lost }),
    );
    expect(old).toMatchObject({ state: "ended" });
    expect(old?.endedWhy).toContain("didn't come back within a day");
    // Its person hears where the work it hadn't pushed is: its stop still waits on laptop, but with its
    // token ended, githostd keeps the folder there and pushes nothing.
    const told = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    ).filter((x) => x.path === "/deliver");
    expect(told.at(-1)?.body).toMatchObject({
      subject: {
        title:
          "mona/scout's session on laptop ended without pushing what it hadn't pushed, since laptop didn't come back within a day: that work is only in the agent's folder there",
      },
    });
  });

  it("an agent asleep on a computer that's gone, with nowhere else it may go, waits there and says so; back, it's busy as ever", async () => {
    await world();
    await lostOnLaptop();
    await laptopGone(false);
    const waits = await start({});
    expect(waits.status).toBe(409);
    expect(waits.body).toMatchObject({ type: "waits-for-computer" });
    expect(text(waits.body, "message")).toContain("laptop");
    await runInDurableObject(
      env.RunnerQueueDomain.getByName("rr1"),
      async (_i, state) => {
        await state.storage.put("placement", {
          online: true,
          room: 2,
          cannotStart: null,
          gone: null,
        });
      },
    );
    const back = await start({});
    expect(back.status).toBe(409);
    expect(back.body).toMatchObject({ type: "busy" });
  });

  it("a message to an agent asleep on a computer that's gone starts it on another, as whoever started it (githost#237)", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(true);
    expect(await wakeCheck({})).toEqual({ wake: false, why: "started" });
    expect(await newest()).toMatchObject({
      runner: "r3",
      overflowed: "offline",
      startedBy: ACCOUNTS.person,
    });
    const old = await inAccount(AGENT, (c) =>
      SessionSql.select(c.sql, { accountId: AGENT, id: lost }),
    );
    expect(old).toMatchObject({ state: "stopping" });
  });

  it("its person's wake, for an agent asleep on a computer that's gone, starts it on another; with nowhere else, it's woken there (githost#237)", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(true);
    const before = (await jobs()).length;
    const calls = await counted(await seal("person"), (a) =>
      SessionOps.wakeSession(a, Date.now()),
    );
    // The gone computer's queue asked, and the owner's pick (with the starter's login from the
    // directory, not counted here); no wake. A starter in an organization, or an agent, adds their
    // standing (1 or 2), and one that may run on githost its container (1): within the route's ceiling.
    // Then its person told where it went, and why (1).
    expect(calls).toEqual([
      "rr1",
      "a" + String(ACCOUNTS.person),
      "i" + String(ACCOUNTS.person),
    ]);
    expect(await makerHeard()).toContain(
      "mona/scout runs on another of your computers now, since laptop went offline, in a new conversation. What it hadn't pushed is saved when laptop is back with githost-runner running.",
    );
    expect(await newest()).toMatchObject({
      runner: "r3",
      overflowed: "offline",
      startedBy: ACCOUNTS.person,
      wokenBy: ACCOUNTS.person,
    });
    const old = await inAccount(AGENT, (c) =>
      SessionSql.select(c.sql, { accountId: AGENT, id: lost }),
    );
    expect(old).toMatchObject({ state: "stopping" });
    // No wake of the old one on the gone computer: only its stop.
    expect(
      (await jobs())
        .slice(before)
        .filter((j) => JSON.stringify(j).includes('"kind":"wake"')),
    ).toEqual([]);
  });

  it("its person's wake, for an agent asleep on a computer that's gone with nowhere else, wakes it there", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(false);
    const woke = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/session/wake",
      null,
    );
    expect(woke.status, JSON.stringify(woke.body)).toBeLessThan(300);
    expect(await newest()).toMatchObject({ id: lost, state: "asleep" });
    expect(JSON.stringify((await jobs()).at(-1))).toContain(lost);
  });

  it("a message to an agent asleep on a computer that's gone, with nowhere else, wakes it there", async () => {
    await world();
    const lost = await lostOnLaptop();
    await laptopGone(false);
    expect(await wakeCheck({})).toMatchObject({ wake: true, runner: "r1" });
    expect(await newest()).toMatchObject({ id: lost, state: "asleep" });
  });

  it("a stopped session's computer removed since is passed over, unless it's the one asked for", async () => {
    await world();
    const first = await started({
      runner: "r1",
      role: { role: "lead", program: "mona/program" },
    });
    await move(moveOf(first, 1, "running"));
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    await laptopReplaced();
    const there = await start({ resume: true, runner: "r1" });
    expect(there.status).toBe(422);
    expect(there.body).toMatchObject({ type: "no-runner" });
    const next = await start({ resume: true });
    expect(next.status, JSON.stringify(next.body)).toBe(202);
    expect(next.body).toMatchObject({ runner: "r3", resumes: null });
    expect(await newest()).toMatchObject({
      guide: { role: "lead", program: "mona/program" },
    });
  });

  it("a renew its runner refuses puts the renewed session back, asleep", async () => {
    await world();
    const first = await started();
    await move(moveOf(first, 1, "running"));
    await nextEnqueue({ refuse: "busy" });
    const second = text((await start({ fresh: true })).body, "id");
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(list.body, "sessions")).toMatchObject([
      { id: first, state: "asleep" },
      { id: second, state: "ended", endedWhy: matching(/^failed: /) },
    ]);
    // Its Inbox hears that it goes on itself, whatever it was told at the start (githost#1018), and then that it
    // sleeps: a message that came for the second is judged now, and wakes it.
    await leftTold();
    expect(
      (await sentTo(env.InboxDomain, "i" + String(AGENT)))
        .filter((x) => x.path === "/left" || x.path === "/asleep")
        .slice(-2),
    ).toMatchObject([
      { path: "/left", body: { sessionId: second, next: { to: first } } },
      { path: "/asleep", body: { sessionId: first } },
    ]);
  });

  it("leaves the timers its renewal's Claude Code holds to that one when the old session ends", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const second = text((await start({ fresh: true, goal: null })).body, "id");
    const its = await principalSeal("agent", "session", false, second);
    // Its timers are kept only while it's on githost's own machines.
    await inAccount(AGENT, (c) =>
      c.sql.exec("UPDATE Session SET place = 'githost' WHERE id = ?", second),
    );
    const kept = await call(AGENT, its, "PUT", "/timers", {
      process: "p2",
      live: null,
      timers: [
        {
          id: "one",
          words: "Read the tide tables.",
          cron: "53 * * * *",
          every: "Every hour",
          repeats: true,
          dueAt: Date.now() + 3_600_000,
        },
      ],
      gone: [],
    });
    expect(kept).toMatchObject({ status: 200, body: { moved: false } });
    await move(moveOf(first, 2, "ended", { why: "renewed" }));
    await move(moveOf(second, 1, "running"));
    expect(
      await inAccount(AGENT, (c) =>
        c.sql.exec<{ held: number }>("SELECT held FROM Timer").toArray(),
      ),
    ).toEqual([{ held: 1 }]);
  });
});

describe("stopping", () => {
  it("takes its runner's stopping, with who asked, when that person stopped everything on its computer (githost#245)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "stopping", { by: ACCOUNTS.person }));
    expect(await newest()).toMatchObject({
      id,
      state: "stopping",
      endedBy: ACCOUNTS.person,
    });
    // Its end, its work pushed: stopped by that person, as a stop on its own page says.
    await move(moveOf(id, 3, "ended", { why: "stopped" }));
    expect(await newest()).toMatchObject({
      id,
      state: "ended",
      endedBy: ACCOUNTS.person,
    });
  });

  it("takes a running move's `by` as nothing: only a stopping move says who asked", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running", { by: ACCOUNTS.person }));
    expect(await newest()).toMatchObject({
      id,
      state: "running",
      endedBy: null,
    });
  });

  it("ends the session alone, the agent unsuspended: it queues the runner's stop; a runner with nothing to stop ends it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const version = (): Promise<number | undefined> =>
      inAccount(AGENT, (c) => AgentsSql.selectStanding(c.sql, AGENT)?.version);
    const before = await version();
    const stop = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session",
      null,
    );
    expect(stop.status).toBe(204);
    // Not suspended: its version, and every token it holds elsewhere, are as they were.
    expect(await version()).toBe(before);
    expect(
      await inAccount(AGENT, (c) => StopSql.selectMark(c.sql, AGENT)),
    ).toBeUndefined();
    expect(await newest()).toMatchObject({
      state: "stopping",
      endedBy: ACCOUNTS.person,
    });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "stop", session: id, by: "mona" },
    });
    // Asked again, the runner is asked again (its queue keeps one), and nothing else changes. Where its
    // queue doesn't answer, the stop stands and is sent again (githost#858).
    await nextEnqueue("down");
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    expect(await newest()).toMatchObject({ id, state: "stopping" });
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    expect((await jobs()).slice(1)).toMatchObject([
      { spec: { kind: "stop", session: id } },
      { spec: { kind: "stop", session: id } },
      { spec: { kind: "stop", session: id } },
    ]);
    expect(await version()).toBe(before);
    // A refusal that doesn't say it's gone leaves it stopping.
    await nextEnqueue({ refuse: "jobs-full" });
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    expect(await newest()).toMatchObject({ id, state: "stopping" });
    await move(moveOf(id, 2, "ended"));

    const next = await started({ runner: "r1" });
    await move(moveOf(next, 1, "asleep"));
    await nextEnqueue({ refuse: "no-session" });
    expect(
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status,
    ).toBe(204);
    expect(await newest()).toMatchObject({ id: next, state: "ended" });
  });
});

describe("an agent revoked or retired while its session runs", () => {
  /** The agent running a session on r1, and a token its runner holds for it. */
  const running = async (): Promise<{ id: string; held: string }> => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    return { id, held: text(await runnersToken(id), "token") };
  };
  const runnersToken = async (id: string): Promise<unknown> =>
    (
      await call(
        AGENT,
        await runnerSeal("r1", "person"),
        "GET",
        "/session/token?session=" + id,
        null,
      )
    ).body;
  const stands = async (token: string): Promise<boolean> => {
    const hash = await Credential.hash(token);
    return await inAccount(AGENT, (c) =>
      CredentialOps.standsByHash(c, hash, Date.now()),
    );
  };
  const verify = (token: string): Promise<{ status: number; body: unknown }> =>
    call(AGENT, token, "POST", "/verify", {
      aud: ["auth"],
      rid: "test",
      meter: null,
    });
  /** What its home was told of `type`, in order. */
  const told = async (type: string): Promise<readonly unknown[]> =>
    (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))).flatMap(
      (s) => {
        const events = field(s.body, "events");
        const list: readonly unknown[] = Array.isArray(events) ? events : [];
        return list.filter((e) => field(e, "type") === type);
      },
    );
  const standingTold = async (): Promise<unknown> =>
    (await told("account/standing")).at(-1);
  const stopJob = (id: string, by: string): unknown =>
    having({ spec: having({ kind: "stop", session: id, by }) });
  const retireJob = (id: string, by: string): unknown =>
    having({ spec: having({ kind: "retire", session: id, by }) });

  it("revoked, is stopped on its runner, and its token is done at once", async () => {
    const { id, held } = await running();
    expect(await stands(held)).toBe(true);
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/revoke",
      null,
    );
    expect(answer.status).toBe(200);
    expect(await newest()).toMatchObject({ id, state: "stopping" });
    expect(await stands(held)).toBe(false);
    expect((await verify(held)).status).toBe(401);
    expect(await runnersToken(id)).toEqual({ refused: "ended" });
    expect(await standingTold()).toMatchObject({
      state: "ended",
      stopped: null,
    });
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).at(-1)).toEqual(stopJob(id, "mona"));
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await newest()).toMatchObject({ id, state: "ended" });
  });

  it("revoked, is stopped on its runner in the same drain while a billing event is held on Stripe", async () => {
    const { id } = await running();
    const HOUR_MS = 3_600_000;
    // A Stripe event whose receiver threw, held for six hours as at its later attempts.
    await inAccount(AGENT, (c) => {
      QueueSql.enqueue(
        c.sql,
        {
          type: "billing/stripe",
          event: {
            id: "evt_held",
            type: "customer.subscription.updated",
            customer: "cus_held",
            subscription: "sub_held",
          },
        },
        { priority: Queue.PRIORITY_FOREGROUND },
      );
      const held = QueueSql.claim(c.sql, Date.now()).claimed;
      if (held?.type !== "billing/stripe") throw new Error("not claimed");
      QueueSql.hold(c.sql, held, {
        until: Date.now() + 6 * HOUR_MS,
        attempts: 12,
      });
    });
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/revoke",
      null,
    );
    expect(answer.status).toBe(200);
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).at(-1)).toEqual(stopJob(id, "mona"));
    // Billing's lane waits out its hold; the stop's own follow-up, scheduled for later, isn't held.
    const now = Date.now();
    expect(
      await inAccount(AGENT, (c) =>
        c.sql
          .exec<{ type: string; heldUntil: number | null; scheduled: number }>(
            "SELECT type, heldUntil, scheduled FROM actor_queue ORDER BY messageId",
          )
          .toArray()
          .map((r) => [r.type, r.heldUntil !== null, r.scheduled > now]),
      ),
    ).toEqual([
      ["billing/stripe", true, true],
      ["session/stop", false, true],
    ]);
  });

  it("ending, stopped or moved off its computer, its token may only save its work, cached seals too (githost#229)", async () => {
    const { id, held } = await running();
    const verified = await verify(held);
    const early = text(verified.body, "seal");
    expect((await principalIn(early)).stopped).toBeUndefined();
    const charge = async (on: string) =>
      await call(
        AGENT,
        await serviceSeal("api", "rate", { on }),
        "POST",
        "/rate/charge",
        {
          meter: {
            resource: "core",
            cost: 0,
            write: false,
            conditional: false,
          },
          credential: await Credential.hash(held),
        },
      );
    expect((await charge(early)).status).toBe(200);
    await move(moveOf(id, 2, "stopping", { by: ACCOUNTS.person }));
    // Its token stands, so its runner can push the work home, and a fresh seal says it's ending.
    expect(await stands(held)).toBe(true);
    const ending = await verify(held);
    expect(ending.status).toBe(200);
    const sealed = text(ending.body, "seal");
    expect((await principalIn(sealed)).stopped).toEqual({
      by: "githost",
      at: anyNumber,
      ending: true,
    });
    // A seal from before is refused as stale, so its front verifies afresh; the new one charges.
    expect(await charge(early)).toMatchObject({
      status: 401,
      body: { type: "grant-stale" },
    });
    expect((await charge(sealed)).status).toBe(200);
    // The agent's own stop says more, and wins.
    expect(
      (await call(AGENT, await seal("person"), "PUT", "/stop", null)).status,
    ).toBeLessThan(300);
    expect(
      (await principalIn(text((await verify(held)).body, "seal"))).stopped,
    ).toEqual({ by: "mona", at: anyNumber });
    await move(moveOf(id, 3, "ended", { why: "stopped" }));
    expect((await verify(held)).status).toBe(401);
  });

  it("retired, is retired on its runner, and until then its token may only save its work", async () => {
    const { id, held } = await running();
    const own = await rawToken("agent", "personal", "agent");
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/retire",
      {},
    );
    expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
    const by = { by: "mona", at: anyNumber };
    expect(await stands(held)).toBe(true);
    const verified = await verify(held);
    expect(verified.status).toBe(200);
    expect((await principalIn(text(verified.body, "seal"))).stopped).toEqual(
      by,
    );
    expect(await runnersToken(id)).toMatchObject({ token: anyString });
    // Any other token of its own is done.
    expect((await verify(own)).status).toBe(401);
    expect(await told("account/retired")).toMatchObject([{ accountId: AGENT }]);
    // Its home admits what the stop does, which an end wouldn't.
    expect(await standingTold()).toMatchObject({
      state: "live",
      stopped: by,
    });
    await runDurableObjectAlarm(stubOf("agent"));
    // A retire, which ends it as a stop does and then reclaims its folder there once its work is kept.
    expect(await jobs()).toContainEqual(retireJob(id, "mona"));
    expect(await jobs()).not.toContainEqual(stopJob(id, "mona"));
    // The stop is what keeps it to saving its work, so nobody lifts it.
    const lift = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/stop",
      null,
    );
    expect(lift).toMatchObject({ status: 422, body: { type: "revoked" } });
    // Nor does stopping it answer as if it cut off what it was left to finish. Revoking it does.
    const stop = async () =>
      await call(AGENT, await seal("person"), "PUT", "/stop", null);
    expect(await stop()).toMatchObject({
      status: 422,
      body: { type: "revoked" },
    });
    const after = await verify(held);
    expect((await principalIn(text(after.body, "seal"))).stopped).toEqual(by);
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await stands(held)).toBe(false);
    expect((await verify(held)).status).toBe(401);
    // Its work is saved: its home holds nothing for it any more.
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await standingTold()).toMatchObject({ state: "ended" });
    expect((await stop()).status).toBe(422);
    const revoked = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/revoke",
      {},
    );
    expect(revoked.status, JSON.stringify(revoked.body)).toBeLessThan(300);
    expect(await told("account/revoked")).toMatchObject([{ accountId: AGENT }]);
  });

  it.each([
    { was: "stopping, by a stop its runner has answered", stopping: true },
    { was: "running, and ends by itself", stopping: false },
  ])(
    "retired while its session is $was, its runner is still told to reclaim its folder",
    async ({ stopping }) => {
      const { id } = await running();
      if (stopping) await move(moveOf(id, 2, "stopping"));
      const before = (await jobs()).length;
      const answer = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/retire",
        {},
      );
      expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
      // Its end arrives before the agent's queue has told the runner anything.
      await move(moveOf(id, 3, "ended", { why: "stopped", cause: "stopped" }));
      await runDurableObjectAlarm(stubOf("agent"));
      expect((await jobs()).slice(before)).toEqual([
        having({ spec: having({ kind: "retire", session: id }) }),
      ]);
      // The retire's own answer asks for nothing more.
      await move(
        moveOf(id, 4, "ended", {
          why: "retired",
          cause: "retired",
          work: "saved",
        }),
      );
      await runDurableObjectAlarm(stubOf("agent"));
      expect((await jobs()).slice(before)).toHaveLength(1);
    },
  );

  it.each(["ended", "running", "stopping", "unsaved"] as const)(
    "a retire costs what its route declares, its session %s",
    async (state) => {
      const { id } = await running();
      if (state === "unsaved") {
        // Stopped as it slept on githost's own machine: its work is asked for, with an hour to save it.
        await inAccount(AGENT, (c) => {
          c.sql.exec("UPDATE Session SET place = 'githost' WHERE id = ?", id);
        });
        await move(moveOf(id, 2, "asleep"));
        await move(
          moveOf(id, 3, "ended", { why: "stopped", cause: "stopped" }),
        );
      } else if (state !== "running") await move(moveOf(id, 2, state));
      const count = await countRowsAt("agent");
      const answer = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/retire",
        {},
      );
      expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
      expectWithinRoute("POST /retire", count());
    },
  );

  it("retired, a runner that ends its session and answers that as the retire isn't asked again", async () => {
    const { id } = await running();
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await runDurableObjectAlarm(stubOf("agent"));
    const before = (await jobs()).length;
    await move(moveOf(id, 2, "ended", { why: "retired", cause: "retired" }));
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).slice(before)).toEqual([]);
  });

  it("retired after its session ended, its runner is told to reclaim its folder, and again after a failure", async () => {
    const { id } = await running();
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    const before = (await jobs()).length;
    await nextEnqueue("down");
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/retire",
      {},
    );
    expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
    await runDurableObjectAlarm(stubOf("agent"));
    // Its runner's queue was down: asked, and not taken.
    expect((await jobs()).slice(before)).toEqual([retireJob(id, "mona")]);
    // Tried again with backoff: brought forward, it reaches the runner.
    await inAccount(AGENT, (c) =>
      c.sql
        .exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/retire' RETURNING messageId",
        )
        .toArray(),
    );
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).slice(before)).toEqual([
      retireJob(id, "mona"),
      retireJob(id, "mona"),
    ]);
    // A revoke after it asks nothing more of the runner.
    expect(
      (await call(AGENT, await seal("person"), "POST", "/revoke", {})).status,
    ).toBeLessThan(300);
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).slice(before)).toHaveLength(2);
  });

  it("revoked and then retired, nothing but the retire is asked of its runner (githost#846)", async () => {
    const { id } = await running();
    const by = await seal("person");
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    for (const path of ["/revoke", "/retire"])
      expect((await call(AGENT, by, "POST", path, {})).status).toBeLessThan(
        300,
      );
    await runDurableObjectAlarm(stubOf("agent"));
    const before = await jobs();
    expect(before.at(-1)).toEqual(retireJob(id, "mona"));
    for (const [path, body] of [
      ["/session", startBody()],
      ["/session/wake", null],
      ["/machine/wake", null],
    ] as const)
      expect(
        (await call(AGENT, by, "POST", path, body)).status,
        path,
      ).toBeGreaterThan(399);
    // A message to it.
    expect(await wakeCheck({})).not.toMatchObject({ wake: true });
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await jobs()).toEqual(before);
  });

  it("retired, ends when its runner hasn't stopped it in an hour, and its home hears", async () => {
    const { id, held } = await running();
    let tries = 0;
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await newest()).toMatchObject({ id, state: "stopping" });
    await inAccount(AGENT, async (c) => {
      const since = SessionSql.select(c.sql, { accountId: AGENT, id })?.since;
      // Told, it looks again when the hour is up.
      expect(
        c.sql
          .exec("SELECT scheduled FROM actor_queue WHERE type = 'session/stop'")
          .toArray(),
      ).toEqual([{ scheduled: (since ?? 0) + Session.LAST_HOUR_MS }]);
      c.sql
        .exec(
          "UPDATE Session SET since = ? WHERE id = ? RETURNING id",
          Date.now() - Session.LAST_HOUR_MS,
          id,
        )
        .toArray();
      const spent = await spentBy(c, (counted) =>
        SessionOps.tellStop(
          {
            ...counted,
            env: {
              ...c.env,
              RunnerQueueDomain: answering(
                c.env.RunnerQueueDomain,
                503,
                "down",
                () => {
                  tries++;
                },
              ),
            },
          },
          { session: id },
        ),
      );
      expectWithin("session/stop", spent);
    });
    // Its runner is told a last time, and reached or not, the session is over.
    expect(tries).toBe(1);
    expect(await newest()).toMatchObject({
      id,
      state: "ended",
      endedWhy: "stopped; its runner didn't finish stopping within the hour",
    });
    // It may still be running there, so whoever answers for it hears.
    await owedSent();
    expect(
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).map(
        (s): unknown =>
          Reflect.get(Object(Reflect.get(Object(s.body), "subject")), "title"),
      ),
    ).toContain(
      "mona/scout was stopped, but may still be running: nothing confirmed it ended",
    );
    expect(await stands(held)).toBe(false);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await standingTold()).toMatchObject({ state: "ended" });
  });

  it("still stopping past its hour, tells its runner and asks which agent above hears, within what its message declares (githost#855)", async () => {
    const { id } = await running();
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await runDurableObjectAlarm(stubOf("agent"));
    const LEAD = 2 ** 40 + 78;
    const calls = await inAccount(AGENT, async (c) => {
      c.sql.exec(
        "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?, ?, ?) " +
          "ON CONFLICT (accountId) DO UPDATE SET creatorId = excluded.creatorId, chain = excluded.chain",
        AGENT,
        LEAD,
        JSON.stringify([LEAD, ACCOUNTS.person]),
      );
      c.sql.exec(
        "UPDATE Session SET since = ? WHERE id = ?",
        Date.now() - Session.LAST_HOUR_MS,
        id,
      );
      return await callsWithin("session/stop", c, (counted) =>
        SessionOps.tellStop(counted, { session: id }),
      );
    });
    expect(calls).toBe(2);
    expect(await newest()).toMatchObject({ id, state: "ended" });
  });

  /** A budget the agent may spend from that's passed on as often as it may be before one answers. */
  const passedOn = async (): Promise<number> => {
    const first = 1_099_511_790_000;
    for (let i = 0; i < Budget.MAX_PASSES; i++) {
      const last = i === Budget.MAX_PASSES - 1;
      await Money.holder(first + i, last ? 5_000_000 : 0);
      if (!last)
        await inAccount(first + i, (c) => {
          Money.spendsFrom(c, first + i + 1);
        });
    }
    return first;
  };

  it("given a role as it sleeps, reads its guide and wakes it within what its message declares (githost#855)", async () => {
    await world();
    const from = await passedOn();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    const caller = await callerOf(await seal("person"));
    const calls = await inAccount(AGENT, async (context) => {
      Money.spendsFrom(context, from);
      await SessionOps.setRole(
        {
          context,
          caller,
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
        },
        { role: { role: "lead", program: "mona/program" } },
        Date.now(),
      );
      return await callsWithin("session/prepare", context, (counted) =>
        SessionOps.tellPrepare(counted, { session: id }),
      );
    });
    // And the directory's read of the program's id, which goes through the unit's own Reads, uncounted here.
    expect(calls + 1).toBe(Budget.MAX_PASSES + 3);
  });

  it("woken as its wait ends, its budget passed on as often as it may be, within what its message declares (githost#855)", async () => {
    await world();
    const from = await passedOn();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep", { until: Date.now() + 60_000 }));
    const calls = await inAccount(AGENT, async (c) => {
      Money.spendsFrom(c, from);
      c.sql.exec(
        "UPDATE Session SET waitsUntil = ? WHERE id = ?",
        Date.now() - 1,
        id,
      );
      return await callsWithin("session/waited", c, (counted) =>
        SessionOps.tellWaited(counted, { session: id }),
      );
    });
    expect(calls).toBe(Budget.MAX_PASSES + 1);
  });

  /** Stopped as it slept on githost's own machine, which wasn't started to save anything, and then retired. */
  const retiredStopped = async (
    place = "githost",
  ): Promise<{ id: string; held: string }> => {
    const { id, held } = await running();
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Session SET place = ? WHERE id = ?", place, id);
    });
    await move(moveOf(id, 2, "asleep"));
    await move(moveOf(id, 3, "ended", { why: "stopped", cause: "stopped" }));
    expect(await stands(held)).toBe(false);
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/retire",
      {},
    );
    expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
    await runDurableObjectAlarm(stubOf("agent"));
    return { id, held };
  };
  const waitedWork = (id: string): Promise<string | null | undefined> =>
    inAccount(
      AGENT,
      (c) => SessionSql.select(c.sql, { accountId: AGENT, id })?.retiredWork,
    );

  it("stopped asleep on githost's machine and then retired, may still save its work until that's answered", async () => {
    const { id } = await retiredStopped();
    expect((await jobs()).at(-1)).toEqual(retireJob(id, "mona"));
    expect(await newest()).toMatchObject({
      state: "ended",
      retiredWork: null,
      endedWhy: "retired; what it hadn't pushed is being saved",
    });
    // Stopped at its home, not ended: it keeps its roles, for its own ended/ branch alone.
    expect(await standingTold()).toMatchObject({ stopped: { by: "mona" } });
    expect(await standingTold()).not.toMatchObject({ state: "ended" });
    const token = text(await runnersToken(id), "token");
    expect(await stands(token)).toBe(true);
    // Whatever stop is on record, its token says it's only for saving.
    await inAccount(AGENT, (c) => {
      const session = SessionSql.select(c.sql, { accountId: AGENT, id });
      expect(Session.endingSince(session)).toBe(session?.since);
    });
    const kept = [
      {
        repo: "work",
        repository: "mona/work",
        ref: "ended/mona/scout/20261222T080000Z",
        sha: "0".repeat(40),
        result: null,
        notes: [],
      },
    ];
    await move(
      moveOf(id, 4, "ended", {
        why: "retired",
        cause: "retired",
        work: "saved",
        kept,
      }),
    );
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await newest()).toMatchObject({ endedWhy: "retired", kept });
    expect(await stands(token)).toBe(false);
    expect(await runnersToken(id)).toEqual({ refused: "ended" });
    expect(await standingTold()).toMatchObject({ state: "ended" });
  });

  describe("on githost's machine, retired with a newest session that never began, and an answer that names nothing", () => {
    /** What became of its folder: what's noted of it, and whether it's to be deleted. */
    const after = async (
      before: "none" | "kept" | "past",
    ): Promise<{ noted: readonly string[]; forgets: number }> => {
      const { id } = await running();
      await move(moveOf(id, 2, "ended", { why: "stopped", cause: "stopped" }));
      await inAccount(AGENT, (c) => {
        if (before === "none") c.sql.exec("UPDATE Session SET nativeId = NULL");
        if (before === "past") makePast(c.sql, AGENT);
      });
      const last = await started();
      await move(
        moveOf(last, 1, "ended", { why: "failed: no", nativeId: null }),
      );
      await inAccount(AGENT, (c) => {
        c.sql.exec("UPDATE Session SET place = 'githost'");
        expect(
          SessionSql.select(c.sql, { accountId: AGENT, id: last })?.nativeId,
        ).toBe(null);
        expect(
          c.sql.exec("SELECT 1 FROM Session WHERE id = ?", id).toArray(),
        ).toHaveLength(before === "past" ? 0 : 1);
      });
      await call(AGENT, await seal("person"), "POST", "/retire", {});
      await moveOnly(
        moveOf(last, 2, "ended", {
          why: "retired; its folder was kept: it was cut off",
          nativeId: null,
          cause: "retired",
          work: "later",
        }),
      );
      return await inAccount(AGENT, (c) => ({
        noted: LeftSql.selectAll(c.sql).map((l) => l.folder),
        forgets: c.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'left/forget'")
          .toArray().length,
      }));
    };

    it.each(["kept", "past"] as const)(
      "keeps its folder where an earlier one began: %s",
      async (before) => {
        expect(await after(before)).toEqual({ noted: ["."], forgets: 0 });
      },
    );

    it("deletes its folder where none ever began", async () => {
      expect(await after("none")).toEqual({ noted: [], forgets: 1 });
    });
  });

  it("stopped asleep on githost's machine and then retired, ends when nothing has answered in an hour", async () => {
    const { id } = await retiredStopped();
    const token = text(await runnersToken(id), "token");
    const asked = (await jobs()).length;
    await inAccount(AGENT, async (c) => {
      const agent = AccountSql.select(c.sql);
      expect(
        c.sql
          .exec(
            "SELECT scheduled FROM actor_queue WHERE type = 'session/retire'",
          )
          .toArray(),
      ).toEqual([
        { scheduled: (agent?.retiredAt ?? 0) + Session.LAST_HOUR_MS },
      ]);
      // Its hour up, its token is over before that's told: not a codespace's kind of saving.
      AccountSql.update(c.sql, {
        accountId: AGENT,
        retiredAt: (agent?.retiredAt ?? 0) - Session.LAST_HOUR_MS,
      });
    });
    expect(await runnersToken(id)).toEqual({ refused: "ended" });
    await inAccount(AGENT, async (c) => {
      await SessionOps.tellRetire(c, { session: id, over: true });
    });
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await waitedWork(id)).toBe(null);
    expect(await newest()).toMatchObject({
      endedWhy:
        "retired; its machine didn't say it saved what it hadn't pushed",
    });
    expect(await stands(token)).toBe(false);
    expect(await standingTold()).toMatchObject({ state: "ended" });
    expect(await jobs()).toHaveLength(asked);
  });

  describe("retired on githost's machine, which answers nothing in its hour (githost/githost#1036)", () => {
    /** What the page has of its work, and when its machine is asked again. */
    const left = (): Promise<{
      rows: readonly unknown[];
      again: readonly unknown[];
    }> =>
      inAccount(AGENT, (c) => ({
        rows: LeftSql.selectAll(c.sql).map((l) => ({
          folder: l.folder,
          why: l.why,
          download: l.download,
          tries: l.tries,
        })),
        again: c.sql
          .exec(
            "SELECT scheduled FROM actor_queue WHERE type = 'session/retire' AND json_extract(payload, '$.again') = 1",
          )
          .toArray(),
      }));
    const unanswered = {
      folder: ".",
      why: "its machine didn't answer",
      download: null,
      tries: 1,
    };

    /** Retired as it ran (`up`), or after a stop as it slept, and its hour is up. */
    const over = async (was: "up" | "stopped"): Promise<string> => {
      if (was === "stopped") {
        const { id } = await retiredStopped();
        await inAccount(AGENT, async (c) => {
          const retiredAt = AccountSql.select(c.sql)?.retiredAt ?? 0;
          AccountSql.update(c.sql, {
            accountId: AGENT,
            retiredAt: retiredAt - Session.LAST_HOUR_MS,
          });
          await SessionOps.tellRetire(c, { session: id, over: true });
        });
        return id;
      }
      const { id } = await running();
      await inAccount(AGENT, (c) => {
        c.sql.exec("UPDATE Session SET place = 'githost' WHERE id = ?", id);
      });
      await call(AGENT, await seal("person"), "POST", "/retire", {});
      await runDurableObjectAlarm(stubOf("agent"));
      await inAccount(AGENT, async (c) => {
        c.sql.exec(
          "UPDATE Session SET since = ? WHERE id = ?",
          Date.now() - Session.LAST_HOUR_MS,
          id,
        );
        await SessionOps.tellStop(c, { session: id });
      });
      expect(await newest()).toMatchObject({ id, state: "ended" });
      return id;
    };

    it.each(["up", "stopped"] as const)(
      "its page says its work isn't on githost, and its machine is asked again a day on: %s",
      async (was) => {
        await over(was);
        const { rows, again } = await left();
        expect(rows).toEqual([unanswered]);
        expect(again).toHaveLength(1);
      },
    );

    it.each([
      ["saved", { work: "saved" }],
      ["it had no folder", { work: "none" }],
    ] as const)(
      "a late answer settles it, and its machine isn't started again: %s",
      async (_, said) => {
        const id = await over("up");
        await move(
          moveOf(id, 9, "ended", { why: "retired", cause: "retired", ...said }),
        );
        expect((await left()).rows).toEqual([]);
        const before = await jobs();
        await inAccount(AGENT, (c) =>
          SessionOps.tellRetire(c, { session: id, again: true }),
        );
        expect(await jobs()).toEqual(before);
      },
    );

    it("a failure that comes late keeps one ask waiting, not two", async () => {
      const id = await over("up");
      await move(
        moveOf(id, 9, "ended", {
          why: "retired; its folder was kept: its runner didn't answer within 25 minutes",
          cause: "retired",
          work: "later",
        }),
      );
      const { rows, again } = await left();
      expect(rows).toMatchObject([{ folder: ".", tries: 2 }]);
      expect(again).toHaveLength(1);
    });

    it("asked again, its machine has the retire once more", async () => {
      const id = await over("up");
      const before = (await jobs()).length;
      await inAccount(AGENT, (c) =>
        SessionOps.tellRetire(c, { session: id, again: true }),
      );
      // By nobody: githost asks it by itself.
      const asked = (await jobs()).slice(before);
      expect(asked).toMatchObject([{ spec: { kind: "retire", session: id } }]);
      expect(asked[0]).not.toHaveProperty("spec.by");
    });

    it("says nothing where nothing ever ran in it", async () => {
      const { id } = await running();
      await inAccount(AGENT, (c) => {
        c.sql.exec(
          "UPDATE Session SET place = 'githost', nativeId = NULL WHERE id = ?",
          id,
        );
      });
      await call(AGENT, await seal("person"), "POST", "/retire", {});
      await inAccount(AGENT, async (c) => {
        c.sql.exec(
          "UPDATE Session SET since = ? WHERE id = ?",
          Date.now() - Session.LAST_HOUR_MS,
          id,
        );
        await SessionOps.tellStop(c, { session: id });
      });
      expect((await left()).rows).toEqual([]);
    });
  });

  it("stopped asleep in a codespace and then retired, has its work saved at the next start; on a computer, ends as before", async () => {
    const { id } = await retiredStopped("codespace");
    expect(await newest()).toMatchObject({ retiredWork: "later" });
    expect(await standingTold()).toMatchObject({ state: "ended" });
    expect(await waitedWork(id)).toBe("later");
    const other = await retiredStopped("computer");
    expect(await waitedWork(other.id)).toBe(null);
    expect(await runnersToken(other.id)).toEqual({ refused: "ended" });
    expect(await standingTold()).toMatchObject({ state: "ended" });
  });

  it("stopped asleep on githost's machine and revoked before it's retired, saves nothing", async () => {
    const { id } = await running();
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Session SET place = 'githost' WHERE id = ?", id);
    });
    await move(moveOf(id, 2, "asleep"));
    await move(moveOf(id, 3, "ended", { why: "stopped", cause: "stopped" }));
    await call(AGENT, await seal("person"), "POST", "/revoke", {});
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await waitedWork(id)).toBe(null);
    expect(await runnersToken(id)).toEqual({ refused: "ended" });
  });

  /** It ran in a codespace of its person's, was retired while that slept, and an hour has passed. */
  const retiredAsleep = async (): Promise<{ id: string; held: string }> => {
    const { id, held } = await running();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      CodespaceSql.insert(
        state.storage.sql,
        {
          id: "r1",
          number: Codespace.newNumber(),
          name: "harbor-" + "a".repeat(16),
          displayName: "harbor",
          on: null,
          size: "standard-1",
          idleMinutes: 30,
          retentionMinutes: 60,
          standingBy: true,
          key: null,
          madeWith: "signed-in",
          madeWithId: null,
        },
        1000,
      );
    });
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Session SET place = 'codespace' WHERE id = ?", id);
    });
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await runDurableObjectAlarm(stubOf("agent"));
    await inAccount(AGENT, async (c) => {
      c.sql.exec(
        "UPDATE Session SET since = ? WHERE id = ?",
        Date.now() - Session.LAST_HOUR_MS,
        id,
      );
      await SessionOps.tellStop(c, { session: id });
    });
    return { id, held };
  };
  /** What git's front gets for `token` at its person's object, or another front's. */
  const front = (token: string, via = "git") =>
    serviceSeal("auth", "verify", { anonymous: true }).then((bearer) =>
      call(ACCOUNTS.person, bearer, "POST", "/verify/front", {
        credential: token,
        aud: ["repo", "auth"],
        rid: "test",
        meter: null,
        via,
      }),
    );
  /** Whether each request of a push goes through: the first verifies, and the rest are charged on its seal. */
  const pushes = async (token: string): Promise<boolean> => {
    const first = (await front(token)).status === 200;
    const hash = await Credential.hash(token);
    const rest = await inAccount(ACCOUNTS.person, (c) =>
      CredentialOps.standsByHash(c, hash, Date.now()),
    );
    expect(rest).toBe(first);
    return first;
  };
  const personSql = (query: string): Promise<void> =>
    runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(query);
    });
  const retires = (): Promise<unknown[]> =>
    inAccount(AGENT, (c) =>
      c.sql
        .exec("SELECT scheduled FROM actor_queue WHERE type = 'session/retire'")
        .toArray(),
    );

  it("retired while its codespace sleeps, ends with its work still to save, and is told of as retired", async () => {
    const { id, held } = await retiredAsleep();
    expect(await newest()).toMatchObject({
      id,
      state: "ended",
      retiredWork: "later",
      stopCause: "retired",
      endedWhy:
        "retired; what it hadn't pushed is saved when its codespace next starts",
    });
    expect(await stands(held)).toBe(false);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await standingTold()).toMatchObject({ state: "ended" });
    expect(
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (s) => JSON.stringify(s.body).includes("may still be running"),
      ),
    ).toEqual([]);
  });

  it("its codespace is given what saves that work weeks later, as its person, at one ref and for git alone", async () => {
    const { id } = await retiredAsleep();
    await inAccount(AGENT, (c) => {
      const agent = AccountSql.select(c.sql);
      AccountSql.update(c.sql, {
        accountId: AGENT,
        retiredAt: (agent?.retiredAt ?? 0) - 21 * 24 * 3600_000,
      });
    });
    const given = await runnersToken(id);
    const ref = text(given, "ref");
    expect(ref).toMatch(/^refs\/heads\/ended\/mona\/scout\/\d{8}T\d{6}Z$/);
    const token = text(given, "token");
    const taken = await front(token);
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    const opened = await getAuthClaims(
      new Request("https://repo/", {
        headers: { Authorization: "Bearer " + text(taken.body, "seal") },
      }),
      {
        keys: await importIssuerKeys(
          env.PRINCIPAL_PUBLIC_KEYS,
          env.SERVICE_PUBLIC_KEYS,
        ),
        self: "repo",
      },
    );
    const sealed = opened?.claims;
    expect(sealed).toMatchObject({
      kind: "user",
      id: ACCOUNTS.person,
      credential: {
        kind: "keep",
        codespace: "r1",
        repo: null,
        agent: "mona/scout",
      },
      token: {
        scopes: { contents: "write" },
        refs: [ref, ref + "-*"],
      },
    });
    for (const via of ["api", "mcp", "web"])
      expect((await front(token, via)).status, via).toBe(401);
    // The newest is the one that works.
    let next = text(await runnersToken(id), "token");
    expect(await pushes(token)).toBe(false);
    expect(await pushes(next)).toBe(true);
    // Locked, or its repository lost: not while that stands.
    for (const [shut, open] of [
      ["accessEndedAt = 5", "accessEndedAt = NULL"],
      [
        "lockedAt = 5, lockedWith = 'signed-in'",
        "lockedAt = NULL, lockedWith = NULL",
      ],
    ] as const) {
      await personSql("UPDATE Codespace SET " + shut);
      expect(await pushes(next), shut).toBe(false);
      expect(await runnersToken(id), shut).toEqual({ refused: "ended" });
      await personSql("UPDATE Codespace SET " + open);
    }
    // Another machine of theirs isn't given it, nor is one of an agent revoked since.
    expect(
      (
        await call(
          AGENT,
          await runnerSeal("r2", "person"),
          "GET",
          "/session/token?session=" + id,
          null,
        )
      ).body,
    ).toEqual({ refused: "no-session" });
    // A lock ends what was given before it, for good: of every codespace, or of those a token made.
    await personSql("UPDATE Codespace SET madeWithId = 'made'");
    const { person } = ACCOUNTS;
    for (const lock of [
      CodespaceSql.lockAll,
      (sql: Parameters<typeof CodespaceSql.lockAll>[0], now: number) =>
        CodespaceSql.lock(sql, person, ["made"], now),
    ]) {
      const locked = await runInDurableObject(stubOf("person"), (_i, state) =>
        state.storage.transactionSync(() =>
          lock(state.storage.sql, Date.now()),
        ),
      );
      expect(locked).toEqual(["r1"]);
      await personSql(
        "UPDATE Codespace SET lockedAt = NULL, lockedWith = NULL",
      );
      expect(await pushes(next)).toBe(false);
      next = text(await runnersToken(id), "token");
      expect(await pushes(next)).toBe(true);
    }
    await personSql("UPDATE CodespaceSave SET expiresAt = 1");
    expect(await pushes(next)).toBe(false);
    expect(
      (await call(AGENT, await seal("person"), "POST", "/revoke", {})).status,
    ).toBeLessThan(300);
    expect(await runnersToken(id)).toEqual({ refused: "ended" });
  });

  it("asks again a day after a try that left some of it, and is done once it's saved", async () => {
    const { id } = await retiredAsleep();
    const kept = (
      result: "failed" | "nothing",
    ): readonly Inbound.KeptWork[] => [
      {
        repo: "work",
        repository: "mona/work",
        ref: null,
        sha: null,
        result,
        notes: ["refused"],
      },
    ];
    const why = "retired; its folder was kept: it wasn't all kept";
    expect(await retires()).toEqual([]);
    const before = Date.now();
    await move(
      moveOf(id, 2, "ended", {
        why,
        cause: "retired",
        work: "later",
        kept: kept("failed"),
      }),
    );
    expect(await newest()).toMatchObject({
      retiredWork: "later",
      endedWhy: why,
      kept: [{ result: "failed" }],
    });
    const [again] = await retires();
    expect(Number(field(again, "scheduled"))).toBeGreaterThanOrEqual(
      before + 24 * 3600_000,
    );
    expect(await retires()).toHaveLength(1);
    // The same answer told twice asks once.
    await move(
      moveOf(id, 2, "ended", { why, cause: "retired", work: "later" }),
    );
    expect(await retires()).toHaveLength(1);
    await move(
      moveOf(id, 3, "ended", {
        why: "retired",
        cause: "retired",
        work: "saved",
        kept: kept("nothing"),
      }),
    );
    expect(await newest()).toMatchObject({
      retiredWork: "saved",
      endedWhy: "retired",
      kept: [{ result: "nothing" }],
    });
    expect(await runnersToken(id)).toEqual({ refused: "ended" });
  });

  it.each([
    ["left", "retired; its folder was kept: it's on another host"],
    [
      "none",
      "retired; its folder wasn't in its codespace any more when that next started",
    ],
    [
      "gone",
      "retired; its codespace was deleted before what it hadn't pushed was saved",
    ],
  ])("has nothing more to ask for once its work is %s", async (work, says) => {
    const { id } = await retiredAsleep();
    // An answer that says nothing of the work changes nothing of that.
    await move(moveOf(id, 2, "ended", { why: "retired", cause: "retired" }));
    expect(await newest()).toMatchObject({ retiredWork: "later" });
    const why = "retired; its folder was kept: it's on another host";
    await move(moveOf(id, 3, "ended", { why, cause: "retired", work }));
    expect(await newest()).toMatchObject({ retiredWork: work, endedWhy: says });
    expect(await retires()).toEqual([]);
  });

  it("says its work went with its codespace, when that's deleted first, and not for another refusal", async () => {
    const { id } = await retiredAsleep();
    const refusedAs = (status: number, type: string) =>
      inAccount(AGENT, async (c) => {
        await SessionOps.tellRetire(
          {
            ...c,
            env: {
              ...c.env,
              RunnerQueueDomain: answering(
                c.env.RunnerQueueDomain,
                status,
                type,
              ),
            },
          },
          { session: id },
        );
      });
    await refusedAs(403, "forbidden");
    expect(await newest()).toMatchObject({ retiredWork: "later" });
    // Asked again a day on.
    expect(await retires()).toHaveLength(1);
    await inAccount(AGENT, (c) => {
      c.sql.exec("DELETE FROM actor_queue WHERE type = 'session/retire'");
    });
    await refusedAs(409, "revoked");
    expect(await newest()).toMatchObject({
      retiredWork: "gone",
      endedWhy:
        "retired; its codespace was deleted before what it hadn't pushed was saved",
    });
    expect(await retires()).toEqual([]);
  });

  /** Its session ended on r0, a machine of `place`'s, as a stop while it slept ends one; then it starts on r1. */
  const wentOn = async (
    place: string,
    kept: Inbound.SessionMovedMessage["kept"] = null,
  ): Promise<{ id: string; next: string }> => {
    await runInDurableObject(
      env.RunnerQueueDomain.getByName("rr0"),
      async (_instance, state) => {
        await state.storage.deleteAll();
      },
    );
    const { id } = await running();
    await move(moveOf(id, 2, "asleep"));
    await move(
      moveOf(id, 3, "ended", { why: "stopped", cause: "stopped", kept }),
    );
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "UPDATE Session SET place = ?, runner = 'r0' WHERE id = ?",
        place,
        id,
      );
    });
    const next = await started({
      runner: "r1",
      goal: null,
      resume: true,
    });
    await move(moveOf(next, 1, "running"));
    await runDurableObjectAlarm(stubOf("agent"));
    return { id, next };
  };
  const askedThere = async (): Promise<unknown[]> =>
    (await sentTo(env.RunnerQueueDomain, "rr0"))
      .filter((s) => s.method === "POST" && s.path === "/jobs")
      .map((s) => field(s.body, "spec", "kind"));
  const tokenThere = async (id: string): Promise<unknown> =>
    (
      await call(
        AGENT,
        await runnerSeal("r0", "person"),
        "GET",
        "/session/token?session=" + id,
        null,
      )
    ).body;
  const answersThere = (
    id: string,
    seq: number,
    work: string,
    kept: Inbound.SessionMovedMessage["kept"] = null,
  ): Promise<unknown> =>
    move(moveOf(id, seq, "ended", { runner: "r0", work, kept }));
  const onBranch = (
    result: "failed" | null,
  ): NonNullable<Inbound.SessionMovedMessage["kept"]> => [
    {
      repo: "site",
      repository: "mona/site",
      ref: result === null ? "ended/mona/scout/20261222T080000Z" : null,
      sha: result === null ? "0".repeat(40) : null,
      result,
      notes: [],
    },
  ];
  /** What the agent was told became of it, each title. */
  const heard = async (): Promise<unknown[]> => {
    await owedSent();
    return (await sentTo(env.InboxDomain, "i" + String(AGENT)))
      .filter((s) => String(field(s.body, "event")).startsWith("left-work:"))
      .map((s) => field(s.body, "subject", "title"));
  };

  it("started somewhere else, has what it left on githost's machine saved by its old session, and hears where", async () => {
    const { id, next } = await wentOn("githost");
    expect(await askedThere()).toEqual(["save"]);
    // Its start says so, and waited for none of it.
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { session: next, stopped_on: { session: id, saves: "now" } },
    });
    const token = text(await tokenThere(id), "token");
    expect(await stands(token)).toBe(true);
    const old = await inAccount(AGENT, (c) =>
      SessionSql.select(c.sql, { accountId: AGENT, id }),
    );
    // That token is an ending session's, which repo holds to ended/, while the live one's is as any.
    expect(Session.endingSince(old)).toBe(old?.since);
    expect(await stands(text(await runnersToken(next), "token"))).toBe(true);

    await answersThere(id, 4, "saved", onBranch(null));
    expect(await waitedWork(id)).toBe(null);
    expect(await stands(token)).toBe(false);
    expect(await tokenThere(id)).toEqual({ refused: "ended" });
    expect(await heard()).toEqual([
      "What you hadn't pushed on githost's machine, where you worked before, is saved, and not merged anywhere: " +
        "ended/mona/scout/20261222T080000Z in mona/site",
    ]);
    // Told twice, it's heard once; nothing asks for the folder to go; and the live session goes on.
    await answersThere(id, 5, "saved", onBranch(null));
    expect(await heard()).toHaveLength(1);
    expect(await askedThere()).toEqual(["save"]);
    expect(await newest()).toMatchObject({ id: next, state: "running" });
  });

  it("started somewhere else, isn't asked about what its session's end saved, nor what's on a computer", async () => {
    const { next } = await wentOn("githost", onBranch(null));
    expect(await askedThere()).toEqual([]);
    expect(
      field((await jobs()).at(-1), "spec", "stopped_on", "saves"),
    ).toBeUndefined();
    expect(next).not.toBe("");
    const computer = await wentOn("computer");
    expect(await askedThere()).toEqual([]);
    expect(await tokenThere(computer.id)).toEqual({ refused: "ended" });
  });

  it("started somewhere else, has a file its session's end couldn't read just then looked at again (githost#985)", async () => {
    const waits = onBranch(null).map((k) => ({
      ...k,
      notes: ["a.bin couldn't be read just now"],
      leftOut: 1,
      again: true as const,
    }));
    const { id } = await wentOn("githost", waits);
    expect(await askedThere()).toEqual(["save"]);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { stopped_on: { session: id, saves: "now", unsaved: true } },
    });
    await answersThere(id, 4, "saved", onBranch(null));
    expect(await waitedWork(id)).toBe(null);
  });

  it("started somewhere else, has what's in its codespace saved whenever that next starts, tried again a day on", async () => {
    const { id } = await wentOn("codespace");
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { stopped_on: { saves: "next-start" } },
    });
    // Weeks on, by the agent's own session still, and not its person.
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "UPDATE Session SET leftAt = leftAt - ?, endedAt = endedAt - ? WHERE id = ?",
        21 * 24 * 3600_000,
        21 * 24 * 3600_000,
        id,
      );
    });
    const given = await tokenThere(id);
    expect(field(given, "ref")).toBeUndefined();
    expect(await stands(text(given, "token"))).toBe(true);
    expect(await retires()).toEqual([]);
    await answersThere(id, 4, "later", onBranch("failed"));
    expect(await waitedWork(id)).toBe("later");
    expect(await retires()).toHaveLength(1);
    expect(await heard()).toEqual([
      "Some of what you hadn't pushed in the codespace you worked in before couldn't be saved, and is still in " +
        "your folder there",
    ]);
    await answersThere(id, 5, "saved", onBranch(null));
    expect(await waitedWork(id)).toBe("saved");
    expect(await heard()).toHaveLength(2);
    expect(await tokenThere(id)).toEqual({ refused: "ended" });
  });

  it("gone on from a codespace that's deleted since with some of its work, is told that's gone (githost#860)", async () => {
    const goneWith = async (commits: number): Promise<unknown[]> => {
      const { id } = await wentOn("codespace");
      await answersThere(id, 4, "left", onBranch("failed"));
      const before = (await heard()).length;
      const said = (seq: number, found: number) =>
        move(
          moveOf(id, seq, "ended", {
            runner: "r0",
            deleted: {
              why: "unused",
              at: 9,
              found: {
                lookedAt: 7,
                commits: found,
                files: 0,
                stashes: 0,
                loose: 0,
                whole: true,
              },
            },
          }),
        );
      await said(5, commits);
      // Said again, it changes nothing.
      await said(6, 9);
      expect(
        await inAccount(
          AGENT,
          (c) =>
            SessionSql.select(c.sql, { accountId: AGENT, id })?.deletedWith,
        ),
      ).toMatchObject({ why: "unused", found: { commits } });
      return (await heard()).slice(before);
    };
    expect(await goneWith(2)).toEqual([
      "The codespace you worked in before was deleted before what you hadn't pushed there was saved",
    ]);
    expect(await goneWith(0)).toEqual([]);
  });

  /** Gone on from a codespace, and stopped since: that codespace is r1 from here, and where it was since is r2. */
  const wentOnFromR1 = async (): Promise<string> => {
    const { id, next } = await wentOn("codespace");
    await move(moveOf(next, 2, "ended", { why: "stopped", cause: "stopped" }));
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Session SET runner = 'r2' WHERE id = ?", next);
      c.sql.exec("UPDATE Session SET runner = 'r1' WHERE id = ?", id);
    });
    return id;
  };

  it("back where it was before that's saved, has nothing to save there", async () => {
    const id = await wentOnFromR1();
    await started({ runner: "r1" });
    expect(await waitedWork(id)).toBe(null);
    expect(await runnersToken(id)).toEqual({ refused: "ended" });
    await move(moveOf(id, 4, "ended", { work: "saved", kept: null }));
    expect(await heard()).toEqual([]);
  });

  it("refused as it goes back, still has what it left there saved, and its folder asked for once it's retired", async () => {
    const id = await wentOnFromR1();
    await nextEnqueue({ refuse: "wrong-owner" });
    await start({ runner: "r1" });
    expect(await waitedWork(id)).toBe("later");
    expect(await stands(text(await runnersToken(id), "token"))).toBe(true);
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await jobs()).toContainEqual(retireJob(id, "mona"));
  });

  it("retired while that's saved, stands until it is, and each machine it left is asked to let its folder go", async () => {
    const { id, next } = await wentOn("githost");
    const token = text(await tokenThere(id), "token");
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await askedThere()).toEqual(["save", "retire"]);
    // Its live session ends first: it isn't over at its home, and the save goes on.
    await move(moveOf(next, 2, "ended", { why: "retired", cause: "retired" }));
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await standingTold()).not.toMatchObject({ state: "ended" });
    expect(await stands(token)).toBe(true);
    // The save couldn't: the retire tries again, with the same right.
    await answersThere(id, 4, "later", onBranch("failed"));
    expect(await stands(token)).toBe(true);
    await move(
      moveOf(id, 5, "ended", {
        runner: "r0",
        why: "retired",
        cause: "retired",
        work: "saved",
        kept: onBranch(null),
      }),
    );
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await stands(token)).toBe(false);
    expect(await standingTold()).toMatchObject({ state: "ended" });
    expect(await heard()).toEqual([]);
  });

  it("saved already and then retired, still has its folder on githost's machine let go", async () => {
    const { id } = await wentOn("githost");
    await answersThere(id, 4, "saved", onBranch(null));
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await askedThere()).toEqual(["save", "retire"]);
    expect(await tokenThere(id)).toEqual({ refused: "ended" });
  });

  it("hears that what it left wasn't saved when githost's machine hasn't answered in an hour", async () => {
    const { id } = await wentOn("githost");
    await inAccount(AGENT, async (c) => {
      // Not up yet: nothing changes.
      await SessionOps.tellRetire(c, { session: id, over: true });
      expect(
        SessionSql.select(c.sql, { accountId: AGENT, id })?.retiredWork,
      ).toBe("later");
      c.sql.exec(
        "UPDATE Session SET leftAt = leftAt - ?, endedAt = endedAt - ? WHERE id = ?",
        Session.LAST_HOUR_MS,
        Session.LAST_HOUR_MS,
        id,
      );
      await SessionOps.tellRetire(c, { session: id, over: true });
    });
    expect(await tokenThere(id)).toEqual({ refused: "ended" });
    expect(await heard()).toEqual([
      "Some of what you hadn't pushed on githost's machine, where you worked before, couldn't be saved, and is " +
        "still in your folder there",
    ]);
  });

  it("retired, ends at once when its runner has nothing to stop, and its home hears", async () => {
    const { id } = await running();
    await call(AGENT, await seal("person"), "POST", "/retire", {});
    await inAccount(AGENT, async (c) => {
      await SessionOps.tellStop(
        {
          ...c,
          env: {
            ...c.env,
            RunnerQueueDomain: answering(
              c.env.RunnerQueueDomain,
              409,
              "no-session",
            ),
          },
        },
        { session: id },
      );
    });
    expect(await newest()).toMatchObject({ id, state: "ended" });
    // The retire's own session/stop comes first, then the delivery.
    for (let i = 0; i < 2; i++) await runDurableObjectAlarm(stubOf("agent"));
    expect(await standingTold()).toMatchObject({ state: "ended" });
  });

  it("retired while its runner refuses a stop, as it has nothing to stop, still has its folder asked for", async () => {
    const { id } = await running();
    await move(moveOf(id, 2, "stopping"));
    const before = (await jobs()).length;
    await inAccount(AGENT, async (c) => {
      const refusing = answering(c.env.RunnerQueueDomain, 409, "ended");
      const RunnerQueueDomain = afterAnswer(refusing, () => {
        AccountSql.update(c.sql, { accountId: AGENT, retiredAt: Date.now() });
      });
      await SessionOps.tellStop(
        { ...c, env: { ...c.env, RunnerQueueDomain } },
        { session: id },
      );
    });
    expect(await newest()).toMatchObject({ id, state: "ended" });
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).slice(before)).toEqual([
      having({ spec: having({ kind: "retire", session: id }) }),
    ]);
  });

  it("is stopped when the agent that made it is revoked, by a runner that answers late", async () => {
    const { id } = await running();
    await inAccount(AGENT, async (c) => {
      const queued = (): unknown[] =>
        c.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'session/stop' ORDER BY messageId",
          )
          .toArray()
          .map((r) => JSON.parse(r.payload) as unknown);
      c.storage.transactionSync(() => {
        expect(
          SessionOps.stopEnded(c, { id: 7, login: undefined }, Date.now()),
        ).toBe(true);
      });
      expect(queued()).toEqual([{ type: "session/stop", session: id }]);
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'session/stop' RETURNING messageId",
        )
        .toArray();
      await SessionOps.tellStop(
        {
          ...c,
          env: {
            ...c.env,
            RunnerQueueDomain: answering(c.env.RunnerQueueDomain, 503),
          },
        },
        { session: id, attempt: 2 },
      );
      expect(queued()).toEqual([
        { type: "session/stop", session: id, attempt: 3 },
      ]);
      // Once the session ended there's nothing left to tell.
      SessionSql.move(c.sql, { accountId: AGENT, id }, "ended", Date.now(), {
        why: "stopped",
      });
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'session/stop' RETURNING messageId",
        )
        .toArray();
      await SessionOps.tellStop(c, { session: id, attempt: 3 });
      expect(queued()).toEqual([]);
    });
  });
});

describe("when an agent's run ends", () => {
  it("says since when it's been revoked, stopped or spent, to its owner's runner only", async () => {
    await world();
    const ask = async (token: string) =>
      await call(AGENT, token, "GET", "/session/ends", null);
    const mine = await runnerSeal("r1", "person");
    expect((await ask(mine)).body).toEqual({
      revokedAt: null,
      retiredAt: null,
      stoppedAt: null,
      spentAt: null,
      remoteControl: false,
      remoteControlBy: null,
      // The person it answers to, whose Remote Control login it may use (cs-2).
      personId: ACCOUNTS.person,
    });
    // Whether it runs under Remote Control and who turned it on, as of now (the login store asks).
    await inAccount(AGENT, (c) => {
      SessionSql.setRemoteControl(c.sql, ACCOUNTS.agent, { by: 7, at: 1 });
    });
    expect((await ask(mine)).body).toMatchObject({
      remoteControl: true,
      remoteControlBy: 7,
    });
    // Turned on again by another person (the login re-seeded for someone else): it names them now.
    await inAccount(AGENT, (c) => {
      SessionSql.setRemoteControl(c.sql, ACCOUNTS.agent, { by: 9, at: 2 });
    });
    expect((await ask(mine)).body).toMatchObject({
      remoteControl: true,
      remoteControlBy: 9,
    });
    await inAccount(AGENT, (c) => {
      SessionSql.setRemoteControl(c.sql, ACCOUNTS.agent, undefined);
    });
    expect((await ask(mine)).body).toMatchObject({
      remoteControl: false,
      remoteControlBy: null,
    });
    await call(AGENT, await seal("person"), "PUT", "/stop", null);
    expect((await ask(mine)).body).toMatchObject({ stoppedAt: anyNumber });
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Account SET revokedAt = 7");
    });
    expect((await ask(mine)).body).toMatchObject({ revokedAt: 7 });
    expect((await ask(await seal("person"))).status).toBe(403);
    expect((await ask(await runnerSeal("r1", "org"))).status).toBe(404);
  });
});

describe("a renewal that fails while its agent is stopped or ended", () => {
  // One test per way: each builds its own world, and three in one ran past the timeout under load.
  it.each(["stopped", "revoked", "retired"] as const)(
    "has the session it was renewing stopped, not put back to work: %s",
    async (way) => {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await inAccount(AGENT, async (c) => {
        const by = { id: ACCOUNTS.person, login: "mona" };
        const now = Date.now();
        const meanwhile = (): void => {
          if (way === "revoked")
            AccountSql.update(c.sql, { accountId: AGENT, revokedAt: now });
          if (way === "retired")
            AccountSql.update(c.sql, { accountId: AGENT, retiredAt: now });
          SessionOps.stopEnded(c, by, now);
          if (way === "stopped")
            acted(c, () =>
              StopOps.putStop(c, { ...by, rank: "person" }, "", now),
            );
          if (way === "retired") StopOps.putRetired(c, by, now);
        };
        const access: Account.ContextAccess = {
          context: c,
          caller: { kind: "claims", opened: await open(await seal("person")) },
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
        };
        const renew = await SessionOps.startSession(
          access,
          startBody({ fresh: true }),
          now,
        );
        // Its job refused by its runner while the agent is stopped or ended meanwhile.
        const queue = c.env.RunnerQueueDomain;
        await SessionOps.tellPrepare(
          {
            ...c,
            env: {
              ...c.env,
              RunnerQueueDomain: answering(queue, 409, "busy", meanwhile),
            },
          },
          { session: renew.id ?? "" },
        );
        // The session it renewed stays stopping, not put back to work. (The renew's own session,
        // whose job never reached its runner, is stopped with it.)
        expect(
          SessionSql.select(c.sql, { accountId: AGENT, id }),
          way,
        ).toMatchObject({ id, state: "stopping" });
        await SessionOps.tellStop(c, { session: id, by: "mona" });
      });
      // A retired agent's is a retire, which ends it as a stop does and then reclaims its folder.
      expect((await jobs()).at(-1), way).toMatchObject({
        spec: {
          kind: way === "retired" ? "retire" : "stop",
          session: id,
          by: "mona",
        },
      });
    },
  );
});

describe("a stopped agent", () => {
  /** The stop in the seal a token is exchanged for: undefined while it isn't stopped. */
  const sealedStop = async (token: string): Promise<unknown> => {
    const verified = await call(AGENT, token, "POST", "/verify", {
      aud: ["auth"],
      rid: "test",
      meter: null,
    });
    expect(verified.status).toBe(200);
    return (await principalIn(text(verified.body, "seal"))).stopped;
  };
  /** The stop its home was last told. */
  const toldHome = async (): Promise<unknown> => {
    const told = (
      await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
    ).flatMap((s) => {
      const events = field(s.body, "events");
      const list: readonly unknown[] = Array.isArray(events) ? events : [];
      return list.filter((e) => field(e, "type") === "account/standing");
    });
    return field(told.at(-1), "stopped");
  };
  const as = async (
    who: FixtureAccount,
    method: string,
    path: string,
    body: unknown = null,
  ): Promise<{ status: number; body: unknown }> =>
    await call(AGENT, await seal(who), method, path, body);
  const stoppedIn = async (): Promise<unknown> =>
    field((await as("person", "GET", "/tree")).body, "stopped");

  it("records its suspension and the lift in its audit log, and copies both to its home", async () => {
    await world();
    expect((await as("person", "PUT", "/stop")).status).toBe(200);
    expect((await as("person", "DELETE", "/stop")).status).toBe(204);
    const id = await started();
    await move(moveOf(id, 1, "running"));
    // Who did it, by id, as what; never a login or the why. (Its making comes first.)
    const entries = await inAccount(AGENT, (c) =>
      AuditSql.selectAfter(c.sql, 0, 10)
        .map((r) => r.entry)
        .filter((e) => e.what === "stop"),
    );
    expect(
      entries.map((e) => [e.what, e.by?.id, e.on, e.before, e.after]),
    ).toEqual([
      [
        "stop",
        ACCOUNTS.person,
        { kind: "agent", id: AGENT },
        null,
        { at: anyNumber, by: ACCOUNTS.person, rank: "person" },
      ],
      [
        "stop",
        ACCOUNTS.person,
        { kind: "agent", id: AGENT },
        { at: anyNumber, by: ACCOUNTS.person, rank: "person" },
        null,
      ],
    ]);
    // Its copies go to its home, the person's Tenant, named a<id>, on its own queue.
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    );
    for (let i = 0; i < 5 && (await runDurableObjectAlarm(stub)); i++);
    const copies = (
      await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
    ).filter((s) => s.path === "/audit/copies");
    expect(copies.map((s) => field(s.body, "origin"))).toEqual([
      "a" + String(AGENT),
    ]);
    const sent = field(copies[0]?.body, "copies");
    // Its making and what it may start, then the suspension and its lift.
    expect(Array.isArray(sent) ? sent.length : 0).toBe(4);
    expect(await inAccount(AGENT, (c) => AuditSql.drained(c.sql))).toBe(true);
  });

  it("keeps its audit copies while its home refuses them, and lets them go after a day of refusals", async () => {
    await world();
    const home = env.TenantDomain.getByName("t" + String(ACCOUNTS.person));
    await runInDurableObject(home, async (_instance, state) => {
      await state.storage.put("auditRefused", true);
    });
    expect((await as("person", "PUT", "/stop")).status).toBe(200);
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    );
    const waiting = () =>
      inAccount(AGENT, (c) => ({
        drained: AuditSql.drained(c.sql),
        queued: c.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'audit/deliver'",
          )
          .toArray()
          .map((r) => JSON.parse(r.payload) as unknown),
      }));
    const refused = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 5 && (await runDurableObjectAlarm(stub)); i++);
      // Refused (403: an agent's first copies can beat the stream that tells its home of it), they
      // wait, and the next try is queued with its backoff.
      expect(await waiting()).toEqual({
        drained: false,
        queued: [{ type: "audit/deliver", attempt: 1 }],
      });
      expect(String(refused.mock.calls[0]?.[0])).toContain(
        "didn't take its copies (attempt 1, 403",
      );
      // Still refused a day of tries later, they're let go: kept for ever, they'd hold this
      // account's copies to any other Tenant behind them.
      await inAccount(AGENT, (c) => {
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'audit/deliver'");
        QueueSql.ensure(
          c.sql,
          { type: "audit/deliver", attempt: 34 },
          { priority: Queue.PRIORITY_BACKGROUND, scheduled: Date.now() },
        );
      });
      for (let i = 0; i < 5 && (await runDurableObjectAlarm(stub)); i++);
      expect(await waiting()).toEqual({ drained: true, queued: [] });
      expect(String(refused.mock.calls.at(-1)?.[0])).toContain(
        "still refuses them; its copies are dropped (attempt 35, 403",
      );
    } finally {
      refused.mockRestore();
    }
  });

  it("is suspended for every token of its own, isn't started so, and works again with the same ones once lifted", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    expect(await sealedStop(own)).toBeUndefined();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const stop = await as("person", "PUT", "/stop");
    expect(stop.status).toBe(200);
    const by = { by: "mona", at: anyNumber };
    expect(stop.body).toEqual({
      stopped: { ...by, why: "", top: null },
      session: { id, state: "stopping" },
    });
    expect(await sealedStop(own)).toEqual(by);
    // Its home is told why too, for its owner's listing.
    expect(await toldHome()).toEqual({ ...by, why: "", top: null });
    expect(await stoppedIn()).toEqual({
      reason: "stopped",
      ...by,
      rank: "person",
      why: "",
      stops: [{ ...by, why: "", top: null }],
    });
    const held = text(
      (
        await call(
          AGENT,
          await runnerSeal("r1", "person"),
          "GET",
          "/session/token?session=" + id,
          null,
        )
      ).body,
      "token",
    );
    expect(await sealedStop(held)).toEqual(by);
    // Its session gone, it's still stopped.
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await sealedStop(own)).toEqual(by);
    // A start doesn't lift it: that's its own act, and says who suspended it.
    const refused = await start({ resume: true });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      type: "suspended",
      message: matching(/^Suspended by mona at .*: lift it first/),
    });
    expect((await as("person", "DELETE", "/stop")).status).toBe(204);
    const again = await started({ resume: true });
    expect(field((await jobs()).at(-1), "spec", "kind")).toBe("resume");
    expect(await sealedStop(own)).toBeUndefined();
    expect(await toldHome()).toBeNull();
    expect(await stoppedIn()).toBeNull();
    expect(await newest()).toMatchObject({ id: again, state: "starting" });
  });

  it("needs no session: one working outside githost is stopped, and let work again without starting one", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    expect((await as("person", "DELETE", "/session")).status).toBe(404);
    expect(await sealedStop(own)).toBeUndefined();
    const stop = await as("person", "PUT", "/stop");
    expect(stop.body).toMatchObject({ session: null });
    expect(await jobs()).toEqual([]);
    expect(await sealedStop(own)).toEqual({ by: "mona", at: anyNumber });
    expect((await as("person", "DELETE", "/stop")).status).toBe(204);
    expect(await sealedStop(own)).toBeUndefined();
    expect(await toldHome()).toBeNull();
    expect((await as("person", "DELETE", "/stop")).status).toBe(204);
  });

  it("stays suspended when a start is asked, and a lift sees another suspension that came meanwhile", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    await as("person", "PUT", "/stop");
    const first = await sealedStop(own);
    expect((await start()).status).toBe(409);
    expect(await jobs()).toEqual([]);
    expect(await sealedStop(own)).toEqual(first);
    await inAccount(AGENT, (c) => {
      const before = StopOps.marksOf(c);
      const admin: Stop.Standing = {
        id: ACCOUNTS.admin,
        login: "hubot",
        rank: "owner",
      };
      acted(c, () => StopOps.putStop(c, admin, "", Date.now() + 1));
      expect(() => StopOps.requireSameStops(c, before)).toThrow(
        /hubot stopped it while it was starting/,
      );
    });
  });

  it("isn't stopped by a renewal, though its old session is stopping", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await started({ fresh: true });
    expect(await sealedStop(own)).toBeUndefined();
    expect(await stoppedIn()).toBeNull();
  });

  it("is started again only by whoever stopped it, or someone level with them or above", async () => {
    await world();
    await setChain("agent", ["stranger", "admin", "person"]);
    const agent = (id: number): Stop.Standing => ({
      id,
      login: "a" + String(id),
      rank: "agent",
    });
    const near = agent(ACCOUNTS.stranger);
    const far = agent(ACCOUNTS.admin);
    const gone = agent(7);
    const person: Stop.Standing = { id: 1, login: "mona", rank: "person" };
    const other: Stop.Standing = { id: 2, login: "ines", rank: "person" };
    const owner: Stop.Standing = { id: 3, login: "olga", rank: "owner" };
    // Who stopped it, and who may start it again.
    const rows: readonly [Stop.Standing, readonly Stop.Standing[]][] = [
      [gone, [near, far, person, other, owner]],
      [near, [near, far, person, other, owner]],
      [far, [far, person, other, owner]],
      [person, [person, other, owner]],
      [owner, [owner]],
    ];
    await inAccount(AGENT, (c) => {
      for (const [by, may] of rows)
        for (const who of [near, far, person, other, owner]) {
          const mark: Stop.Mark = { at: 1, by, why: "" };
          const lift = (): void => {
            StopOps.requireMayLift(c, who, mark);
          };
          const name = who.login + " after " + by.login;
          if (may.includes(who)) expect(lift, name).not.toThrow();
          else expect(lift, name).toThrow(/can start it again/);
        }
      // A stop by someone above takes over; one by anyone else leaves it as it was.
      expect(acted(c, () => StopOps.putStop(c, far, "", 1))).toBe(true);
      expect(acted(c, () => StopOps.putStop(c, near, "", 2))).toBe(false);
      expect(acted(c, () => StopOps.putStop(c, person, "", 3))).toBe(true);
      expect(acted(c, () => StopOps.putStop(c, other, "", 4))).toBe(false);
      expect(acted(c, () => StopOps.putStop(c, far, "", 5))).toBe(false);
      expect(acted(c, () => StopOps.putStop(c, owner, "", 6))).toBe(true);
      expect(StopOps.factOf(c)).toEqual({ at: 6, by: "olga" });
    });
  });

  it("of an organization: an owner's suspension waits for an owner, and a maker who left can neither suspend nor start it", async () => {
    await world();
    expect((await construct("stranger")).status).toBe(201);
    // Headed by someone other than the account that owns it, as an organization's is.
    await setChain("agent", ["stranger"]);
    await setMembers("person", ["admin"], ["admin", "stranger"]);
    expect((await as("admin", "PUT", "/stop")).status).toBe(200);
    // Its maker can't lift it, and a start is refused while it stands.
    const refused = await as("stranger", "DELETE", "/stop");
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      type: "stopped",
      message: matching(/an owner of its organization/),
    });
    expect((await as("stranger", "POST", "/session", startBody())).status).toBe(
      409,
    );
    expect((await as("admin", "DELETE", "/stop")).status).toBe(204);
    // An owner outside its chain reads its sessions, as it reads and funds its budget.
    expect((await as("admin", "GET", "/session/list")).status).toBe(200);
    expect((await as("admin", "GET", "/budget")).status).toBe(200);
    // And may choose what it runs on, as they may start it.
    expect(
      await as("admin", "PUT", "/session/model", { effort: "high" }),
    ).toMatchObject({ status: 200, body: { effort: "high" } });
    expect((await as("stranger", "PUT", "/stop")).status).toBe(200);
    expect((await as("stranger", "DELETE", "/stop")).status).toBe(204);

    await setMembers("person", ["admin"], ["admin"]);
    for (const [method, path, body] of [
      ["PUT", "/stop", null],
      ["DELETE", "/stop", null],
      ["DELETE", "/session", null],
      ["POST", "/session", startBody()],
      ["PUT", "/session/model", { effort: "low" }],
      ["GET", "/session/list", null],
    ] as const)
      expect((await as("stranger", method, path, body)).status, path).toBe(404);
  });

  it("can't start itself again, nor can a fine-grained token of its owner's", async () => {
    await world();
    await as("person", "PUT", "/stop");
    expect((await as("agent", "DELETE", "/stop")).status).not.toBe(204);
    const narrow = await principalSeal("person", "fine-grained");
    for (const method of ["PUT", "DELETE"])
      expect((await call(AGENT, narrow, method, "/stop", null)).status).toBe(
        403,
      );
    expect(await stoppedIn()).toMatchObject({ reason: "stopped" });
  });
});

describe("a stop that never finishes", () => {
  it("keeps the session's tokens an hour from when it began stopping; a stop past that ends it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const stop = async (): Promise<number> =>
      (await call(AGENT, await seal("person"), "DELETE", "/session", null))
        .status;
    const token = async (): Promise<unknown> =>
      (
        await call(
          AGENT,
          await runnerSeal("r1", "person"),
          "GET",
          "/session/token?session=" + id,
          null,
        )
      ).body;
    expect(await stop()).toBe(204);
    expect(await newest()).toMatchObject({ state: "stopping" });
    expect(text(await token(), "token")).not.toBe("");
    // Within the hour, a repeat stop leaves it stopping.
    expect(await stop()).toBe(204);
    expect(await newest()).toMatchObject({ state: "stopping" });
    // Its runner never finishes: an hour after it began stopping, no token.
    await inAccount(AGENT, (c) =>
      c.sql
        .exec(
          "UPDATE Session SET since = ? WHERE id = ? RETURNING id",
          Date.now() - Session.LAST_HOUR_MS,
          id,
        )
        .toArray(),
    );
    expect(await token()).toEqual({ refused: "ended" });
    // The repeat stop ends it, and the owner hears it: listed none, not placed on r1.
    expect(await stop()).toBe(204);
    expect(await newest()).toMatchObject({
      state: "ended",
      endedWhy: "stopped; its runner didn't finish stopping within the hour",
    });
    await inAccount(AGENT, (c) => SessionOps.tellListed(c, 0));
    expect(
      await inAccount(
        ACCOUNTS.person,
        (c) =>
          RunnerSql.selectLoads(c.sql, ACCOUNTS.person).find(
            (l) => l.runner.id === "r1",
          )?.live,
      ),
    ).toBe(0);
    // Nothing live: a start goes.
    expect((await start()).status).toBe(202);
  });
});

describe("the repositories a start clones", () => {
  it("those named, once each; left out, the goal's", async () => {
    await world();
    const cloned = async (): Promise<unknown> =>
      field((await jobs()).at(-1), "spec", "repos");
    const first = await started({
      repos: ["mona/site", "mona/tools", "Mona/Tools"],
    });
    expect(await cloned()).toMatchObject([
      { url: matching(/\/mona\/site\.git$/) },
      { url: matching(/\/mona\/tools\.git$/) },
    ]);
    expect(await cloned()).toHaveLength(2);
    await move(moveOf(first, 1, "running"));
    await started({ fresh: true, goal: null });
    expect(await cloned()).toMatchObject([
      { url: matching(/\/mona\/site\.git$/) },
    ]);
  });

  it("a list the runner couldn't clone whole is refused, saying why", async () => {
    await world();
    for (const [repos, says] of [
      [["site"], /owner\/name/],
      [["mona/../x"], /owner\/name/],
      ["mona/site", /owner\/name/],
      [
        Array.from({ length: 11 }, (_, i) => `mona/r${String(i)}`),
        /at most 10/,
      ],
      [["mona/site", "hubot/Site"], /one folder/],
    ] as const) {
      const answer = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session",
        {
          ...startBody(),
          repos,
        },
      );
      expect(answer.status, JSON.stringify(repos)).toBe(422);
      expect(text(answer.body, "message")).toMatch(says);
    }
    expect(await jobs()).toEqual([]);
  });
});

describe("goal and role", () => {
  const role = (name: string): { role: string; program: string } => ({
    role: name,
    program: "mona/program",
  });
  const guideText = (): Promise<string | undefined> =>
    inAccount(
      AGENT,
      (c) => SessionSql.selectLive(c.sql, AGENT)?.guide?.text ?? undefined,
    );

  it("a role's guide is its program's text, read again by a renew and by the same role set anew", async () => {
    await world();
    const first = await started({ role: role("lead") });
    expect(await guideText()).toBe("Lead it.");
    // Read from the agent's queue for its starter by id: a person has no owner to send (an
    // agent starter's is where the Repo finds its grant, canStill).
    expect(
      await runInDurableObject(
        env.RepoDomain.getByName("r" + String(PROGRAM)),
        (_i, state) => state.storage.get("guideFor"),
      ),
    ).toEqual({ owner: null });
    await move(moveOf(first, 1, "running"));
    await program({ lead: "Lead it well." });
    const renewed = await start({ fresh: true, goal: null });
    expect(renewed.status).toBe(202);
    expect(await guideText()).toBe("Lead it well.");
    await program({ lead: "Lead it better." });
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/role",
      { role: role("lead") },
    );
    // Asked now, read from the agent's queue.
    expect(set.status).toBe(202);
    expect(set.body).toMatchObject({ pending: ["guide"] });
    expect(await guideText()).toBe("Lead it well.");
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await guideText()).toBe("Lead it better.");
  });

  it("a guide's text goes to a full credential, and to the agent itself on any of its own", async () => {
    await world();
    const id = await started({ role: role("lead") });
    for (const [who, token, shown] of [
      ["person", "full", "Lead it."],
      ["person", "fine-grained", null],
      [
        "person",
        { scopes: { issues: "read", pull_requests: "read" }, repos: "all" },
        null,
      ],
      ["agent", "full", "Lead it."],
      ["agent", "fine-grained", "Lead it."],
    ] as const) {
      const as = await principalSeal(who, token);
      const guide = {
        role: "lead",
        // Named to a token that reads what's said of an agent's work.
        program:
          who === "person" && token === "fine-grained" ? null : "mona/program",
        text: shown,
      };
      const at = who + " " + JSON.stringify(token) + " ";
      for (const path of ["/session", "/session/" + id])
        expect(
          await call(AGENT, as, "GET", path, null),
          at + path,
        ).toMatchObject({
          status: 200,
          body: { guide },
        });
      expect(
        await call(AGENT, as, "GET", "/session/list", null),
        at,
      ).toMatchObject({
        status: 200,
        body: { sessions: [{ guide }] },
      });
    }
  });

  it("a start keeps its last session's goal unless given one, resumed or afresh", async () => {
    await world();
    const stopped = async (): Promise<void> => {
      const live = await inAccount(
        AGENT,
        (c) => SessionSql.selectLive(c.sql, AGENT)?.id ?? "",
      );
      await move(moveOf(live, 1, "running"));
      await move(moveOf(live, 2, "ended", { why: "stopped" }));
    };
    const goalNow = async (): Promise<unknown> =>
      await inAccount(AGENT, (c) => SessionSql.selectLive(c.sql, AGENT)?.goal);
    await started({ goal: { repo: "mona/site", number: 7 } });
    await stopped();
    await started({ resume: true, goal: null });
    expect(await goalNow()).toEqual({ repo: "mona/site", number: 7 });
    await stopped();
    await started({ resume: true, goal: { repo: "mona/site", number: 9 } });
    expect(await goalNow()).toEqual({ repo: "mona/site", number: 9 });
    await stopped();
    // Started again afresh, as a failed start is restarted: the goal it had.
    await started({ goal: null });
    expect(await goalNow()).toEqual({ repo: "mona/site", number: 9 });
  });

  it("a resumed session keeps its role, read again; a start afresh has none", async () => {
    await world();
    const stopped = async (): Promise<void> => {
      const live = await inAccount(
        AGENT,
        (c) => SessionSql.selectLive(c.sql, AGENT)?.id ?? "",
      );
      await move(moveOf(live, 1, "running"));
      await move(moveOf(live, 2, "ended", { why: "stopped" }));
    };
    await started({ role: role("lead") });
    await stopped();
    await program({ lead: "Lead it on." });
    await started({ resume: true });
    expect(await guideText()).toBe("Lead it on.");
    await stopped();
    await started();
    expect(await guideText()).toBeUndefined();
    // Asked for none, it has none, its conversation resumed all the same.
    await stopped();
    await started({ role: role("lead"), resume: true });
    await stopped();
    await started({ role: null, resume: true });
    expect(await guideText()).toBeUndefined();
  });

  it("a role's program kit rides its start's job, read again by a renew; none, and the job has none", async () => {
    await world();
    const kit = {
      settings: { env: { PROGRAM_BROWSER: "ws://127.0.0.1:7700/chromium" } },
      mcpServers: {
        "cloudflare-docs": {
          type: "http",
          url: "https://docs.mcp.cloudflare.com/mcp",
        },
      },
    };
    const kitOfJob = (job: unknown): unknown =>
      (job as { spec: { kit?: unknown } }).spec.kit;
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(PROGRAM)),
      async (_instance, state) => state.storage.put("kit", kit),
    );
    const first = await started({ role: role("lead") });
    expect(kitOfJob((await jobs()).at(-1))).toEqual(kit);
    await move(moveOf(first, 1, "running"));
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(PROGRAM)),
      async (_instance, state) => state.storage.delete("kit"),
    );
    expect((await start({ fresh: true, goal: null })).status).toBe(202);
    expect(kitOfJob((await jobs()).at(-1))).toBeUndefined();
  });

  describe("a model and an effort", () => {
    const ranOn = async (): Promise<unknown> => {
      const s = await newest();
      return {
        model: field(s, "model"),
        effort: field(s, "effort"),
        from: [field(s, "modelFrom"), field(s, "effortFrom")],
      };
    };
    const jobOn = async (): Promise<unknown[]> => {
      const agent = field((await jobs()).at(-1), "spec", "agent");
      return [field(agent, "model"), field(agent, "effort")];
    };
    const choose = async (body: object) =>
      await call(AGENT, await seal("person"), "PUT", "/session/model", body);
    const roleNames = async (runsOn: object): Promise<void> => {
      await runInDurableObject(
        env.RepoDomain.getByName("r" + String(PROGRAM)),
        async (_instance, state) => state.storage.put("runsOn", runsOn),
      );
    };
    /** An agent that made this one, running on `runs` (null: it never ran). */
    const MAKER = 2 ** 40 + 77;
    const madeBy = async (runs: object | null): Promise<void> => {
      await runInDurableObject(
        env.AccountDomain.getByName(Account.objectName({ accountId: MAKER })),
        async (instance, state) => {
          await state.storage.deleteAll();
          if (instance instanceof AccountDomain) {
            instance.context = undefined;
            instance.schema.forget();
          }
        },
      );
      const made = await call(
        MAKER,
        await serviceSeal("auth", "create", { for: MAKER }),
        "POST",
        "/",
        {
          accountId: MAKER,
          login: "mona/maker",
          type: "Bot",
          name: "maker",
          ownerId: ACCOUNTS.person,
          mayStart: true,
          given: null,
          models: null,
          effort: null,
          creatorId: ACCOUNTS.person,
          chain: [ACCOUNTS.person],
        },
      );
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      if (runs !== null)
        await inAccount(MAKER, (c) => {
          const ref = { accountId: MAKER, id: "m".repeat(20) };
          SessionSql.insert(
            c.sql,
            {
              ...ref,
              runner: "r1",
              runnerOwnerId: ACCOUNTS.person,
              startedBy: ACCOUNTS.person,
              goal: null,
              message: null,
              renews: null,
              resumes: null,
              metered: false,
              place: "computer",
              chosen: runs as { model: string; effort: string },
            },
            1,
          );
        });
      await inAccount(AGENT, (c) => {
        c.sql.exec(
          "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?, ?, ?) " +
            "ON CONFLICT (accountId) DO UPDATE SET creatorId = excluded.creatorId, chain = excluded.chain",
          AGENT,
          MAKER,
          JSON.stringify([MAKER, ACCOUNTS.person]),
        );
      });
    };

    it("nobody chose: githost's default, recorded and named in the job", async () => {
      await world();
      await started();
      expect(await ranOn()).toEqual({
        model: "claude-opus-5-6",
        effort: "medium",
        from: ["default", "default"],
      });
      expect(await jobOn()).toEqual(["claude-opus-5-6", "medium"]);
    });

    it("chosen at a start, it's kept by a renew, and a wake's job names it", async () => {
      await world();
      const id = await started({ model: "claude-sonnet-5-5", effort: "high" });
      const on = {
        model: "claude-sonnet-5-5",
        effort: "high",
        from: ["chosen", "chosen"],
      };
      expect(await ranOn()).toEqual(on);
      await move(moveOf(id, 1, "asleep"));
      expect(await wakeCheck({})).toMatchObject({
        agent: { model: "claude-sonnet-5-5", effort: "high" },
      });
      expect((await start({ fresh: true, goal: null })).status).toBe(202);
      expect(await ranOn()).toEqual(on);
      expect(await jobOn()).toEqual(["claude-sonnet-5-5", "high"]);
    });

    it("a change starts nothing and holds from the next session; null chooses none again", async () => {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      const count = (await jobs()).length;
      expect(await choose({ effort: "high" })).toEqual({
        status: 200,
        body: { model: null, effort: "high" },
      });
      expect(await jobs()).toHaveLength(count);
      expect(await ranOn()).toMatchObject({ effort: "medium" });
      const list = await call(
        AGENT,
        await seal("person"),
        "GET",
        "/session/list",
        null,
      );
      expect(field(list.body, "chosen")).toEqual({
        model: null,
        effort: "high",
      });
      await start({ fresh: true, goal: null });
      expect(await ranOn()).toMatchObject({
        effort: "high",
        from: ["default", "chosen"],
      });
      await choose({ effort: null });
      await start({ fresh: true, goal: null, message: "again" });
      expect(await ranOn()).toMatchObject({ effort: "medium" });
      // A start says it too, in its own body.
      await start({ fresh: true, goal: null, message: "max", effort: "max" });
      expect(await ranOn()).toMatchObject({ effort: "max" });
      await start({ fresh: true, goal: null, message: "max", effort: null });
      expect(await ranOn()).toMatchObject({
        effort: "medium",
        from: ["default", "default"],
      });
    });

    it("tells its home each change of what's chosen", async () => {
      await world();
      const told = async (): Promise<unknown[]> => {
        await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
        return (
          await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
        ).flatMap((s) => {
          const events = field(s.body, "events");
          const list: readonly unknown[] = Array.isArray(events) ? events : [];
          return list.filter((e) => field(e, "type") === "account/model");
        });
      };
      const said = {
        accountId: AGENT,
        model: null,
        effort: "high",
        modelsAllowed: null,
        effortMax: null,
      };
      await choose({ effort: "high" });
      await choose({ effort: "high" });
      expect(await told()).toMatchObject([said]);
      await started({ model: "claude-sonnet-5-5" });
      const both = { ...said, model: "claude-sonnet-5-5" };
      expect(await told()).toMatchObject([said, both]);
    });

    it("keeps what it really ran on beside what was chosen, its last turn's included", async () => {
      await world();
      const id = await started({ effort: "hihg" });
      expect(await newest()).toMatchObject({ effort: "hihg", ran: null });
      const ran = { model: "claude-opus-5-5", effort: "medium" };
      await move(moveOf(id, 1, "running", { ran }));
      expect(await newest()).toMatchObject({ effort: "hihg", ran });
      // A move that doesn't say changes nothing.
      await move(moveOf(id, 2, "asleep"));
      expect(await newest()).toMatchObject({ ran });
      const last = { model: "claude-haiku-4-5", effort: null };
      await move(moveOf(id, 3, "ended", { ran: last }));
      expect(await newest()).toMatchObject({ state: "ended", ran: last });
    });

    it("a role's file decides what nobody chose, and an edit to it reaches the next start", async () => {
      await world();
      await roleNames({ model: null, effort: "high" });
      const id = await started({
        role: role("lead"),
        model: "claude-sonnet-5-5",
      });
      expect(await ranOn()).toEqual({
        model: "claude-sonnet-5-5",
        effort: "high",
        from: ["chosen", "role"],
      });
      expect(await jobOn()).toEqual(["claude-sonnet-5-5", "high"]);
      await move(moveOf(id, 1, "running"));
      await roleNames({ model: "claude-haiku-5-5", effort: "low" });
      await start({ fresh: true, goal: null });
      expect(await ranOn()).toEqual({
        model: "claude-sonnet-5-5",
        effort: "low",
        from: ["chosen", "role"],
      });
    });

    it("with neither, it's its maker's own, though a person starts it", async () => {
      await world();
      await madeBy({ model: "claude-fable-5-2", effort: "high" });
      await started();
      expect(await ranOn()).toEqual({
        model: "claude-fable-5-2",
        effort: "high",
        from: ["creator", "creator"],
      });
      expect(await jobOn()).toEqual(["claude-fable-5-2", "high"]);
    });

    it("a maker githost has seen run nothing isn't said to be where it came from", async () => {
      await world();
      await madeBy(null);
      await started();
      expect(await ranOn()).toEqual({
        model: "claude-opus-5-6",
        effort: "medium",
        from: ["default", "default"],
      });
    });

    it("filled in past what the agent that started it may give, it fails saying so, and queues nothing (#236)", async () => {
      await world();
      const asked = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session",
        startBody(),
      );
      expect(asked.status).toBe(202);
      // As if an agent capped to Sonnet 5.5 and high had started it: nothing chosen, so it's filled in.
      await inAccount(AGENT, (c) =>
        c.sql.exec(
          "UPDATE SessionPrepare SET limitModels = ?, limitEffort = ?",
          JSON.stringify(["claude-sonnet-5-5"]),
          "high",
        ),
      );
      await runDurableObjectAlarm(stubOf("agent"));
      expect(await newest()).toMatchObject({
        id: text(asked.body, "id"),
        state: "ended",
        endedWhy: matching(
          /^failed: .*model: claude-opus-5-6 \(yours: Sonnet 5\.5 \(claude-sonnet-5-5\)\)$/,
        ),
      });
      expect(await jobs()).toEqual([]);
      // Within it, the same start goes.
      await inAccount(AGENT, (c) => c.sql.exec("DELETE FROM SessionPrepare"));
      await roleNames({ model: "claude-sonnet-5-5", effort: "high" });
      const again = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session",
        startBody({ role: role("lead") }),
      );
      expect(again.status).toBe(202);
      await inAccount(AGENT, (c) =>
        c.sql.exec(
          "UPDATE SessionPrepare SET limitModels = ?, limitEffort = ?",
          JSON.stringify(["claude-sonnet-5-5"]),
          "high",
        ),
      );
      await runDurableObjectAlarm(stubOf("agent"));
      expect(await jobOn()).toEqual(["claude-sonnet-5-5", "high"]);
    });

    it("a recast before its start is prepared keeps the starter's limit for the new role's file (#236)", async () => {
      await world();
      await roleNames({ model: "claude-sonnet-5-5", effort: "high" });
      const asked = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session",
        startBody({ role: role("lead") }),
      );
      expect(asked.status).toBe(202);
      // As if an agent capped to Sonnet 5.5 had started it; its role's file says Sonnet, within it.
      await inAccount(AGENT, (c) =>
        c.sql.exec(
          "UPDATE SessionPrepare SET limitModels = ?",
          JSON.stringify(["claude-sonnet-5-5"]),
        ),
      );
      // Recast, before the prepare runs, to a role whose file says Fable.
      await roleNames({ model: "claude-fable-5-2", effort: "high" });
      const recast = await call(
        AGENT,
        await seal("person"),
        "PUT",
        "/session/role",
        { role: role("scout") },
      );
      expect(recast.status).toBe(202);
      await runDurableObjectAlarm(stubOf("agent"));
      expect(await newest()).toMatchObject({
        id: text(asked.body, "id"),
        state: "ended",
        endedWhy: matching(/model: claude-fable-5-2 \(yours: Sonnet 5\.5/),
      });
      expect(await jobs()).toEqual([]);
    });

    it("tells its home what it may start agents on, as that changes", async () => {
      await world();
      const told = async (): Promise<unknown[]> => {
        await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
        return (
          await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
        ).flatMap((s) => {
          const events = field(s.body, "events");
          const list: readonly unknown[] = Array.isArray(events) ? events : [];
          return list.filter((e) => field(e, "type") === "account/model");
        });
      };
      const put = async (starts: Agents.StartsBody) =>
        await call(AGENT, await seal("person"), "PUT", "/starts", starts);
      const capped = { models: ["claude-haiku-5-5"], effort: "low" };
      expect((await put(capped)).status).toBe(200);
      expect(await told()).toMatchObject([
        { modelsAllowed: ["claude-haiku-5-5"], effortMax: "low" },
      ]);
      // Said again as it is, it isn't told again.
      expect((await put({ mayStart: true, ...capped })).status).toBe(200);
      expect(await told()).toHaveLength(1);
    });

    it("what isn't a harness's word is refused in the answer, naming what is; a stranger chooses nothing", async () => {
      await world();
      for (const bad of [
        { model: "--dangerously-skip-permissions" },
        { model: "a b" },
        { effort: "-x" },
        { effort: 3 },
      ]) {
        const answer = await choose(bad);
        expect(answer.status, JSON.stringify(bad)).toBe(422);
        expect(text(answer.body, "message")).toMatch(/as its harness names it/);
        expect(
          (await start(bad as Partial<Session.StartBody>)).status,
          JSON.stringify(bad),
        ).toBe(422);
      }
      expect((await choose({})).status).toBe(422);
      const stranger = await call(
        AGENT,
        await seal("stranger"),
        "PUT",
        "/session/model",
        { effort: "max" },
      );
      expect(stranger.status).toBe(404);
      const read = async (who: "person" | "stranger") =>
        await call(AGENT, await seal(who), "GET", "/session/model", null);
      expect((await read("stranger")).status).toBe(404);
      await choose({ effort: "high" });
      expect(await read("person")).toEqual({
        status: 200,
        body: { model: null, effort: "high" },
      });
      // What an agent runs on is auth's own to ask.
      expect(
        (
          await call(
            AGENT,
            await seal("person"),
            "GET",
            "/session/runs-on",
            null,
          )
        ).status,
      ).toBeGreaterThanOrEqual(400);
    });
  });

  it("a role set while a renew reads the old one is the one it keeps", async () => {
    await world();
    const first = await started({ role: role("lead") });
    await move(moveOf(first, 1, "running"));
    const bearer = await seal("person");
    await inAccount(AGENT, async (context) => {
      const access = {
        context,
        caller: await callerOf(bearer),
        rid: "test",
        admitted: { onlyAsAdmin: false, reason: undefined },
      };
      // The renew reads the Repo first; the recast lands before its read comes back.
      let recast = false;
      const meanwhile = new Proxy(context.env.RepoDomain, {
        get(target, key) {
          if (key !== "getByName") return Reflect.get(target, key) as unknown;
          return (name: string) => {
            const stub = target.getByName(name);
            return {
              fetch: async (...args: Parameters<typeof stub.fetch>) => {
                const answer = await stub.fetch(...args);
                if (!recast) {
                  recast = true;
                  await SessionOps.setRole(
                    access,
                    { role: role("scout") },
                    Date.now(),
                  );
                }
                return answer;
              },
            };
          };
        },
      });
      await SessionOps.startSession(
        {
          ...access,
          context: {
            ...context,
            env: { ...context.env, RepoDomain: meanwhile },
          },
        },
        startBody({ fresh: true, goal: null }),
        Date.now(),
      );
    });
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await guideText()).toBe("Scout ahead.");
  });

  it("a role that can't be read refuses the start and the recast, saying why, and changes nothing", async () => {
    await world();
    // A program the starter can't read is refused in the request, saying why.
    const refusals: readonly [
      string,
      { role: string; program: string },
      Parameters<typeof program>[0],
      RegExp,
    ][] = [
      ["hidden", role("lead"), "hidden", /mona\/program you can read/],
      [
        "no such repository",
        { role: "lead", program: "mona/nowhere" },
        { lead: "x" },
        /mona\/nowhere you can read/,
      ],
    ];
    for (const [what, asked, how, message] of refusals) {
      await program(how);
      const answer = await start({ role: asked });
      expect(answer.status, what).toBe(422);
      expect(text(answer.body, "message"), what).toMatch(message);
    }
    expect(await jobs()).toEqual([]);
    // A role that isn't there is found by the read, from the queue: the start fails, saying why.
    await program({ lead: "x" });
    const ghost = await start({ role: role("ghost") });
    expect(ghost.status).toBe(202);
    expect(await newest()).toMatchObject({
      id: text(ghost.body, "id"),
      state: "ended",
      endedWhy: matching(/^failed: role: .*roles\/ghost\.md/),
    });
    expect(await jobs()).toEqual([]);
    await program({ lead: "Lead it." });
    await started({ role: role("lead") });
    for (const [what, asked, how] of refusals) {
      await program(how);
      const answer = await call(
        AGENT,
        await seal("person"),
        "PUT",
        "/session/role",
        { role: asked },
      );
      expect(answer.status, what).toBe(422);
    }
    // A recast to a role that isn't there is let go from the queue: the role stays as it was.
    await program({ lead: "Lead it." });
    const recast = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/role",
      { role: role("ghost") },
    );
    expect(recast.status).toBe(202);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await guideText()).toBe("Lead it.");
    expect(await newest()).toMatchObject({ state: "starting" });
    // Whoever made it hears: the 202 was long ago, and nobody else is looking.
    const heard = await makerHeard();
    expect(heard[0]).toMatch(/^mona\/scout couldn't read its role/);
    expect(heard.at(-1)).toMatch(
      /^mona\/scout keeps its role: ghost couldn't be read: /,
    );
  });

  it("a role set at the start is set at its startedAt; each recast is strictly later, even in the same ms", async () => {
    await world();
    const answer = await start({
      role: { role: "lead", program: "mona/program" },
    });
    expect(answer.status).toBe(202);
    const startedAt = num(answer.body, "startedAt");
    expect(num(await newest(), "guide", "setAt")).toBe(startedAt);
    const setAts: number[] = [];
    for (const role of ["scout", "scout", "lead"]) {
      await inAccount(AGENT, async (context) => {
        const access = {
          context,
          caller: await callerOf(await seal("person")),
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
        };
        await SessionOps.setRole(
          access,
          { role: { role, program: "mona/program" } },
          startedAt,
        );
        // Called here, not through the Domain's fetch, which arms the queue's alarm after a request.
        await QueueOps.scheduleNextAlarm(context, Date.now());
      });
      await runDurableObjectAlarm(stubOf("agent"));
      setAts.push(num(await newest(), "guide", "setAt"));
    }
    expect(setAts).toEqual([startedAt + 1, startedAt + 2, startedAt + 3]);
    // Cleared.
    const cleared = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/role",
      { role: null },
    );
    expect(cleared.status).toBe(200);
    expect(field(cleared.body, "guide")).toBeNull();
  });

  it("a goal set anew is recorded with who and when, and wakes an asleep session to hear it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/goal",
      {
        goal: { repo: "mona/site", number: 8 },
        message: "this next",
      },
    );
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({
      goal: { repo: "mona/site", number: 8 },
      message: "this next",
      goalSetBy: ACCOUNTS.person,
      goalVersion: 1,
    });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "wake", session: id, by: "mona" },
    });
    expect(await newest()).toMatchObject({ wokenBy: ACCOUNTS.person });
    // Running: read at its next turn, no wake.
    await move(moveOf(id, 2, "running"));
    const count = (await jobs()).length;
    await call(AGENT, await seal("person"), "PUT", "/session/goal", {
      goal: null,
      message: null,
    });
    expect(await jobs()).toHaveLength(count);
  });

  it("refuses a goal that names a file: an issue goes by its number", async () => {
    await world();
    await started();
    const refused = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/goal",
      { goal: { repo: "mona/site", path: "issues/next.md" }, message: null },
    );
    expect(refused.status).toBe(422);
  });

  it("a goal or role set by another is a line in the agent's Inbox, sent from its queue after the request", async () => {
    await world();
    const id = await started();
    const inbox = "i" + String(AGENT);
    const lines = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, inbox))
        .filter(
          (s) =>
            s.method === "POST" &&
            s.path === "/deliver" &&
            text(s.body, "event").includes(id),
        )
        .map((s) => s.body);
    const actor = { accountId: ACCOUNTS.person, kind: "User", ownerId: null };
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/goal",
      { goal: { repo: "mona/site", number: 8 }, message: null },
    );
    expect(set.status).toBe(200);
    // Not in the request: queued, and sent when the agent's queue runs.
    expect(await lines()).toEqual([]);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await lines()).toEqual([
      {
        event: "goal:" + id + ":1",
        repo: null,
        subject: {
          type: "Session",
          id,
          title: "Goal: mona/site#8",
          url: "/agents/mona/scout",
        },
        reason: "goal",
        involved: null,
        actor,
        retiredMentionId: null,
        watch: null,
        state: {
          v: 1,
          now: { goal: "mona/site#8" },
          was: { goal: "mona/site#7" },
        },
        look: false,
        admin: false,
        at: anyNumber,
      },
    ]);
    // A role set, then cleared: each a line, settled on `role`.
    for (const role of [{ role: "lead", program: "mona/program" }, null]) {
      const answer = await call(
        AGENT,
        await seal("person"),
        "PUT",
        "/session/role",
        { role },
      );
      // Set: its guide read from the queue, then its line. Cleared: done in the request.
      expect(answer.status).toBe(role === null ? 200 : 202);
      await runDurableObjectAlarm(stubOf("agent"));
      await runDurableObjectAlarm(stubOf("agent"));
    }
    const roles = (await lines()).slice(1);
    expect(roles).toMatchObject([
      {
        event: matching(new RegExp("^role:" + id + ":\\d+$")),
        subject: {
          type: "Session",
          title: "Role: lead",
          url: "/agents/mona/scout#role",
        },
        reason: "goal",
        actor,
        state: { now: { role: matching(/^lead@/) }, was: { role: "" } },
      },
      {
        subject: { title: "Role cleared", url: "/agents/mona/scout#role" },
        state: { now: { role: "" }, was: { role: "lead" } },
      },
    ]);
    expect(field(roles[0], "event")).not.toBe(field(roles[1], "event"));
  });

  it("a running session's goal set by another reaches its Inbox from the alarm alone, on a subject of its own session", async () => {
    await world();
    const inbox = "i" + String(AGENT);
    const goalLines = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, inbox))
        .filter(
          (s) =>
            s.method === "POST" &&
            s.path === "/deliver" &&
            text(s.body, "event").startsWith("goal:"),
        )
        .map((s) => s.body);
    const first = await started();
    await move(moveOf(first, 1, "running"));
    const clear = async (): Promise<void> => {
      const set = await call(
        AGENT,
        await seal("person"),
        "PUT",
        "/session/goal",
        { goal: null, message: "drop it, this instead" },
      );
      expect(set.status).toBe(200);
      // The request armed the alarm, and the alarm alone sends it.
      expect(await runDurableObjectAlarm(stubOf("agent"))).toBe(true);
    };
    await clear();
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    const second = await started();
    await move(moveOf(second, 1, "running"));
    await clear();
    // Each session counts its goal from 1: its own subject keeps the Inbox from taking the second
    // session's version 1 for the first's, heard already.
    expect(await goalLines()).toMatchObject([
      {
        event: "goal:" + first + ":1",
        subject: { type: "Session", id: first, title: "Goal cleared" },
        state: { v: 1, now: { goal: "" } },
      },
      {
        event: "goal:" + second + ":1",
        subject: { type: "Session", id: second, title: "Goal cleared" },
        state: { v: 1, now: { goal: "" } },
      },
    ]);
  });

  it("a line that fails is tried again with backoff, a throttle or a timeout too; one refused for good is let go", async () => {
    await world();
    const id = await started();
    const line: Session.Line = {
      kind: "goal",
      session: id,
      version: 1,
      now: "",
      was: "mona/site#7",
      by: ACCOUNTS.person,
      at: Date.now(),
    };
    const queuedLines = (context: Account.Context): unknown[] =>
      context.sql
        .exec<{ scheduled: number; payload: string }>(
          "SELECT scheduled, payload FROM actor_queue WHERE type = 'session/line' ORDER BY messageId",
        )
        .toArray()
        .map((r) => ({
          scheduled: r.scheduled,
          payload: JSON.parse(r.payload) as unknown,
        }));
    await inAccount(AGENT, async (c) => {
      for (const [status, retried] of [
        [503, true],
        [429, true],
        [408, true],
        [403, false],
        [404, false],
      ] as const) {
        c.sql
          .exec(
            "DELETE FROM actor_queue WHERE type = 'session/line' RETURNING messageId",
          )
          .toArray();
        const before = Date.now();
        await TellingOps.tellLine(
          {
            ...c,
            env: {
              ...c.env,
              InboxDomain: answering(c.env.InboxDomain, status),
            },
          },
          line,
          2,
        );
        const queued = queuedLines(c);
        if (!retried) {
          expect(queued, String(status)).toEqual([]);
          continue;
        }
        expect(queued, String(status)).toEqual([
          {
            scheduled: anyNumber,
            payload: { type: "session/line", line, attempt: 3 },
          },
        ]);
        expect(field(queued[0], "scheduled")).toBeGreaterThanOrEqual(
          before + Session.listedRetryMs(2),
        );
      }
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'session/line' RETURNING messageId",
        )
        .toArray();
    });
  });
});

/** A namespace whose objects answer every fetch with `status`. */
function answering(
  namespace: DurableObjectNamespace,
  status: number,
  type = "status-" + String(status),
  meanwhile: () => void = () => {},
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, key): unknown {
            if (key !== "fetch") {
              const value: unknown = Reflect.get(stub, key);
              return value;
            }
            return () => {
              meanwhile();
              return Promise.resolve(
                Response.json({ type, message: "No" }, { status }),
              );
            };
          },
        });
    },
  });
}

/** A namespace whose objects answer as they do, with `then` run after each has and before its caller hears. */
function afterAnswer(
  namespace: DurableObjectNamespace,
  then: () => void,
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) => ({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const answer = await target.getByName(name).fetch(input, init);
          then();
          return answer;
        },
      });
    },
  });
}

describe("moves", () => {
  it("tells the agent's Inbox no open goal once the agent has said it's done (githost#1039)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const said = await call(AGENT, await seal("agent"), "POST", "/goal/claim", {
      evidence: [],
    });
    expect(said.status, JSON.stringify(said.body)).toBeLessThan(300);
    await move(moveOf(id, 2, "asleep"));
    const asleep = await asleepSent();
    expect(asleep).toHaveLength(1);
    expect(asleep[0]?.body).not.toHaveProperty("goalOpen");
  });

  it("apply in seq order, from the session's runner only; asleep tells the agent's Inbox", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 2, "running"));
    await move(moveOf(id, 1, "asleep"));
    expect(await newest()).toMatchObject({ state: "running" });
    await move(moveOf(id, 3, "asleep", { runner: "r2" }));
    expect(await newest()).toMatchObject({ state: "running" });
    await move(moveOf(id, 3, "asleep"));
    expect(await newest()).toMatchObject({
      state: "asleep",
      nativeId: "n-" + id,
      workdir: "/work/scout",
    });
    const asleep = await asleepSent();
    expect(asleep).toHaveLength(1);
    expect(asleep[0]?.body).toMatchObject({ sessionId: id, goalOpen: true });
    await move(
      moveOf(id, 4, "ended", {
        why: "stopped",
        kept: [
          {
            repo: ".",
            repository: "mona/site",
            ref: "scout/wip",
            sha: "abc",
            result: null,
            notes: [],
          },
          // From a RunnerQueue before the repository was carried.
          { repo: "docs", ref: null, sha: null, result: "nothing", notes: [] },
        ],
      }),
    );
    expect(await newest()).toMatchObject({
      state: "ended",
      endedWhy: "stopped",
      kept: [
        {
          repo: ".",
          repository: "mona/site",
          ref: "scout/wip",
          sha: "abc",
          result: null,
          notes: [],
        },
        {
          repo: "docs",
          repository: null,
          ref: null,
          sha: null,
          result: "nothing",
          notes: [],
        },
      ],
    });
  });

  it("keeps no name of what a download lacks: that's its own row's, and goes with it (githost#1023)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "ended", {
        why: "stopped",
        kept: [
          {
            repo: "site",
            repository: "mona/site",
            ref: null,
            sha: null,
            result: "failed",
            notes: ["the push was refused"],
            download: {
              name: "left-1.zip",
              bytes: 9,
              files: 2,
              missing: { files: 1, names: ["key.pem"], folders: false },
            },
          },
        ],
      }),
    );
    const kept = await inAccount(AGENT, (c) =>
      c.sql
        .exec<{ kept: string }>("SELECT kept FROM Session WHERE id = ?", id)
        .one(),
    );
    expect(kept.kept).toContain("the push was refused");
    expect(kept.kept).not.toContain("key.pem");
  });
});

describe("a turn the model proxy refused for a spent budget (githost#126)", () => {
  const refusedWhy =
    "failed: its last turn failed: Its budget is spent: funding it wakes it, with its memory.";

  it("reads as waiting on funds, and funding it resumes it where it stopped", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    // The proxy refused with a little headroom left, so the budget never read as spent.
    await move(moveOf(id, 2, "asleep", { why: refusedWhy }));
    expect(await newest()).toMatchObject({
      state: "asleep",
      wakeRefused: refusedWhy,
    });
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter((s) =>
        JSON.stringify(s.body).includes("Budget: funded"),
      );
    const before = (await told()).length;
    const funded = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/budget/fund",
      { amount: 1_000_000 },
    );
    expect(funded.body).toMatchObject({ resumed: true });
    // Its tell is what wakes it, from the agent's queue.
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await told()).length).toBeGreaterThan(before);
  });

  it("started again once funded, wakes the same session rather than answering busy", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep", { why: refusedWhy }));
    const queued = (await jobs()).length;
    const again = await start({ message: "Carry on." });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ id, again: false, wokenBy: 101 });
    const woken = (await jobs()).slice(queued);
    expect(woken).toMatchObject([{ spec: { kind: "wake", session: id } }]);
  });

  /** It spent its budget and fell asleep, as most do: nothing has tried to wake it since, so nothing says why it sleeps. */
  const spentAsleep = async (): Promise<string> => {
    await world();
    const id = await started({ model: "claude-opus-5-6" });
    await move(moveOf(id, 1, "running"));
    await inAccount(AGENT, (c) => {
      spendAll(c);
    });
    await move(moveOf(id, 2, "asleep"));
    expect(await newest()).toMatchObject({
      state: "asleep",
      wakeRefused: null,
    });
    return id;
  };
  const fundToStart = async (): Promise<void> => {
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/budget/fund",
      { amount: 50_000_000, starts: true },
    );
    expect(answer.body).toMatchObject({ resumed: true });
  };
  const toldOfMoney = async (): Promise<number> =>
    (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter((s) =>
      JSON.stringify(s.body).includes("Budget: funded"),
    ).length;
  /** The minute that a start is waited for is over. */
  const minuteOver = async (): Promise<void> => {
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'budget/starts'",
      );
    });
    await runDurableObjectAlarm(stubOf("agent"));
    await runDurableObjectAlarm(stubOf("agent"));
  };

  it("really spent and then funded for a start, goes on with it, though no wake was ever refused (githost#1185)", async () => {
    const id = await spentAsleep();
    const queued = (await jobs()).length;
    await fundToStart();
    const again = await start({ message: "Carry on.", resume: true });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ id, again: false, wokenBy: 101 });
    expect((await jobs()).slice(queued)).toMatchObject([
      { spec: { kind: "wake", session: id } },
    ]);
    await move(moveOf(id, 3, "running"));
    await minuteOver();
    expect(await toldOfMoney()).toBe(0);
  });

  it("the same, on another model: restarted on that, with its conversation (githost#1185)", async () => {
    const id = await spentAsleep();
    await fundToStart();
    const again = await start({ model: "claude-haiku-5-5", resume: true });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({
      renews: id,
      resumes: id,
      model: "claude-haiku-5-5",
    });
    await minuteOver();
    expect(await toldOfMoney()).toBe(0);
  });

  it("asleep again within that minute, isn't taken for one that spent its budget (githost#1185)", async () => {
    const id = await spentAsleep();
    await fundToStart();
    expect((await start({ message: "Carry on.", resume: true })).status).toBe(
      202,
    );
    await move(moveOf(id, 3, "running"));
    await move(moveOf(id, 4, "asleep"));
    const again = await start({ message: "And now?", resume: true });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    await minuteOver();
    expect(await toldOfMoney()).toBe(0);
  });

  it.each(["within the minute", "after it"])(
    "restarted on another model, and that fails %s: asleep as it was, it hears of its money (githost#1185)",
    async (when) => {
      const id = await spentAsleep();
      await fundToStart();
      const again = await start({ model: "claude-haiku-5-5", resume: true });
      expect(again.status, JSON.stringify(again.body)).toBe(202);
      if (when === "after it") await minuteOver();
      expect(await toldOfMoney()).toBe(0);
      await move(
        moveOf(text(again.body, "id"), 1, "ended", {
          why: "failed: no room here",
        }),
      );
      await move(moveOf(id, 3, "asleep", { why: Inbound.NOT_RENEWED }));
      expect(await newest()).toMatchObject({ id, state: "asleep" });
      await minuteOver();
      expect(await toldOfMoney()).toBe(1);
    },
  );

  it("nor is one that an earlier restart had put back to sleep, long before the money (githost#1185)", async () => {
    await world();
    const id = await started({ model: "claude-opus-5-6" });
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", { why: "failed: refused", cause: "budget" }),
    );
    const old = await start({ model: "claude-haiku-5-5", resume: true });
    expect(old.status, JSON.stringify(old.body)).toBe(202);
    const failed = text(old.body, "id");
    await move(moveOf(failed, 1, "ended", { why: "failed: no room here" }));
    await move(moveOf(id, 3, "asleep", { why: Inbound.NOT_RENEWED }));
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "UPDATE Session SET startedAt = startedAt - 3600000 WHERE id = ?",
        failed,
      );
      spendAll(c);
    });
    await move(moveOf(id, 4, "running"));
    await move(moveOf(id, 5, "asleep"));
    await fundToStart();
    expect((await start({ message: "Carry on.", resume: true })).status).toBe(
      202,
    );
    await move(moveOf(id, 6, "running"));
    await move(moveOf(id, 7, "asleep"));
    const again = await start({ message: "And now?", resume: true });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
  });

  it("while its restart never ends, is waited for half an hour and no longer (githost#1185)", async () => {
    const id = await spentAsleep();
    await fundToStart();
    await start({ model: "claude-haiku-5-5", resume: true });
    const waits = (): Promise<number> =>
      inAccount(AGENT, (c) => QueueSql.messages(c.sql, "budget/starts").length);
    await minuteOver();
    expect(await waits()).toBe(1);
    await inAccount(AGENT, (c) => {
      expect(SessionSql.select(c.sql, { accountId: AGENT, id })?.state).toBe(
        "stopping",
      );
      c.sql.exec(
        "UPDATE actor_queue SET payload = json_set(payload, '$.at', ?) WHERE type = 'budget/starts'",
        Date.now() - 31 * 60_000,
      );
    });
    await minuteOver();
    expect(await waits()).toBe(0);
  });

  it("where that start never comes, hears of its money a minute later, which wakes it (githost#1185)", async () => {
    await spentAsleep();
    await fundToStart();
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await toldOfMoney()).toBe(0);
    await minuteOver();
    expect(await toldOfMoney()).toBe(1);
  });
});

describe("an agent whose Claude Code kept crashing (githost#240)", () => {
  it("started again, wakes the same session where it stopped rather than answering busy", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "failed: stopped 3 times in a row while it worked, the last time because Claude Code crashed in the middle of its turn",
      }),
    );
    expect(await newest()).toMatchObject({ state: "asleep" });
    const queued = (await jobs()).length;
    const again = await start({ message: "Carry on." });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ id, again: false, wokenBy: 101 });
    const woken = (await jobs()).slice(queued);
    expect(woken).toMatchObject([{ spec: { kind: "wake", session: id } }]);
  });

  it("asleep for nothing it can't get past, is still busy to a start", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    const again = await start({ message: "Carry on." });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
  });
});

describe("an agent something stopped, started again by hand (githost#821)", () => {
  /** Asleep on `cause`, as its runner says it. */
  async function stoppedOn(cause: string): Promise<string> {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "failed: its last turn failed: API Error: 400 refused",
        cause,
      }),
    );
    expect(await newest()).toMatchObject({ state: "asleep", stopCause: cause });
    return id;
  }

  // As every caller sends it: resume.
  const AGAIN = { resume: true };

  it.each(["turn-refused", "provider-away", "disk-full"])(
    "on %s, wakes the same session, as its notice's Start it again says",
    async (cause) => {
      const id = await stoppedOn(cause);
      const queued = (await jobs()).length;
      const again = await start(AGAIN);
      expect(again.status, JSON.stringify(again.body)).toBe(202);
      expect(again.body).toMatchObject({ id, again: false, wokenBy: 101 });
      // Somebody pressed for it, which is what has its computer tell it to carry on (githost#844).
      expect((await jobs()).slice(queued)).toMatchObject([
        { spec: { kind: "wake", session: id, pressed: true } },
      ]);
    },
  );

  it("its page's Wake says that somebody pressed it, and a wake githost makes in somebody's name doesn't", async () => {
    const id = await stoppedOn("turn-refused");
    const woken = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/session/wake",
      null,
    );
    expect(woken.status, JSON.stringify(woken.body)).toBeLessThan(300);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "wake", session: id, by: "mona", pressed: true },
    });
    // Told of another goal, it hears of that itself.
    await move(moveOf(id, 3, "running"));
    await move(moveOf(id, 4, "asleep"));
    const set = await call(
      AGENT,
      await seal("person"),
      "PUT",
      "/session/goal",
      { goal: { text: "The docs build." }, message: null },
    );
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const last = (await jobs()).at(-1);
    expect(last).toMatchObject({ spec: { kind: "wake", session: id } });
    expect(JSON.stringify(last)).not.toContain("pressed");
  });

  it.each(["turn-refused", "budget", "no-key"])(
    "on %s, wakes the same session for the very same start, which answered it until then (githost#1186)",
    async (cause) => {
      await world();
      const said = { message: "Mend the tides page." };
      const id = await started(said);
      await move(moveOf(id, 1, "running"));
      expect(await start(said)).toMatchObject({
        status: 200,
        body: { id, again: true },
      });
      // Its turn over, nothing stopped it: that start is still answered.
      await move(moveOf(id, 2, "asleep"));
      expect(await start(said)).toMatchObject({
        status: 200,
        body: { id, again: true },
      });
      await move(moveOf(id, 3, "running"));
      await move(moveOf(id, 4, "asleep", { why: "failed: refused", cause }));
      const queued = (await jobs()).length;
      const again = await start(said);
      expect(again.status, JSON.stringify(again.body)).toBe(202);
      expect(again.body).toMatchObject({ id, again: false, wokenBy: 101 });
      expect((await jobs()).slice(queued)).toMatchObject([
        { spec: { kind: "wake", session: id } },
      ]);
      // Pressed twice, it's one press: what it says is said once, and it's woken once.
      const goalVersion = num(await newest(), "goalVersion");
      expect(await start(said)).toMatchObject({
        status: 200,
        body: { id, again: true },
      });
      expect(await jobs()).toHaveLength(queued + 1);
      expect(await newest()).toMatchObject({ goalVersion });
      // Woken, and stopped once more, the same words are a start again.
      await move(moveOf(id, 5, "running"));
      await move(moveOf(id, 6, "asleep", { why: "failed: refused", cause }));
      expect((await start(said)).status).toBe(202);
      expect(await jobs()).toHaveLength(queued + 2);
    },
  );

  it("hears what the start says, and keeps the goal it has", async () => {
    const id = await stoppedOn("turn-refused");
    const before = await newest();
    const again = await start({ ...AGAIN, message: "Try the smaller file." });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    const after = await newest();
    expect(after).toMatchObject({
      id,
      message: "Try the smaller file.",
      goal: field(before, "goal"),
    });
    expect(num(after, "goalVersion")).toBe(num(before, "goalVersion") + 1);
  });

  it("takes a new goal the start gives", async () => {
    const id = await stoppedOn("turn-refused");
    const again = await start({ ...AGAIN, goal: { text: "The docs build." } });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(await newest()).toMatchObject({
      id,
      goal: { text: "The docs build." },
    });
  });

  it.each(["turn-refused", "budget", "no-key"])(
    "on %s, is restarted on another model the start asks for, with its conversation and what the start says (githost#1185)",
    async (cause) => {
      const id = await stoppedOn(cause);
      const queued = (await jobs()).length;
      const again = await start({
        ...AGAIN,
        model: "claude-haiku-5-5",
        message: "Try a smaller one.",
      });
      expect(again.status, JSON.stringify(again.body)).toBe(202);
      expect(again.body).toMatchObject({
        renews: id,
        resumes: id,
        runner: "r1",
        model: "claude-haiku-5-5",
      });
      await runDurableObjectAlarm(stubOf("agent"));
      // One job, which ends the old session: it isn't woken on the model it had.
      expect((await jobs()).slice(queued)).toMatchObject([
        {
          spec: {
            kind: "fresh",
            ends: id,
            resumes: id,
            message: "Try a smaller one.",
            agent: { model: "claude-haiku-5-5" },
          },
        },
      ]);
    },
  );

  it("wakes the same session where the start names the model it has, as the Start form does untouched (githost#1185)", async () => {
    await world();
    const id = await started({ model: "claude-haiku-5-5", effort: "low" });
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", { why: "failed: refused", cause: "budget" }),
    );
    const again = await start({
      ...AGAIN,
      model: "claude-haiku-5-5",
      effort: "low",
    });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ id, again: false, wokenBy: 101 });
  });

  it("ends as one session, on the new model, where the old one was up already as it was asked (githost#1185)", async () => {
    const id = await stoppedOn("budget");
    const again = await start({ ...AGAIN, model: "claude-haiku-5-5" });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    const next = text(again.body, "id");
    // The computer had taken its wake, and what it says of that lands after the restart.
    await move(moveOf(id, 3, "running"));
    expect(await newest()).toMatchObject({ id: next, state: "starting" });
    await move(moveOf(id, 4, "ended", { why: "renewed" }));
    await move(moveOf(next, 1, "running"));
    const list = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(list.body, "sessions")).toMatchObject([
      { id: next, state: "running", model: "claude-haiku-5-5" },
      { id, state: "ended" },
    ]);
  });

  it("says which model it's still on where that restart doesn't start (githost#1185)", async () => {
    await world();
    const id = await started({ model: "claude-opus-5-6" });
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", { why: "failed: refused", cause: "budget" }),
    );
    const again = await start({ ...AGAIN, model: "claude-haiku-5-5" });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    await move(
      moveOf(text(again.body, "id"), 1, "ended", {
        why: "failed: no room here",
      }),
    );
    await move(moveOf(id, 3, "asleep", { why: Inbound.NOT_RENEWED }));
    expect((await makerHeard(true)).at(-1)).toBe(
      "mona/scout didn't start: githost couldn't run it just now. It's still on Opus 5.6",
    );
    expect(await newest()).toMatchObject({ id, state: "asleep" });
  });

  it("isn't restarted on another model where it is once another place is chosen for it", async () => {
    const id = await stoppedOn("budget");
    await chosenGithost();
    const again = await start({ ...AGAIN, model: "claude-haiku-5-5" });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(JSON.stringify(again.body)).toContain("stop its session first");
    expect(await newest()).toMatchObject({ id, state: "asleep" });
  });

  it.each(["turn-refused", "budget", "credential"])(
    "on %s, isn't woken where it is by a start that names another place, nor once one is chosen for it, as the Start form chooses it",
    async (cause) => {
      const id = await stoppedOn("turn-refused");
      await inAccount(AGENT, (c) => {
        c.sql.exec("UPDATE Session SET stopCause = ? WHERE id = ?", cause, id);
      });
      const queued = (await jobs()).length;
      const refused = async (runner: string | null): Promise<void> => {
        const again = await start({ ...AGAIN, runner });
        expect(again.status, JSON.stringify(again.body)).toBe(409);
        expect(JSON.stringify(again.body)).toContain("stop its session first");
      };
      await refused("githost");
      await chosenGithost();
      await refused(null);
      expect(await newest()).toMatchObject({ id, wokenBy: null });
      expect((await jobs()).length).toBe(queued);
      // Named, where it is goes for this one start.
      const there = await start({ ...AGAIN, runner: "r1" });
      expect(there.status, JSON.stringify(there.body)).toBe(202);
      expect(there.body).toMatchObject({ id, wokenBy: 101 });
    },
  );

  /** Its owner chose githost's machine for it, and keeps a secret it can use there. */
  const chosenGithost = (): Promise<void> =>
    chosen({ place: "githost", runner: null });
  const chosen = async (choice: Place.Choice): Promise<void> => {
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(ACCOUNTS.person)),
      async (_instance, state) => {
        await state.storage.put("kept", { kept: true });
        await state.storage.put("down", false);
      },
    );
    await inAccount(ACCOUNTS.person, (c) => {
      PlaceSql.set(c.sql, AGENT, choice, {
        id: ACCOUNTS.person,
        at: Date.now(),
      });
    });
  };

  it("on githost's machine since its computer was off, is woken there though that computer is on again", async () => {
    await world();
    await chosen({ place: "computer-or-githost", runner: null });
    const id = await started({ runner: "githost" });
    const runner = text(await newest(), "runner");
    await move(moveOf(id, 1, "running", { runner }));
    await move(
      moveOf(id, 2, "asleep", {
        runner,
        why: "failed: its last turn failed: API Error: 400 refused",
        cause: "turn-refused",
      }),
    );
    const again = await start(AGAIN);
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ id, wokenBy: 101 });
  });

  it("isn't woken where it is once another computer is chosen, though that one is off and githost would do", async () => {
    const id = await stoppedOn("turn-refused");
    await laptopGone(true);
    await inAccount(ACCOUNTS.person, (c) => {
      RunnerSql.touch(
        c.sql,
        { accountId: ACCOUNTS.person, id: "r3" },
        Date.now() - 24 * 3600_000,
      );
    });
    await chosen({ place: "computer-or-githost", runner: "r3" });
    const again = await start(AGAIN);
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(JSON.stringify(again.body)).toContain("stop its session first");
    expect(await newest()).toMatchObject({ id, wokenBy: null });
  });

  it("its computer offline since and another on, waits for its own", async () => {
    const id = await stoppedOn("turn-refused");
    await laptopGone(true);
    const queued = (await jobs()).length;
    const again = await start(AGAIN);
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ id, wokenBy: 101 });
    expect((await jobs()).slice(queued)).toMatchObject([
      { spec: { kind: "wake", session: id } },
    ]);
  });

  it("in a codespace its person stopped since, leaves it for the computer the start names", async () => {
    const id = await stoppedOn("turn-refused");
    await runInDurableObject(stubOf("person"), (_i, state) => {
      const { sql } = state.storage;
      CodespaceSql.insert(
        sql,
        {
          id: "c1",
          number: Codespace.newNumber(),
          name: "harbor-" + "a".repeat(16),
          displayName: "harbor",
          on: null,
          size: "standard-1",
          idleMinutes: 30,
          retentionMinutes: 60,
          standingBy: true,
          key: null,
          madeWith: "signed-in",
          madeWithId: null,
        },
        1000,
      );
      sql.exec(
        "UPDATE Codespace SET state = 'Shutdown', wantedAt = NULL WHERE id = 'c1'",
      );
    });
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "UPDATE Session SET place = 'codespace', runner = 'c1' WHERE id = ?",
        id,
      );
    });
    const again = await start({ ...AGAIN, runner: "r1" });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ runner: "r1" });
    expect(field(again.body, "id")).not.toBe(id);
  });

  it("whose model isn't there, starts afresh on the one the start names", async () => {
    const id = await stoppedOn("no-model");
    const again = await start({ ...AGAIN, model: "claude-haiku-5-5" });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ renews: id });
  });

  it("whose model isn't there, does so while its session is still up too (githost#915)", async () => {
    await world();
    const id = await started();
    const failedTurn = {
      cause: "no-model" as const,
      why: "its last turn failed: The model it runs on wasn't found.",
      at: Date.now() - 1_000,
    };
    await move(moveOf(id, 1, "running", { failedTurn }));
    const again = await start({ ...AGAIN, model: "claude-haiku-5-5" });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ renews: id });
  });
});

describe("a sign-in Claude turned away", () => {
  it("is slept on, and a start wakes the same session", async () => {
    await world();
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(ACCOUNTS.person)),
      async (_instance, state) => {
        await state.storage.put("kept", { kept: true });
        await state.storage.put("down", false);
      },
    );
    const id = await started({ runner: "githost" });
    const runner = text(await newest(), "runner");
    await move(moveOf(id, 1, "running", { runner }));
    await move(
      moveOf(id, 2, "asleep", {
        runner,
        why: "failed: its last turn failed: Login expired · Please run /login",
        cause: "credential",
      }),
    );
    const now = await newest();
    // In githost's own container it's the owner's kept secret that was turned away: nobody can sign in there (#470).
    expect(now).toMatchObject({ state: "asleep", stopCause: "key-refused" });
    const heard = JSON.stringify(
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)),
    );
    expect(heard).toContain(
      "Claude refused its key or sign-in. Save a new one, and it goes on by itself",
    );
    const again = await start();
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ id, again: false });
  });

  it("is its person's to save again where it was saved, on Remote Control in githost's own container", async () => {
    await world();
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(ACCOUNTS.person)),
      async (_instance, state) => {
        await state.storage.put("kept", { kept: true });
        await state.storage.put("down", false);
      },
    );
    const id = await started({ runner: "githost", remoteControl: true });
    const runner = text(await newest(), "runner");
    await move(moveOf(id, 1, "running", { runner }));
    await move(
      moveOf(id, 2, "asleep", {
        runner,
        why: "failed: its last turn failed: Login expired · Please run /login",
        cause: "credential",
      }),
    );
    expect(await newest()).toMatchObject({
      state: "asleep",
      stopCause: "sign-in-refused",
    });
    const said = JSON.stringify(
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)),
    );
    expect(said).toContain(
      "the Claude sign-in you saved for Remote Control isn't working. Save a new one, and the agent goes on by itself",
    );
    expect(said).toContain("/settings/codespaces");
    const again = await start();
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ id, again: false });
  });

  it("is signed in again on the computer itself, Remote Control or not", async () => {
    await world();
    const id = await started({ remoteControl: true });
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "failed: its last turn failed: Login expired · Please run /login",
        cause: "credential",
      }),
    );
    expect(await newest()).toMatchObject({ stopCause: "credential" });
    const said = JSON.stringify(
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)),
    );
    expect(said).toContain("can't use your Claude login");
    expect(said).toContain("/settings/runners");
    expect(said).not.toContain("/settings/codespaces");
  });
});

describe("a turn githost refused for want of a Claude secret", () => {
  const why =
    "failed: its last turn failed: There's no secret for its model that it can use.";
  const kept = (value: object) =>
    runInDurableObject(
      env.KeysDomain.getByName("a" + String(ACCOUNTS.person)),
      async (_instance, state) => {
        await state.storage.put("kept", value);
        await state.storage.put("down", false);
      },
    );

  it("is told to whoever made it, and a start wakes the same session once there's one", async () => {
    await world();
    await kept({ kept: true });
    const id = await started({ runner: "githost" });
    const runner = text(await newest(), "runner");
    await move(moveOf(id, 1, "running", { runner }));
    await move(moveOf(id, 2, "asleep", { runner, why }));
    expect(await newest()).toMatchObject({
      state: "asleep",
      wakeRefused: why,
      stopCause: "no-key",
    });
    const heard = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    ).filter((s) =>
      JSON.stringify(s.body).includes("has no Claude secret it can use"),
    );
    expect(heard).toHaveLength(1);

    // Still none for it: refused, saying which, and not woken to fail again.
    await kept({ kept: false, notChosen: "ANTHROPIC_API_KEY" });
    const none = await start();
    expect(none.status).toBe(422);
    expect(JSON.stringify(none.body)).toContain(
      "ANTHROPIC_API_KEY isn't for this agent",
    );
    expect(await newest()).toMatchObject({ id, wokenBy: null });

    // A message came before there was one: its wake was refused too, in the door's own words.
    await move(moveOf(id, 3, "running", { runner }));
    await move(
      moveOf(id, 4, "asleep", {
        runner,
        why: "failed: githost couldn't run it: There's no Claude credential for this agent to run on: mona can set ANTHROPIC_API_KEY as a Codespaces secret of mona",
      }),
    );
    await kept({ kept: true });
    const again = await start();
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ id, again: false, wokenBy: 101 });
  });
});

describe("a Claude secret its person saved (githost#744)", () => {
  const kept = (value: object) =>
    runInDurableObject(
      env.KeysDomain.getByName("a" + String(ACCOUNTS.person)),
      async (_instance, state) => {
        await state.storage.put("kept", value);
        await state.storage.put("down", false);
      },
    );
  const saved = async (at = Date.now()): Promise<void> => {
    const answer = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/claude-saved",
      {
        kind: "claude/saved",
        agentId: AGENT,
        by: { id: ACCOUNTS.person, login: "mona" },
        at,
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(204);
  };
  /** An agent whose turn Claude turned away, asleep since; where it ran is `runner`. */
  const asleep = async (
    cause: Inbound.SessionMovedMessage["cause"],
    where = "githost",
  ): Promise<string> => {
    await world();
    await kept({ kept: true });
    const id = await started({ runner: where });
    const runner = text(await newest(), "runner");
    await move(moveOf(id, 1, "running", { runner }));
    await move(
      moveOf(id, 2, "asleep", {
        runner,
        ...(cause === undefined
          ? {}
          : { why: "failed: its last turn failed: Login expired", cause }),
      }),
    );
    expect(await newest()).toMatchObject({ state: "asleep", wokenBy: null });
    return id;
  };

  it.each(["no-key", "key-refused", "sign-in-refused", "credential"] as const)(
    "wakes the session asleep for %s, by whoever saved it, once however often it's told",
    async (cause) => {
      const id = await asleep(cause);
      const at = Date.now();
      await saved(at);
      expect(await newest()).toMatchObject({ id, wokenBy: ACCOUNTS.person });
      const once = await newest();
      await saved(at);
      expect(await newest()).toEqual(once);
    },
  );

  it("leaves it asleep while there's still none for it", async () => {
    const id = await asleep("no-key");
    await kept({ kept: false, notChosen: "ANTHROPIC_API_KEY" });
    await saved();
    expect(await newest()).toMatchObject({
      id,
      state: "asleep",
      wokenBy: null,
    });
  });

  it("leaves one that fell asleep after the save, which had the new one already", async () => {
    const id = await asleep("credential");
    await saved(Date.now() - 3_600_000);
    expect(await newest()).toMatchObject({ id, wokenBy: null });
  });

  it("leaves one on a computer, whose own Claude Code has to be signed in", async () => {
    const id = await asleep("credential", "r1");
    await saved();
    expect(await newest()).toMatchObject({ id, wokenBy: null });
  });

  it("leaves one its person suspended", async () => {
    const id = await asleep("credential");
    const stop = await call(AGENT, await seal("person"), "PUT", "/stop", null);
    expect(stop.status, JSON.stringify(stop.body)).toBe(200);
    await saved();
    expect(await newest()).toMatchObject({ id, wokenBy: null });
  });

  it("leaves one asleep for anything else", async () => {
    const id = await asleep(undefined);
    await saved();
    expect(await newest()).toMatchObject({ id, wokenBy: null });
  });
});

describe("the repository it works in deleted, and restored (githost#628)", () => {
  const SITE = 7_628;
  /** `mona/<name>` in the directory. */
  const repository = async (id: number, name: string): Promise<void> => {
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) " +
          "VALUES (?, ?, ?, ?, 0, 'ready', 0) RETURNING id",
      )
      .bind(id, ACCOUNTS.person, name, name)
      .all();
  };
  const word = async (
    deleted: boolean,
    at: number,
    id = SITE,
    writes = true,
  ): Promise<void> => {
    await env.directory
      .prepare("UPDATE repos SET state = ? WHERE id = ? RETURNING id")
      .bind(deleted ? "deleted" : "ready", id)
      .all();
    const answer = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/repo-stands",
      {
        kind: "repo/stands",
        agentId: AGENT,
        ...(writes ? { writes } : {}),
        repo: { id, name: "mona/site" },
        deleted,
        at,
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(204);
  };
  const settle = async (): Promise<void> => {
    for (
      let n = 0;
      n < 10 && (await runDurableObjectAlarm(stubOf("agent")));
      n++
    );
  };
  /** The agent at work on an issue of mona/site. */
  const atWork = async (): Promise<string> => {
    await world();
    await repository(SITE, "site");
    const id = await started();
    await move(moveOf(id, 1, "running", { nativeId: "n1" }));
    return id;
  };
  const told = async (): Promise<string[]> =>
    (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .map((s) => JSON.stringify(s.body))
      .filter((s) => s.includes("deleted") || s.includes("restored"));

  it("ends its session, saying why, tells its maker once, and goes on with it once it's restored", async () => {
    const id = await atWork();
    const before = (await told()).length;
    await word(true, 100);
    await word(true, 100);
    expect(await newest()).toMatchObject({ id, state: "stopping" });
    await settle();
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "stop", session: id },
    });
    await move(moveOf(id, 2, "ended", { why: "stopped", cause: "stopped" }));
    expect(await newest()).toMatchObject({
      id,
      state: "ended",
      stopCause: "repo-deleted",
    });
    const heard = (await told()).slice(before);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toContain("stopped: mona/site was deleted");
    // The agent itself isn't stopped.
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      expect(StopSql.selectOwn(state.storage.sql, AGENT)).toBeUndefined();
    });

    await word(false, 200);
    await settle();
    const after = await newest();
    expect(after).toMatchObject({ resumes: id, state: "starting" });
    expect(field(after, "goal")).toEqual({ repo: "mona/site", number: 7 });
    // Heard again, it starts nothing more.
    const once = text(after, "id");
    await word(false, 200);
    await settle();
    expect(await newest()).toMatchObject({ id: once });
  });

  it("goes on when it's restored before the session has finished ending", async () => {
    const id = await atWork();
    await word(true, 100);
    await word(false, 200);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await newest()).toMatchObject({ id, state: "stopping" });
    await move(moveOf(id, 2, "ended", { why: "stopped", cause: "stopped" }));
    await vi.waitFor(
      async () => {
        await runDurableObjectAlarm(stubOf("agent"));
        expect(await newest()).toMatchObject({ resumes: id });
      },
      { timeout: 20_000, interval: 500 },
    );
  });

  it("believes the newest word, whichever comes first", async () => {
    const id = await atWork();
    await word(false, 200);
    await word(true, 100);
    expect(await newest()).toMatchObject({ id, state: "running" });
  });

  it("leaves an agent working in another repository, and one asleep", async () => {
    const id = await atWork();
    await repository(SITE + 1, "other");
    await word(true, 100, SITE + 1);
    expect(await newest()).toMatchObject({ id, state: "running" });
    await move(moveOf(id, 2, "asleep"));
    await word(true, 100);
    expect(await newest()).toMatchObject({ id, state: "asleep" });
  });

  it("knows the repository by a name it had before", async () => {
    await atWork();
    await env.directory.batch([
      env.directory
        .prepare("UPDATE repos SET name = 'new', name_lc = 'new' WHERE id = ?")
        .bind(SITE),
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO repo_redirects (owner_id, name_lc, repo_id, at) VALUES (?, 'site', ?, 1)",
        )
        .bind(ACCOUNTS.person, SITE),
    ]);
    await word(true, 100);
    expect(await newest()).toMatchObject({ state: "stopping" });
    await env.directory
      .prepare("DELETE FROM repo_redirects WHERE repo_id = ?")
      .bind(SITE)
      .run();
  });

  it("leaves it where it is when it's been started on something else since", async () => {
    const id = await atWork();
    await word(true, 100);
    await move(moveOf(id, 2, "ended", { why: "stopped", cause: "stopped" }));
    const other = await started({ goal: { text: "Something else." } });
    await word(false, 200);
    await settle();
    expect(await newest()).toMatchObject({ id: other });
  });

  it.each([
    ["the only repository it may write in", true, {}, true],
    ["its home still names it", true, { first: [SITE] }, true],
    ["it may write in another", true, { first: [SITE, SITE + 1] }, false],
    ["it has all of its owner's", true, { several: true }, false],
    // As a reviewer of five repositories, or of all of an organization's.
    ["it only reads there, and writes nowhere", false, {}, false],
    ["it only reads there", false, { first: [SITE + 1] }, false],
  ] as const)(
    "with a goal in words, works in it when there's nowhere else it may write: %s",
    async (_what, writesHere, writes, stops) => {
      await world();
      await repository(SITE, "site");
      await runInDurableObject(
        env.TenantDomain.getByName("t" + String(ACCOUNTS.person)),
        (_instance, { storage }) => storage.put("writes", writes),
      );
      const id = await started({ goal: { text: "Tidy the site." } });
      await move(moveOf(id, 1, "running", { nativeId: "n1" }));
      await word(true, 100, SITE, writesHere);
      expect(await newest()).toMatchObject({
        id,
        state: stops ? "stopping" : "running",
      });
      if (!stops) return;
      await move(moveOf(id, 2, "ended", { why: "stopped", cause: "stopped" }));
      await word(false, 200);
      await settle();
      expect(await newest()).toMatchObject({ resumes: id, state: "starting" });
    },
  );

  /** Everyone under it stopped, or started again. */
  const tree = async (method: "PUT" | "DELETE"): Promise<void> => {
    const answer = await call(
      AGENT,
      await seal("person"),
      method,
      "/stop/tree",
      method === "PUT" ? { why: null } : null,
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    await settle();
  };
  const holds = {
    stopped: () => tree("PUT"),
    deleted: () => word(true, 100),
  } as const;
  const lifts = {
    stopped: () => tree("DELETE"),
    deleted: () => word(false, 200),
  } as const;
  it.each([
    ["stopped", "deleted", "stopped", "deleted"],
    ["stopped", "deleted", "deleted", "stopped"],
    ["deleted", "stopped", "stopped", "deleted"],
    ["deleted", "stopped", "deleted", "stopped"],
  ] as const)(
    "%s with everyone, or its repository %s, and lifted: %s, then %s; it goes on once, at the last",
    async (one, two, first, last) => {
      const id = await atWork();
      await holds[one]();
      await holds[two]();
      await move(moveOf(id, 2, "ended", { why: "stopped", cause: "stopped" }));
      await settle();
      await lifts[first]();
      await settle();
      expect(await newest()).toMatchObject({ id, state: "ended" });
      await lifts[last]();
      await settle();
      const after = await newest();
      expect(after).toMatchObject({ resumes: id, state: "starting" });
      const starts = await runInDurableObject(
        stubOf("agent"),
        (_instance, { storage }) =>
          storage.sql
            .exec("SELECT id FROM Session WHERE resumes = ?", id)
            .toArray().length,
      );
      expect(starts).toBe(1);
    },
  );

  it.each([
    ["stopped", "deleted"],
    ["deleted", "stopped"],
  ] as const)(
    "asleep, kept from waking by the deletion and then stopped with everyone, goes on after the last lift: %s, then %s",
    async (first, last) => {
      const id = await atWork();
      await move(moveOf(id, 2, "asleep", { until: Date.now() + 1_500 }));
      await holds.deleted();
      await new Promise((done) => setTimeout(done, 1_700));
      await settle();
      await holds.stopped();
      await move(moveOf(id, 3, "ended", { why: "stopped", cause: "stopped" }));
      await settle();
      await lifts[first]();
      await settle();
      expect(await newest()).toMatchObject({ id, state: "ended" });
      await lifts[last]();
      await settle();
      expect(await newest()).toMatchObject({ resumes: id, state: "starting" });
    },
  );

  it("stays ended when someone stopped the agent, and only lifts that after", async () => {
    const id = await atWork();
    await word(true, 100);
    await move(moveOf(id, 2, "ended", { why: "stopped", cause: "stopped" }));
    for (const method of ["PUT", "DELETE"]) {
      const answer = await call(
        AGENT,
        await seal("person"),
        method,
        "/stop",
        null,
      );
      expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
    }
    await word(false, 200);
    await settle();
    expect(await newest()).toMatchObject({ id, state: "ended" });
  });

  it("ends one that only reads there, on an issue of it", async () => {
    const id = await atWork();
    await word(true, 100, SITE, false);
    expect(await newest()).toMatchObject({ id, state: "stopping" });
  });

  it("costs the same however many repositories it's heard about", async () => {
    await atWork();
    await runInDurableObject(stubOf("agent"), (_instance, { storage }) => {
      for (let n = 0; n < 400; n++)
        storage.sql
          .exec(
            "INSERT INTO RepoStands (repoId, at, deleted, session, goesOn) VALUES (?, ?, 1, NULL, 0)",
            800_000 + n,
            n,
          )
          .toArray();
    });
    const counted = await countRowsAt("agent");
    await word(true, 2 ** 45);
    expectWithinRoute("POST /session/repo-stands", counted());
  });

  it("isn't woken by githost for it while it's deleted, and is once it's restored", async () => {
    const id = await atWork();
    const until = Date.now() + 1_500;
    await move(moveOf(id, 2, "asleep", { until }));
    await word(true, 100);
    await new Promise((done) => setTimeout(done, 1_700));
    await settle();
    expect(await newest()).toMatchObject({
      id,
      state: "asleep",
      wokenBy: null,
    });
    await word(false, 200);
    await settle();
    expect(await newest()).toMatchObject({ id, wokenBy: AGENT });
  });

  it("stays ended when someone ends the session, or stops the agent, themselves", async () => {
    const id = await atWork();
    await word(true, 100);
    const end = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session",
      null,
    );
    expect(end.status, JSON.stringify(end.body)).toBeLessThan(300);
    await move(moveOf(id, 2, "ended", { why: "stopped", cause: "stopped" }));
    expect(await newest()).toMatchObject({ stopCause: "stopped" });
    await word(false, 200);
    await settle();
    expect(await newest()).toMatchObject({ id, state: "ended" });

    const next = await started();
    await move(moveOf(next, 1, "running", { nativeId: "n2" }));
    await word(true, 300);
    await move(moveOf(next, 2, "ended", { why: "stopped", cause: "stopped" }));
    const stop = await call(AGENT, await seal("person"), "PUT", "/stop", null);
    expect(stop.status, JSON.stringify(stop.body)).toBe(200);
    await word(false, 400);
    await settle();
    expect(await newest()).toMatchObject({ id: next, state: "ended" });
  });
});

describe("a wake its runner refused", () => {
  it("says why to whoever made it though the session was asleep already, and keeps its sleep", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    const why =
      "failed: githost couldn't run it: this account's cloud machines have reached their limit for the month, $50.00";
    await move(moveOf(id, 3, "asleep", { why }));
    expect(await newest()).toMatchObject({ state: "asleep", wakeRefused: why });
    const heard = async (): Promise<number> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (s) => s.path === "/deliver",
      ).length;
    const once = await heard();
    expect(once).toBeGreaterThan(0);
    // Said again in other words while it's still refused: shown, and nobody is told twice.
    await move(moveOf(id, 4, "asleep", { why: why + " still" }));
    expect(await newest()).toMatchObject({ wakeRefused: why + " still" });
    expect(await heard()).toBe(once);
    // A turn gets through: forgotten.
    await move(moveOf(id, 5, "running"));
    await move(moveOf(id, 6, "asleep"));
    expect(await newest()).toMatchObject({ wakeRefused: null });
  });

  it("is over once it's refused, as before or not: nothing says it was woken (#556)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    const why = "failed: githost couldn't run it: no containers run here";
    const wake = async (): Promise<void> => {
      const res = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session/wake",
        null,
      );
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    };
    // Asked, and on its way: whoever woke it is said, which the page reads as Waking.
    await wake();
    expect(await newest()).toMatchObject({
      state: "asleep",
      wokenBy: ACCOUNTS.person,
      wokenAt: expect.any(Number) as unknown,
    });
    await move(moveOf(id, 3, "asleep", { why }));
    const refused = {
      state: "asleep",
      wakeRefused: why,
      wokenBy: null,
      wokenAt: null,
    };
    expect(await newest()).toMatchObject(refused);
    // Asked again, and refused the same.
    await wake();
    expect(await newest()).toMatchObject({ wokenBy: ACCOUNTS.person });
    await move(moveOf(id, 4, "asleep", { why }));
    expect(await newest()).toMatchObject(refused);
  });

  it("is over though its refusal came back before the queue had answered (#556)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    const why =
      "failed: githost couldn't run it: Anthropic refused this agent's Claude key";
    await inAccount(AGENT, async (c) => {
      const real = c.env.RunnerQueueDomain;
      const caller = {
        kind: "claims",
        opened: await open(await seal("person")),
      } as const;
      const queue = {
        kind: "claims",
        opened: await open(
          await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
        ),
      } as const;
      const refusing = new Proxy(real, {
        get(target, prop): unknown {
          if (prop !== "getByName") {
            const value: unknown = Reflect.get(target, prop);
            return value;
          }
          return (name: string) => {
            const stub = target.getByName(name);
            return new Proxy(stub, {
              get(_, key): unknown {
                if (key !== "fetch") {
                  const value: unknown = Reflect.get(stub, key);
                  return value;
                }
                return async () => {
                  await SessionOps.sessionMoved(
                    {
                      context: c,
                      caller: queue,
                      rid: "test",
                      admitted: { onlyAsAdmin: false, reason: undefined },
                    },
                    moveOf(id, 3, "asleep", { why }),
                    Date.now(),
                  );
                  return Response.json({ job: {} });
                };
              },
            });
          };
        },
      });
      await SessionOps.wakeSession(
        {
          context: { ...c, env: { ...c.env, RunnerQueueDomain: refusing } },
          caller,
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
        },
        Date.now(),
      );
    });
    expect(await newest()).toMatchObject({
      state: "asleep",
      wakeRefused: why,
      wokenBy: null,
    });
  });

  it("tells the Inbox the session sleeps, which keeps the backoff of wakes it said (#464)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    await move(moveOf(id, 2, "running"));
    await move(
      moveOf(id, 3, "asleep", { why: "failed: the disk is nearly full" }),
    );
    expect(await newest()).toMatchObject({
      state: "asleep",
      wakeRefused: "failed: the disk is nearly full",
    });
    const told = await asleepSent();
    expect(told).toHaveLength(2);

    // Whoever made it hears, once for as long as it's refused, and again only after it has run.
    const heard = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (s) => JSON.stringify(s.body).includes("ran out of disk space"),
      );
    expect(await heard()).toMatchObject([
      {
        path: "/deliver",
        body: {
          reason: "account",
          subject: {
            title: "mona/scout ran out of disk space",
          },
        },
      },
    ]);
    const refused = { why: "failed: the disk is nearly full, still" };
    await move(moveOf(id, 4, "running"));
    await move(moveOf(id, 5, "asleep", refused));
    expect(await heard()).toHaveLength(1);
    expect(await newest()).toMatchObject({ wakeRefused: refused.why });
    await move(moveOf(id, 6, "running"));
    await move(moveOf(id, 7, "asleep"));
    expect(await newest()).toMatchObject({ wakeRefused: null });
    await move(moveOf(id, 8, "running"));
    await move(moveOf(id, 9, "asleep", refused));
    expect(await heard()).toHaveLength(2);
  });

  it("tells the Inbox of one whose session never began, so a message can wake it (#464)", async () => {
    await world();
    const id = await started();
    await move(
      moveOf(id, 1, "asleep", {
        why: "failed: it hasn't answered since it was last started",
      }),
    );
    expect(await newest()).toMatchObject({ state: "asleep" });
    const told = await asleepSent();
    expect(told).toMatchObject([{ body: { sessionId: id } }]);
  });

  it("wakes one whose session never began only for something new since it gave up (#240)", async () => {
    await world();
    const id = await started();
    const gaveUp = "failed: it hasn't answered since it was last started";
    await move(moveOf(id, 1, "asleep", { why: gaveUp }));
    const since = async (): Promise<number> =>
      Number(field(await newest(), "since"));
    const first = await since();
    // What waited before is offered again as it sleeps: it had its try.
    expect(await wakeCheck({ newest: first - 5_000 })).toEqual({
      wake: false,
      why: "tried",
    });
    // Woken for something new, it never begins again: that has had its try too, whether its runner
    // names the same conversation or a new one. What came while it was trying hasn't.
    const pause = async (): Promise<void> =>
      await new Promise((r) => setTimeout(r, 20));
    await pause();
    let saidAt = Date.now();
    for (const [seq, more] of [
      [2, {}],
      [3, { nativeId: "another" }],
      [4, {}],
    ] as const) {
      await pause();
      expect(await wakeCheck({ newest: saidAt })).toMatchObject({
        wake: true,
        session: id,
      });
      await pause();
      const meanwhile = Date.now();
      await pause();
      await move(moveOf(id, seq, "asleep", { why: gaveUp, ...more }));
      expect(await wakeCheck({ newest: saidAt }), String(seq)).toEqual({
        wake: false,
        why: "tried",
      });
      saidAt = meanwhile;
    }
    // One asleep for anything else still wakes for what it was handed before.
    await move(moveOf(id, 5, "running"));
    await move(moveOf(id, 6, "asleep"));
    expect(await wakeCheck({ newest: 1 })).toMatchObject({ wake: true });
  });

  it("tells the Inbox a session ended, so nothing it still says takes a message, but not a renew's old one (#279)", async () => {
    await world();
    const first = await started({ runner: "r1" });
    await move(moveOf(first, 1, "running"));
    const renew = await start({ fresh: true, goal: null });
    expect(renew.status).toBe(202);
    const second = text(renew.body, "id");
    // The renewed one ends with the new one open: that one goes on with the take.
    await move(moveOf(first, 2, "ended", { why: "renewed" }));
    expect(await asleepSent()).toHaveLength(0);
    await move(moveOf(second, 1, "running"));
    await move(moveOf(second, 2, "ended", { why: "canceled" }));
    const told = await asleepSent();
    expect(told).toMatchObject([{ body: { sessionId: second, ended: true } }]);
    // Told once: the queue sent it, and nothing sends it again.
    expect(await asleepSent()).toHaveLength(1);
  });
});

describe("removing a folder from an agent's home", () => {
  it("is a job on its runner for whoever may stop it, never the agent, and its answer is told", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    // The agent itself may not: its permissions are someone's decision.
    const own = await call(AGENT, await seal("agent"), "POST", "/remove", {
      path: "program/.git",
    });
    expect(own.status).toBe(404);
    const asked = await call(AGENT, await seal("person"), "POST", "/remove", {
      path: "program/.git",
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: {
        kind: "remove",
        session: id,
        path: "program/.git",
        by_id: ACCOUNTS.person,
      },
    });
    // Its answer, from the runner's queue: whoever asked hears it, and the agent.
    const answer = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/removed",
      {
        kind: "runner/removed",
        agentId: AGENT,
        runner: "r1",
        job: "j1",
        by: ACCOUNTS.person,
        path: "program/.git",
        ok: true,
        bytes: 5_000_000_000,
        saved: false,
        why: "disk full",
        at: Date.now(),
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(204);
    const words =
      "Removed program/.git from mona/scout's folder, freeing 5.0 GB, but it's not yet out of its saved home (disk full): the next save drops it";
    for (const to of [ACCOUNTS.person, AGENT])
      expect(
        (await sentTo(env.InboxDomain, "i" + String(to)))
          .filter((m) => m.path === "/deliver")
          .map((m) => JSON.stringify(m.body))
          .filter((b) => b.includes("Removed program/.git")),
      ).toEqual([expect.stringContaining(words)]);
  });
});

describe("a saved key the agent was given (githost#757)", () => {
  const tell = async (path: string, body: object): Promise<void> => {
    const answer = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      path,
      { agentId: AGENT, name: "SHIP_KEY", asked: true, ...body },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(204);
  };
  const given = (asked: boolean) =>
    tell("/session/key-given", { kind: "key/given", key: "a101.7", asked });
  const heard = async () =>
    (await sentTo(env.InboxDomain, "i" + String(AGENT)))
      .filter((m) => m.path === "/deliver")
      .map((m) => m.body as { reason: string; subject: { title: string } })
      .filter((b) => b.subject.title.includes("SHIP_KEY"))
      .map((b) => [b.reason, b.subject.title]);

  /** Who each line says spoke: its own act wakes no agent (repo's wake-ops.ts isNews), so it's nobody. */
  const speakers = async () =>
    (await sentTo(env.InboxDomain, "i" + String(AGENT)))
      .filter((m) => m.path === "/deliver")
      .map((m) => m.body as { actor: unknown; subject: { title: string } })
      .filter((b) => b.subject.title.includes("SHIP_KEY"))
      .map((b) => b.actor);

  it("is set in the machine its session runs on, and it hears nothing until that's done", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await given(true);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: {
        kind: "key",
        session: id,
        key: { id: "a101.7", name: "SHIP_KEY", asked: true },
      },
    });
    expect(await heard()).toEqual([]);
    await tell("/session/runner-key", {
      kind: "runner/key",
      job: "j1",
      notSet: null,
      hosts: [
        "api.example.com",
        "b.example.com",
        "c.example.com",
        "d.example.com",
      ],
    });
    // It asked, so it's woken by the answer.
    expect(await heard()).toEqual([
      [
        "delegated",
        expect.stringMatching(
          /^You have SHIP_KEY: \$SHIP_KEY is .* to api\.example\.com, b\.example\.com, c\.example\.com, and 1 more,/,
        ),
      ],
    ]);
    await tell("/session/runner-key", {
      kind: "runner/key",
      job: "j2",
      asked: false,
      notSet: "name-taken",
      hosts: [],
    });
    expect((await heard())[1]).toEqual([
      "state_change",
      expect.stringContaining("another key or secret of that name is"),
    ]);
  });

  it("it won't get: hears who said no, and why when they said, once, and is woken by it", async () => {
    await world();
    const declined = (
      ask: string,
      because: string | null,
      by: string | null = "mona",
    ) =>
      tell("/session/key-declined", {
        kind: "key/declined",
        ask,
        by,
        because,
      });
    await declined("a101.3", "Use the staging one");
    await declined("a101.4", null);
    // Nobody's answer: the ask ended with the repository.
    await declined("r9.1", "the repository was deleted", null);
    expect(await heard()).toEqual([
      [
        "delegated",
        "You won't be given SHIP_KEY, which you asked for: mona said no: “Use the staging one”",
      ],
      ["delegated", expect.stringMatching(/: mona said no\. Go on without it/)],
      [
        "delegated",
        "You won't be given SHIP_KEY, which you asked for: the repository was deleted",
      ],
    ]);
    expect(await speakers()).toEqual([null, null, null]);
  });

  it("comes with its next start where nothing runs, which an agent that asked is told, and is never set on a computer", async () => {
    await world();
    await given(false);
    expect(await heard()).toEqual([]);
    await given(true);
    expect(await heard()).toEqual([
      ["delegated", expect.stringContaining("so you should have it now")],
    ]);
    expect(await speakers()).toEqual([null]);
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const refused = (type: string) => nextEnqueue({ refuse: type });
    await refused("not-up");
    await given(false);
    expect(await heard()).toHaveLength(1);
    await refused("no-keys-here");
    await tell("/session/key-given", {
      kind: "key/given",
      key: "a101.8",
      asked: false,
    });
    expect((await heard())[1]).toEqual([
      "state_change",
      expect.stringContaining("can't be used on this computer"),
    ]);
  });
});

describe("a computer that went offline with the agent on it, back", () => {
  it("turns its maker's line to back online, linking to the computer's page, when someone else owns the computer (githost#229)", async () => {
    await world();
    const back = async (ownerId: number, agentId = AGENT) =>
      await call(
        AGENT,
        await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
        "POST",
        "/session/back",
        {
          kind: "runner/back",
          agentId,
          runner: "r1",
          ownerId,
          name: "studio",
          leftAt: 10,
          at: 20,
        },
      );
    const told = async () =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
        .filter((m) => m.path === "/deliver")
        .map((m) => m.body)
        .filter((b) => JSON.stringify(b).includes("is back online"));
    // An organization's computer: its maker hears though they aren't asked as its owner.
    expect((await back(ACCOUNTS.org)).status).toBe(204);
    expect(await told()).toMatchObject([
      {
        event: "runner-back:r1:20",
        settled: true,
        reason: "account",
        subject: {
          type: "AccountNotice",
          id: "runner-lost:r1:10",
          title: "studio is back online",
          url: expect.stringMatching(
            /^\/orgs\/[^/]+\/settings\/runners\/r1$/,
          ) as unknown,
        },
      },
    ]);
    // Their own computer: one line, as its maker and as its person.
    expect((await back(ACCOUNTS.person)).status).toBe(204);
    expect((await told()).slice(1)).toMatchObject([
      { settled: true, subject: { url: "/settings/runners/r1" } },
    ]);
    // Another person's computer: they got a line too.
    expect((await back(ACCOUNTS.stranger)).status).toBe(204);
    expect(await told()).toHaveLength(3);
    expect(
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.stranger))).filter(
        (m) => JSON.stringify(m.body).includes("is back online"),
      ),
    ).toHaveLength(1);
    // Another agent's word isn't this one's.
    expect((await back(ACCOUNTS.person, ACCOUNTS.person)).status).toBe(422);
  });
});

describe("a computer that went offline with agents on it, to its person", () => {
  /** The organization's own computer, which the person added. */
  const orgWorld = async (): Promise<void> => {
    await world();
    expect((await construct("org")).status).toBe(201);
    await inAccount(ACCOUNTS.org, (context) => {
      RunnerSql.insert(context.sql, {
        accountId: ACCOUNTS.org,
        id: "r1",
        name: "studio",
        kind: "local",
        capacity: 2,
        hash: "hash-org-r1",
        agentId: null,
        createdBy: ACCOUNTS.person,
      });
    });
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        await state.storage.put("members", [ACCOUNTS.person]);
      },
    );
  };

  it("names the agents it stopped and says how it starts again, and turns to back online when it's back (githost#229)", async () => {
    await orgWorld();
    const link = async (online: boolean, at: number) =>
      await call(
        ACCOUNTS.org,
        await serviceSeal("auth", "runner-queue/moved", {
          for: ACCOUNTS.org,
        }),
        "POST",
        "/runner/link",
        {
          kind: "runner/link",
          ownerId: ACCOUNTS.org,
          runner: "r1",
          online,
          at,
          stopped: { leftAt: 10, count: 2, agents: [AGENT] },
        },
      );
    const told = async () =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
        .filter((m) => m.path === "/deliver")
        .map((m) => m.body)
        .filter((b) => JSON.stringify(b).includes("computer-offline:r1:10"));
    const name = await inAccount(
      ACCOUNTS.org,
      (context) =>
        RunnerSql.select(context.sql, { accountId: ACCOUNTS.org, id: "r1" })
          ?.name,
    );
    expect((await link(false, 10)).status).toBe(204);
    expect(await told()).toMatchObject([
      {
        settled: false,
        reason: "account",
        subject: {
          type: "AccountNotice",
          id: "computer-offline:r1:10",
          title:
            `${String(name)} went offline with 2 agents on it. ` +
            `They go on when ${String(name)} is back with githost-runner running.`,
          url: "/orgs/octo-org/settings/runners/r1",
        },
      },
    ]);
    // An older word changes nothing, and tells nothing again.
    expect((await link(false, 5)).status).toBe(204);
    expect(await told()).toHaveLength(1);
    expect((await link(true, 20)).status).toBe(204);
    expect((await told()).at(-1)).toMatchObject({
      settled: true,
      subject: {
        id: "computer-offline:r1:10",
        title: `${String(name)} is back online`,
      },
    });
  });

  it("tells its person on a second try, when the first couldn't reach them (githost#858)", async () => {
    await orgWorld();
    const token = await serviceSeal("auth", "runner-queue/moved", {
      for: ACCOUNTS.org,
    });
    const link = async () =>
      await call(ACCOUNTS.org, token, "POST", "/runner/link", {
        kind: "runner/link",
        ownerId: ACCOUNTS.org,
        runner: "r1",
        online: false,
        at: 10,
        stopped: { leftAt: 10, count: 1, agents: [AGENT] },
      });
    // Kept by a first try whose telling failed: the queue sends the same word again.
    await inAccount(ACCOUNTS.org, (context) => {
      RunnerSql.link(
        context.sql,
        { accountId: ACCOUNTS.org, id: "r1" },
        { online: false, at: 10 },
      );
    });
    expect((await link()).status).toBe(204);
    const told = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    ).filter((m) => JSON.stringify(m.body).includes("computer-offline:r1:10"));
    expect(told).toHaveLength(1);
  });

  it("leaves a person's own computer or codespace to the agents it cut off, which tell them (githost#944)", async () => {
    await world();
    await inAccount(ACCOUNTS.person, (context) => {
      RunnerSql.insert(context.sql, {
        accountId: ACCOUNTS.person,
        id: "cs1",
        name: "harbor",
        kind: "codespace",
        capacity: 2,
        hash: null,
        agentId: null,
        createdBy: ACCOUNTS.person,
      });
    });
    const link = async (online: boolean, at: number) =>
      await call(
        ACCOUNTS.person,
        await serviceSeal("auth", "runner-queue/moved", {
          for: ACCOUNTS.person,
        }),
        "POST",
        "/runner/link",
        {
          kind: "runner/link",
          ownerId: ACCOUNTS.person,
          runner: "cs1",
          online,
          at,
          stopped: { leftAt: 10, count: 1, agents: [AGENT] },
        },
      );
    expect((await link(false, 10)).status).toBe(204);
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
        .filter((m) => m.path === "/deliver")
        .map((m) => m.body)
        .filter((b) => JSON.stringify(b).includes("computer-offline:cs1:10"));
    expect(await told()).toEqual([]);
    expect((await link(true, 20)).status).toBe(204);
    expect(await told()).toEqual([]);
  });

  it("names on an organization's computer only the agents its person sees there, and counts the rest", () => {
    const agents = new Map([
      [1, { login: "acme/round-44", ownerId: 100 }],
      [2, { login: "mona/scout", ownerId: 7 }],
      [3, { login: "kai/helper", ownerId: 8 }],
    ]);
    const line = (count: number, ids: number[], seers: number[]) =>
      RunnerOps.offlineLine(
        "studio",
        { leftAt: 1, count, agents: ids },
        agents,
        seers,
      );
    const tail =
      ". They go on when studio is back with githost-runner running.";
    expect(line(1, [1], [100, 7])).toBe(
      "studio went offline with 1 agent on it: acme/round-44. It goes on when studio is back with githost-runner running.",
    );
    expect(line(5, [1, 2, 3], [100, 7])).toBe(
      "studio went offline with 5 agents on it: acme/round-44, mona/scout, 2 more and 1 you can't see" +
        tail,
    );
    expect(line(2, [3], [100, 7])).toBe(
      "studio went offline with 2 agents on it" + tail,
    );
    expect(line(3, [1, 2, 3], [100, 7, 8])).toBe(
      "studio went offline with 3 agents on it: acme/round-44, mona/scout and kai/helper" +
        tail,
    );
  });
});

describe("a container's disk filling", () => {
  const disk = async (
    says: Inbound.RunnerDiskMessage["says"],
    free: number,
    largest?: Inbound.RunnerDiskMessage["largest"],
  ): Promise<void> => {
    const answer = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/disk",
      {
        kind: "runner/disk",
        says,
        agentId: AGENT,
        runner: "r1",
        free,
        total: 8_000_000_000,
        largest,
        at: Date.now(),
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(204);
    await owedSent();
  };
  const told = async (to: number): Promise<string[]> =>
    (await sentTo(env.InboxDomain, "i" + String(to)))
      .filter((s) => s.path === "/deliver")
      .map((s) => (s.body as { subject: { title: string } }).subject.title);

  it("is told to the agent, and to whoever made it only once it's still low, until there's room", async () => {
    await world();
    await move(moveOf(await started(), 1, "running"));
    await disk("low", 300_000_000);
    expect(await told(AGENT)).toEqual([
      "Your disk is nearly full: 0.3 GB free of 8.0 GB (3%). Free space now: remove clones, build output and caches you no longer need. Once it's full, nothing can run, rm included, and your work since the last save can't be kept. Whoever made you is told if it's still low in 10 minutes.",
    ]);
    expect(await told(ACCOUNTS.person)).toEqual([]);
    await disk("still-low", 900_000_000);
    expect(await told(ACCOUNTS.person)).toEqual([
      "mona/scout's disk is filling: 0.9 GB free of 8.0 GB (11%). It was told to free space, and hasn't freed enough. To give it more, stop it and start it again with a larger size. It keeps its files and its conversation, but anything it's running is cut off.",
    ]);
    await disk("room", 2_600_000_000);
    expect((await told(ACCOUNTS.person)).slice(1)).toEqual([
      "mona/scout has room on its disk again",
    ]);
    expect(await told(AGENT)).toHaveLength(1);
    // The next time is news again.
    await disk("still-low", 900_000_000);
    expect(await told(ACCOUNTS.person)).toHaveLength(3);
  });

  it("names the largest folders to both, where they were counted", async () => {
    await world();
    await move(moveOf(await started(), 1, "running"));
    const target = { path: "~/harbor/target", bytes: 5_400_000_000 };
    await disk("low", 300_000_000, [target]);
    expect(await told(AGENT)).toEqual([
      expect.stringContaining(
        "(3%). Its largest folder is ~/harbor/target (5.4 GB). Free space now: ",
      ),
    ]);
    await disk("still-low", 300_000_000, [
      target,
      { path: "~/.cache", bytes: 1_200_000_000 },
    ]);
    expect(await told(ACCOUNTS.person)).toEqual([
      expect.stringContaining(
        "hasn't freed enough. Its largest folders are ~/harbor/target (5.4 GB) and ~/.cache (1.2 GB). To give it more, ",
      ),
    ]);
  });

  it("is never told to whoever made it when the agent made room by itself", async () => {
    await world();
    await move(moveOf(await started(), 1, "running"));
    await disk("low", 500_000_000);
    await disk("room", 2_600_000_000);
    expect(await told(ACCOUNTS.person)).toEqual([]);
  });

  it("is told to both at once when it's full, or when the agent is asleep", async () => {
    await world();
    const session = await started();
    await move(moveOf(session, 1, "running"));
    await disk("full", 40_000_000);
    expect(await told(AGENT)).toEqual([
      expect.stringMatching(
        /^Your disk is full: .*Whoever made you has been told\.$/,
      ),
    ]);
    expect(await told(ACCOUNTS.person)).toEqual([
      expect.stringContaining("mona/scout's disk is full: 0.0 GB free"),
    ]);
    await move(moveOf(session, 2, "asleep"));
    await disk("low", 900_000_000);
    expect((await told(ACCOUNTS.person)).at(-1)).toContain(
      "It's asleep, so it isn't freeing any.",
    );
  });
});

describe("the month's machine limit stopping a container", () => {
  it("is told to a running agent at once, by its owner's runner alone, as one event however often it's said", async () => {
    await world();
    await move(moveOf(await started(), 1, "running"));
    const endsAt = Date.now() + 10 * 60_000;
    const say = async (seal: string): Promise<number> =>
      (await call(AGENT, seal, "POST", "/session/limited", { endsAt })).status;
    expect(await say(await runnerSeal("r1", "stranger"))).toBe(404);
    const seal = await runnerSeal("r1", "person");
    expect(await say(seal)).toBe(204);
    expect(await say(seal)).toBe(204);
    const told = (await sentTo(env.InboxDomain, "i" + String(AGENT)))
      .filter((s) => s.path === "/deliver")
      .map(
        (s) =>
          s.body as {
            event: string;
            reason: string;
            subject: { title: string };
          },
      )
      .filter((t) => t.event.startsWith("machine-limit:"));
    // Ready for it, so it goes into the turn it's in.
    expect(told.map((t) => t.reason)).toEqual(["delegated", "delegated"]);
    expect(told.map((t) => t.subject.title)).toEqual(
      Array(2).fill(
        "Save your work now: this machine stops in 10 minutes, at this account's monthly limit on cloud machines. You carry on when the limit is raised or the month turns.",
      ),
    );
    // Its Inbox keeps one of an event.
    expect(new Set(told.map((t) => t.event)).size).toBe(1);
  });

  it("isn't told to an agent that's asleep, or that has no session", async () => {
    await world();
    const say = async (): Promise<number> =>
      (
        await call(
          AGENT,
          await runnerSeal("r1", "person"),
          "POST",
          "/session/limited",
          { endsAt: Date.now() + 10 * 60_000 },
        )
      ).status;
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter((s) =>
        JSON.stringify(s.body).includes("machine-limit:"),
      );
    expect(await say()).toBe(204);
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    expect(await say()).toBe(204);
    expect(await told()).toEqual([]);
  });
});

describe("a session asleep on its owner's Claude limit", () => {
  it("isn't woken before the limit resets, is woken by githost then, and its maker hears each wait", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const until = Date.now() + 1_000;
    await move(moveOf(id, 2, "asleep", { until }));
    expect(await newest()).toMatchObject({
      state: "asleep",
      waitsUntil: until,
      wakeRefused: null,
    });
    // Asleep as any other: its Inbox is told. But nothing it's sent wakes it before then.
    const told = await asleepSent();
    expect(told).toHaveLength(1);
    expect(await wakeCheck({})).toEqual({ wake: false, why: "waiting" });
    const heard = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (s) => JSON.stringify(s.body).includes("usage limit"),
      );
    const notices = await heard();
    expect(notices).toMatchObject([{ path: "/deliver" }]);
    expect(JSON.stringify(notices[0])).toMatch(
      /"title":"mona\/scout is waiting for its owner's Claude usage limit to reset, and carries on by itself then"/,
    );
    const before = (await jobs()).length;
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await jobs()).slice(before)).toMatchObject([
      { spec: { kind: "wake", session: id, by: "mona/scout" } },
    ]);
    // The wait stays until it runs, which is it back at work.
    expect(await newest()).toMatchObject({
      state: "asleep",
      waitsUntil: until,
      wokenBy: AGENT,
    });
    expect(await wakeCheck({})).toMatchObject({ wake: true });
    // The limit holds still: it sleeps on it again, and its maker hears the new time.
    await move(moveOf(id, 3, "running"));
    expect(await newest()).toMatchObject({ waitsUntil: null });
    await move(moveOf(id, 4, "asleep", { until: Date.now() + 60_000 }));
    expect(await heard()).toHaveLength(2);
    // Said again while it waits (a report repeated), it's no new wait.
    await move(moveOf(id, 5, "asleep", { until: Date.now() + 60_000 }));
    expect(await heard()).toHaveLength(2);
    // Heard of only once the limit had reset: it's woken in a minute, however often that's said.
    await move(moveOf(id, 6, "running"));
    // One wake is queued, whatever the waits: when it last comes, a later wait joining an earlier one's.
    const wakesAt = async (): Promise<unknown[]> =>
      await runInDurableObject(stubOf("agent"), (_i, state) =>
        state.storage.sql
          .exec<{ at: number }>(
            "SELECT COALESCE(latest, scheduled) AS at FROM actor_queue WHERE type = 'session/waited'",
          )
          .toArray()
          .map((r) => r.at),
      );
    const late = Date.now();
    await move(moveOf(id, 7, "asleep", { until: late - 5_000 }));
    const wait = await runInDurableObject(
      stubOf("agent"),
      (_i, state) =>
        state.storage.sql
          .exec<{ waitsUntil: number }>(
            "SELECT waitsUntil FROM Session WHERE id = ?",
            id,
          )
          .one().waitsUntil,
    );
    expect(wait - late).toBeGreaterThanOrEqual(60_000);
    expect(wait - late).toBeLessThan(90_000);
    await move(moveOf(id, 7, "asleep", { until: late - 5_000 }));
    await move(moveOf(id, 8, "asleep", { until: late - 5_000 }));
    expect(await newest()).toMatchObject({ waitsUntil: wait });
    expect(await wakesAt()).toEqual([wait]);
    // A why is no wait.
    await move(moveOf(id, 9, "running"));
    await move(
      moveOf(id, 10, "asleep", {
        why: "failed: x",
        until: Date.now() + 60_000,
      }),
    );
    expect(await newest()).toMatchObject({
      waitsUntil: null,
      wakeRefused: "failed: x",
    });
  });
});

describe("a Claude limit that may have lifted before its reset (githost#1049)", () => {
  /** Word that the limit resetting at `until` may have lifted, by an answer Claude gave at `at`. */
  const passed = async (until: number, at = Date.now() + 1): Promise<void> => {
    const answer = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "POST",
      "/session/limit-passed",
      { kind: "limit/passed", agentId: AGENT, until, at },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(204);
  };
  /** The agent, asleep until `until`, and what its queue had been sent by then. */
  const waiting = async (
    until: number,
  ): Promise<{ id: string; before: number }> => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep", { until }));
    expect(await newest()).toMatchObject({ waitsUntil: until, wokenBy: null });
    return { id, before: (await jobs()).length };
  };
  const answered = async (
    id: string,
    turn = "t1",
    at = Date.now() + 1_000,
  ): Promise<void> => {
    const answer = await call(
      AGENT,
      await seal("agent"),
      "POST",
      "/session/usage",
      {
        session: id,
        turns: [
          {
            turn: turnId(turn),
            state: "idle",
            at,
            usage: [
              {
                model: "claude-opus-5-5",
                input: 0,
                output: 10,
                cacheCreation: 0,
                cacheRead: 0,
              },
            ],
          },
        ],
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  };
  const HOUR = 3_600_000;
  const WAITS =
    "mona/scout is waiting for its owner's Claude usage limit to reset, and carries on by itself then";

  it("is tried once, by githost, however often it's said", async () => {
    const until = Date.now() + HOUR;
    const { id, before } = await waiting(until);
    await passed(until);
    await passed(until);
    expect((await jobs()).slice(before)).toMatchObject([
      { spec: { kind: "wake", session: id, by: "mona/scout" } },
    ]);
    expect(await newest()).toMatchObject({ waitsUntil: until, wokenBy: AGENT });
  });

  it("leaves one waiting on another reset, one refused since that answer, and one whose reset is minutes away", async () => {
    const until = Date.now() + HOUR;
    const { id, before } = await waiting(until);
    await passed(until + 1);
    await passed(until, Date.now() - 60_000);
    await move(moveOf(id, 3, "running"));
    const soon = Date.now() + 4 * 60_000;
    await move(moveOf(id, 4, "asleep", { until: soon }));
    await passed(soon);
    expect((await jobs()).slice(before)).toEqual([]);
  });

  it("leaves one its person suspended", async () => {
    const until = Date.now() + HOUR;
    const { before } = await waiting(until);
    const stop = await call(AGENT, await seal("person"), "PUT", "/stop", null);
    expect(stop.status, JSON.stringify(stop.body)).toBe(200);
    await passed(until);
    expect(
      (await jobs())
        .slice(before)
        .filter((j) => JSON.stringify(j).includes('"wake"')),
    ).toEqual([]);
  });

  it("says nothing of a try Claude refuses, which waits for the reset Claude then names", async () => {
    const until = Date.now() + HOUR;
    const { id } = await waiting(until);
    await passed(until);
    await move(moveOf(id, 3, "running"));
    await move(moveOf(id, 4, "asleep", { until: until + HOUR }));
    expect(await newest()).toMatchObject({ waitsUntil: until + HOUR });
    expect(await makerHeard(true)).toEqual([WAITS]);
    // Its next try is of the new wait.
    const before = (await jobs()).length;
    await passed(until);
    expect(await jobs()).toHaveLength(before);
    await passed(until + HOUR);
    expect(await jobs()).toHaveLength(before + 1);
  });

  it("says it's back once Claude answered it, as it next sleeps, once", async () => {
    const until = Date.now() + HOUR;
    const { id } = await waiting(until);
    await passed(until);
    await move(moveOf(id, 3, "running"));
    expect(await makerHeard(true)).toEqual([WAITS]);
    await answered(id);
    await move(moveOf(id, 4, "asleep"));
    await move(moveOf(id, 5, "running"));
    await move(moveOf(id, 6, "asleep"));
    expect(await makerHeard(true)).toEqual([
      WAITS,
      "mona/scout is back at work",
    ]);
  });

  it("says a new wait, when Claude answered it and refused it later", async () => {
    const until = Date.now() + HOUR;
    const { id } = await waiting(until);
    await passed(until);
    await move(moveOf(id, 3, "running"));
    await answered(id);
    await move(moveOf(id, 4, "asleep", { until: until + HOUR }));
    expect(await makerHeard(true)).toEqual([WAITS, WAITS]);
  });

  it("goes on waiting for its reset when its computer couldn't bring it up, and nobody hears of a failure", async () => {
    const until = Date.now() + HOUR;
    const { id } = await waiting(until);
    await passed(until);
    await move(moveOf(id, 3, "running"));
    await move(
      moveOf(id, 4, "asleep", {
        why: "failed: githost couldn't run it",
        cause: "wake-refused",
      }),
    );
    expect(await newest()).toMatchObject({
      state: "asleep",
      waitsUntil: until,
      wakeRefused: null,
      stopCause: null,
    });
    expect(await makerHeard(true)).toEqual([WAITS]);
  });

  it("goes on waiting when no machine took the wake, so it never ran, and can be tried again", async () => {
    const until = Date.now() + HOUR;
    const { id, before } = await waiting(until);
    await passed(until);
    await move(
      moveOf(id, 3, "asleep", {
        why: "failed: githost couldn't run it",
        cause: "wake-refused",
      }),
    );
    expect(await newest()).toMatchObject({
      state: "asleep",
      waitsUntil: until,
      wakeRefused: null,
      stopCause: null,
      wokenBy: null,
    });
    expect(await makerHeard(true)).toEqual([WAITS]);
    await passed(until);
    expect((await jobs()).slice(before)).toHaveLength(2);
  });

  it.each(["machine-stopped", "credential"] as const)(
    "is told as ever when the try ends for a cause of its own: %s",
    async (cause) => {
      const until = Date.now() + HOUR;
      const { id } = await waiting(until);
      await passed(until);
      await move(moveOf(id, 3, "running"));
      await move(moveOf(id, 4, "asleep", { why: "failed: x", cause }));
      expect(await newest()).toMatchObject({
        waitsUntil: null,
        wakeRefused: "failed: x",
        stopCause: cause,
      });
      expect(await makerHeard(true)).toHaveLength(2);
    },
  );

  it.each([
    [
      "press Wake",
      async () => {
        const woken = await call(
          AGENT,
          await seal("person"),
          "POST",
          "/session/wake",
          null,
        );
        expect(woken.status, JSON.stringify(woken.body)).toBe(204);
      },
    ],
    [
      "write to it",
      async () => {
        const at = Date.now() + 1;
        const asked = { by: ACCOUNTS.person, at };
        expect(await wakeCheck({ at, asked })).toMatchObject({ wake: true });
      },
    ],
  ])("says how it goes to its person, once they %s too", async (_how, ask) => {
    const until = Date.now() + HOUR;
    const { id } = await waiting(until);
    await passed(until);
    await ask();
    await move(moveOf(id, 3, "running"));
    expect(await makerHeard(true)).toEqual([
      WAITS,
      "mona/scout is back at work",
    ]);
  });

  it("isn't said to be back when its machine stopped under the try, before Claude answered", async () => {
    const until = Date.now() + HOUR;
    const { id } = await waiting(until);
    await passed(until);
    await move(moveOf(id, 3, "running"));
    await move(moveOf(id, 4, "asleep", { cut: "machine-stopped" }));
    expect(await makerHeard(true)).toEqual([WAITS]);
  });

  it("tells its home that Claude answered it, and what it had waited for, once each time it comes up", async () => {
    const until = Date.now() + HOUR;
    const { id } = await waiting(until);
    const told = async (): Promise<unknown[]> =>
      (await runEvents("account/answered")).map((e) => field(e, "waited"));
    await answered(id, "t0", Date.now() - HOUR);
    expect(await told()).toEqual([]);
    await move(moveOf(id, 3, "running"));
    await answered(id);
    await answered(id, "t2");
    expect(await told()).toEqual([until]);
    await move(moveOf(id, 4, "asleep"));
    await move(moveOf(id, 5, "running"));
    await answered(id, "t3", Date.now() + HOUR);
    expect(await told()).toEqual([until, null]);
    const last = (await runEvents("account/answered")).at(-1);
    expect(last).toMatchObject({
      about: { kind: "runner", id: "r1", of: ACCOUNTS.person },
    });
    // Woken by somebody, answered, asleep and up again with no wake said: each is told, the quick one once.
    await move(moveOf(id, 6, "asleep"));
    expect(await wakeCheck({})).toMatchObject({ wake: true });
    await answered(id, "t4", Date.now() + HOUR);
    await move(moveOf(id, 7, "running"));
    await answered(id, "t5", Date.now() + HOUR);
    expect(await told()).toHaveLength(3);
    await move(moveOf(id, 8, "asleep"));
    await move(moveOf(id, 9, "running"));
    await answered(id, "t6", Date.now() + HOUR);
    expect(await told()).toHaveLength(4);
    // By a machine's clock that runs fast, it's no later than githost heard of it.
    expect(Number(field(last, "answeredAt"))).toBeLessThanOrEqual(Date.now());
  });

  it("is an ordinary wake at its reset, when the try never came up", async () => {
    const until = Date.now() + HOUR;
    const { id } = await waiting(until);
    await passed(until);
    // The reset has come since.
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Session SET earlyTry = ? WHERE id = ?", 1_000, id);
    });
    await move(moveOf(id, 3, "running"));
    await move(moveOf(id, 4, "asleep"));
    expect(await makerHeard(true)).toEqual([
      WAITS,
      "mona/scout is back at work",
    ]);
  });
});

describe("a session its machine stopped under, in the middle of its turn", () => {
  const HOW = "its machine stopped in the middle of its turn";
  /** Asleep as its runner said, with how it stopped, and the agent's queue run: the wakes it queued. */
  const cutOff = async (
    id: string,
    seq: number,
    over: Partial<Inbound.SessionMovedMessage> = {},
  ): Promise<unknown[]> => {
    const before = (await jobs()).length;
    await move(moveOf(id, seq, "asleep", { cut: HOW, ...over }));
    await runDurableObjectAlarm(stubOf("agent"));
    return (await jobs())
      .slice(before)
      .filter((j) => JSON.stringify(j).includes('"kind":"wake"'));
  };

  it("is woken to carry on, the wake saying how it stopped", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    expect(await cutOff(id, 2)).toMatchObject([
      { spec: { kind: "wake", session: id, cut: HOW } },
    ]);
  });

  it("is woken when its computer comes back after it was said lost", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "machine-lost: studio went offline",
      }),
    );
    await move(moveOf(id, 3, "running"));
    expect(await cutOff(id, 4)).toMatchObject([
      { spec: { kind: "wake", session: id, cut: HOW } },
    ]);
  });

  it("isn't woken once its agent was stopped: a person who stopped it doesn't see it come back", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    expect(
      (await call(AGENT, await seal("person"), "PUT", "/stop", null)).status,
    ).toBe(200);
    expect(await cutOff(id, 2)).toEqual([]);
  });

  it("isn't woken while its budget is spent", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await inAccount(AGENT, (c) => {
      spendAll(c);
    });
    expect(await cutOff(id, 2)).toEqual([]);
    expect(await newest()).toMatchObject({ state: "asleep" });
  });

  it("isn't woken once its goal is done or cleared: there's nothing to carry on with", async () => {
    for (const state of ["done", "cleared"]) {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await inAccount(AGENT, (c) => {
        const set = c.sql.exec(
          "UPDATE Goal SET state = ? WHERE accountId = ?",
          state,
          AGENT,
        );
        expect(set.rowsWritten).toBeGreaterThan(0);
      });
      expect(await cutOff(id, 2), state).toEqual([]);
    }
  });

  it("is woken to be asked about its goal only while it's working on one, not at rest or with none (githost#777)", async () => {
    for (const [state, wakes] of [
      ["working", 1],
      ["idle", 0],
      ["says_done", 0],
      ["done", 0],
    ] as const) {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await inAccount(AGENT, (c) => {
        c.sql.exec(
          "UPDATE Goal SET state = ? WHERE accountId = ?",
          state,
          AGENT,
        );
      });
      const woken = await cutOff(id, 2, { cut: GOAL_UNASKED });
      expect(woken.length, state).toBe(wakes);
    }
  });

  it("is woken to be told again what its model never heard, whatever its goal (githost#1009)", async () => {
    for (const state of ["working", "idle", "done"]) {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await inAccount(AGENT, (c) => {
        c.sql.exec(
          "UPDATE Goal SET state = ? WHERE accountId = ?",
          state,
          AGENT,
        );
      });
      expect(await cutOff(id, 2, { cut: GITHOST_AWAY }), state).toMatchObject([
        { spec: { kind: "wake", session: id, cut: GITHOST_AWAY } },
      ]);
    }
  });

  it("isn't woken by this while it waits on its owner's Claude limit: the reset wakes it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    expect(await cutOff(id, 2, { until: Date.now() + 3_600_000 })).toEqual([]);
  });
});

describe("a session's Remote Control link", () => {
  it("is kept as its runner says it, a moment each time it's new, and shown only to the login's person", async () => {
    await world();
    const id = await started();
    // Read by the agent itself, which may read its own sessions but isn't the login's person.
    const read = async (): Promise<unknown> =>
      (await call(AGENT, await seal("agent"), "GET", "/session", null)).body;
    await move(moveOf(id, 1, "running"));
    expect(await read()).toMatchObject({
      remoteControl: false,
      remoteControlUrl: null,
    });
    const first = "https://claude.ai/code/session_01AbC";
    await move(moveOf(id, 2, "running", { remoteControlUrl: first }));
    // Said again (a respawn keeps it): no second moment.
    await move(moveOf(id, 3, "running", { remoteControlUrl: first }));
    // The agent sees that it's on, never the link: it opens only for the login's person (its owner here).
    expect(await read()).toMatchObject({
      remoteControl: true,
      remoteControlUrl: null,
    });
    const listed = await call(
      AGENT,
      await seal("agent"),
      "GET",
      "/session/list",
      null,
    );
    expect(listed.body).toMatchObject({
      sessions: [{ remoteControl: true, remoteControlUrl: null }],
    });
    const byId = await call(
      AGENT,
      await seal("agent"),
      "GET",
      "/session/" + id,
      null,
    );
    expect(byId.body).toMatchObject({ remoteControlUrl: null });
    // The login's person reads the link itself.
    expect(await newest()).toMatchObject({
      remoteControl: true,
      remoteControlUrl: first,
    });
    // A resume that couldn't reattach: a new link.
    await move(
      moveOf(id, 4, "running", {
        remoteControlUrl: "https://claude.ai/code/session_02XyZ",
      }),
    );
    // Nothing in the stream names the link.
    const stream = await inAccount(AGENT, (context) =>
      context.sql
        .exec<{ event: string }>("SELECT event FROM StreamEvent")
        .toArray()
        .map((r) => r.event)
        .join("\n"),
    );
    expect(stream).not.toContain("claude.ai/code");
    // Working for someone else, it answers to them: the link is theirs, and no longer its owner's.
    await setChain("agent", ["stranger"]);
    await setMembers("person", [], ["stranger"]);
    expect(await newest()).toMatchObject({ remoteControlUrl: null });
    expect(
      (await call(AGENT, await seal("stranger"), "GET", "/session", null)).body,
    ).toMatchObject({
      remoteControlUrl: "https://claude.ai/code/session_02XyZ",
    });
  });
});

describe("a question open in a session (githost#760)", () => {
  it("says to whoever reads the session that it waits, and what kind it is only to the person who may answer", async () => {
    await world();
    const id = await started();
    const read = async (who: "agent" | "person"): Promise<unknown> =>
      Reflect.get(
        Object(
          (await call(AGENT, await seal(who), "GET", "/session", null)).body,
        ),
        "asking",
      );
    const open = { for: "permission prompt", since: 1_000 };
    await move(moveOf(id, 1, "running", { asking: open }));
    expect(await read("person")).toEqual(open);
    expect(await read("agent")).toEqual({ for: null, since: 1_000 });
    // The queue says it again with each move while it's open, a sleep's too: nobody answered.
    await move(moveOf(id, 2, "asleep", { asking: open }));
    expect(await read("person")).toEqual(open);
    await move(moveOf(id, 3, "running", { asking: null }));
    expect(await read("person")).toBeNull();
    // An ended session waits for nobody.
    await move(moveOf(id, 4, "running", { asking: open }));
    await move(moveOf(id, 5, "ended"));
    expect(await read("person")).toBeNull();
  });
});

describe("how the setup its repository asks for went (githost#569, githost#314)", () => {
  it("is as its runner last said, and what it failed at is told the agent once", async () => {
    await world();
    const id = await started();
    const read = async (): Promise<unknown> =>
      Reflect.get(
        Object(
          (await call(AGENT, await seal("agent"), "GET", "/session", null))
            .body,
        ),
        "setup",
      );
    /** The messages it was sent, from itself, waiting to go to its Inbox. */
    const told = () =>
      runInDurableObject(stubOf("agent"), (_i, state) =>
        state.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'goal/message' ORDER BY messageId",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
      );
    const skipped = { skipped: ".devcontainer.json wasn't applied." };
    await move(moveOf(id, 1, "running", { setup: skipped }));
    expect(await read()).toEqual(skipped);
    // Its launch told it that already.
    expect(await told()).toEqual([]);
    const failed = { failed: "postCreateCommand failed" };
    await move(moveOf(id, 2, "running", { setup: failed }));
    expect(await read()).toEqual(failed);
    const message = {
      to: ACCOUNTS.agent,
      from: ACCOUNTS.agent,
      text: expect.stringContaining("postCreateCommand failed. ") as string,
    };
    expect(await told()).toEqual([expect.objectContaining(message)]);
    // A new machine that sets itself up, and fails there the same way: its page says so, and it knows.
    await move(moveOf(id, 3, "asleep", { setup: failed }));
    await move(moveOf(id, 4, "running"));
    expect(await read()).toBeNull();
    await move(moveOf(id, 5, "running", { setup: failed }));
    expect(await read()).toEqual(failed);
    expect(await told()).toHaveLength(1);
    const other = { failed: "onCreateCommand failed" };
    await move(moveOf(id, 6, "running", { setup: other }));
    expect(await told()).toHaveLength(2);
  });
});

describe("whether a session's Remote Control link is live", () => {
  it("is as its runner last said, to whoever reads the session, while it runs", async () => {
    await world();
    const id = await started();
    const read = async (): Promise<unknown> =>
      Reflect.get(
        Object(
          (await call(AGENT, await seal("agent"), "GET", "/session", null))
            .body,
        ),
        "remoteControlLink",
      );
    await move(moveOf(id, 1, "running"));
    expect(await read()).toBeNull();
    const up = { live: true, since: 1_000 } as const;
    await move(moveOf(id, 2, "running", { remoteControlLink: up }));
    expect(await read()).toEqual(up);
    const down = { live: false, since: 2_000, cause: "disconnected" } as const;
    await move(moveOf(id, 3, "running", { remoteControlLink: down }));
    expect(await read()).toEqual(down);
    // A move from a queue that says nothing of it leaves it.
    await move(moveOf(id, 4, "running"));
    expect(await read()).toEqual(down);
    // Asleep, nothing holds a link open.
    await move(moveOf(id, 5, "asleep", { remoteControlLink: down }));
    expect(await read()).toBeNull();
  });

  describe("told to the person whose Claude login it runs on (githost#280)", () => {
    const drop = (since: number, cause: RemoteControlCause = "disconnected") =>
      ({ live: false, since, cause }) as const;
    const said = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
        .map((s) => s.body)
        .filter((b) => JSON.stringify(b).includes("remote-control:"));
    const waiting = async (): Promise<
      { since: number | null; scheduled: number }[]
    > =>
      await inAccount(AGENT, (c) =>
        c.sql
          .exec<{ payload: string; scheduled: number }>(
            "SELECT payload, scheduled FROM actor_queue WHERE type = 'session/link' ORDER BY scheduled",
          )
          .toArray()
          .map((r) => ({
            since: (JSON.parse(r.payload) as { since: number | null }).since,
            scheduled: r.scheduled,
          })),
      );
    const underRemoteControl = async (): Promise<string> => {
      await world();
      const id = await started();
      await inAccount(AGENT, (c) => {
        SessionSql.setRemoteControl(c.sql, AGENT, {
          by: ACCOUNTS.person,
          at: 1,
        });
      });
      return id;
    };
    const look = async (since: number | null): Promise<void> => {
      await inAccount(AGENT, (c) => SessionOps.tellLink(c, { since }));
    };

    it("hears once it has stayed down, and the line is done when it's back", async () => {
      const id = await underRemoteControl();
      const before = Date.now();
      await move(moveOf(id, 1, "running", { remoteControlLink: drop(2_000) }));
      const [first] = await waiting();
      expect(first?.since).toBe(2_000);
      expect(first?.scheduled).toBeGreaterThanOrEqual(
        before + Session.LINK_TOLD_MS,
      );
      await look(2_000);
      await look(2_000);
      const line = {
        event: "link-down:" + String(AGENT) + ":2000",
        reason: "account",
        settled: false,
        subject: {
          type: "AccountNotice",
          id: "remote-control:" + String(AGENT),
          title:
            "mona/scout's Remote Control link is down: the Claude app can't reach it",
          url: "/agents/mona/scout?tab=sessions&confirm=renew#renew",
        },
      };
      // Looked at twice, it's the same event, which its Inbox takes once.
      expect(await said()).toMatchObject([line, line]);
      await move(
        moveOf(id, 2, "running", {
          remoteControlLink: { live: true, since: 3_000 },
        }),
      );
      expect((await waiting()).some((w) => w.since === null)).toBe(true);
      await look(null);
      await look(null);
      expect((await said()).slice(2)).toMatchObject([
        {
          event: "link-over:" + String(AGENT) + ":2000",
          settled: true,
          subject: {
            id: "remote-control:" + String(AGENT),
            title: "mona/scout's Remote Control link is back",
          },
        },
      ]);
    });

    it("hears nothing of one that came back, or of an earlier drop", async () => {
      const id = await underRemoteControl();
      await move(moveOf(id, 1, "running", { remoteControlLink: drop(2_000) }));
      await move(
        moveOf(id, 2, "running", {
          remoteControlLink: { live: true, since: 3_000 },
        }),
      );
      await look(2_000);
      expect((await waiting()).some((w) => w.since === null)).toBe(false);
      await move(moveOf(id, 3, "running", { remoteControlLink: drop(4_000) }));
      await look(2_000);
      expect(await said()).toEqual([]);
    });

    it("is news once, however often its session sleeps, until its end", async () => {
      const id = await underRemoteControl();
      await move(moveOf(id, 1, "running", { remoteControlLink: drop(2_000) }));
      await look(2_000);
      await move(moveOf(id, 2, "asleep"));
      await inAccount(AGENT, (c) => {
        SessionOps.tellMoved(c, Date.now());
      });
      expect((await waiting()).some((w) => w.since === null)).toBe(false);
      await look(null);
      await move(moveOf(id, 3, "running", { remoteControlLink: drop(9_000) }));
      await look(9_000);
      expect(await said()).toHaveLength(1);
      await move(moveOf(id, 4, "ended"));
      await inAccount(AGENT, (c) => {
        SessionOps.tellMoved(c, Date.now());
      });
      expect((await waiting()).some((w) => w.since === null)).toBe(true);
      await look(null);
      expect((await said()).slice(1)).toMatchObject([
        { settled: true, subject: { title: "mona/scout isn't running now" } },
      ]);
    });

    it("hears again when there's something else to do, and isn't offered a restart that wouldn't help", async () => {
      const id = await underRemoteControl();
      const down = "mona/scout's Remote Control link is down";
      const cant = ", so the Claude app can't reach it: ";
      const drops = [
        [2_000, "disconnected"],
        [3_000, "signed-out"],
        [4_000, "no-login"],
        [5_000, "org-policy"],
      ] as const;
      for (const [i, [since, cause]] of drops.entries()) {
        await move(
          moveOf(id, i + 1, "running", {
            remoteControlLink: drop(since, cause),
          }),
        );
        await look(since);
      }
      expect(await said()).toMatchObject([
        { subject: { title: down + ": the Claude app can't reach it" } },
        { subject: { title: down + cant + "Claude Code there is signed out" } },
        {
          subject: {
            title:
              down +
              cant +
              "the Claude organization it's signed in to doesn't allow it",
            url: "/agents/mona/scout?tab=sessions",
          },
        },
      ]);
    });

    it("is over once its person turns Remote Control off", async () => {
      const id = await underRemoteControl();
      await move(moveOf(id, 1, "running", { remoteControlLink: drop(2_000) }));
      await look(2_000);
      await inAccount(AGENT, (c) => {
        SessionSql.setRemoteControl(c.sql, AGENT, undefined);
      });
      await look(null);
      expect((await said()).slice(1)).toMatchObject([
        {
          settled: true,
          subject: { title: "mona/scout's Remote Control is off" },
        },
      ]);
    });
  });
});

describe("a session's run, for its supervisors", () => {
  const toMaker = (): Promise<string[]> => makerHeard();

  it("is its start, a wait, being back at work, a failure while it lasts, and its end", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    await move(moveOf(id, 3, "running"));
    const until = Date.now() + 60_000;
    await move(moveOf(id, 4, "asleep", { until }));
    await move(moveOf(id, 5, "running"));
    const failed = {
      why: "failed: its last turn failed: API Error: 400 away",
      cause: "turn-refused",
    };
    await move(moveOf(id, 6, "asleep", failed));
    // While it lasts, its session says so: the cause, never the turn's own text.
    expect(await newest()).toMatchObject({
      wakeRefused:
        "failed: its last turn failed: Claude's API refused the turn",
      stopCause: "turn-refused",
    });
    await move(moveOf(id, 7, "running"));
    // Woken, it's refused: running, then asleep with why. While it's refused, nothing more is said.
    await move(
      moveOf(id, 8, "asleep", {
        why: "failed: githost couldn't run it",
        cause: "wake-refused",
      }),
    );
    await move(moveOf(id, 9, "running"));
    await move(
      moveOf(id, 10, "asleep", {
        why: "failed: githost couldn't run it",
        cause: "wake-refused",
      }),
    );
    // Woken, a turn goes through and it sleeps plainly: back at work.
    await move(moveOf(id, 11, "running"));
    await move(moveOf(id, 12, "asleep"));
    expect(await newest()).toMatchObject({
      wakeRefused: null,
      stopCause: null,
    });
    await move(moveOf(id, 13, "ended", { why: "stopped", cause: "stopped" }));
    expect(
      (await toldRuns()).map(({ state, cause }) => [state, cause]),
    ).toEqual([
      ["starting", null],
      ["running", null],
      ["asleep", null],
      ["running", null],
      ["asleep", "limit"],
      ["running", null],
      ["asleep", "turn-refused"],
      ["running", null],
      ["asleep", "wake-refused"],
      ["running", null],
      ["asleep", "wake-refused"],
      ["running", null],
      ["asleep", null],
      ["none", "stopped"],
    ]);
    // Refused twice for one reason is said once, and its line then says it's back.
    expect(await makerHeard(true)).toEqual([
      "mona/scout is waiting for its owner's Claude usage limit to reset, and carries on by itself then",
      "mona/scout is back at work",
      "mona/scout had its last turn refused by Claude",
      "mona/scout didn't wake: githost couldn't run it just now",
      "mona/scout is back at work",
    ]);
  });

  it("tells its home it waits on the usage limit while it does, and that a start githost gave up on failed", async () => {
    const now = async (): Promise<unknown[]> => {
      const run = (await toldRuns()).at(-1);
      return [run?.state, run?.cause];
    };
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep", { until: Date.now() + 60_000 }));
    expect(await now()).toEqual(["asleep", "limit"]);
    await move(moveOf(id, 3, "running"));
    expect(await now()).toEqual(["running", null]);
    await move(moveOf(id, 4, "ended", { why: "stopped", cause: "stopped" }));
    await nextEnqueue({ refuse: "busy" });
    await start();
    expect(await now()).toEqual(["none", "start-failed"]);
  });

  /** A turn of `id`'s that Claude answered, reported by the agent's plugin at `at`. */
  const turnAt = (id: string, turn: string, at: number): Promise<number> =>
    seal("agent").then(
      async (s) =>
        (
          await call(AGENT, s, "POST", "/session/usage", {
            session: id,
            turns: [
              {
                turn: turnId(turn),
                state: "idle",
                at,
                usage: [
                  {
                    model: "claude-opus-5-5",
                    input: 0,
                    output: 10,
                    cacheCreation: 0,
                    cacheRead: 0,
                  },
                ],
              },
            ],
          })
        ).status,
    );

  it("says a failed session is back at work at its first turn Claude answers, once, without waiting for it to sleep", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "failed: its last turn failed: You've hit your weekly limit",
        cause: "limit",
      }),
    );
    // The failed turn's own report, come late: it ran before the failure, so it says nothing.
    expect(await turnAt(id, "t1", 1)).toBe(200);
    await move(moveOf(id, 3, "running"));
    expect(await turnAt(id, "t1b", 2)).toBe(200);
    // A turn since it woke, answered: back at work, while it's still running.
    expect(await turnAt(id, "t2", Date.now() + 1_000)).toBe(200);
    expect(await newest()).toMatchObject({
      wakeRefused: null,
      stopCause: null,
    });
    // Said once: the next turn, and the plain sleep after it, say nothing more.
    expect(await turnAt(id, "t3", Date.now() + 2_000)).toBe(200);
    await move(moveOf(id, 4, "asleep"));
    expect(
      (await toldRuns()).map(({ state, cause }) => [state, cause]),
    ).toEqual([
      ["starting", null],
      ["running", null],
      ["asleep", "limit"],
      ["running", null],
      ["asleep", null],
    ]);
    // Its maker heard the failure; being back is its run, at no call.
    expect(await toMaker()).toEqual(["mona/scout is out of Claude usage"]);
  });

  it.each(["before", "after"])(
    "a turn so quick it's over before its session is said to run, heard %s that, says it's back at work (githost#821)",
    async (when) => {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await move(
        moveOf(id, 2, "asleep", {
          why: "failed: its last turn failed: API Error: 400 refused",
          cause: "turn-refused",
        }),
      );
      // Answered since the session slept, but nobody has woken it: an old turn, told late.
      const slept = num(await newest(), "since");
      expect(await turnAt(id, "late", slept + 1)).toBe(200);
      expect(await newest()).toMatchObject({ stopCause: "turn-refused" });
      const woken = await call(
        AGENT,
        await seal("person"),
        "POST",
        "/session/wake",
        null,
      );
      expect(woken.status, JSON.stringify(woken.body)).toBe(204);
      // Three seconds go by before its runner says so.
      await inAccount(AGENT, (c) => {
        c.sql.exec(
          "UPDATE Session SET since = since - 3000, wokenAt = wokenAt - 3000 WHERE id = ?",
          id,
        );
      });
      const at = num(await newest(), "wokenAt") + 1;
      const ran = (): Promise<void> => move(moveOf(id, 3, "running"));
      if (when === "after") await ran();
      expect(await newest()).toMatchObject({ stopCause: "turn-refused" });
      expect(await turnAt(id, "quick", at)).toBe(200);
      expect(await newest()).toMatchObject({
        wakeRefused: null,
        stopCause: null,
      });
      if (when === "before") await ran();
      expect(await newest()).toMatchObject({ state: "running" });
    },
  );

  it("is queued for delivery to the home as it changes, not left for the next thing", async () => {
    await world();
    const id = await started();
    const queued = (): Promise<number> =>
      inAccount(AGENT, (c) => {
        const n = c.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'stream/deliver'",
          )
          .one().n;
        // Delivered, as the queue would: the mark cleared, nothing left queued.
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'stream/deliver'");
        StreamSql.ackThrough(c.sql, Infinity);
        return n;
      });
    await queued();
    await move(moveOf(id, 1, "running"));
    expect(await queued()).toBe(1);
    // A plain sleep: its run changed.
    await move(moveOf(id, 2, "asleep"));
    expect(await queued()).toBe(1);
    // The same state again is nothing to deliver.
    await move(moveOf(id, 2, "asleep"));
    expect(await queued()).toBe(0);
    // But one kept and never delivered (as before deliveries were queued) goes at the next move.
    await inAccount(AGENT, (c) =>
      StreamOps.record(
        c,
        { type: "account/deleted", accountId: AGENT },
        Date.now(),
      ),
    );
    await move(moveOf(id, 3, "running"));
    expect(await queued()).toBe(1);
    await move(moveOf(id, 4, "ended", { why: "stopped" }));
    expect(await queued()).toBe(1);
  });

  it("opens, when it can't use its Claude login, a page where whoever hears can put it right", async () => {
    await world();
    const opens = async (): Promise<unknown> => {
      const id = await started();
      await move(moveOf(id, 1, "ended", { why: "failed: Not logged in" }));
      const last = (
        await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
      )
        .filter((s) => s.path === "/deliver")
        .at(-1);
      const subject: unknown = Reflect.get(Object(last?.body), "subject");
      expect(subject).toMatchObject({
        title: "mona/scout can't use your Claude login",
      });
      return Reflect.get(Object(subject), "url");
    };
    expect(await opens()).toBe("/settings/runners");
    // It answers to someone other than its owner, as an organization's does: they may not be one of its owners.
    const answersTo = (id: number) =>
      inAccount(AGENT, (c) =>
        c.sql.exec("UPDATE AgentTree SET chain = ?", JSON.stringify([id])),
      );
    await answersTo(ACCOUNTS.stranger);
    expect(await opens()).toBe("/agents/mona/scout?tab=sessions&start=1");
    await answersTo(ACCOUNTS.person);
    // Remote Control changes nothing on a person's own computer: it runs on the sign-in there. The one saved for it is
    // for githost's own container ("a sign-in Claude turned away", above).
    await inAccount(AGENT, (c) => {
      SessionSql.setRemoteControl(c.sql, AGENT, {
        by: ACCOUNTS.person,
        at: Date.now(),
      });
    });
    expect(await opens()).toBe("/settings/runners");
  });

  it("is a stop, which whoever answers for it hears of only when nothing confirmed it ended", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await toMaker()).toEqual([]);
    const second = await started();
    await move(moveOf(second, 1, "running"));
    await move(
      moveOf(second, 2, "ended", {
        why: "stopped, not confirmed: its runner didn't answer within 25 minutes",
      }),
    );
    expect(await toMaker()).toEqual([
      "mona/scout was stopped, but may still be running: nothing confirmed it ended",
    ]);
  });

  it("an end that left work its runner couldn't push is told to the agent's person, once", async () => {
    await world();
    const left = (
      repo: string,
      result: Inbound.KeptWork["result"],
      repository: string | null = null,
    ): Inbound.KeptWork => ({
      repo,
      repository,
      ref: null,
      sha: null,
      result,
      notes: [],
    });
    const folder = left(Inbound.WHOLE_FOLDER, "failed");
    const heard = async (
      kept: readonly Inbound.KeptWork[],
    ): Promise<string[]> => {
      const id = await started();
      await move(moveOf(id, 1, "running"));
      const before = (await toMaker()).length;
      const end = moveOf(id, 2, "ended", { why: "stopped", kept });
      await move(end);
      // Delivered again by its queue: said already.
      await move(end);
      return (await toMaker()).slice(before);
    };
    expect(
      await heard([
        left("a", null),
        left("b", "nothing"),
        left("c", "skipped"),
      ]),
    ).toEqual([]);
    expect(await heard([left("site", "failed", "mona/site")])).toEqual([
      "mona/scout's session ended with work in mona/site that couldn't be pushed: it's only in the agent's folder where it ran",
    ]);
    expect(
      await heard([
        folder,
        ...["a", "b", "c", "d"].map((r) => left(r, "failed")),
      ]),
    ).toEqual([
      "mona/scout's session ended with work in a, b, c and 1 more that couldn't be pushed, and its folder couldn't be saved, so that work may be lost",
    ]);
    expect(await heard([folder, left("c", "skipped")])).toEqual([
      "mona/scout's session ended and its folder couldn't be saved, so anything it hadn't pushed may be lost",
    ]);
  });

  it("work its runner couldn't push is noted in the step that ends the session, so a request that stops right after it loses nothing (githost#1092)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const end = moveOf(id, 2, "ended", {
      why: "stopped",
      kept: [
        {
          repo: "site",
          repository: "mona/site",
          ref: null,
          sha: null,
          result: "failed",
          notes: [],
        },
      ],
    });
    const caller = {
      kind: "claims",
      opened: await open(
        await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      ),
    } as const;
    await inAccount(AGENT, async (c) => {
      const moving = SessionOps.sessionMoved(
        {
          context: c,
          caller,
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
        },
        end,
        Date.now(),
      );
      // Nothing awaited yet: what's written now is what a stopped request leaves.
      const written = c.sql
        .exec(
          "SELECT (SELECT count(*) FROM actor_queue WHERE type = 'session/about') AS lines, " +
            "(SELECT state FROM Session WHERE id = ?) AS state",
          id,
        )
        .one();
      await moving;
      expect(written).toEqual({ lines: 1, state: "ended" });
    });
    // Its runner says it again, as after no answer: the line is said, and once.
    await move(end);
    expect(await toMaker()).toEqual([
      "mona/scout's session ended with work in mona/site that couldn't be pushed: it's only in the agent's folder where it ran",
    ]);
  });

  it("is a start that failed, or an end nobody asked for, and its maker hears", async () => {
    await world();
    const id = await started();
    await move(
      moveOf(id, 1, "ended", {
        why: "failed: every container is in use",
        cause: "start-failed",
      }),
    );
    expect((await toldRuns()).at(-1)).toEqual({
      state: "none",
      cause: "no-machine",
      last: id,
    });
    expect(await toMaker()).toEqual([
      "mona/scout didn't start: githost couldn't run it just now",
    ]);
    const second = await started();
    await move(moveOf(second, 1, "running"));
    await move(moveOf(second, 2, "ended", { why: "ended on the runner" }));
    expect((await toldRuns()).at(-1)).toMatchObject({
      state: "none",
      last: second,
    });
    expect((await toMaker()).slice(1)).toEqual([
      "mona/scout stopped without being asked",
    ]);
    // Closed by its person on their own computer: how it's over, said so, and nobody's told.
    const closed = await started();
    await move(moveOf(closed, 1, "running"));
    await move(moveOf(closed, 2, "ended", { why: "ended on its machine" }));
    expect((await toldRuns()).at(-1)).toMatchObject({
      state: "none",
      last: closed,
    });
    expect((await toMaker()).slice(1)).toEqual([
      "mona/scout stopped without being asked",
    ]);
    // Its computer taken off githost, before this one ran: one line with the others it ended.
    const removed = await started();
    await move(
      moveOf(removed, 1, "ended", {
        why: "its computer was removed",
        incident: "computer-removed:r1",
      }),
    );
    const lines = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    ).filter((s) => s.path === "/deliver");
    expect(lines.at(-1)?.body).toMatchObject({
      subject: {
        id: "computer-removed:r1",
        title: "mona/scout ended: its computer was removed",
        many: {
          title: "{n} of your agents ended: their computer was removed",
          uncounted: "Some of your agents ended: their computer was removed",
        },
      },
    });
    // Its runner refuses a wake: failed, said once.
    const third = await started();
    await move(moveOf(third, 1, "running"));
    await move(moveOf(third, 2, "asleep"));
    await move(moveOf(third, 3, "running"));
    await move(
      moveOf(third, 4, "asleep", {
        why: "failed: the disk is nearly full",
        cause: "wake-refused",
      }),
    );
    expect((await toldRuns()).at(-1)).toMatchObject({
      state: "asleep",
      cause: "disk-full",
    });
    // Its computer gone past the grace with it running: the line is the computer's, naming it, one
    // with every other agent it stopped (githost#229). It takes the place of what was said of its wake.
    await move(moveOf(third, 5, "running"));
    const lostBefore = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    ).filter((s) => s.path === "/deliver").length;
    await move(
      moveOf(third, 6, "asleep", {
        why: "machine-lost: studio went offline",
        incident: "runner-lost:r1:1000",
      }),
    );
    const told = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    ).filter((s) => s.path === "/deliver");
    const gone = "studio went offline. mona/scout goes on when it's back";
    expect(told.slice(lostBefore).map((s) => s.body)).toEqual([
      expect.objectContaining({
        subject: expect.objectContaining({
          id: "runner-lost:r1:1000",
          title: gone,
        }) as unknown,
      }),
      expect.objectContaining({
        subject: expect.objectContaining({
          id: "agent:" + String(AGENT),
          title: gone,
        }) as unknown,
      }),
    ]);
    expect(
      TellingOps.lostFold(
        "machine-lost: studio went offline",
        "runner-lost:r1:1000",
      ),
    ).toEqual({
      computer: "studio",
      fold: {
        incident: "runner-lost:r1:1000",
        many: "studio went offline. {n} of your agents go on when it's back",
        uncounted:
          "studio went offline. Some of your agents go on when it's back",
      },
    });
  });
});

describe("a session that kept no cause (session-stop-cause/0002)", () => {
  it("takes the one its words say, and one that has a cause or nothing against it keeps what it had", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "failed: its last turn failed: Its budget is spent: funding it wakes it, with its memory.",
      }),
    );
    const again = async (
      set: string,
    ): Promise<{ stopCause: string | null } | undefined> => {
      await runInDurableObject(stubOf("agent"), (instance, state) => {
        const { sql } = state.storage;
        sql.exec("UPDATE Session SET " + set);
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'session-stop-cause' AND version = 2",
        );
        sql.exec("DELETE FROM _schema");
        if (instance instanceof AccountDomain) instance.schema.forget();
      });
      await newest();
      return runInDurableObject(stubOf("agent"), (_i, state) =>
        state.storage.sql
          .exec<{ stopCause: string | null }>("SELECT stopCause FROM Session")
          .one(),
      );
    };
    expect(await again("stopCause = NULL")).toEqual({ stopCause: "budget" });
    expect(await again("stopCause = 'limit'")).toEqual({ stopCause: "limit" });
    // Its runner's general cause, where the words say which.
    expect(
      await again(
        "stopCause = 'wake-refused', wakeRefused = 'failed: There''s no Claude credential for this agent'",
      ),
    ).toEqual({ stopCause: "no-key" });
    expect(await again("stopCause = NULL, wakeRefused = NULL")).toEqual({
      stopCause: null,
    });
    expect(
      await again(
        "state = 'ended', endedAt = 1, endedWhy = 'failed: git clone: no answer in 900s'",
      ),
    ).toEqual({ stopCause: "fetch-failed" });
  });
});

describe("what a move writes (#373)", () => {
  it("a move between running and asleep writes its row alone, as does stopping; ending writes the ended indexes too", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const ref = { accountId: AGENT, id };
    const written = (state: Session.State): Promise<number> =>
      inAccount(
        AGENT,
        async (c) =>
          (
            await spentBy(c, (inner) =>
              SessionSql.move(inner.sql, ref, state, Date.now(), {}),
            )
          ).written,
      );
    // Before session-open/0002, each wrote 3: its row and two indexes' (#373).
    expect(await written("asleep")).toBe(1);
    expect(await written("running")).toBe(1);
    const live = (): Promise<string | undefined> =>
      inAccount(AGENT, (c) => SessionSql.selectLive(c.sql, AGENT)?.id);
    const open = (): Promise<string | undefined> =>
      inAccount(AGENT, (c) => SessionSql.selectOpen(c.sql, AGENT)?.id);
    expect(await live()).toBe(id);
    expect(await written("stopping")).toBe(1);
    // Stopping: open, and no longer live.
    expect(await live()).toBeUndefined();
    expect(await open()).toBe(id);
    expect(await written("ended")).toBe(3);
    expect(await open()).toBeUndefined();
    expect(
      await inAccount(AGENT, (c) => SessionSql.selectLastEnded(c.sql, AGENT)),
    ).not.toBeNull();
  });

  it("a runner's move between running and asleep, its whole request", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    let cursors: { rowsRead: number; rowsWritten: number }[] = [];
    let queries: string[] = [];
    await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
      (instance, state) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account");
        const sql = instance.context?.sql ?? state.storage.sql;
        const exec = sql.exec.bind(sql);
        Object.defineProperty(sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]) => {
            const cursor = exec(query, ...bindings);
            cursors.push(cursor);
            queries.push(query);
            return cursor;
          },
        });
      },
    );
    const rowsOf = async (
      m: Inbound.SessionMovedMessage,
    ): Promise<{ read: number; written: number; by: string[] }> => {
      cursors = [];
      queries = [];
      await moveOnly(m);
      return {
        read: cursors.reduce((n, c) => n + c.rowsRead, 0),
        written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
        by: cursors.flatMap((c, i) =>
          c.rowsWritten > 0
            ? [String(c.rowsWritten) + " " + (queries[i] ?? "").slice(0, 70)]
            : [],
        ),
      };
    };
    const delivered = (): Promise<void> =>
      inAccount(AGENT, (c) => {
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'stream/deliver'");
        StreamSql.ackThrough(c.sql, Infinity);
      });
    // The told pass (session/told) as its message would run it, measured by itself.
    const told = (): Promise<{ read: number; written: number }> =>
      inAccount(AGENT, async (c) => {
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'session/told'");
        return await spentBy(c, (inner) =>
          SessionOps.tellMoved(inner, Date.now()),
        );
      });
    await told();
    await delivered();
    const asleep = await rowsOf(moveOf(id, 2, "asleep"));
    const toldAsleep = await told();
    const running = await rowsOf(moveOf(id, 3, "running"));
    const toldRunning = await told();
    // A move while a pass waits already: the session's row alone.
    await moveOnly(moveOf(id, 4, "asleep"));
    const again = await rowsOf(moveOf(id, 5, "running"));
    // Measured for #373: the session's row and the pass's message (its row and index), ensured, so a
    // move while one waits writes the row alone. A move to asleep also queues its Inbox's word
    // (session/asleep, its row and index), so a lost call is tried again (#279). Its home's event and
    // the delivery's message are the pass's. Before session/told, a move wrote the event too: 4, 2 and
    // 6, from 6 and 9 before session-open/0002 and stream/0004.
    const session = "1 UPDATE Session SET";
    const starts = (by: string[]): string[] =>
      by.map((b) => b.split(" ").slice(0, 4).join(" "));
    const queued = "2 INSERT INTO actor_queue";
    expect(starts(asleep.by)).toEqual([session, queued, queued]);
    expect(asleep.written).toBe(5);
    expect(starts(running.by)).toEqual([session, queued]);
    expect(running.written).toBe(3);
    expect(starts(again.by)).toEqual([session]);
    expect(again.written).toBe(1);
    // What it reads (#373): the agent, its session, the UPDATE (3), the pass's message, and, as a
    // request that writes, 1 to look for codespaces whose owners are still to hear of them
    // (CodespaceActor.queueTell); a move to asleep 1 more, queueing its Inbox's word. Telling its home
    // read the run, what stops it, the stream's cursor and the queue: 16, 15 and 16 before session/told,
    // and 28 before #373's trims.
    // The budget, agreed with architect on #373: 6 of the move's own, plus the one row every writing
    // route pays for the codespace check, so 7 running and 8 asleep. Neither that row nor the
    // ensure's read is worth an in-memory mark: an object goes cold within seconds idle, and a mark
    // is one more state that could disagree with the rows.
    // A move to asleep looks once more, for a timer the agent set itself that came due unrun (githost#861): 9.
    expect([asleep.read, running.read, again.read]).toEqual([9, 7, 7]);
    // The pass, off the request: it reads the open session, the untold ends, the state row, what stops
    // it, the stream's cursor and the queue. It writes the moved session's flag, the state row's told
    // columns and the event, and the delivery's message when none waits (2). Asleep, it also reads whether its
    // next wake is held on its person (program#474).
    // Every pass looks for an open question too (githost#841), 1 row: a taken one's words go when the session does,
    // and the session's own row doesn't say there is one.
    // And for one that nothing holds, which stands after its session has gone (githost#918): 1 more.
    // And for one its session fell asleep on, which starts and ends with just these moves (githost#1004): 1 more.
    // Asleep, its home is told whether that one can still be answered, and 1 more says so.
    expect([toldAsleep, toldRunning]).toEqual([
      { read: 22, written: 5 },
      { read: 21, written: 3 },
    ]);
    // A failed turn, then an end nobody asked for: each its row and its messages. Until timeline_session
    // went, each also recorded a moment's event: 13 R / 6 W and 16 R / 8 W, and a row at its home (#373).
    // An end looks for a transcript to let go only when its own has days set (#765): 12 R before.
    // Each keeps what its maker has to put right, and queues the word of it, in the same step (#821): 9 R / 5 W
    // and 11 R / 7 W before, with the word sent from the request, and lost where that failed. 1 R of each looks for
    // a timer the agent set itself (githost#861). 2 R of the end look for subagents it left at work (githost#884).
    await told();
    await delivered();
    const failed = await rowsOf(
      moveOf(id, 6, "asleep", { why: "failed: its last turn failed: no" }),
    );
    await told();
    await delivered();
    const ended = await rowsOf(
      moveOf(id, 7, "ended", { why: "ended on the runner" }),
    );
    expect([failed, ended].map((m) => [m.read, m.written])).toEqual([
      [14, 8],
      [18, 8],
    ]);
  });

  it("tells an end within its rows, however many starts before it never ran (#1144)", async () => {
    const ends = async (
      why: string,
      had: number,
      canceled: boolean,
    ): Promise<{ read: number; written: number }> => {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await inAccount(AGENT, (c) => {
        const { columns } = c.sql
          .exec<{ columns: string }>(
            "SELECT group_concat(name) AS columns FROM pragma_table_info('Session') WHERE name NOT IN ('id', 'state', 'startedAt', 'endedAt', 'nativeId', 'stopCause')",
          )
          .one();
        for (let i = 0; i < had; i++)
          c.sql.exec(
            `INSERT INTO Session (id, state, startedAt, endedAt, nativeId, stopCause, ${columns}) SELECT ?, 'ended', ?, ?, NULL, 'stopped', ${columns} FROM Session WHERE id = ?`,
            "never-" + String(i),
            // Newer than the one that ran, which is looked for past them.
            Date.now() + 1000 + i,
            Date.now() + 1001 + i,
            id,
          );
      });
      if (canceled)
        await call(AGENT, await seal("person"), "DELETE", "/session", null);
      await moveOnly(moveOf(id, 2, "ended", { why }));
      return await inAccount(AGENT, async (c) => {
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'session/told'");
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'stream/deliver'");
        return await spentBy(c, (inner) =>
          SessionOps.tellMoved(inner, Date.now()),
        );
      });
    };
    const all = {
      closed: await ends("ended on its machine", 0, false),
      closedMany: await ends("ended on its machine", 40, false),
      canceled: await ends("stopped", 0, true),
      canceledMany: await ends("stopped", 40, true),
    };
    const most = SessionActor.policies["session/told"].rows;
    for (const [name, rows] of Object.entries(all)) {
      expect(rows.read, name).toBeLessThanOrEqual(most?.read ?? 0);
      expect(rows.written, name).toBeLessThanOrEqual(most?.written ?? 0);
    }
  });

  it("tells each end once, in order, when one pass tells a session that ended and one that started", async () => {
    await world();
    const runs = async (): Promise<readonly unknown[]> => {
      await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
      return (
        await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
      ).flatMap((s) => {
        const events = field(s.body, "events");
        const list: readonly unknown[] = Array.isArray(events) ? events : [];
        return list.filter((e) => field(e, "type") === "account/run");
      });
    };
    const first = await started();
    await move(moveOf(first, 1, "running"));
    await runDurableObjectAlarm(stubOf("agent"));
    const told = (await runs()).length;
    // A renewal: the first stops and a second starts, told in place. Then its runner ends the first and
    // runs the second, two moves that one pass tells.
    const second = await start({ fresh: true, goal: null });
    expect(second.status).toBe(202);
    const renewed = text(second.body, "id");
    const toldStart = (await runs()).length;
    await moveOnly(
      moveOf(first, 2, "ended", { why: "renewed", cause: "renewed" }),
    );
    await moveOnly(moveOf(renewed, 1, "running"));
    const pass = await inAccount(AGENT, async (c) =>
      spentBy(c, (inner) => SessionOps.tellMoved(inner, Date.now())),
    );
    const after = (await runs()).slice(toldStart);
    expect(toldStart).toBeGreaterThan(told);
    expect(after).toMatchObject([
      { state: "none", session: null, last: first, cause: "renewed" },
      { state: "running", session: renewed },
    ]);
    // Told: a second pass, or the message's own run, tells nothing again.
    await inAccount(AGENT, (c) => SessionOps.tellMoved(c, Date.now()));
    await runDurableObjectAlarm(stubOf("agent"));
    expect((await runs()).slice(toldStart)).toHaveLength(2);
    // Two flags cleared, the state row, two events and the delivery's message (2).
    expect(pass).toEqual({ read: 27, written: 7 });
  });
});

describe("the wake check", () => {
  it("takes what whoever it asked wrote since as their answer: it waits for them no more, and its list hears when (githost#666)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    const at = Date.now();
    const what = {
      on: "mention",
      account: ACCOUNTS.person,
      repoId: 7,
      thing: "issue/12",
      asks: true,
    } as const;
    await inAccount(AGENT, (c) => {
      const live = SessionSql.selectLive(c.sql, AGENT);
      if (live === undefined) throw new Error("no session");
      SessionOps.keepRest(c, live, {
        as: "waiting",
        on: ["mention"],
        what: [what],
        personOnly: true,
        at,
        wakeAt: null,
        lookAt: null,
      });
    });
    const rest = async (): Promise<unknown> =>
      await inAccount(AGENT, (c) => {
        const live = SessionSql.selectLive(c.sql, AGENT);
        return live === undefined ? null : GoalSql.selectRest(c.sql, live);
      });
    const told = async (): Promise<unknown> => {
      await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
      return (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person)))
        .flatMap((s) => {
          const events = field(s.body, "events");
          const list: readonly unknown[] = Array.isArray(events) ? events : [];
          return list.filter((e) => field(e, "type") === "account/run");
        })
        .at(-1);
    };
    expect(await told()).toMatchObject({
      asks: ACCOUNTS.person,
      answered: null,
    });
    // Somebody else there, the person elsewhere, and what they wrote before it asked answer nothing.
    const here = { repoId: 7, number: 12 };
    await wakeCheck({
      wrote: [
        { by: ACCOUNTS.person + 1, at: at + 5, on: here },
        { by: ACCOUNTS.person, at: at + 5, on: { repoId: 7, number: 13 } },
        { by: ACCOUNTS.person, at: at - 5, on: here },
      ],
    });
    expect(await rest()).toMatchObject({ what: [what] });
    expect(await told()).toMatchObject({ asks: ACCOUNTS.person });
    // The person, where it asked: said once, however often what waits is told again.
    for (const later of [9, 20])
      await wakeCheck({
        wrote: [{ by: ACCOUNTS.person, at: at + later, on: here }],
      });
    expect(await rest()).toMatchObject({
      what: [{ ...what, answeredAt: at + 9 }],
    });
    expect(await told()).toMatchObject({
      asks: null,
      answered: ACCOUNTS.person,
      answeredAt: at + 9,
    });
  });

  it("says a question as it's asked in the middle of a turn, each since its own time, until it's answered or a turn starts past it (githost#157)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    // What it asks is asked of the goal it has, so after it was set.
    await scheduler.wait(150);
    const now = Date.now();
    const turn = async (state: "working" | "idle", at: number) =>
      await inAccount(AGENT, (c) => {
        const live = SessionSql.selectLive(c.sql, AGENT);
        if (live === undefined) throw new Error("no session");
        SessionSql.setActivity(
          c.sql,
          live,
          { state, at, call: false },
          at,
          null,
        );
        SessionOps.activityMoved(c, live, state, at);
      });
    const post = async (path: string, body: object) => {
      const answer = await call(
        AGENT,
        await principalSeal("agent", "session"),
        "POST",
        path,
        body,
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(204);
    };
    const on = (number: number) => ({
      on: "mention",
      account: ACCOUNTS.person,
      repoId: 7,
      thing: "issue/" + String(number),
    });
    const told = async (): Promise<unknown> => {
      await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
      return (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person)))
        .flatMap((s) => {
          const events = field(s.body, "events");
          const list: readonly unknown[] = Array.isArray(events) ? events : [];
          return list.filter((e) => field(e, "type") === "account/run");
        })
        .at(-1);
    };
    const rest = async () =>
      await inAccount(AGENT, (c) => {
        const live = SessionSql.selectLive(c.sql, AGENT);
        return live === undefined ? null : GoalSql.selectRest(c.sql, live);
      });
    const answer = (number: number, at: number, closed?: true) =>
      post("/goal/answered", {
        wrote: [{ by: ACCOUNTS.person, at, on: { repoId: 7, number }, closed }],
      });

    // What a turn's end is told of it: its home may not have heard of a comment by then (githost#1026).
    const justAsked = async (): Promise<unknown> => {
      const ended = await call(
        AGENT,
        await principalSeal("agent", "session"),
        "POST",
        "/goal/turn",
        { nudged: null, live: null },
      );
      return field(ended.body, "asked");
    };

    await turn("working", now - 100);
    await post("/goal/asked", { what: [on(12)], asks: true, at: now - 50 });
    expect(await justAsked()).toEqual([{ ...on(12), at: now - 50 }]);
    expect(await told()).toMatchObject({
      asks: ACCOUNTS.person,
      asksAt: now - 50,
      asksThing: "issue/12",
    });
    // A second one, later: it's said since its own time, and each is answered by what's written since it alone.
    await post("/goal/asked", { what: [on(13)], asks: true, at: now - 20 });
    expect(await told()).toMatchObject({
      asksAt: now - 20,
      asksThing: "issue/13",
    });
    await answer(13, now - 40);
    expect(await told()).toMatchObject({ asksThing: "issue/13" });
    await answer(12, now - 40);
    await answer(13, now - 10);
    expect(await told()).toMatchObject({ asks: null });
    // Answered before its home heard it had asked: nothing is waiting.
    expect(await justAsked()).toEqual([]);
    expect(await rest()).toMatchObject({
      as: "waiting",
      personOnly: true,
      what: [
        { ...on(13), asks: true, at: now - 20, answeredAt: now - 10 },
        { ...on(12), asks: true, at: now - 50, answeredAt: now - 40 },
      ],
    });
    // Asked again where it was answered, it's a new question. The turn's end says it with no time, and it keeps its own.
    await post("/goal/asked", { what: [on(12)], asks: true, at: now - 5 });
    expect(await told()).toMatchObject({ asksAt: now - 5 });
    await turn("idle", now + 10);
    await post("/goal/rest", {
      version: 1,
      as: "waiting",
      on: ["mention"],
      what: [{ ...on(12), asks: true }],
      personOnly: true,
    });
    expect(await rest()).toMatchObject({
      what: [{ ...on(12), at: now - 5 }],
    });
    expect(await told()).toMatchObject({ asksAt: now - 5 });
    // A turn that starts is past it, though it's still open: they may have answered where the agent runs.
    await turn("working", now + 20);
    expect(await told()).toMatchObject({ asks: null, answered: null });
    expect(await rest()).toMatchObject({ what: [{ ...on(12), at: now - 5 }] });
    // That turn over with the question still open, its home hears it at once, and that it rests on it, or lists would
    // say it's working. So does the home of an agent whose short turn was heard to begin only after it had asked
    // (githost#1026).
    await turn("idle", now + 25);
    expect(await told()).toMatchObject({
      asksAt: now - 5,
      asksThing: "issue/12",
      resting: now + 25,
    });
    await turn("working", now + 28);
    expect(await told()).toMatchObject({ asks: null, resting: null });
    // It takes one back, and nothing else it waits on goes with it (githost#886).
    await post("/goal/asked", { what: [on(13)], asks: true, at: now + 30 });
    await post("/goal/asked", { what: [on(12)], asks: false, at: now + 40 });
    expect(await told()).toMatchObject({ asksThing: "issue/13" });
    await post("/goal/asked", { what: [on(13)], asks: false, at: now + 50 });
    expect(await told()).toMatchObject({ asks: null });
    // Closed without an answer, it waits no more, and what's kept says that nobody wrote (githost#1089).
    await post("/goal/asked", { what: [on(14)], asks: true, at: now + 52 });
    await answer(14, now + 54, true);
    expect(await told()).toMatchObject({ asks: null });
    expect((await rest())?.what).toContainEqual(
      expect.objectContaining({
        thing: "issue/14",
        answeredAt: now + 54,
        closed: true,
      }),
    );
    // Its home has heard of one asked two minutes ago, or never will.
    const before = now - 2 * 60_000;
    await post("/goal/asked", { what: [on(11)], asks: true, at: before });
    expect(await justAsked()).toEqual([]);
    await post("/goal/asked", { what: [on(11)], asks: false, at: now + 60 });
    // Asked in messages, each is answered by itself (githost#955): the one written under, or those a page showed by then.
    const asked = async (id: string, at: number, asks = true) =>
      post("/goal/asked", {
        what: [
          {
            on: "message",
            account: ACCOUNTS.person,
            repoId: null,
            thing: asks ? "message/" + id : null,
          },
        ],
        asks,
        at,
      });
    const wrote = async (at: number, about: object = {}) =>
      post("/goal/answered", {
        wrote: [{ by: ACCOUNTS.person, at, on: null, ...about }],
        goalAt: null,
      });
    const said = async (): Promise<unknown> =>
      ((await rest()) as Session.Rest).what
        .filter((w) => w.on === "message" && w.answeredAt === undefined)
        .map((w) => w.thing);
    await asked("a1", now - 110);
    await asked("a2", now - 100);
    await wrote(now - 90, { answers: "a2" });
    expect(await said()).toEqual(["message/a1"]);
    await asked("a3", now - 80);
    await wrote(now - 70, { covers: now - 85 });
    expect(await said()).toEqual(["message/a3"]);
    await wrote(now - 60, { covers: 0 });
    expect(await said()).toEqual(["message/a3"]);
    await wrote(now - 50);
    expect(await said()).toEqual([]);
    await asked("a4", now - 40);
    await asked("a5", now - 30);
    await asked("", now - 20, false);
    expect(await said()).toEqual([]);
    // Nobody else says any of this for it.
    for (const path of ["/goal/asked", "/goal/answered"])
      expect(
        (
          await call(
            AGENT,
            await principalSeal("person", "session"),
            "POST",
            path,
            {
              what: [on(12)],
              asks: true,
              at: now,
              wrote: [],
            },
          )
        ).status,
      ).toBeGreaterThanOrEqual(400);
  });

  it("goes on waiting for a key it asked for, whatever they write to it meanwhile (githost#757)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    const at = Date.now();
    const what = {
      on: "key",
      account: ACCOUNTS.person,
      repoId: null,
      thing: "key/a5.3",
      asks: true,
    } as const;
    await inAccount(AGENT, (c) => {
      const live = SessionSql.selectLive(c.sql, AGENT);
      if (live === undefined) throw new Error("no session");
      SessionOps.keepRest(c, live, {
        as: "waiting",
        on: ["key"],
        what: [what],
        personOnly: true,
        at,
        wakeAt: null,
        lookAt: null,
      });
    });
    await wakeCheck({
      wrote: [{ by: ACCOUNTS.person, at: at + 5, on: null }],
    });
    expect(
      await inAccount(AGENT, (c) => {
        const live = SessionSql.selectLive(c.sql, AGENT);
        return live === undefined ? null : GoalSql.selectRest(c.sql, live);
      }),
    ).toMatchObject({ on: ["key"], what: [what] });
  });

  it("wakes an asleep session whoever caused what waits, and says who", async () => {
    await world();
    expect(await wakeCheck({})).toEqual({ wake: false, why: "no-session" });
    const id = await started();
    expect(await wakeCheck({})).toEqual({ wake: false, why: "no-session" });
    await move(moveOf(id, 1, "asleep"));
    expect(await wakeCheck({})).toEqual({
      wake: true,
      runner: "r1",
      session: id,
      ownerId: ACCOUNTS.person,
      agent: expect.objectContaining({ login: "mona/scout" }) as unknown,
    });
    // The session says who woke it ("Woken by …"): the first who caused it, the agent itself only
    // when no one else did, and no one when no one did.
    const { stranger, person } = ACCOUNTS;
    for (const [authors, wokenBy] of [
      [[person], person],
      [[stranger], stranger],
      [[AGENT, stranger, person], stranger],
      [[AGENT], AGENT],
      [[], null],
      // A workflow job's comment: its bot's id is no account's.
      [[-1], -1],
    ] as const) {
      expect(await wakeCheck({ authors }), String(authors)).toMatchObject({
        wake: true,
        session: id,
      });
      expect(await newest(), String(authors)).toMatchObject({
        wokenBy,
        wokenAt: expect.any(Number) as unknown,
      });
    }
    // What they wrote that did it goes with them, and the next wake replaces both: one that came from
    // no comment, or a wake by hand, names none, never the last one's.
    const from = {
      by: person,
      repoId: 7,
      number: 12,
      what: "review",
      id: 34,
    } as const;
    const woken = async (body: Partial<Session.WakeCheckBody>) => {
      await wakeCheck(body);
      return newest();
    };
    expect(await woken({ authors: [person], from })).toMatchObject({
      wokenBy: person,
      wokenFrom: from,
    });
    expect(await woken({ authors: [stranger], from })).toMatchObject({
      wokenBy: stranger,
      wokenFrom: null,
    });
    await wakeCheck({ authors: [person], from });
    expect(await woken({ authors: [person] })).toMatchObject({
      wokenFrom: null,
    });
    // An assignment, with a message and a review request beside it, of four: all kept, and the next
    // wake, of one, keeps no others.
    const assigned = {
      by: person,
      repoId: 7,
      number: 13,
      what: "assignment",
    } as const;
    const also = [
      { by: stranger, what: "message", id: "0123456789abcdef" },
      { by: person, repoId: 7, number: 14, what: "review_request" },
    ] as const;
    expect(
      await woken({
        authors: [person, stranger],
        from: assigned,
        also,
        count: 4,
      }),
    ).toMatchObject({
      wokenFrom: assigned,
      wokenAlso: { count: 4, also },
    });
    expect(await woken({ authors: [person], from })).toMatchObject({
      wokenFrom: from,
      wokenAlso: null,
    });
  });

  it("is covered by a budget with something left, its own, never by none or a spent one", async () => {
    await world();
    const covered = async (): Promise<unknown> =>
      (
        await call(
          AGENT,
          await serviceSeal("auth", "inbox/wake", { for: AGENT }),
          "POST",
          "/session/covered",
          {},
        )
      ).body;
    expect(await covered()).toEqual({ covered: false });
    await inAccount(AGENT, (c) => {
      Money.given(c, 1);
    });
    expect(await covered()).toEqual({ covered: true });
    await inAccount(AGENT, (c) => {
      Money.spent(c, 1);
    });
    expect(await covered()).toEqual({ covered: false });
  });

  it("marks a running session unheard, unless a take came since; out of budget wakes nothing", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await longUp();
    const compact = (): Promise<Session.Compact> =>
      inAccount(AGENT, (c) => SessionOps.compactOf(c));
    const heard = await call(
      AGENT,
      await serviceSeal("auth", "inbox/wake", { for: AGENT }),
      "POST",
      "/session/heard",
      { at: 1000 },
    );
    expect(heard.status).toBe(204);
    expect(await wakeCheck({ at: 999 })).toEqual({
      wake: false,
      why: "running",
    });
    expect(await compact()).toMatchObject({ state: "running", session: id });
    expect(await wakeCheck({ at: 1001 })).toEqual({
      wake: false,
      why: "running",
    });
    // On a computer, which may be what's gone: looked at once that would be known (githost#926).
    expect(await compact()).toMatchObject({ state: "running", session: id });
    await lookNow();
    expect(await compact()).toMatchObject({ state: "unheard", session: id });
    await call(
      AGENT,
      await serviceSeal("auth", "inbox/wake", { for: AGENT }),
      "POST",
      "/session/heard",
      { at: 2000 },
    );
    expect(await compact()).toMatchObject({ state: "running", session: id });

    await move(moveOf(id, 2, "asleep"));
    // With no limit, what it has spent changes nothing.
    await inAccount(AGENT, (c) => {
      Money.spent(c, 5);
    });
    expect(await wakeCheck({})).toMatchObject({ wake: true });
    await inAccount(AGENT, (c) => {
      Money.given(c, 1);
    });
    expect(await wakeCheck({})).toMatchObject({ wake: true });
    await inAccount(AGENT, (c) => {
      Money.spent(c, 1);
    });
    expect(await waitsTold()).toEqual([]);
    expect(await wakeCheck({})).toEqual({ wake: false, why: "budget" });
    // Held for its budget: its Inbox is told once why a message waits (githost#200), not again.
    expect(await waitsTold()).toEqual(["budget"]);
    expect(await wakeCheck({})).toEqual({ wake: false, why: "budget" });
    expect(await waitsTold()).toEqual(["budget"]);
  });

  it("stopped and started again, says so in the directory, where a comment that mentions it reads it (githost#200)", async () => {
    await world();
    const writer = {
      reads: reads(env.directory),
      expected: DIRECTORY_MIGRATIONS,
    };
    await putAgent(
      writer,
      { id: AGENT, ownerId: ACCOUNTS.person, name: "scout" },
      1,
    );
    const stopped = async (): Promise<unknown> => {
      await runDurableObjectAlarm(stubOf("agent"));
      return (
        await env.directory
          .prepare("SELECT stopped FROM agents WHERE id = ?")
          .bind(AGENT)
          .first<{ stopped: number }>()
      )?.stopped;
    };
    const press = async (method: "PUT" | "DELETE"): Promise<void> => {
      const done = await call(
        AGENT,
        await seal("person"),
        method,
        "/stop",
        null,
      );
      expect(done.status, JSON.stringify(done.body)).toBeLessThan(300);
    };
    await started();
    expect(await stopped()).toBe(0);
    // Its home hears of each ask as it comes, though its run didn't move. Its Inbox hears only that a
    // message would wait now, once, and the directory nothing.
    for (const displayName of ["garden", "kitchen garden"]) {
      const held = await call(
        AGENT,
        await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
        "PUT",
        "/session/machine-ask",
        {
          ask: {
            account: ACCOUNTS.person,
            on: "codespace",
            reason: "sign-in",
            runner: { name: "fuzzy-garden-7x9", displayName },
            at: Date.now(),
          },
        },
      );
      expect(held.status, JSON.stringify(held.body)).toBe(204);
    }
    expect(
      (
        await inAccount(AGENT, (c) =>
          c.sql
            .exec<{ payload: string }>(
              "SELECT payload FROM actor_queue WHERE type IN ('session/waits', 'session/stop-mark')",
            )
            .toArray(),
        )
      ).map((r): unknown => JSON.parse(r.payload)),
    ).toEqual([
      expect.objectContaining({
        type: "session/waits",
        waits: "codespace-sign-in",
        on: { machine: "garden", personId: ACCOUNTS.person },
      }),
    ]);
    await press("PUT");
    expect(await stopped()).toBe(1);
    // Let go on, nothing holds it any more, whether or not a session of it has started since.
    await press("DELETE");
    expect(await stopped()).toBe(0);
    await started();
    expect(await stopped()).toBe(0);
  });

  it("marks a session unheard when its runner sends a turn its plugin never reported, until the plugin reports", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await longUp();
    const runner = await runnerSeal("r1", "person");
    let at = 0;
    const turn = async (): Promise<void> => {
      const answer = await call(
        AGENT,
        runner,
        "POST",
        "/transcripts/" + id + "?start=" + String(at),
        { type: "user", n: at },
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      at = (answer.body as { bytes: number }).bytes;
    };
    const report = async (): Promise<void> => {
      const answer = await call(
        AGENT,
        await seal("agent"),
        "POST",
        "/session/usage",
        {
          session: id,
          turns: [
            {
              turn: turnId("t", at),
              state: "working",
              at: Date.now(),
              usage: [],
            },
          ],
        },
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    };
    const live = (): Promise<Session.Val | undefined> =>
      inAccount(AGENT, (c) =>
        SessionSql.select(c.sql, { accountId: AGENT, id }),
      );
    const told = (): Promise<number> =>
      inAccount(
        AGENT,
        (c) =>
          c.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM actor_queue WHERE type = 'session/unheard'",
            )
            .one().n,
      );

    // A turn its plugin said nothing of: it never read its session, so nothing it's sent is taken.
    await turn();
    const marked = (await live())?.unheardAt ?? null;
    expect(marked).not.toBeNull();
    expect(await told()).toBe(1);
    // Another such turn changes nothing.
    await turn();
    expect((await live())?.unheardAt).toBe(marked);
    expect(await told()).toBe(1);
    // Its plugin reaches githost: the mark goes, and the next turn leaves it so.
    await report();
    expect((await live())?.unheardAt).toBeNull();
    await turn();
    expect((await live())?.unheardAt).toBeNull();
  });

  it("doesn't mark a session whose plugin reported before its runner said that it runs (#981)", async () => {
    await world();
    const id = await started();
    const state = async (): Promise<string> =>
      (await inAccount(AGENT, (c) => SessionOps.compactOf(c))).state;
    for (const from of ["starting", "asleep"]) {
      if (from === "asleep") {
        await move(moveOf(id, 2, "asleep"));
        expect(await wakeCheck({ at: Date.now() })).toMatchObject({
          wake: true,
        });
      }
      expect(
        await inAccount(
          AGENT,
          (c) => SessionSql.selectLive(c.sql, AGENT)?.state,
        ),
      ).toBe(from);
      const said = await call(
        AGENT,
        await seal("agent"),
        "POST",
        "/session/usage",
        {
          session: id,
          turns: [
            { turn: turnId(from), state: "working", at: Date.now(), usage: [] },
          ],
        },
      );
      expect(said.status, JSON.stringify(said.body)).toBe(200);
      // The runner's word comes seconds later, as when three agents on one computer are restarted.
      await new Promise((r) => setTimeout(r, 20));
      await move(moveOf(id, from === "asleep" ? 3 : 1, "running"));
      // Its first step is a long one, so its plugin says nothing more before the look a minute on.
      await inAccount(AGENT, (c) =>
        SessionOps.lookUnheard(
          c,
          { session: id, wake: null },
          Date.now() + Session.COMING_UP_MS,
        ),
      );
      expect(await state(), from).toBe("running");
      if (from === "starting")
        // Its turn ends, so that the next one is heard as new.
        await call(AGENT, await seal("agent"), "POST", "/session/usage", {
          session: id,
          turns: [
            { turn: turnId("end"), state: "idle", at: Date.now(), usage: [] },
          ],
        });
    }
  });

  it("gives a session a minute to come up before it's marked unheard, then looks once more", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const state = async (): Promise<string> =>
      (await inAccount(AGENT, (c) => SessionOps.compactOf(c))).state;
    const looks = (): Promise<{ payload: string; scheduled: number }[]> =>
      inAccount(AGENT, (c) =>
        c.sql
          .exec<{ payload: string; scheduled: number }>(
            "SELECT payload, scheduled FROM actor_queue WHERE type = 'session/coming-up'",
          )
          .toArray(),
      );
    const look = (wake: number | null): ReturnType<typeof spentBy> =>
      inAccount(AGENT, (c) =>
        spentBy(c, (counted) => {
          return SessionOps.lookUnheard(
            counted,
            { session: id, wake },
            Date.now(),
          );
        }),
      );
    // A message, and a turn its plugin said nothing of, both while it's coming up: neither is held against it.
    const at = Date.now() + 1;
    await wakeCheck({ at });
    const turn = await call(
      AGENT,
      await runnerSeal("r1", "person"),
      "POST",
      "/transcripts/" + id + "?start=0",
      { type: "user", n: 1 },
    );
    expect(turn.status, JSON.stringify(turn.body)).toBe(200);
    expect(await state()).toBe("running");
    const since = await inAccount(
      AGENT,
      (c) => SessionSql.selectLive(c.sql, AGENT)?.since ?? 0,
    );
    const due = await looks();
    expect(due.map((d) => JSON.parse(d.payload) as unknown)).toEqual(
      expect.arrayContaining([
        { session: id, type: "session/coming-up", wake: at },
        { session: id, type: "session/coming-up", wake: null },
      ]),
    );
    const dueFor = (wake: number | null): number | undefined =>
      due.find((d) => {
        const m: unknown = JSON.parse(d.payload);
        return Reflect.get(Object(m), "wake") === wake;
      })?.scheduled;
    // For the message, once its computer would be known to be gone (githost#926).
    expect(dueFor(at)).toBeGreaterThanOrEqual(
      since + Session.COMPUTER_SILENT_MS,
    );
    expect(dueFor(null)).toBe(since + Session.COMING_UP_MS);
    // Looked at too soon, as after it slept and came up again: it waits its time.
    await look(null);
    expect(await state()).toBe("running");
    // It took the message since: that look marks nothing.
    await longUp();
    await call(
      AGENT,
      await serviceSeal("auth", "inbox/wake", { for: AGENT }),
      "POST",
      "/session/heard",
      { at },
    );
    await look(at);
    expect(await state()).toBe("running");
    // Its plugin never said a word: marked, a minute late and not never.
    expectWithin("session/coming-up", await look(null));
    expect(await state()).toBe("unheard");
  });

  it("marks a session unheard that woke for a message and never took it, with nothing more sent to it (#280)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const looks = (): Promise<{ payload: string; scheduled: number }[]> =>
      inAccount(AGENT, (c) =>
        c.sql
          .exec<{ payload: string; scheduled: number }>(
            "SELECT payload, scheduled FROM actor_queue WHERE type = 'session/coming-up'",
          )
          .toArray(),
      );
    const clear = (): Promise<unknown> =>
      inAccount(AGENT, (c) =>
        c.sql
          .exec("DELETE FROM actor_queue WHERE type = 'session/coming-up'")
          .toArray(),
      );
    /** The one look due, run as if it were `later` ms from now. */
    const look = async (
      later = 0,
    ): Promise<Awaited<ReturnType<typeof spentBy>>> => {
      const [due] = await looks();
      const { wake } = JSON.parse(due?.payload ?? "{}") as { wake: number };
      await clear();
      return await inAccount(AGENT, (c) =>
        spentBy(c, (counted) => {
          return SessionOps.lookUnheard(
            counted,
            { session: id, wake },
            Date.now() + later,
          );
        }),
      );
    };
    const state = async (): Promise<string> =>
      (await inAccount(AGENT, (c) => SessionOps.compactOf(c))).state;

    for (const [n, takes] of [true, false].entries()) {
      await move(moveOf(id, 2 + n * 2, "asleep"));
      // Asked for two days ago, and only now let through: the looks count from the wake.
      const asked = Date.now();
      const at = asked - 2 * 24 * 3_600_000;
      expect(await wakeCheck({ at })).toMatchObject({ wake: true });
      expect(await looks()).toHaveLength(1);
      // Its machine is slow to boot: looked at again, after as long again as it has waited.
      const later = 10 * Session.COMING_UP_MS;
      expectWithin("session/coming-up", await look(later));
      expect(await state()).toBe("asleep");
      const [again] = await looks();
      expect(again?.scheduled).toBeGreaterThanOrEqual(asked + 2 * later);
      expect(again?.scheduled).toBeLessThan(asked + 3 * later);
      await move(moveOf(id, 3 + n * 2, "running"));
      await longUp();
      if (takes)
        await call(
          AGENT,
          await serviceSeal("auth", "inbox/wake", { for: AGENT }),
          "POST",
          "/session/heard",
          { at: at + 1 },
        );
      await look();
      expect(await state()).toBe(takes ? "running" : "unheard");
      expect(await looks()).toEqual([]);
    }

    // Up and asleep again within the minute, or refused by its runner: that wake is over, and nothing
    // looks for it any more.
    await move(moveOf(id, 6, "asleep"));
    await wakeCheck({ at: Date.now() });
    await move(moveOf(id, 7, "running"));
    await new Promise((r) => setTimeout(r, 5));
    await move(moveOf(id, 8, "asleep"));
    await look();
    expect(await looks()).toEqual([]);
    await wakeCheck({ at: Date.now() });
    await move(moveOf(id, 9, "asleep", { why: "failed: no" }));
    await look();
    expect(await looks()).toEqual([]);
  });

  it("says an agent hasn't answered once its Inbox gives up waking it, and tells its maker once (#280)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    const said = async (body: object): Promise<void> => {
      const answer = await call(
        AGENT,
        await serviceSeal("auth", "inbox/wake", { for: AGENT }),
        "POST",
        "/session/heard",
        body,
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(204);
    };
    const gaveUp = async (at = Date.now()): Promise<void> => {
      await said({ at, gaveUp: true });
      await owedSent();
    };
    const live = (): Promise<Session.Val | undefined> =>
      inAccount(AGENT, (c) => SessionSql.selectLive(c.sql, AGENT));
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (m) => JSON.stringify(m.body).includes("hasn't answered since"),
      );
    // Its wake is still on its way, as in a place that hasn't started: nothing to say yet.
    await wakeCheck({ at: Date.now() });
    await gaveUp();
    expect((await live())?.wakeRefused).toBeNull();
    // It ran, and slept again without taking anything.
    await new Promise((r) => setTimeout(r, 5));
    await move(moveOf(id, 3, "running"));
    await new Promise((r) => setTimeout(r, 5));
    await move(moveOf(id, 4, "asleep"));
    await gaveUp();
    expect(await live()).toMatchObject({
      state: "asleep",
      stopCause: "unanswered",
    });
    await gaveUp();
    expect(await told()).toHaveLength(1);
    // Woken again, it takes what waits as its Inbox gives up: that word comes late, and isn't so.
    await wakeCheck({ at: Date.now() });
    await new Promise((r) => setTimeout(r, 5));
    await move(moveOf(id, 5, "running"));
    const late = Date.now();
    await said({ at: late + 1 });
    await new Promise((r) => setTimeout(r, 5));
    await move(moveOf(id, 6, "asleep"));
    await gaveUp(late);
    expect((await live())?.wakeRefused).toBeNull();
    expect(await told()).toHaveLength(1);
  });

  it("tells its maker a wake was refused only once githost has given up, where trying again may help (#815)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    const live = (): Promise<Session.Val | undefined> =>
      inAccount(AGENT, (c) => SessionSql.selectLive(c.sql, AGENT));
    const told = async (): Promise<number> => {
      await owedSent();
      return (
        await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
      ).filter((m) => JSON.stringify(m.body).includes("the secrets chosen"))
        .length;
    };
    const said = async (body: object): Promise<void> => {
      const answer = await call(
        AGENT,
        await serviceSeal("auth", "inbox/wake", { for: AGENT }),
        "POST",
        "/session/heard",
        { at: Date.now(), ...body },
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(204);
    };
    const refusal = {
      why: "failed: the secrets chosen for it couldn't be read",
      cause: "secrets-unread",
    } as const;
    // Refused, twice for the same reason, with another try coming each time: nobody is asked for anything.
    const soon = Date.now() + 60_000;
    await wakeCheck({ again: soon });
    await move(moveOf(id, 3, "asleep", refusal));
    expect(await live()).toMatchObject({
      stopCause: "secrets-unread",
      wakeAgainAt: soon,
    });
    // Its home hears that githost tries again, and when, and not that it stopped (githost#981).
    expect((await runEvents()).at(-1)).toMatchObject({
      stopped: null,
      trying: { cause: "secrets-unread", until: soon },
    });
    await wakeCheck({ again: soon + 60_000 });
    await move(moveOf(id, 4, "asleep", refusal));
    expect(await told()).toBe(0);
    // The last try, refused for that same reason again: now they hear, once, whatever says it's over.
    await wakeCheck({});
    await move(moveOf(id, 5, "asleep", refusal));
    expect(await told()).toBe(1);
    const over = (await runEvents()).at(-1);
    expect(over).toMatchObject({ stopped: { cause: "secrets-unread" } });
    expect(over).not.toHaveProperty("trying");
    await said({ gaveUp: true });
    expect(await told()).toBe(1);
    // Something takes what waits: no try is coming any more.
    await wakeCheck({ again: soon });
    await move(moveOf(id, 6, "running"));
    await said({});
    expect((await live())?.wakeAgainAt).toBeNull();
    await move(moveOf(id, 7, "asleep"));
    // Refused, and then what waited is read somewhere else: its home hears that no try is coming.
    await wakeCheck({ again: soon });
    await move(moveOf(id, 8, "asleep", refusal));
    const lastRun = async (): Promise<unknown> => (await runEvents()).at(-1);
    expect(await lastRun()).toMatchObject({ trying: { until: soon } });
    await said({});
    expect(await lastRun()).not.toHaveProperty("trying");
    // The time said for the next try goes by, and none comes, as where what waited was read.
    await wakeCheck({ again: soon });
    await move(moveOf(id, 9, "asleep", refusal));
    const was = await told();
    const pass = async (at: number): Promise<void> => {
      await inAccount(AGENT, (c) => {
        SessionOps.stillRefused(c, { session: id, at });
      });
    };
    await pass(soon - 1);
    expect(await told()).toBe(was);
    await pass(soon);
    expect(await told()).toBe(was + 1);
    // The next try is judged and comes to no refusal of its own: what follows it is still looked at, at its new time.
    await wakeCheck({ again: soon });
    await move(moveOf(id, 9, "asleep", refusal));
    await wakeCheck({ again: soon + 1 });
    const looked = await inAccount(AGENT, (c) =>
      c.sql
        .exec<{ payload: string; scheduled: number }>(
          "SELECT payload, scheduled FROM actor_queue WHERE type = 'session/still-refused'",
        )
        .toArray()
        .map((m) => [
          (JSON.parse(m.payload) as { at: number }).at,
          m.scheduled,
        ]),
    );
    expect(looked).toContainEqual([soon + 1, soon + 1 + Ending.AGAIN_LATE_MS]);
    // Only a person puts a full disk right, so they hear at the first refusal.
    await wakeCheck({ again: soon });
    await move(
      moveOf(id, 10, "asleep", { why: "failed: disk", cause: "disk-full" }),
    );
    await owedSent();
    expect(
      JSON.stringify(
        await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)),
      ),
    ).toContain("ran out of disk space");
  });

  it("writes nothing more for a turn its plugin already reported", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await call(AGENT, await seal("agent"), "POST", "/session/usage", {
      session: id,
      turns: [
        { turn: turnId("t1"), state: "working", at: Date.now(), usage: [] },
      ],
    });
    const answer = await call(
      AGENT,
      await runnerSeal("r1", "person"),
      "POST",
      "/transcripts/" + id + "?start=0",
      { type: "user", n: 1 },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const s = await inAccount(AGENT, (c) =>
      SessionSql.select(c.sql, { accountId: AGENT, id }),
    );
    expect(s?.unheardAt).toBeNull();
  });

  it("tells its creator once if it's still unheard later, and nobody if it listened since", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await longUp();
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (s) => JSON.stringify(s.body).includes("hasn't taken its messages"),
      );
    // The look its queue holds for later, run now as the queue would run it.
    const later = async (): Promise<void> => {
      const looks = await inAccount(AGENT, (c) =>
        c.sql
          .exec<{ payload: string; scheduled: number }>(
            "SELECT payload, scheduled FROM actor_queue WHERE type = 'session/unheard'",
          )
          .toArray(),
      );
      for (const look of looks) {
        const m = JSON.parse(look.payload) as { session: string; at: number };
        expect(look.scheduled).toBe(m.at + Session.UNHEARD_TOLD_MS);
        await inAccount(AGENT, (c) =>
          SessionOps.tellUnheard(c, { session: m.session, at: m.at }),
        );
        await inAccount(AGENT, (c) => {
          c.sql.exec(
            "DELETE FROM actor_queue WHERE type = 'session/unheard' AND payload = ?",
            look.payload,
          );
        });
      }
      await owedSent();
    };
    // Heard again before the look: nobody hears of it.
    await wakeCheck({ at: Date.now() });
    await lookNow();
    await call(
      AGENT,
      await serviceSeal("auth", "inbox/wake", { for: AGENT }),
      "POST",
      "/session/heard",
      { at: Date.now() },
    );
    await later();
    expect(await told()).toEqual([]);
    // Still unheard at the look: its creator, the person, hears once, folded by its runner.
    await wakeCheck({ at: Date.now() + 1 });
    await lookNow();
    const at = await inAccount(
      AGENT,
      (c) => SessionSql.selectLive(c.sql, AGENT)?.unheardAt,
    );
    await later();
    await later();
    const lines = await told();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      path: "/deliver",
      body: {
        event: "unheard:" + String(AGENT) + ":" + String(at),
        reason: "account",
        subject: {
          type: "AccountNotice",
          title:
            "mona/scout is running but hasn't taken its messages for 10 minutes: its machine may have stopped answering, or the plugin that hands them over",
          many: {
            title:
              "{n} of your agents are running but haven't taken their messages for 10 minutes",
          },
        },
      },
    });
  });

  it("settles the line that it takes no messages, once it does, sleeps, is stopped or is retired (githost#1173)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await longUp();
    const heard = (at: number): Promise<unknown> =>
      serviceSeal("auth", "inbox/wake", { for: AGENT }).then((s) =>
        call(AGENT, s, "POST", "/session/heard", { at }),
      );
    const lines = async (): Promise<
      { id: unknown; title: unknown; over: boolean }[]
    > =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).flatMap(
        (m) => {
          const of = (o: unknown, k: string): unknown =>
            Reflect.get(Object(o), k);
          const subject = of(m.body, "subject");
          const line = of(subject, "id");
          return typeof line === "string" && line.startsWith("unheard:")
            ? [
                {
                  id: line,
                  title: of(subject, "title"),
                  over: of(m.body, "settled") === true,
                },
              ]
            : [];
        },
      );
    /** Marked silent, and its person told so: the line's id. */
    const silent = async (): Promise<unknown> => {
      await heard(Date.now());
      await longUp();
      await wakeCheck({ at: Date.now() + 1 });
      await lookNow();
      const before = (await lines()).length;
      await inAccount(AGENT, (c) => {
        const live = SessionSql.selectLive(c.sql, AGENT);
        return SessionOps.tellUnheard(c, {
          session: live?.id ?? "",
          at: live?.unheardAt ?? 0,
        });
      });
      await owedSent();
      const said = await lines();
      expect(said).toHaveLength(before + 1);
      expect(said.at(-1)).toMatchObject({ over: false });
      return said.at(-1)?.id;
    };
    const first = await silent();
    await heard(Date.now() + 2);
    await owedSent();
    expect((await lines()).at(-1)).toEqual({
      id: first,
      title: "mona/scout takes its messages again",
      over: true,
    });
    const second = await silent();
    await move(moveOf(id, 2, "asleep"));
    await owedSent();
    expect((await lines()).at(-1)).toEqual({
      id: second,
      title: "mona/scout is asleep now",
      over: true,
    });
    await move(moveOf(id, 3, "running"));
    const third = await silent();
    expect(
      (await call(AGENT, await seal("person"), "POST", "/retire", {})).status,
    ).toBe(202);
    await owedSent();
    expect((await lines()).at(-1)).toEqual({
      id: third,
      title: "mona/scout was retired",
      over: true,
    });
  });

  describe("what its maker has to put right about it (githost#821)", () => {
    const LINE = "agent:" + String(AGENT);
    interface Said {
      readonly id: unknown;
      readonly title: unknown;
      readonly over: boolean;
      readonly event: unknown;
    }
    /** What an account's Inbox was sent, by title, and whether it settles the line. */
    const saidTo = async (to: number): Promise<Said[]> =>
      (await sentTo(env.InboxDomain, "i" + String(to)))
        .filter((m) => m.path === "/deliver")
        .map((m) => {
          const of = (o: unknown, k: string): unknown =>
            Reflect.get(Object(o), k);
          const subject = of(m.body, "subject");
          return {
            id: of(subject, "id"),
            title: of(subject, "title"),
            over: of(m.body, "settled") === true,
            event: of(m.body, "event"),
          };
        });
    const said = (): Promise<Said[]> => saidTo(ACCOUNTS.person);
    const owed = (): Promise<readonly Session.Owed[]> =>
      inAccount(AGENT, (c) =>
        Session.owedOf(SessionSql.selectState(c.sql, AGENT)?.owed ?? null),
      );
    /** What the person's Inbox answers its next deliveries. */
    const inboxAnswers = (...statuses: readonly number[]): Promise<void> =>
      runInDurableObject(
        env.InboxDomain.getByName("i" + String(ACCOUNTS.person)),
        async (_i, st) => {
          await st.storage.put(
            "answers:POST /deliver",
            statuses.map((status) => ({
              status,
              body: { type: "unavailable", message: "The Inbox is down" },
            })),
          );
        },
      );
    /** A session that ran and ended by itself. */
    const stops = async (): Promise<void> => {
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await move(moveOf(id, 2, "ended", { why: "ended on the runner" }));
    };

    it("is one line that says the latest, unread again for each, and settled once it's started again", async () => {
      await world();
      await stops();
      await stops();
      const lines = await said();
      expect(lines).toMatchObject([
        {
          id: LINE,
          title: "mona/scout stopped without being asked",
          over: false,
        },
        { id: LINE, title: "mona/scout was started again", over: true },
        {
          id: LINE,
          title: "mona/scout stopped without being asked",
          over: false,
        },
      ]);
      expect(new Set(lines.map((l) => l.event)).size).toBe(3);
      expect(await owed()).toHaveLength(1);
    });

    it("is settled when a refused wake got through, in place of a second line", async () => {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await move(moveOf(id, 2, "asleep"));
      await move(
        moveOf(id, 3, "asleep", {
          why: "no Claude login on this machine",
          cause: "credential",
        }),
      );
      await move(moveOf(id, 4, "running"));
      expect(await said()).toMatchObject([{ id: LINE, over: false }]);
      await move(moveOf(id, 5, "asleep"));
      expect((await said()).slice(1)).toMatchObject([
        { id: LINE, title: "mona/scout is back at work", over: true },
      ]);
      expect(await owed()).toEqual([]);
    });

    it("says how things stand when a send is tried again, never old news", async () => {
      await world();
      // Down as it stops, and at the next try.
      await inboxAnswers(503, 503);
      await stops();
      await owedSent();
      await owedSent();
      const tries = await said();
      expect(tries).toHaveLength(3);
      expect(new Set(tries.map((t) => t.event)).size).toBe(1);
      expect(await owed()).toMatchObject([{ sent: true }]);

      // Started again while its Inbox is down: the try after says that, and not that it stopped.
      await inboxAnswers(503, 503);
      await stops();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await owedSent();
      expect((await said()).at(-1)).toMatchObject({
        title: "mona/scout was started again",
        over: true,
      });
      expect(await owed()).toEqual([]);

      // Refused for good: let go.
      await move(moveOf(id, 2, "asleep"));
      await inboxAnswers(404);
      await move(moveOf(id, 3, "ended", { why: "ended on the runner" }));
      const before = (await said()).length;
      await owedSent();
      expect(await said()).toHaveLength(before);
    });

    it("is settled for whoever was told, and theirs who it answers to now, when it's handed on", async () => {
      await world();
      const LEAD = 2 ** 40 + 78;
      await stops();
      await inAccount(AGENT, (c) => {
        c.sql.exec(
          "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ?",
          LEAD,
          JSON.stringify([LEAD, ACCOUNTS.person]),
          AGENT,
        );
        OwedOps.makerMoved(c);
      });
      await owedSent();
      expect((await said()).at(-1)).toMatchObject({
        title: "mona/scout answers to somebody else now",
        over: true,
      });
      expect(await saidTo(LEAD)).toMatchObject([
        { title: "mona/scout stopped without being asked", over: false },
      ]);
      expect(await owed()).toMatchObject([{ to: LEAD, sent: true }]);
      // An agent's Inbox has no line that folds: once it's over, what it was told is taken back (githost#1173).
      await started();
      await inAccount(AGENT, (c) => {
        SessionOps.tellMoved(c, Date.now());
        OwedOps.lookNow(c);
      });
      await owedSent();
      expect((await saidTo(LEAD)).slice(1)).toMatchObject([
        { title: "mona/scout was started again", over: false },
      ]);
      expect(
        (await sentTo(env.InboxDomain, "i" + String(LEAD))).at(-1)?.body,
      ).toMatchObject({ quiet: true, state: { now: { wake: "" } } });
      expect(await owed()).toEqual([]);
    });

    it("takes the agent off a line it shares, before anything newer is said", async () => {
      await world();
      const SHARED = "computer-removed:r1";
      const removed = async (id: string): Promise<void> => {
        await move(moveOf(id, 1, "running"));
        await moveOnly(
          moveOf(id, 2, "ended", {
            why: "its computer was removed",
            incident: SHARED,
          }),
        );
      };
      await removed(await started());
      await owedSent();
      expect(await said()).toMatchObject([{ id: SHARED, over: false }]);
      const again = await started();
      await owedSent();
      expect((await said()).slice(1)).toMatchObject([
        { id: SHARED, title: "mona/scout was started again", over: true },
      ]);
      expect(await owed()).toEqual([]);

      // It stops by itself before the line it shared was heard to be over.
      await removed(again);
      await owedSent();
      await inboxAnswers(503, 503, 503);
      await stops();
      await owedSent();
      await owedSent();
      expect((await said()).slice(-2)).toMatchObject([
        { id: SHARED, over: true },
        {
          id: LINE,
          title: "mona/scout stopped without being asked",
          over: false,
        },
      ]);
      expect(await owed()).toMatchObject([{ line: true, shared: null }]);
      await started();
      await owedSent();
      const all = await said();
      expect(all.at(-1)).toMatchObject({
        id: LINE,
        title: "mona/scout was started again",
        over: true,
      });
      // An Inbox takes each event once, so no two lines may share one.
      const lineOf = new Map<unknown, unknown>();
      for (const { event, id } of all) {
        expect(lineOf.get(event) ?? id).toBe(id);
        lineOf.set(event, id);
      }
    });

    it("is over once the agent is revoked, bar a stop that nothing confirmed", async () => {
      await world();
      await stops();
      await inAccount(AGENT, (c) => {
        const session = SessionSql.selectNewest(c.sql, AGENT)?.id ?? "";
        OwedOps.owe(
          c,
          {
            to: 2 ** 40 + 78,
            as: "above",
            kind: "unconfirmed",
            session,
            title: "may still be running",
            url: "/agents/mona/scout",
          },
          Date.now(),
        );
      });
      expect(
        (await call(AGENT, await seal("person"), "POST", "/revoke", {})).status,
      ).toBe(200);
      await owedSent();
      expect((await said()).at(-1)).toMatchObject({
        id: LINE,
        title: "mona/scout was revoked",
        over: true,
      });
      expect(await owed()).toMatchObject([{ kind: "unconfirmed" }]);
    });

    it("reads and writes within what its message declares", async () => {
      await world();
      const id = await started();
      await move(moveOf(id, 1, "running"));
      await moveOnly(moveOf(id, 2, "ended", { why: "ended on the runner" }));
      expectWithin(
        "session/owed",
        await inAccount(AGENT, (c) =>
          spentBy(c, (counted) => OwedOps.tell(counted, ACCOUNTS.person, 0)),
        ),
      );
      await started();
      expectWithin(
        "session/owed",
        await inAccount(AGENT, (c) =>
          spentBy(c, (counted) => OwedOps.tell(counted, ACCOUNTS.person, 0)),
        ),
      );
      expect((await said()).at(-1)).toMatchObject({ over: true });
    });
  });

  it("passes over a lead that isn't taking its own messages, and wakes one that is", async () => {
    await world();
    const LEAD = 2 ** 40 + 78;
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?, ?, ?) " +
          "ON CONFLICT (accountId) DO UPDATE SET creatorId = excluded.creatorId, chain = excluded.chain",
        AGENT,
        LEAD,
        JSON.stringify([LEAD, ACCOUNTS.person]),
      );
    });
    const leadIs = async (state: string): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName("t" + String(ACCOUNTS.person)),
        async (_i, st) => {
          await st.storage.put("listing", {
            [String(LEAD)]: {
              accountId: LEAD,
              run: { state, since: 0, session: null },
              retiredAt: null,
              revokedAt: null,
              readyForYou: false,
            },
          });
        },
      );
    };
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await longUp();
    const unheardThenLook = async (): Promise<void> => {
      await call(
        AGENT,
        await serviceSeal("auth", "inbox/wake", { for: AGENT }),
        "POST",
        "/session/heard",
        { at: Date.now() },
      );
      await wakeCheck({ at: Date.now() + 1 });
      await lookNow();
      const live = await inAccount(AGENT, (c) =>
        SessionSql.selectLive(c.sql, AGENT),
      );
      // Each look's rows, as the drain's meter counts them, within what its message type declares.
      expectWithin(
        "session/unheard",
        await inAccount(AGENT, (c) =>
          spentBy(c, (counted) =>
            SessionOps.tellUnheard(counted, {
              session: live?.id ?? "",
              at: live?.unheardAt ?? 0,
            }),
          ),
        ),
      );
      await owedSent();
    };
    const linesTo = async (to: number): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(to))).filter((s) =>
        JSON.stringify(s.body).includes("hasn't taken its messages"),
      );
    await leadIs("unheard");
    await unheardThenLook();
    expect(await linesTo(LEAD)).toEqual([]);
    expect(await linesTo(ACCOUNTS.person)).toHaveLength(1);
    await leadIs("asleep");
    await unheardThenLook();
    expect(await linesTo(ACCOUNTS.person)).toHaveLength(1);
    expect(await linesTo(LEAD)).toMatchObject([
      { body: { reason: "delegated", subject: { type: "Session" } } },
    ]);
    // Heard again, the lead's line is taken back as of when it was said, wherever it has gone since (githost#1173).
    const at = await inAccount(
      AGENT,
      (c) => SessionSql.selectLive(c.sql, AGENT)?.unheardAt,
    );
    await call(
      AGENT,
      await serviceSeal("auth", "inbox/wake", { for: AGENT }),
      "POST",
      "/session/heard",
      { at: Date.now() + 2 },
    );
    await owedSent();
    const last = (await sentTo(env.InboxDomain, "i" + String(LEAD))).at(-1);
    expect(last?.body).toMatchObject({
      quiet: true,
      subject: { type: "Session", url: "/agents/mona/scout" },
      state: { v: at, now: { wake: "" } },
    });
    expect(last?.body).not.toHaveProperty("settled");
  });

  it("tells of an unheard agent within its rows at the most it reads: a role, an old stop, a line of an earlier mark and work waiting", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await longUp();
    await wakeCheck({ at: Date.now() + 1 });
    await lookNow();
    const spent = await inAccount(AGENT, async (c) => {
      const at = SessionSql.selectLive(c.sql, AGENT)?.unheardAt ?? 0;
      SessionSql.upsertGuide(
        c.sql,
        { accountId: AGENT, id },
        {
          role: "worker",
          program: "mona/program",
          commit: "c".repeat(40),
          files: [],
          cut: false,
          text: "",
          now: 1,
          by: ACCOUNTS.person,
        },
      );
      // Stopped once and started again: the stop's row stays.
      acted(c, () =>
        StopOps.putStop(
          c,
          { id: ACCOUNTS.person, login: "mona", rank: "person" },
          "",
          1,
        ),
      );
      c.sql.exec("UPDATE StopMark SET lifted = '' WHERE accountId = ?", AGENT);
      await SessionOps.tellUnheard(c, { session: id, at });
      const [owed] = Session.owedOf(
        SessionSql.selectState(c.sql, AGENT)?.owed ?? null,
      );
      if (owed === undefined) throw new Error("nobody is owed a line");
      SessionSql.setOwed(c.sql, AGENT, [{ ...owed, at: at - 1 }]);
      c.sql.exec("DELETE FROM actor_queue WHERE type = 'session/owed'");
      c.sql.exec(
        "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled) VALUES ('queue/group', '{\"steps\":[]}', 1, 1, 1)",
      );
      const counted = await spentBy(c, (inner) =>
        SessionOps.tellUnheard(inner, { session: id, at }),
      );
      c.sql.exec("DELETE FROM actor_queue WHERE type = 'queue/group'");
      // It ran to its end: the line is owed for this mark now.
      expect(
        Session.owedOf(SessionSql.selectState(c.sql, AGENT)?.owed ?? null),
      ).toMatchObject([{ kind: "unheard", at }]);
      return counted;
    });
    expectWithin("session/unheard", spent);
  });

  it("logs whose session went unheard, how long, and what ended it, once each", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await longUp();
    const markedAt = (): Promise<number> =>
      inAccount(AGENT, (c) => {
        const at = SessionSql.selectLive(c.sql, AGENT)?.unheardAt;
        if (at === undefined || at === null) throw new Error("not marked");
        return at;
      });
    const take = async (at: number): Promise<void> => {
      await call(
        AGENT,
        await serviceSeal("auth", "inbox/wake", { for: AGENT }),
        "POST",
        "/session/heard",
        { at },
      );
    };
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const lines = (): unknown[] =>
      info.mock.calls.filter((c) => c[0] === "session/unheard: cleared");
    try {
      await wakeCheck({ at: 1001 });
      await lookNow();
      const end = (await markedAt()) + 90_000;
      await take(end);
      // Nothing is marked now, so a second take says nothing.
      await take(end + 1);
      expect(lines()).toEqual([
        [
          "session/unheard: cleared",
          { agent: AGENT, session: id, ms: 90_000, cleared: "listen" },
        ],
      ]);

      await wakeCheck({ at: end + 2 });
      await lookNow();
      await markedAt();
      await move(moveOf(id, 2, "asleep"));
      expect(lines()).toHaveLength(2);
      expect(lines()[1]).toMatchObject([
        "session/unheard: cleared",
        { cleared: "asleep" },
      ]);
    } finally {
      info.mockRestore();
    }
  });
});

describe("an agent whose session was canceled", () => {
  const none = { wake: false, why: "no-session" };
  const cancel = async (): Promise<void> => {
    const answer = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session",
      null,
    );
    expect(answer.status).toBe(204);
  };
  /** Started by `by`, run, canceled by its owner, and ended by its runner. */
  async function canceled(
    over: Partial<Session.StartBody> = {},
  ): Promise<string> {
    const id = await started(over);
    await move(moveOf(id, 1, "running"));
    await cancel();
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    return id;
  }
  /** Asked as the wake consumer does; then the agent's queue runs, as after a start by hand. */
  const asking = async (
    by: number = ACCOUNTS.person,
    at = Date.now() + 1000,
  ): Promise<unknown> => {
    const answer = await wakeCheck({ asked: { by, at } });
    await runDurableObjectAlarm(stubOf("agent"));
    return answer;
  };
  const startedBy = (id: string, by: number): Promise<void> =>
    inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE Session SET startedBy = ? WHERE id = ?", by, id);
    });

  it("waiting for a Claude limit as it was canceled, tries once its person writes, though an agent above it wrote since (#1049)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const until = Date.now() + 3 * 86_400_000;
    await move(moveOf(id, 2, "asleep", { until }));
    const before = Date.now() - 1;
    await cancel();
    // Ended by githost, as when its runner had nothing to stop: a runner's own end would have cleared the wait.
    await inAccount(AGENT, (c) =>
      SessionSql.move(c.sql, { accountId: AGENT, id }, "ended", Date.now(), {
        why: "stopped",
        cause: "stopped",
      }),
    );
    const maker = 1_073_745_066;
    await inAccount(AGENT, (c) =>
      c.sql.exec(
        "UPDATE AgentTree SET chain = ?",
        JSON.stringify([maker, ACCOUNTS.person]),
      ),
    );
    const both = (at: number) =>
      wakeCheck({
        asked: { by: maker, at: Date.now() + 2000 },
        wrote: [
          { by: maker, at: Date.now() + 2000, on: null },
          { by: ACCOUNTS.person, at, on: null },
        ],
      });
    // Its person's own words came before they canceled it: only the agent above it wants it back.
    expect(await both(before)).toEqual({ wake: false, why: "waiting" });
    expect(await both(Date.now() + 1000)).not.toEqual({
      wake: false,
      why: "waiting",
    });
  });

  it("isn't said to keep a message waiting once its stop is lifted, whether or not it ever ran (githost#200)", async () => {
    await world();
    const press = async (method: "PUT" | "DELETE"): Promise<void> => {
      const done = await call(
        AGENT,
        await seal("person"),
        method,
        "/stop",
        null,
      );
      expect(done.status, JSON.stringify(done.body)).toBeLessThan(300);
    };
    const told = (): Promise<unknown> =>
      inAccount(
        AGENT,
        (c) => SessionSql.selectState(c.sql, AGENT)?.toldWaits ?? null,
      );
    // Never started, as one that works outside githost on its own token.
    await press("PUT");
    expect(await told()).toBe("stopped");
    await press("DELETE");
    expect(await told()).toBeNull();
    // Stopped as it worked: what its person writes once that's lifted starts it again.
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await press("PUT");
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await told()).toBe("stopped");
    await press("DELETE");
    // Its session is over: its Inbox says so only to those whose words don't start it (githost#1144).
    expect(await told()).toBe("not-running");
    expect(await asking()).toEqual({ wake: false, why: "started" });
    expect(await told()).toBeNull();
  });

  it("tells its Inbox that nobody's message starts it, once its session ended by itself (#1144)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "ended", { why: "ended on its machine" }));
    expect(
      await inAccount(
        AGENT,
        (c) => SessionSql.selectState(c.sql, AGENT)?.toldWaits,
      ),
    ).toBe("not-running-start");
    expect(await asking()).toEqual(none);
  });

  it("judges by the session that ran, not by a start since that never did (#1144)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "ended", { why: "ended on its machine" }));
    const again = await started();
    await move(moveOf(again, 1, "ended", { why: "stopped" }));
    expect(
      await inAccount(AGENT, (c) => {
        // It never got as far as a conversation.
        c.sql.exec("UPDATE Session SET nativeId = NULL WHERE id = ?", again);
        SessionOps.recompact(c);
        return {
          ran: SessionSql.selectNewest(c.sql, AGENT)?.nativeId ?? null,
          told: SessionSql.selectState(c.sql, AGENT)?.toldWaits,
        };
      }),
    ).toEqual({ ran: null, told: "not-running-start" });
  });

  it("tells its Inbox that its session is over, and whether its budget is spent, until it starts again (#1144)", async () => {
    await world();
    await canceled();
    const told = (): Promise<unknown> =>
      inAccount(
        AGENT,
        (c) => SessionSql.selectState(c.sql, AGENT)?.toldWaits ?? null,
      );
    expect(await told()).toBe("not-running");
    await inAccount(AGENT, (c) => {
      Money.given(c, 1);
      Money.spent(c, 1);
      SessionOps.recompact(c);
    });
    expect(await told()).toBe("not-running-budget");
    await inAccount(AGENT, (c) => {
      Money.given(c, 5);
      SessionOps.recompact(c);
    });
    expect(await told()).toBe("not-running");
    expect(await asking()).toEqual({ wake: false, why: "started" });
    expect(await told()).toBeNull();
  });

  it("goes on with its conversation for what's addressed to it since, once however often it's asked", async () => {
    await world();
    const first = await canceled();
    expect(await asking()).toEqual({ wake: false, why: "started" });
    const now = await newest();
    expect(now).toMatchObject({
      state: "starting",
      resumes: first,
      runner: "r1",
      startedBy: ACCOUNTS.person,
      wokenBy: ACCOUNTS.person,
    });
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "resume", resumes: first, native_id: "n-" + first },
    });
    const count = (await jobs()).length;
    expect(await asking()).toEqual(none);
    // Nor once that one is canceled, for something from before it.
    const second = text(now, "id");
    await move(moveOf(second, 1, "running"));
    const before = Date.now();
    await cancel();
    await move(moveOf(second, 2, "ended", { why: "stopped" }));
    expect(await asking(ACCOUNTS.person, before - 1)).toEqual(none);
    expect(
      (await jobs())
        .slice(count)
        .filter((j) => text(field(j, "spec"), "kind") === "resume"),
    ).toEqual([]);
  });

  it("goes on after a cancel though it had failed before it (#279)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "failed: stopped 5 times in a row while it worked, the last time because Claude Code crashed in the middle of its turn",
      }),
    );
    await move(moveOf(id, 3, "running"));
    await cancel();
    await move(moveOf(id, 4, "ended", { why: "stopped" }));
    // Failed before it was canceled: the cancel is what's gone on from, not the failure (#279).
    expect(await asking()).toEqual({ wake: false, why: "started" });
  });

  it("keeps the cause its runner named with a refused wake and with an end, and reads it over the words (#209)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "asleep", {
        why: "failed: its last turn failed: something nobody's words name",
        cause: "no-model",
      }),
    );
    expect(await newest()).toMatchObject({
      state: "asleep",
      stopCause: "no-model",
    });
    await move(moveOf(id, 3, "running"));
    await move(
      moveOf(id, 4, "ended", {
        why: "failed: the runner's own words",
        cause: "disk-full",
      }),
    );
    const ended = await newest();
    expect(ended).toMatchObject({ state: "ended", stopCause: "disk-full" });
    const view = ended as Session.View;
    expect(
      Ending.endedOf(view.endedWhy, null, null, null, view.stopCause),
    ).toMatchObject({ cause: "disk-full", detail: "the runner's own words" });
  });

  it("ends a session whose move names a cause its table doesn't have, going by its words (#209)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(
      moveOf(id, 2, "ended", {
        why: "failed: no space left on device",
        cause: "not-a-cause",
      }),
    );
    expect(await newest()).toMatchObject({
      state: "ended",
      stopCause: "disk-full",
    });
  });

  it("stays canceled for what came before, what nobody addressed to it, a stranger, and an agent beside it", async () => {
    await world();
    const before = Date.now() - 1000;
    await canceled();
    expect(await wakeCheck({})).toEqual(none);
    expect(await asking(ACCOUNTS.person, before)).toEqual(none);
    expect(await asking(AGENT + 7)).toEqual(none);
    expect(await asking(ACCOUNTS.stranger)).toEqual(none);
    expect(await newest()).toMatchObject({ state: "ended" });
  });

  it("reads no more rows however many sessions it has had, but for the start's own walk of those kept", async () => {
    /** The rows the agent's account reads to answer one wake check. */
    const rowsOf = async (
      body: Partial<Session.WakeCheckBody>,
    ): Promise<{ answer: unknown; read: number }> => {
      const bearer = await serviceSeal("auth", "inbox/wake", { for: AGENT });
      const caller = await callerOf(bearer);
      return inAccount(AGENT, async (context) => {
        // On the account's own `sql`: an earlier test may have left its own there, and what's put on the
        // prototype is never called past that.
        const { sql } = context;
        const before = Object.getOwnPropertyDescriptor(sql, "exec");
        const exec = sql.exec.bind(sql);
        const cursors: { readonly rowsRead: number }[] = [];
        Object.defineProperty(sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]) => {
            const cursor = exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          },
        });
        try {
          const answer = await SessionOps.wakeCheck(
            {
              context,
              caller,
              rid: "test",
              admitted: { onlyAsAdmin: false, reason: undefined },
            },
            { authors: [ACCOUNTS.person], at: Date.now(), ...body },
            Date.now(),
          );
          return {
            answer,
            read: cursors.reduce((n, c) => n + c.rowsRead, 0),
          };
        } finally {
          if (before === undefined) Reflect.deleteProperty(sql, "exec");
          else Object.defineProperty(sql, "exec", before);
        }
      });
    };
    const reads = async (had: number): Promise<readonly number[]> => {
      await world();
      const id = await started();
      // Those it had before, ended long since.
      await inAccount(AGENT, (c) => {
        const { columns } = c.sql
          .exec<{ columns: string }>(
            "SELECT group_concat(name) AS columns FROM pragma_table_info('Session') WHERE name NOT IN ('id', 'state', 'startedAt', 'endedAt')",
          )
          .one();
        for (let i = 0; i < had; i++)
          c.sql.exec(
            `INSERT INTO Session (id, state, startedAt, endedAt, ${columns}) SELECT ?, 'ended', ?, ?, ${columns} FROM Session WHERE id = ?`,
            "old-" + String(i),
            1000 + i,
            1001 + i,
            id,
          );
      });
      await move(moveOf(id, 1, "asleep"));
      const woken = await rowsOf({});
      expect(woken.answer).toMatchObject({ wake: true });
      await move(moveOf(id, 2, "running"));
      await cancel();
      await move(moveOf(id, 3, "ended", { why: "stopped" }));
      const idle = await rowsOf({});
      expect(idle.answer).toEqual(none);
      const on = await rowsOf({
        asked: { by: ACCOUNTS.person, at: Date.now() + 1000 },
      });
      expect(on.answer).toEqual({ wake: false, why: "started" });
      return [woken.read, idle.read, on.read];
    };
    const few = await reads(1);
    const many = await reads(150);
    // 18 R woken and 0 canceled, each a row found by an index; the first also makes the row of state the agent has
    // from then on. 3 of them ask whether somebody else took the agent over since the session began (githost#835).
    expect(Math.max(few[0] ?? 0, many[0] ?? 0)).toBeLessThanOrEqual(18);
    expect(Math.min(few[0] ?? 0, many[0] ?? 0)).toBeGreaterThan(0);
    expect([few[1], many[1]]).toEqual([0, 0]);
    console.log("ROWS wake check, idle, start: " + JSON.stringify([few, many]));
    // A start lets go of the sessions past those it keeps, which it finds by walking them, once.
    expect((many[2] ?? 0) - (few[2] ?? 0)).toBeLessThanOrEqual(150);
  });

  it("waits for its runner to finish, counting what came while it was stopping", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await cancel();
    const at = await inAccount(AGENT, (c) => {
      // Canceled a minute ago; its runner is slow to end it.
      c.sql.exec(
        "UPDATE Session SET stoppingAt = stoppingAt - 60000, startedAt = startedAt - 120000",
      );
      return Date.now() - 30_000;
    });
    expect(await asking(ACCOUNTS.person, at)).toEqual(none);
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await asking(ACCOUNTS.person, at)).toEqual({
      wake: false,
      why: "started",
    });
  });

  it("is started as whoever wrote to it when whoever started it no longer may, and for nobody else", async () => {
    await world();
    const id = await canceled();
    await startedBy(id, ACCOUNTS.stranger);
    expect(await asking(ACCOUNTS.stranger)).toEqual(none);
    expect(await newest()).toMatchObject({ id, state: "ended" });
    expect(await asking()).toEqual({ wake: false, why: "started" });
    expect(await newest()).toMatchObject({ startedBy: ACCOUNTS.person });
  });

  describe("of an organization, written to by somebody who isn't above it (#902)", () => {
    /** The person's account stands for the organization: `stranger` made the agent, and `admin` is an owner. */
    const inOrganization = async (
      onLaptop: readonly number[] = [ACCOUNTS.stranger, ACCOUNTS.admin],
    ): Promise<string> => {
      await world();
      expect((await construct("stranger")).status).toBe(201);
      const id = await canceled();
      await startedBy(id, ACCOUNTS.stranger);
      await setChain("agent", ["stranger"]);
      await setMembers("person", ["admin"], ["admin", "stranger"]);
      for (const who of onLaptop) await allowOnLaptop(who);
      return id;
    };
    /** Why it didn't start, as the owner's page of it says. */
    const said = async (): Promise<unknown> =>
      field(
        (await call(AGENT, await seal("admin"), "GET", "/session/list", null))
          .body,
        "unstarted",
        "said",
      );
    /** Somebody the organization doesn't know. */
    const OUTSIDER = 7;
    const message = (
      by: number,
      at = Date.now() + 1000,
    ): Inbound.WakeWrote => ({ by, at, on: null });
    const wrote = async (
      ...said: readonly Inbound.WakeWrote[]
    ): Promise<unknown> => {
      const answer = await wakeCheck({ wrote: said });
      await runDurableObjectAlarm(stubOf("agent"));
      return answer;
    };

    it("starts again for an owner's message, as the owner", async () => {
      const id = await inOrganization();
      expect(await wrote(message(ACCOUNTS.admin))).toEqual({
        wake: false,
        why: "started",
      });
      expect(await newest()).toMatchObject({
        state: "starting",
        resumes: id,
        startedBy: ACCOUNTS.admin,
        wokenBy: ACCOUNTS.admin,
      });
    });

    it("doesn't start on a computer that the owner may not use, though its starter may, and tells the owner", async () => {
      await inOrganization([ACCOUNTS.stranger]);
      expect(await wrote(message(ACCOUNTS.admin))).toEqual(none);
      expect(await newest()).toMatchObject({ state: "ended" });
      expect(await said()).toMatch(/^mona\/scout didn't start again: /);
    });

    it("starts for an owner among others who wrote", async () => {
      await inOrganization();
      const at = Date.now() + 1000;
      expect(
        await wrote(
          message(AGENT + 7, at + 2),
          message(ACCOUNTS.stranger, at + 1),
          message(ACCOUNTS.admin, at),
        ),
      ).toEqual({ wake: false, why: "started" });
      expect(await newest()).toMatchObject({
        startedBy: ACCOUNTS.admin,
        wokenBy: ACCOUNTS.admin,
      });
    });

    it("tells the owner who wrote why it couldn't start", async () => {
      await inOrganization();
      await inAccount(AGENT, (c) => {
        Money.given(c, 1_000_000);
        Money.spent(c, 1_000_000);
      });
      expect(await wrote(message(ACCOUNTS.admin))).toEqual({
        wake: false,
        why: "budget",
      });
      expect(await said()).toMatch(/^mona\/scout didn't start again: /);
    });

    it("stays ended for an agent, a member, an owner's comment, and an owner's message from before it was ended", async () => {
      await inOrganization();
      const at = Date.now() + 1000;
      expect(await wrote(message(AGENT + 7))).toEqual(none);
      expect(
        await wrote({
          by: ACCOUNTS.admin,
          at,
          on: { repoId: PROGRAM, number: 1 },
        }),
      ).toEqual(none);
      expect(await wrote(message(ACCOUNTS.admin, Date.now() - 60_000))).toEqual(
        none,
      );
      // A member, and somebody who was an owner as they wrote and isn't now.
      await setMembers("person", [], ["admin", "stranger"]);
      expect(await wrote(message(ACCOUNTS.admin))).toEqual(none);
      expect(await newest()).toMatchObject({ state: "ended" });
    });

    it("stays ended where the agent is a person's own, whoever owns an organization with it", async () => {
      await inOrganization();
      await setChain("agent", ["person"]);
      expect(await wrote(message(ACCOUNTS.admin))).toEqual(none);
      expect(await newest()).toMatchObject({ state: "ended" });
    });

    /** The lines held for want of a budget, as the wake consumer asks about them; what the Inbox is told to let in. */
    const held = async (
      ...said: readonly Inbound.WakeWrote[]
    ): Promise<unknown> => {
      const before = (await sentTo(env.InboxDomain, "i" + String(AGENT)))
        .length;
      const { batch, outcomes } = batchOf("githost-wake", [
        {
          body: { kind: "cover", agentId: AGENT, wrote: said, at: Date.now() },
          attempts: 1,
        },
      ]);
      await SessionQueue.consumeWakes(workerEnv(), batch);
      expect(outcomes).toEqual([{ acked: true, retried: null }]);
      return (await sentTo(env.InboxDomain, "i" + String(AGENT)))
        .slice(before)
        .filter((s) => s.path.startsWith("/let-in"))
        .map((s) => [s.path, s.body]);
    };

    it("with no budget, has an owner's message let in and nobody else's, which then starts it", async () => {
      await inOrganization();
      const at = Date.now() + 1000;
      const owners = message(ACCOUNTS.admin, at);
      expect(
        await held(
          message(AGENT + 7, at + 2),
          message(OUTSIDER, at + 1),
          owners,
          message(ACCOUNTS.admin, Date.now() - 60_000),
        ),
      ).toEqual([
        ["/let-in/messages", { messages: [{ by: ACCOUNTS.admin, at }] }],
      ]);
      expect(await held(message(OUTSIDER))).toEqual([]);
      expect(await held()).toEqual([]);
      expect(await wrote(owners)).toEqual({ wake: false, why: "started" });
      // With a budget, all of it is.
      await inAccount(AGENT, (c) => {
        Money.given(c, 1_000_000);
      });
      expect(await held(message(OUTSIDER))).toEqual([["/let-in", null]]);
    });

    it("with no budget, lets in what an owner writes while its session is stopping, and nothing while it only sleeps", async () => {
      await world();
      const id = await started();
      await setChain("agent", ["stranger"]);
      await setMembers("person", ["admin"], ["admin", "stranger"]);
      await move(moveOf(id, 1, "running"));
      expect(await held(message(ACCOUNTS.admin))).toEqual([]);
      await move(moveOf(id, 2, "asleep"));
      expect(await held(message(ACCOUNTS.admin))).toEqual([]);
      await move(moveOf(id, 3, "running"));
      const before = message(ACCOUNTS.admin, Date.now() - 60_000);
      await cancel();
      expect(await newest()).toMatchObject({ state: "stopping" });
      const after = message(ACCOUNTS.admin);
      expect(await held(after, before)).toEqual([
        ["/let-in/messages", { messages: [{ by: after.by, at: after.at }] }],
      ]);
    });

    it("stays suspended for an owner's message", async () => {
      await inOrganization();
      expect(
        (await call(AGENT, await seal("admin"), "PUT", "/stop", null)).status,
      ).toBe(200);
      expect(await wrote(message(ACCOUNTS.admin))).toEqual(none);
      expect(await newest()).toMatchObject({ state: "ended" });
    });
  });

  it("is held back by a suspension and a spent budget, and started once they're gone", async () => {
    await world();
    await canceled();
    const stop = async (method: "PUT" | "DELETE"): Promise<void> => {
      const answer = await call(
        AGENT,
        await seal("person"),
        method,
        "/stop",
        null,
      );
      expect(answer.status).toBeLessThan(300);
    };
    await stop("PUT");
    expect(await asking()).toEqual(none);
    await stop("DELETE");
    await inAccount(AGENT, (c) => {
      Money.given(c, 1);
      Money.spent(c, 1);
    });
    expect(await asking()).toEqual({ wake: false, why: "budget" });
    await inAccount(AGENT, (c) => {
      Money.given(c, 5);
    });
    expect(await asking()).toEqual({ wake: false, why: "started" });
  });

  it("tells whoever wrote why it didn't start again, once for what they wrote, until it starts (#902)", async () => {
    await world();
    await canceled();
    const lines = async (): Promise<readonly unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
        .filter((s) => s.path === "/deliver")
        .map((s) => s.body)
        .filter((b) => String(field(b, "event")).startsWith("not-started:"));
    const over = async (): Promise<number> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (s) => s.path === "/deliver" && field(s.body, "settled") === true,
      ).length;
    const page = async (who: "person" | "admin"): Promise<unknown> =>
      field(
        (await call(AGENT, await seal(who), "GET", "/session/list", null)).body,
        "unstarted",
      );
    const wrote = async (at: number): Promise<unknown> => {
      const answer = await asking(ACCOUNTS.person, at);
      await runDurableObjectAlarm(stubOf("agent"));
      return answer;
    };
    // Since the cancel, by a clock that has moved on.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const first = Date.now();
    await inAccount(AGENT, (c) => {
      Money.given(c, 1_000_000);
      Money.spent(c, 1_000_000);
    });
    expect(await page("person")).toBeUndefined();
    const spent = { wake: false, why: "budget" };
    expect(await wrote(first)).toEqual(spent);
    const said =
      "mona/scout didn't start again: mona/scout has nothing left of its $1.00 budget: fund it first";
    expect(await lines()).toMatchObject([{ subject: { title: said } }]);
    expect(await page("person")).toMatchObject({ said, waits: "budget" });
    // Only whoever wrote reads it.
    expect(await page("admin")).toBeUndefined();

    // The same words judged again say nothing new; what they write after that is answered.
    expect(await wrote(first)).toEqual(spent);
    expect(await lines()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await wrote(Date.now())).toEqual(spent);
    expect(await lines()).toHaveLength(2);

    // Refused by where it would run, too: nobody's computer is left for it.
    await inAccount(AGENT, (c) => {
      Money.given(c, 5_000_000);
    });
    await inAccount(ACCOUNTS.person, (c) =>
      c.sql.exec("DELETE FROM Runner").toArray(),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await wrote(Date.now())).toEqual(none);
    expect(await lines()).toHaveLength(3);
    expect(field(await page("person"), "said")).toMatch(
      /^mona\/scout didn't start again: mona\/scout needs an Anthropic API key /,
    );

    expect(await page("person")).not.toHaveProperty("waits");

    // Started, there's nothing left to put right.
    await storeRunner("person", false);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const before = await over();
    expect(await wrote(Date.now())).toEqual({ wake: false, why: "started" });
    expect(await page("person")).toBeUndefined();
    expect(await over()).toBe(before + 1);
  });

  it("wakes the agent above it that wrote, when what it wrote couldn't start it (githost#1117)", async () => {
    await world();
    await canceled();
    const lead = 1_073_745_066;
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "UPDATE AgentTree SET chain = ?",
        JSON.stringify([lead, ACCOUNTS.person]),
      );
      Money.given(c, 1_000_000);
      Money.spent(c, 1_000_000);
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const at = Date.now();
    const lines = async (): Promise<readonly unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(lead)))
        .filter((s) => s.path === "/deliver")
        .map((s) => s.body);
    // Judged twice for the same words, it's told once.
    for (let judged = 0; judged < 2; judged++)
      expect(await asking(lead, at)).toEqual({ wake: false, why: "budget" });
    expect(await lines()).toMatchObject([
      {
        reason: "delegated",
        subject: {
          type: "Session",
          title:
            "mona/scout didn't start again: mona/scout has nothing left of its $1.00 budget: fund it first",
        },
      },
    ]);
    // What's put right wakes nobody again: it's taken back, as no news (githost#1173).
    await inAccount(AGENT, (c) => {
      Money.given(c, 5_000_000);
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await asking(ACCOUNTS.person, Date.now())).toEqual({
      wake: false,
      why: "started",
    });
    expect((await lines()).slice(1)).toMatchObject([
      { quiet: true, reason: "state_change", state: { now: { wake: "" } } },
    ]);
  });

  it("tells whoever wrote what else is in the way once it's funded, for the same words (#902)", async () => {
    await world();
    await canceled();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const at = Date.now();
    const said = async (): Promise<unknown> => {
      await asking(ACCOUNTS.person, at);
      await runDurableObjectAlarm(stubOf("agent"));
      const answer = await call(
        AGENT,
        await seal("person"),
        "GET",
        "/session/list",
        null,
      );
      return field(field(answer.body, "unstarted"), "said");
    };
    await inAccount(AGENT, (c) => {
      Money.given(c, 1_000_000);
      Money.spent(c, 1_000_000);
    });
    expect(await said()).toMatch(/fund it first$/);
    // Their token that doesn't read what an agent is told still says it wasn't started.
    const narrow = await call(
      AGENT,
      await principalSeal("person", "fine-grained"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(narrow.body, "unstarted")).toEqual({
      at: expect.any(Number) as number,
      said: null,
      waits: "budget",
    });
    await inAccount(AGENT, (c) => {
      Money.given(c, 5_000_000);
    });
    await inAccount(ACCOUNTS.person, (c) =>
      c.sql.exec("DELETE FROM Runner").toArray(),
    );
    expect(await said()).toMatch(/needs an Anthropic API key /);
    const lines = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    ).filter(
      (s) =>
        s.path === "/deliver" &&
        String(field(s.body, "event")).startsWith("not-started:"),
    );
    expect(lines).toHaveLength(2);
  });

  it("is one event to whoever wrote, however often it's judged, where their line says its stop wasn't confirmed (#902)", async () => {
    await world();
    const session = await canceled();
    await inAccount(AGENT, (c) => {
      OwedOps.owe(
        c,
        {
          to: ACCOUNTS.person,
          as: "above",
          kind: "unconfirmed",
          session,
          title: "may still be running",
          url: "/agents/mona/scout",
        },
        Date.now(),
      );
      Money.given(c, 1_000_000);
      Money.spent(c, 1_000_000);
    });
    const events = async (): Promise<ReadonlySet<unknown>> =>
      new Set(
        (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
          .map((s) => field(s.body, "event"))
          .filter((e) => String(e).startsWith("not-started:")),
      );
    const wrote = Date.now() + 1000;
    const event = (at: number): string =>
      ["not-started", String(AGENT), String(at)].join(":");
    for (let judged = 0; judged < 2; judged++) {
      expect(await asking(ACCOUNTS.person, wrote)).toEqual({
        wake: false,
        why: "budget",
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // An Inbox takes each event once.
    expect(await events()).toEqual(new Set([event(wrote)]));
    await asking(ACCOUNTS.person, wrote + 1);
    expect(await events()).toEqual(new Set([event(wrote), event(wrote + 1)]));
  });

  it("stays ended when its session ended by itself", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "ended", { why: "failed: it crashed" }));
    expect(await asking()).toEqual(none);
  });

  it("goes on with the role it had, its guide as it is now, read as whoever started it", async () => {
    await world();
    await canceled({ role: { program: "mona/program", role: "scout" } });
    await program({ lead: "Lead it.", scout: "Scout further." });
    expect(await asking()).toEqual({ wake: false, why: "started" });
    expect((await jobs()).at(-1)).toMatchObject({ spec: { kind: "resume" } });
    expect(await newest()).toMatchObject({
      guide: { role: "scout", text: "Scout further." },
    });
  });
});

describe("a person's web sign-in link, made with their full personal token", () => {
  const PERSON = ACCOUNTS.person;
  /** `as`'s raw token of this kind, verified: auth's own seal for it. */
  async function sealOf(
    kind: "personal" | "fine-grained" | "session",
  ): Promise<string> {
    const raw = await rawToken("person", kind, "person");
    const verified = await call(PERSON, raw, "POST", "/verify", {
      aud: ["auth"],
      rid: "t",
      meter: null,
    });
    expect(verified.status).toBe(200);
    return text(verified.body, "seal");
  }
  const codeFor = (bearer: string, body: unknown = {}) =>
    call(PERSON, bearer, "POST", "/browser/code", body);
  const signIn = async (code: string) =>
    call(
      PERSON,
      await serviceSeal("auth", "sign-in", { for: PERSON }),
      "POST",
      "/browser/sessions",
      { code },
    );
  const linkRows = () =>
    inAccount(PERSON, (c) =>
      c.sql
        .exec<{ after: string }>(
          "SELECT json_extract(entry, '$.after') AS after FROM audit_log " +
            "WHERE json_extract(entry, '$.what') = 'sign-in' ORDER BY seq",
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.after)),
    );

  it("signs a browser in once as the person, ending with the token, audited without its code", async () => {
    await world();
    const seal = await sealOf("personal");
    let counted = await countRowsAt("person");
    const asked = await codeFor(seal, { next: "/mona" });
    expectWithinRoute("POST /browser/code", counted());
    expect(asked.status).toBe(201);
    const code = text(asked.body, "code");
    expect(code).toMatch(/^ghb_/);
    expect(num(asked.body, "expiresAt")).toBeLessThanOrEqual(
      Date.now() + 60_000,
    );
    counted = await countRowsAt("person");
    const opened = await signIn(code);
    expectWithinRoute("POST /browser/sessions", counted());
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({ next: "/mona" });
    const session = text(opened.body, "token");
    expect(session).not.toMatch(/^ghw_/);
    // Within 12 hours: a script opened it, and may never sign it out.
    const left = num(opened.body, "expiresAt") - Date.now();
    expect(left).toBeLessThanOrEqual(12 * 3_600_000);
    expect(left).toBeGreaterThan(11 * 3_600_000);
    // Used once, even when asked again at once.
    expect((await signIn(code)).status).toBe(401);
    // A web session the token opened: a person's page, ending no later than the token.
    const verified = await call(PERSON, session, "POST", "/verify", {
      aud: ["auth"],
      rid: "t",
      meter: null,
      page: true,
    });
    expect(verified.status).toBe(200);
    // Opened by the token, whoever follows the link: where that browser is says nothing of where the person is.
    expect(verified.body).toMatchObject({
      kind: "s",
      viewer: { openedBy: "t-personal", zone: null },
    });
    // The link's making and its use, by the token's id; never the code.
    const rows = await linkRows();
    expect(rows).toMatchObject([
      { token: "t-personal", link: "made" },
      { token: "t-personal", link: "used", session: anyString },
    ]);
    const all = await inAccount(PERSON, (c) =>
      JSON.stringify(c.sql.exec("SELECT entry FROM audit_log").toArray()),
    );
    expect(all).not.toContain(code);
    expect(all).not.toContain(session);
    // No full token comes from its seal: one is made only on a session's or a token's own text.
    const made = await call(
      PERSON,
      text(verified.body, "seal"),
      "POST",
      "/tokens",
      {
        name: "from a link",
        full: true,
        permissions: {},
        repositories: "all",
        refs: null,
        paths: null,
        agentsOrg: null,
        expires: { kind: "default" },
      },
    );
    expect(made.status).not.toBe(201);
    // Nor another link: a link's session can't chain into the next.
    const chained = await codeFor(text(verified.body, "seal"));
    expect([401, 403]).toContain(chained.status);
    expect(await linkRows()).toHaveLength(2);
  });

  it("is made with the person's own full token alone", async () => {
    await world();
    const refused: readonly [string, string][] = [
      ["fine-grained", await sealOf("fine-grained")],
      ["signed-in session", await principalSeal("person", "session")],
      ["connector", await principalSeal("person", "full", true)],
      ["agent", await principalSeal("agent", "full")],
      [
        "a service acting for them",
        await serviceSeal("api", "session", { for: PERSON }),
      ],
    ];
    for (const [what, bearer] of refused) {
      const r = await codeFor(bearer);
      expect([401, 403], what).toContain(r.status);
    }
    expect(await linkRows()).toEqual([]);
  });

  it("refuses a code whose token ended, or that expired; next stays on this site", async () => {
    await world();
    const bearer = await sealOf("personal");
    const late = text((await codeFor(bearer)).body, "code");
    await inAccount(PERSON, (c) => {
      c.sql.exec("UPDATE BrowserCode SET expiresAt = ?", Date.now() - 1);
    });
    expect((await signIn(late)).status).toBe(401);
    for (const next of [
      "//evil.example/",
      "/\\evil",
      "https://evil.example/",
      "javascript:alert(1)",
      "%2F%2Fevil",
      "/ok\n",
      "x",
    ]) {
      const r = await codeFor(bearer, { next });
      expect(r.status, next).toBe(422);
    }
    // Absent, it's the home page.
    const home = await signIn(text((await codeFor(bearer)).body, "code"));
    expect(home.body).toMatchObject({ next: "/" });
    // An encoded slash is a path on this site, as a browser reads it.
    const encoded = await signIn(
      text((await codeFor(bearer, { next: "/%2F%2Fevil" })).body, "code"),
    );
    expect(encoded.body).toMatchObject({ next: "/%2F%2Fevil" });
    // The token revoked between the link and its use (revoking keeps its row): refused.
    const revoked = text((await codeFor(bearer)).body, "code");
    const signedIn = await principalSeal("person", "session");
    expect(
      (await call(PERSON, signedIn, "DELETE", "/tokens/t-personal", null))
        .status,
    ).toBe(204);
    expect(
      await inAccount(PERSON, (c) =>
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM Token WHERE tokenId = 't-personal' AND revokedAt IS NOT NULL",
          )
          .one(),
      ),
    ).toEqual({ n: 1 });
    expect((await signIn(revoked)).status).toBe(401);
  });

  it("refuses a code whose token is gone", async () => {
    await world();
    const bearer = await sealOf("personal");
    // The token gone between the link and its use: refused.
    const code = text((await codeFor(bearer)).body, "code");
    await inAccount(PERSON, (c) => {
      c.sql.exec("DELETE FROM Token WHERE tokenId = 't-personal'");
    });
    expect((await signIn(code)).status).toBe(401);
  });
});

describe("an agent's own web sign-in link, made with its own token (docs/api/runners.md)", () => {
  /** The agent's own raw token of this kind, verified: auth's own seal for it. */
  async function ownSeal(kind: "personal" | "fine-grained"): Promise<string> {
    const raw = await rawToken("agent", kind, "agent");
    const verified = await call(AGENT, raw, "POST", "/verify", {
      aud: ["auth"],
      rid: "t",
      meter: null,
    });
    expect(verified.status).toBe(200);
    return text(verified.body, "seal");
  }
  const codeFor = (bearer: string, body: unknown = {}) =>
    call(AGENT, bearer, "POST", "/browser/code", body);
  const signIn = async (code: string) =>
    call(
      AGENT,
      await serviceSeal("auth", "sign-in", { for: AGENT }),
      "POST",
      "/browser/sessions",
      { code },
    );
  const pageVerify = (token: string, page = true) =>
    call(AGENT, token, "POST", "/verify", {
      aud: ["auth", "repo"],
      rid: "t",
      meter: null,
      ...(page ? { page: true } : {}),
    });
  /** A browser the agent's own token signed in: its `ghw_` cookie. */
  async function browser(
    kind: "personal" | "fine-grained" = "personal",
  ): Promise<string> {
    const asked = await codeFor(await ownSeal(kind));
    expect(asked.status).toBe(201);
    const opened = await signIn(text(asked.body, "code"));
    expect(opened.status).toBe(201);
    return text(opened.body, "token");
  }
  const linkRows = () =>
    inAccount(AGENT, (c) =>
      c.sql
        .exec<{ after: string }>(
          "SELECT json_extract(entry, '$.after') AS after FROM audit_log " +
            "WHERE json_extract(entry, '$.what') = 'sign-in' ORDER BY seq",
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.after)),
    );

  it("signs a browser in once as the agent, for pages only, a token-opened browser, audited without its code", async () => {
    await world();
    const own = await ownSeal("personal");
    let rows = await countRowsAt("agent");
    const asked = await codeFor(own, { next: "/mona" });
    expectWithinRoute("POST /browser/code", rows());
    expect(asked.status).toBe(201);
    const code = text(asked.body, "code");
    expect(code).toMatch(/^ghb_/);
    expect(num(asked.body, "expiresAt")).toBeLessThanOrEqual(
      Date.now() + 60_000,
    );
    rows = await countRowsAt("agent");
    const opened = await signIn(code);
    expectWithinRoute("POST /browser/sessions", rows());
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({ next: "/mona" });
    const token = text(opened.body, "token");
    expect(token).toMatch(/^ghw_/);
    // Used once.
    expect((await signIn(code)).status).toBe(401);
    // A page's verify: the agent, never a person, its credential the token that opened it, no session.
    const verified = await pageVerify(token);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({ kind: "w", viewer: null });
    const principal = await principalIn(text(verified.body, "seal"));
    expect(principal).toMatchObject({
      kind: "agent",
      id: AGENT,
      credential: { kind: "token", id: "t-personal", opened: true },
      session: null,
      token: null,
    });
    // Pages only.
    expect((await pageVerify(token, false)).status).toBe(401);
    // No link from the browser: one a token opened opens no other.
    const browserSeal = text(verified.body, "seal");
    expect((await codeFor(browserSeal)).status).toBe(403);
    // It's as strong as the token that opened it, which is the agent's: it makes the agent a token, as
    // the token itself does, ending no later.
    const tokenBody = {
      full: false,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    };
    const fromPage = await call(AGENT, browserSeal, "POST", "/tokens", {
      ...tokenBody,
      name: "from a page",
    });
    expect(fromPage.status).toBe(201);
    // Its end is the opening token's: what the browser makes outlasts nothing that opened it.
    expect(field(fromPage.body, "view", "expiresAt")).toBe(
      principal.credential.kind === "token"
        ? principal.credential.expiresAt
        : "not a token's browser",
    );
    expect(
      (
        await call(AGENT, own, "POST", "/tokens", {
          ...tokenBody,
          name: "by the token",
        })
      ).status,
    ).toBe(201);
    // Its making and its use, by the token's id; never the code or the cookie.
    expect(await linkRows()).toMatchObject([
      { token: "t-personal", link: "made" },
      { token: "t-personal", link: "used" },
    ]);
    const all = await inAccount(AGENT, (c) =>
      JSON.stringify(c.sql.exec("SELECT entry FROM audit_log").toArray()),
    );
    expect(all).not.toContain(code);
    expect(all).not.toContain(token);
  });

  it("keeps a fine-grained token's limits", async () => {
    await world();
    const verified = await pageVerify(await browser("fine-grained"));
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      limits: expect.any(Object) as unknown,
    });
    const principal = await principalIn(text(verified.body, "seal"));
    expect(principal.token).not.toBeNull();
    expect(principal.token?.id).toBe("t-fine-grained");
    expect(principal.credential).toMatchObject({
      kind: "token",
      id: "t-fine-grained",
      opened: true,
    });
  });

  it("is made with the agent's own token alone", async () => {
    await world();
    const refused: readonly [string, string][] = [
      ["its person", await seal("person")],
      [
        "its session's token",
        await principalSeal("agent", "full", false, "s-1"),
      ],
      [
        "a service acting for it",
        await serviceSeal("api", "session", { for: AGENT }),
      ],
    ];
    for (const [what, bearer] of refused) {
      const r = await codeFor(bearer);
      expect([401, 403], what).toContain(r.status);
    }
    expect(await linkRows()).toEqual([]);
  });

  const changes: readonly [string, () => Promise<unknown>][] = [
    [
      "token revoked",
      async () =>
        expect(
          (
            await call(
              AGENT,
              await seal("person"),
              "DELETE",
              "/tokens/t-personal",
              null,
            )
          ).status,
        ).toBe(204),
    ],
    [
      "its version moved on",
      () => inAccount(AGENT, (c) => AgentsOps.bumpVersion(c, Date.now())),
    ],
    [
      "agent stopped",
      async () =>
        expect(
          (await call(AGENT, await seal("person"), "PUT", "/stop", null))
            .status,
        ).toBeLessThan(300),
    ],
  ];
  it.each(changes)("ends at its next page: %s", async (_what, change) => {
    await world();
    const own = await ownSeal("personal");
    const opened = await signIn(text((await codeFor(own)).body, "code"));
    const token = text(opened.body, "token");
    const later = text((await codeFor(own)).body, "code");
    expect((await pageVerify(token)).status).toBe(200);
    await change();
    expect((await pageVerify(token)).status).toBe(401);
    // A code made before is refused at its use.
    expect((await signIn(later)).status).toBe(401);
  });
});

describe("an agent's browser session (docs/api/runners.md)", () => {
  /** A running session, its token's seal (credential `session`) and the session's id. */
  async function running(): Promise<{ id: string; sessionSeal: string }> {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const minted = await call(
      AGENT,
      await runnerSeal("r1", "person"),
      "GET",
      "/session/token?session=" + id,
      null,
    );
    const verified = await call(
      AGENT,
      text(minted.body, "token"),
      "POST",
      "/verify",
      { aud: ["auth"], rid: "t", meter: null },
    );
    return { id, sessionSeal: text(verified.body, "seal") };
  }
  const codeFor = (bearer: string, body: unknown) =>
    call(AGENT, bearer, "POST", "/browser/code", body);
  const signIn = async (code: string) =>
    call(
      AGENT,
      await serviceSeal("auth", "sign-in", { for: AGENT }),
      "POST",
      "/browser/sessions",
      { code },
    );
  const pageVerify = (token: string, page = true) =>
    call(AGENT, token, "POST", "/verify", {
      aud: ["auth", "repo"],
      rid: "t",
      meter: null,
      ...(page ? { page: true } : {}),
    });

  it("signs a browser in once from its session's token, for pages only, as the agent with the session's limits", async () => {
    const { id, sessionSeal } = await running();
    const asked = await codeFor(sessionSeal, { session: id, next: "/mona" });
    expect(asked.status).toBe(201);
    const code = text(asked.body, "code");
    expect(code).toMatch(/^ghb_/);
    expect(num(asked.body, "expiresAt")).toBeLessThanOrEqual(
      Date.now() + 60_000,
    );
    // Only its hash is kept.
    await inAccount(AGENT, (c) => {
      expect(
        JSON.stringify(c.sql.exec("SELECT * FROM BrowserCode").toArray()),
      ).not.toContain(code);
    });

    const opened = await signIn(code);
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({ next: "/mona" });
    const token = text(opened.body, "token");
    expect(token).toMatch(/^ghw_/);
    // Used once.
    expect((await signIn(code)).status).toBe(401);

    // A page's verify: the agent, credential `browser`, the session named.
    const verified = await pageVerify(token);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({ kind: "w", viewer: null });
    const principal = await principalIn(text(verified.body, "seal"));
    expect(principal).toMatchObject({
      kind: "agent",
      id: AGENT,
      credential: { kind: "browser" },
      session: id,
      token: null,
    });
    // Pages only: a verify that isn't a page's (git, the API, MCP, a download) refuses it.
    expect((await pageVerify(token, false)).status).toBe(401);
    expect(
      (
        await call(
          AGENT,
          await serviceSeal("auth", "verify", { anonymous: true }),
          "POST",
          "/verify/front",
          {
            aud: ["auth"],
            rid: "t",
            meter: null,
            page: true,
            credential: token,
            via: "api",
          },
        )
      ).status,
    ).toBe(401);

    // The session's limits: nothing that outlasts the session, so no token made through it.
    const made = await call(
      AGENT,
      text(verified.body, "seal"),
      "POST",
      "/tokens",
      {
        name: "from a page",
        full: false,
        permissions: {},
        repositories: "all",
        refs: null,
        paths: null,
        agentsOrg: null,
        expires: { kind: "default" },
      },
    );
    expect(made.status).toBe(403);
    // Nor another code: only the session's own token asks for one.
    expect(
      (await codeFor(text(verified.body, "seal"), { session: id })).status,
    ).toBe(403);
  });

  it("is refused once its session stops, and a code made before is refused too", async () => {
    const { id, sessionSeal } = await running();
    const first = text(
      (await codeFor(sessionSeal, { session: id })).body,
      "code",
    );
    const second = text(
      (await codeFor(sessionSeal, { session: id })).body,
      "code",
    );
    const token = text((await signIn(first)).body, "token");
    expect((await pageVerify(token)).status).toBe(200);
    await move(moveOf(id, 2, "stopping"));
    // Stopping: a session token still pushes the work home, a browser sees no more pages.
    expect((await pageVerify(token)).status).toBe(401);
    expect((await signIn(second)).status).toBe(401);
    expect((await codeFor(sessionSeal, { session: id })).status).toBe(409);
  });

  it("refuses a code that's expired, another session's, or for anyone but the agent on that session's token", async () => {
    const { id, sessionSeal } = await running();
    // Another session's id, or a person's seal.
    expect((await codeFor(sessionSeal, { session: "s-other" })).status).toBe(
      403,
    );
    expect((await codeFor(await seal("person"), { session: id })).status).toBe(
      403,
    );
    // `next` stays on this site.
    for (const next of [
      "//evil.example/",
      "https://evil.example/",
      "/\\evil",
      "x",
    ])
      expect(
        (await codeFor(sessionSeal, { session: id, next })).status,
        next,
      ).toBe(422);
    const code = text(
      (await codeFor(sessionSeal, { session: id })).body,
      "code",
    );
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE BrowserCode SET expiresAt = ?", Date.now() - 1);
    });
    expect((await signIn(code)).status).toBe(401);
    // Not a code at all, or a browser session presented as one.
    expect((await signIn("ghb_nope")).status).toBe(401);
  });

  it("signs in through the public page: a form that posts itself, the cookie set, on to next", async () => {
    const { id, sessionSeal } = await running();
    const code = text(
      (await codeFor(sessionSeal, { session: id, next: "/mona/kiosk" })).body,
      "code",
    );
    const origin = "http://127.0.0.1:8787";
    const page = await SELF.fetch(
      origin + "/signin/session?code=" + encodeURIComponent(code),
      { redirect: "manual" },
    );
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    // same-origin, not no-referrer: under no-referrer browsers post the form with `Origin: null`,
    // which the Origin check refuses (browser-signin.ts `guarded`).
    expect(page.headers.get("Referrer-Policy")).toBe("same-origin");
    const csp = page.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toMatch(
      /default-src 'none'; script-src 'nonce-[^']+'; form-action 'self'/,
    );
    const html = await page.text();
    expect(html).toContain('action="/signin/session"');
    expect(html).toContain('value="' + code + '"');
    expect(html).toContain("<button");
    // The page changed nothing: the code is still there to use.
    const post = (from: string) =>
      SELF.fetch(origin + "/signin/session", {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: from,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ code }).toString(),
      });
    const elsewhere = await post("https://evil.example");
    expect(elsewhere.status).toBe(303);
    expect(elsewhere.headers.get("Location")).toBe("/signin?error=cross_site");
    expect(elsewhere.headers.getSetCookie()).toEqual([]);
    // What a no-referrer page's own post carries: refused, which is why the page isn't no-referrer.
    const opaque = await post("null");
    expect(opaque.headers.get("Location")).toBe("/signin?error=cross_site");
    expect(opaque.headers.getSetCookie()).toEqual([]);
    const done = await post(origin);
    expect(done.status).toBe(303);
    expect(done.headers.get("Location")).toBe("/mona/kiosk");
    expect(done.headers.get("Referrer-Policy")).toBe("no-referrer");
    const [cookie = ""] = done.headers.getSetCookie();
    expect(cookie).toMatch(
      /^githost_session=ghw_[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+/,
    );
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1] ?? "0");
    expect(maxAge).toBeGreaterThan(11 * 3600);
    expect(maxAge).toBeLessThanOrEqual(12 * 3600);
    const token = /^githost_session=([^;]+)/.exec(cookie)?.[1] ?? "";
    expect((await pageVerify(token)).status).toBe(200);
    // Used: again, it says so and sets nothing.
    const again = await post(origin);
    expect(again.headers.get("Location")).toBe("/signin?error=agent_code");
    expect(again.headers.getSetCookie()).toEqual([]);
  });

  it("ends with a sign-out, and after 12 hours", async () => {
    const { id, sessionSeal } = await running();
    const sign = async (): Promise<string> =>
      text(
        (
          await signIn(
            text((await codeFor(sessionSeal, { session: id })).body, "code"),
          )
        ).body,
        "token",
      );
    const out = await sign();
    expect(
      (await call(AGENT, out, "DELETE", "/sessions/current", null)).status,
    ).toBe(204);
    expect((await pageVerify(out)).status).toBe(401);
    const old = await sign();
    await inAccount(AGENT, (c) => {
      c.sql.exec("UPDATE BrowserSession SET expiresAt = ?", Date.now() - 1);
    });
    expect((await pageVerify(old)).status).toBe(401);
  });
});

describe("a session's token", () => {
  it("is minted for the runner that holds it, verifies as the agent, and not once it's ended", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const ask = async (runner: string): Promise<unknown> => {
      const answer = await call(
        AGENT,
        await runnerSeal(runner, "person"),
        "GET",
        "/session/token?session=" + id,
        null,
      );
      expect(answer.status).toBe(200);
      return answer.body;
    };
    expect(await ask("r2")).toEqual({ refused: "no-session" });
    const minted = await ask("r1");
    const token = text(minted, "token");
    expect(num(minted, "expiresAt")).toBeGreaterThan(Date.now());
    const verify = (): Promise<{ status: number; body: unknown }> =>
      call(AGENT, token, "POST", "/verify", {
        aud: ["auth"],
        rid: "t",
        meter: null,
      });
    const verified = await verify();
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      kind: "a",
      principal: { accountId: AGENT },
    });
    // A person's seal never gets one.
    expect(
      (
        await call(
          AGENT,
          await seal("person"),
          "GET",
          "/session/token?session=" + id,
          null,
        )
      ).status,
    ).toBe(403);
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await ask("r1")).toEqual({ refused: "ended" });
    expect((await verify()).status).toBe(401);
  });

  it("from the suspension, only reports its usage and saves its work; one verified just before is stale", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const minted = await call(
      AGENT,
      await runnerSeal("r1", "person"),
      "GET",
      "/session/token?session=" + id,
      null,
    );
    const token = text(minted.body, "token");
    const verified = async (): Promise<string> =>
      text(
        (
          await call(AGENT, token, "POST", "/verify", {
            aud: ["auth", "repo"],
            rid: "t",
            meter: null,
          })
        ).body,
        "seal",
      );
    const before = await verified();
    expect((await principalIn(before)).stopped).toBeUndefined();
    expect(
      (await call(AGENT, await seal("person"), "PUT", "/stop", null)).status,
    ).toBe(200);

    const after = await verified();
    expect((await principalIn(after)).stopped).toEqual({
      at: anyNumber,
      by: "mona",
    });
    // Reading, making, starting and retiring agents, and its own tokens, aren't.
    for (const [method, path] of [
      ["GET", "/session"],
      ["POST", "/agents"],
      ["POST", "/session"],
      ["POST", "/session/wake"],
      ["PUT", "/session/goal"],
      ["POST", "/retire"],
      ["POST", "/tokens/replace"],
      ["POST", "/budget/fund"],
      ["PATCH", "/"],
    ] as const)
      expect(
        await call(AGENT, after, method, path, method === "GET" ? null : {}),
        method + " " + path,
      ).toMatchObject({ status: 403, body: { type: "agent-stopped" } });
    // It may still say who stopped it.
    const tree = await call(AGENT, after, "GET", "/tree", null);
    expect(tree).toMatchObject({
      status: 200,
      body: { stopped: { by: "mona" } },
    });
    // What it spent before it heard the stop still counts.
    expect(
      (await call(AGENT, after, "POST", "/session/usage", {})).status,
    ).not.toBe(403);
    // The statement it held from before the stop names an older version.
    expect((await principalIn(after)).grantVersion).toBe(
      ((await principalIn(before)).grantVersion ?? 0) + 1,
    );
  });

  it("ended because its computer was removed: its token is refused, and a seal verified before is stale", async () => {
    await world();
    const id = await started({ runner: "r1" });
    await move(moveOf(id, 1, "running"));
    const minted = await call(
      AGENT,
      await runnerSeal("r1", "person"),
      "GET",
      "/session/token?session=" + id,
      null,
    );
    const token = text(minted.body, "token");
    const verify = () =>
      call(AGENT, token, "POST", "/verify", {
        aud: ["auth", "repo"],
        rid: "t",
        meter: null,
      });
    const before = text((await verify()).body, "seal");
    await move(
      moveOf(id, 2, "ended", {
        why: "its computer was removed",
        incident: "computer-removed:r1",
      }),
    );
    expect((await verify()).status).toBe(401);
    // The version moved on, so repo takes the seal from before as stale.
    const now = await inAccount(
      AGENT,
      (c) => AgentsSql.selectStanding(c.sql, AGENT)?.version,
    );
    expect(now).toBe(((await principalIn(before)).grantVersion ?? 0) + 1);
  });

  it("a retired agent's stopping session keeps it for the hour after the retire", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const may = (retiredAt: number, state: Session.State) =>
      inAccount(AGENT, (c) => {
        AccountSql.update(c.sql, { accountId: AGENT, retiredAt });
        const agent = AccountSql.select(c.sql);
        if (agent === undefined) throw new Error("no agent");
        const session = SessionSql.select(c.sql, { accountId: AGENT, id });
        if (session === undefined) throw new Error("no session");
        return (
          Session.mayHoldToken(
            agent,
            { ...session, state, since: retiredAt },
            retiredAt + Session.LAST_HOUR_MS - 1,
          ) &&
          !Session.mayHoldToken(
            agent,
            { ...session, state, since: retiredAt },
            retiredAt + Session.LAST_HOUR_MS,
          )
        );
      });
    expect(await may(Date.now(), "stopping")).toBe(true);
    expect(await may(Date.now(), "running")).toBe(false);
  });
});

describe("reading", () => {
  it("lists newest first, a page at a time; a stranger finds no such agent", async () => {
    await world();
    await inAccount(AGENT, (c) => {
      endedSession(c, "a", 1);
      endedSession(c, "b", 2);
      endedSession(c, "c", 3);
    });
    const page = async (
      query: string,
    ): Promise<{ status: number; body: unknown }> =>
      call(AGENT, await seal("person"), "GET", "/session/list" + query, null);
    const first = await page("?limit=2");
    expect(field(first.body, "sessions")).toMatchObject([
      { id: "c" },
      { id: "b" },
    ]);
    expect(field(first.body, "next")).toBe(2);
    const second = await page("?limit=2&before=2");
    expect(field(second.body, "sessions")).toMatchObject([{ id: "a" }]);
    expect(field(second.body, "next")).toBeNull();
    expect((await page("?limit=0")).status).toBe(422);
    expect((await page("?limit=101")).status).toBe(422);
    const stranger = await call(
      AGENT,
      await seal("stranger"),
      "GET",
      "/session",
      null,
    );
    expect(stranger.status).toBe(404);
    // The agent reads its own, and whoami says it.
    const own = await call(AGENT, await seal("agent"), "GET", "/whoami", null);
    expect(field(own.body, "session")).toMatchObject({ id: "c" });
  });
});

describe("the owner's list", () => {
  it("is told the agent's run on its stream where its compact state changes, and only there", async () => {
    await world();
    const runs = async (): Promise<readonly unknown[]> =>
      (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))).flatMap(
        (s) => {
          const events = field(s.body, "events");
          const list: readonly unknown[] = Array.isArray(events) ? events : [];
          return list.filter((e) => field(e, "type") === "account/run");
        },
      );
    const id = await started();
    await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
    expect(await runs()).toMatchObject([
      { accountId: AGENT, state: "starting", session: id },
    ]);
    await move(moveOf(id, 1, "running"));
    // The same state again records nothing.
    await move(moveOf(id, 1, "running"));
    await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
    expect((await runs()).map((r) => field(r, "state"))).toEqual([
      "starting",
      "running",
    ]);
  });

  /** Each run its home was told (account/run), and the last of them. */
  const runsTold = async (): Promise<readonly unknown[]> =>
    (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))).flatMap(
      (s) => {
        const events = field(s.body, "events");
        const list: readonly unknown[] = Array.isArray(events) ? events : [];
        return list.filter((e) => field(e, "type") === "account/run");
      },
    );
  const lastRun = async (): Promise<unknown> => {
    await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
    return (await runsTold()).at(-1);
  };

  it("tells its home that its last session went with its codespace before it began, and not of one that began (githost#981)", async () => {
    const deleted = {
      why: "person" as const,
      at: 9,
      found: {
        lookedAt: 7,
        commits: 0,
        files: 0,
        stashes: 0,
        loose: 1,
        whole: true,
      },
    };
    const gone = { why: "its codespace was deleted", deleted } as const;
    await world();
    const never = await started({ runner: "r1" });
    await move(
      moveOf(never, 1, "ended", {
        ...gone,
        cause: "codespace-deleted",
        nativeId: null,
      }),
    );
    expect(await lastRun()).toMatchObject({
      state: "none",
      last: never,
      unbegun: true,
    });
    // Ended first, and deleted afterwards: its home hears again.
    const stopped = await started({ runner: "r1" });
    expect(await lastRun()).not.toHaveProperty("unbegun");
    await move(
      moveOf(stopped, 1, "ended", {
        why: "stopped",
        cause: "stopped",
        nativeId: null,
      }),
    );
    // Somebody called it off: it never began, and its home hears both (githost#1156).
    expect(await lastRun()).toMatchObject({
      state: "none",
      last: stopped,
      cause: "stopped",
      unbegun: true,
    });
    await move(moveOf(stopped, 2, "ended", { ...gone, nativeId: null }));
    expect(await lastRun()).toMatchObject({ last: stopped, unbegun: true });
    const began = await started({ runner: "r1" });
    await move(moveOf(began, 1, "running"));
    await move(
      moveOf(began, 2, "ended", { ...gone, cause: "codespace-deleted" }),
    );
    expect(await lastRun()).toMatchObject({ state: "none", last: began });
    expect(await lastRun()).not.toHaveProperty("unbegun");
    // One that began and was then ended was no start called off.
    const ended = await started({ runner: "r1" });
    await move(moveOf(ended, 1, "running"));
    await move(moveOf(ended, 2, "ended", { why: "stopped", cause: "stopped" }));
    expect(await lastRun()).toMatchObject({ state: "none", last: ended });
    expect(await lastRun()).not.toHaveProperty("unbegun");
  });

  it("names an organization's computer that holds its start to all who read its sessions (githost#763)", async () => {
    await world();
    await started();
    // Its owner isn't the person it answers to, as an organization's agent's isn't.
    await inAccount(AGENT, (c) =>
      c.sql.exec(
        "UPDATE AgentTree SET chain = ?",
        JSON.stringify([ACCOUNTS.stranger]),
      ),
    );
    const at = Date.now();
    const told = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "PUT",
      "/session/machine-ask",
      {
        ask: {
          account: ACCOUNTS.person,
          on: "computer",
          reason: "offline",
          runner: { name: "laptop", displayName: "laptop" },
          at,
        },
      },
    );
    expect(told.status).toBe(204);
    const list = await call(
      AGENT,
      await seal("agent"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(list.body, "held")).toEqual({
      person: ACCOUNTS.person,
      on: "computer",
      reason: "offline",
      machine: { name: "laptop", displayName: "laptop" },
      since: at,
    });
  });

  it("is told whom a question open in its session waits for, once it opens and once it's gone (githost#760)", async () => {
    await world();
    const id = await started();
    const open = { for: "permission prompt", since: 1_000 };
    await move(moveOf(id, 1, "running", { asking: open }));
    expect(await lastRun()).toMatchObject({
      state: "running",
      asks: ACCOUNTS.person,
      asksAt: 1_000,
      asksOn: "session",
      asksThing: "question",
    });
    // Whoever writes to it meanwhile hears that it waits behind the question (githost#200).
    expect((await waitsTold()).at(-1)).toBe("question-open");
    await move(moveOf(id, 2, "running", { asking: null }));
    expect(await lastRun()).toMatchObject({ asks: null, asksOn: null });
    expect((await waitsTold()).at(-1)).toBeNull();
    // One it fell asleep on is over: a message wakes it, and it reads that first.
    await move(moveOf(id, 3, "running", { asking: open }));
    await lastRun();
    expect((await waitsTold()).at(-1)).toBe("question-open");
    await move(moveOf(id, 4, "asleep"));
    await lastRun();
    expect((await waitsTold()).at(-1)).toBeNull();
  });

  it("is told that Claude refused its last turn while its session is still up, until another begins (githost#915)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const t0 = Date.now() - 60_000;
    let turns = 0;
    const turn = async (state: "working" | "idle", at: number) => {
      turns += 1;
      const said = await call(
        AGENT,
        await seal("agent"),
        "POST",
        "/session/usage",
        {
          session: id,
          turns: [{ turn: turnId("f", turns), state, at, usage: [] }],
        },
      );
      expect(said.status, JSON.stringify(said.body)).toBe(200);
    };
    const kept = async (): Promise<unknown> =>
      field(
        (await call(AGENT, await seal("person"), "GET", "/session", null)).body,
        "failedTurn",
      );
    const failed = {
      cause: "turn-refused" as const,
      why: "its last turn failed: The model refused its last turn, and would refuse it again.",
      at: t0 + 1_000,
    };
    await turn("working", t0);
    await turn("idle", t0 + 1_000);
    await move(moveOf(id, 2, "running", { failedTurn: failed }));
    expect(await kept()).toEqual(failed);
    // Its person's Home hears why, and since when, though it's still running.
    expect(await lastRun()).toMatchObject({
      state: "running",
      stopped: { cause: "turn-refused", since: failed.at },
    });
    // What's sent to it begins its next turn, so nothing says a message waits.
    expect((await waitsTold()).at(-1) ?? null).toBeNull();
    // The next turn begins, and it's past it; the same failure, said late, doesn't bring it back.
    await turn("working", t0 + 5_000);
    expect(await kept()).toBeNull();
    expect(await lastRun()).toMatchObject({ stopped: null });
    await move(moveOf(id, 3, "running", { failedTurn: failed }));
    expect(await kept()).toBeNull();
    // That one is refused too. Told as asleep, it's the sleep that says why.
    const again = { ...failed, at: t0 + 6_000 };
    await move(moveOf(id, 4, "running", { failedTurn: again }));
    expect(await kept()).toEqual(again);
    await move(moveOf(id, 5, "asleep"));
    expect(await kept()).toBeNull();
  });

  it("begins its next turn where it is as Wake is pressed, once for each failure (githost#915)", async () => {
    await world();
    const id = await started();
    const at = Date.now() - 60_000;
    const failed = {
      cause: "turn-refused" as const,
      why: "its last turn failed: The model refused its last turn, and would refuse it again.",
      at,
    };
    await move(moveOf(id, 1, "running", { failedTurn: failed }));
    const waiting = (type: string): Promise<unknown[]> =>
      inAccount(AGENT, (c) =>
        c.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
            type,
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
      );
    const wake = async () =>
      (await call(AGENT, await seal("person"), "POST", "/session/wake", null))
        .status;
    const wakes = (await waiting("session/wake")).length;
    expect(await wake()).toBe(204);
    const [told, ...others] = await waiting("goal/message");
    expect(others).toEqual([]);
    expect(told).toMatchObject({
      to: ACCOUNTS.agent,
      from: ACCOUNTS.agent,
      text: expect.stringContaining("Claude refused it") as string,
    });
    // Its computer is asked for nothing, so whoever is at it keeps their window.
    expect(await waiting("session/wake")).toHaveLength(wakes);
    expect(await wake()).toBe(204);
    const ids = (await waiting("goal/message")).map((m) => field(m, "id"));
    expect(new Set(ids).size).toBe(1);
    // Its next turn failed as well: a press is heard again.
    await move(
      moveOf(id, 2, "running", { failedTurn: { ...failed, at: at + 1_000 } }),
    );
    expect(await wake()).toBe(204);
    const now = (await waiting("goal/message")).map((m) => field(m, "id"));
    expect(new Set(now).size).toBe(2);
  });

  /** Its start is held on its person's laptop, which is off. */
  const held = async (lasts: boolean): Promise<void> => {
    const ask = {
      account: ACCOUNTS.person,
      on: "computer",
      reason: "offline",
      runner: { name: "laptop", displayName: "laptop" },
      at: Date.now(),
      ...(lasts ? { lasts: true } : {}),
    };
    const answer = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "PUT",
      "/session/machine-ask",
      { ask },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(204);
  };

  it("says a start its person asked for lasts, and calls it off only while nothing has taken it (githost/githost#1156)", async () => {
    await world();
    const id = await started();
    const asked = (words: string | null, by: number): Promise<unknown> =>
      inAccount(AGENT, (c) =>
        c.sql.exec(
          "UPDATE Session SET message = ?, goalSetBy = ? WHERE id = ?",
          words,
          by,
          id,
        ),
      );
    // How what they asked for begins goes with it, cut here however long it was.
    const long = `Build the site tonight. ${"And check each page. ".repeat(40)}`;
    await asked(long, ACCOUNTS.person);
    await held(true);
    const run = await lastRun();
    expect(run).toMatchObject({ asksThing: "offline", asksLasts: true });
    const said = String(field(run, "asksWords"));
    expect(said).toMatch(/^Build the site tonight\. .*…$/);
    expect(said.length).toBeLessThanOrEqual(200);
    // Their words, and not the goal's brief before them, nor what somebody else said with a start that never ran.
    const askedAnew = async (words: string): Promise<unknown> => {
      await held(false);
      await asked(words, ACCOUNTS.person);
      await held(true);
      return await lastRun();
    };
    expect(
      await askedAnew(withBrief("Carry on.", "Cut the rows.", true) ?? ""),
    ).toMatchObject({ asksWords: "Carry on." });
    expect(
      await askedAnew(withEarlierStart("Try the tides.")),
    ).not.toHaveProperty("asksWords");
    // Said anew while it waits, they're told anew.
    await inAccount(AGENT, (c) =>
      SessionOps.followGoal(c, {
        goal: null,
        message: "Build it tomorrow",
        by: ACCOUNTS.person,
        now: Date.now(),
      }),
    );
    expect(await lastRun()).toMatchObject({ asksWords: "Build it tomorrow" });
    // One that ends by itself says none.
    await held(false);
    expect(await lastRun()).not.toHaveProperty("asksWords");
    // Theirs is the computer, and somebody else asked: those words aren't told to them.
    await asked("Build the site tonight", ACCOUNTS.person + 1);
    await held(true);
    expect(await lastRun()).toMatchObject({ asksLasts: true });
    expect(await lastRun()).not.toHaveProperty("asksWords");
    const listed = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(listed.body, "held")).toMatchObject({ lasts: true });
    const callOff = async () =>
      await call(
        AGENT,
        await seal("person"),
        "DELETE",
        "/session?unbegun=1",
        null,
      );
    // Its computer came back a moment before the press: what has begun goes on.
    await move(moveOf(id, 1, "running"));
    const late = await callOff();
    expect(late.status).toBe(409);
    expect(JSON.stringify(late.body)).toContain("begun");
    expect(await newest()).toMatchObject({ id, state: "running" });
  });

  it("says the goal a start was given before its brief, as what its person asked for, and never somebody else's (githost/githost#1130)", async () => {
    await world();
    await started({
      goal: { text: "Count the lamps" },
      message: "The north pier too.",
    });
    await held(true);
    expect(await lastRun()).toMatchObject({
      asksWords: "Count the lamps\n\nThe north pier too.",
    });
    // One that stood before the start, or that somebody else set, isn't what they asked for with it.
    for (const change of [
      "setAt = setAt - 60000",
      `setAt = setAt + 60000, setBy = ${String(ACCOUNTS.person + 1)}`,
    ]) {
      await held(false);
      await inAccount(AGENT, (c) => c.sql.exec(`UPDATE Goal SET ${change}`));
      await held(true);
      expect(await lastRun()).toMatchObject({
        asksWords: "The north pier too.",
      });
    }
  });

  it("tells nobody's Home what somebody else asked for before, as a start takes their words over (githost/githost#1156)", async () => {
    await world();
    const first = await started({ goal: null, message: "Try the tides." });
    // Asked by somebody else, on a computer that's gone since.
    await inAccount(AGENT, (c) =>
      c.sql.exec(
        "UPDATE Session SET state = 'ended', stopCause = 'stopped', endedAt = since, nativeId = 'n1', runner = 'gone', " +
          "startedBy = ?, goalSetBy = ? WHERE id = ?",
        ACCOUNTS.person + 1,
        ACCOUNTS.person + 1,
        first,
      ),
    );
    const next = await started({ goal: null, message: null, resume: true });
    expect(next).not.toBe(first);
    const kept = await inAccount(
      AGENT,
      (c) => SessionSql.selectNewest(c.sql, AGENT)?.message,
    );
    expect(kept).toBe("Try the tides.");
    await held(true);
    const run = await lastRun();
    expect(run).toMatchObject({ asksThing: "offline", asksLasts: true });
    expect(JSON.stringify(run)).not.toContain("tides");
  });

  it("calls off a start nothing has taken (githost/githost#1156)", async () => {
    await world();
    const id = await started();
    const off = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session?unbegun=1",
      null,
    );
    expect(off.status, JSON.stringify(off.body)).toBe(204);
    expect(await newest()).toMatchObject({ id, state: "stopping" });
  });

  it("is told a start held on its person while it's starting, once for each change (githost/program#474)", async () => {
    await world();
    const id = await started();
    await lastRun();
    const held = async (ask: unknown): Promise<void> => {
      const answer = await call(
        AGENT,
        await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
        "PUT",
        "/session/machine-ask",
        { ask },
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(204);
    };
    const ask = {
      account: ACCOUNTS.person,
      on: "codespace",
      reason: "sign-in",
      runner: { name: "fuzzy-garden-7x9", displayName: "garden" },
      at: Date.now(),
    };
    await held(ask);
    expect(await lastRun()).toMatchObject({
      state: "starting",
      session: id,
      asks: ACCOUNTS.person,
      asksOn: "codespace",
      asksRepo: null,
      asksThing: "sign-in",
      asksMachine: "fuzzy-garden-7x9",
      asksMachineName: "garden",
    });
    // Its sessions' list says so too: which codespace to its person, only whose to anyone else.
    const heldIn = async (as: FixtureAccount): Promise<unknown> =>
      field(
        (await call(AGENT, await seal(as), "GET", "/session/list", null)).body,
        "held",
      );
    expect(await heldIn("person")).toEqual({
      person: ACCOUNTS.person,
      on: "codespace",
      reason: "sign-in",
      machine: { name: "fuzzy-garden-7x9", displayName: "garden" },
      since: ask.at,
    });
    expect(await heldIn("agent")).toMatchObject({
      person: ACCOUNTS.person,
      machine: null,
    });
    const told = (await runsTold()).length;
    // The same ask again, a moment later, tells nothing.
    await held({ ...ask, at: ask.at + 5 });
    await lastRun();
    expect((await runsTold()).length).toBe(told);
    // A reason that isn't a codespace's, on a codespace: refused.
    const refused = await call(
      AGENT,
      await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
      "PUT",
      "/session/machine-ask",
      { ask: { ...ask, reason: "offline" } },
    );
    expect(refused.status).toBe(422);
    // Full: whoever writes to it hears that it waits for room, and everyone who reads its sessions (githost#763).
    await held({ ...ask, reason: "full" });
    expect(await lastRun()).toMatchObject({ asksThing: "full" });
    expect((await waitsTold()).at(-1)).toBe("codespace-full");
    expect(await heldIn("agent")).toMatchObject({
      reason: "full",
      machine: null,
    });
    // Still being set up: the same.
    await held({ ...ask, reason: "setup" });
    expect(await lastRun()).toMatchObject({ asksThing: "setup" });
    expect((await waitsTold()).at(-1)).toBe("codespace-setup");
    // Shut to its person as their access to its repository ended: that's told to them alone (githost#851).
    await held({ ...ask, reason: "access-ended" });
    expect(await lastRun()).toMatchObject({ asksThing: "access-ended" });
    expect((await waitsTold()).at(-1)).toBe("codespace-shut");
    expect(await heldIn("person")).toMatchObject({ reason: "access-ended" });
    expect(await heldIn("agent")).toMatchObject({
      reason: "locked",
      machine: null,
    });
    // Locked, whoever writes to it hears the same.
    await held({ ...ask, reason: "locked" });
    expect(await lastRun()).toMatchObject({ asksThing: "locked" });
    expect((await waitsTold()).at(-1)).toBe("codespace-shut");
    // Freed: nobody.
    await held(null);
    expect(await lastRun()).toMatchObject({ state: "starting", asks: null });
    // Held since its person stopped the codespace, their word lets it go on; nobody else's does, nor theirs for
    // a start that waits for something else.
    const asked = { by: ACCOUNTS.person, at: Date.now() };
    const no = { wake: false, why: "no-session" };
    expect(await wakeCheck({ asked })).toEqual(no);
    await held({ ...ask, reason: "stopped" });
    expect((await waitsTold()).at(-1)).toBe("codespace-stopped");
    expect(await wakeCheck({})).toEqual(no);
    expect(
      await wakeCheck({ asked: { ...asked, by: ACCOUNTS.stranger } }),
    ).toEqual(no);
    expect(await wakeCheck({ asked })).toMatchObject({
      wake: true,
      session: id,
    });
    await held(null);
    // Running, a hold said now isn't about it.
    await held(ask);
    await move(moveOf(id, 1, "running"));
    expect(await lastRun()).toMatchObject({ state: "running", asks: null });
    expect(await heldIn("person")).toBeNull();
    // Asleep, its next wake held since its person stopped the codespace, it says so; one from before doesn't.
    await move(moveOf(id, 2, "asleep"));
    await held(null);
    await held({ ...ask, reason: "stopped", at: Date.now() });
    expect(await lastRun()).toMatchObject({
      state: "asleep",
      asks: ACCOUNTS.person,
      asksOn: "codespace",
      asksThing: "stopped",
    });
    expect(await heldIn("person")).toMatchObject({ reason: "stopped" });
    await held(null);
    expect(await lastRun()).toMatchObject({ state: "asleep", asks: null });
  });

  it("is told why its run isn't working: a refused wake's cause, and with none live, the run that ended and its cause (#209)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    expect(await lastRun()).toMatchObject({ state: "asleep", cause: null });
    // Asleep still, but now refused a wake: the list hears why, though the state didn't move.
    await move(
      moveOf(id, 3, "asleep", {
        why: "failed: there's no model by that name",
        cause: "no-model",
      }),
    );
    expect(await lastRun()).toMatchObject({
      state: "asleep",
      cause: "no-model",
      last: null,
    });
    await move(moveOf(id, 4, "ended", { why: "stopped", cause: "stopped" }));
    expect(await lastRun()).toMatchObject({
      state: "none",
      session: null,
      cause: "stopped",
      last: id,
    });
  });

  it("is told a running agent is between turns once that has lasted, and at once that it's in a turn again", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    expect(await lastRun()).toMatchObject({ state: "running", resting: null });
    let n = 0;
    const report = async (
      state: "working" | "idle",
      still: {
        readonly waits?: "started";
        readonly started?: Readonly<Record<string, unknown>>;
        readonly wakeAt?: number;
      } = {},
    ): Promise<void> => {
      n += 1;
      const answer = await call(
        AGENT,
        await seal("agent"),
        "POST",
        "/session/usage",
        {
          session: id,
          turns: [
            {
              turn: turnId("t", n),
              state,
              at: Date.now(),
              usage: [],
              ...still,
            },
          ],
        },
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    };
    /** When the session's rest began, as the session keeps it. */
    const restSince = async (): Promise<number> =>
      (
        await inAccount(AGENT, (c) =>
          SessionSql.select(c.sql, { accountId: AGENT, id }),
        )
      )?.doing?.activitySince ?? 0;
    /** When each rest check waiting falls due. */
    const checks = (): Promise<number[]> =>
      inAccount(AGENT, (c) =>
        c.sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'session/resting' ORDER BY scheduled",
          )
          .toArray()
          .map((r) => r.scheduled),
      );
    /** The check, run as if at `at`. */
    const check = (at: number): Promise<void> =>
      inAccount(AGENT, (c) => {
        SessionOps.tellResting(c, { session: id }, at);
      });
    const told = async (): Promise<number> => {
      await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
      return (await runsTold()).length;
    };
    const R = Session.RESTING_TOLD_MS;

    // In a turn: nothing to check.
    await report("working");
    expect(await checks()).toEqual([]);
    // Its turn ends: one check waits for most of a minute later, and nobody is told yet.
    await report("idle");
    const first = await restSince();
    expect(await checks()).toEqual([first + R]);
    const before = await told();
    // Run early, it tells nothing and waits on for when the rest will have lasted.
    await check(first + 1_000);
    expect(await told()).toBe(before);
    expect(await checks()).toEqual([first + R]);
    // Still between turns when it falls due: its home is told, since the turn's end, once.
    await check(first + R);
    expect(await lastRun()).toMatchObject({
      state: "running",
      session: id,
      resting: first,
      rests: { on: [], until: null, started: null },
    });
    await check(first + R);
    expect(await told()).toBe(before + 1);
    // The next turn starts: its home is told at once.
    await report("working");
    expect(await lastRun()).toMatchObject({ state: "running", resting: null });
    expect(await lastRun()).not.toHaveProperty("rests");
    expect(await told()).toBe(before + 2);
    // Short turns, one after another: still one check waiting, and run in a turn it tells nothing.
    await report("idle");
    await report("working");
    await report("idle");
    await report("working");
    expect(await checks()).toHaveLength(1);
    await check(Date.now() + R);
    expect(await told()).toBe(before + 2);
    // A turn's end told, then its session goes to sleep: the home hears asleep, and between turns no more.
    // It left something running, and says later that it's over: its home hears both (githost#981).
    await report("idle", {
      waits: "started",
      started: { count: 1, kind: "command", since: 1_000 },
    });
    const third = await restSince();
    await check(third + R);
    expect(await lastRun()).toMatchObject({
      resting: third,
      rests: {
        on: [],
        until: null,
        started: { count: 1, kind: "command", since: 1_000 },
      },
    });
    // Two hours on, its plugin says that it rests on nothing: a server runs for good (githost#1155).
    const restAs = (as: "idle" | "waiting", on: string[]) =>
      inAccount(AGENT, (c) => {
        const live = SessionSql.selectLive(c.sql, AGENT);
        if (live === undefined) throw new Error("no session");
        SessionOps.keepRest(c, live, {
          as,
          on,
          what: [],
          personOnly: false,
          at: Date.now(),
          wakeAt: null,
          lookAt: null,
        });
        SessionOps.recordNow(c);
      });
    await restAs("idle", []);
    expect(await lastRun()).toMatchObject({ rests: { started: null } });
    await restAs("waiting", ["background"]);
    expect(await lastRun()).toMatchObject({ rests: { started: { count: 1 } } });
    // It set itself a time to look again, and runs nothing meanwhile.
    const wakeAt = Date.now() + 3_600_000;
    await report("idle", { waits: "started", wakeAt });
    expect(await lastRun()).toMatchObject({
      resting: third,
      rests: { on: [], until: wakeAt, started: null },
    });
    // Whose review or answer it waits for is told where that's one account's, and nobody has written back.
    const restsOn = async (
      ...what: readonly {
        readonly account: number;
        readonly answeredAt?: number;
        readonly merged?: true;
        readonly closed?: true;
      }[]
    ): Promise<unknown> => {
      await inAccount(AGENT, (c) => {
        const live = SessionSql.selectLive(c.sql, AGENT);
        if (live === undefined) throw new Error("no session");
        SessionOps.keepRest(c, live, {
          as: "waiting",
          on: ["review"],
          what: what.map((w) => ({
            on: "review",
            repoId: 1,
            thing: "pull/7",
            ...w,
          })),
          personOnly: false,
          at: Date.now(),
          wakeAt: null,
          lookAt: null,
        });
      });
      await report("idle", { waits: "started", wakeAt: wakeAt + (n += 1) });
      return Reflect.get(Object(await lastRun()), "rests");
    };
    const { person } = ACCOUNTS;
    expect(await restsOn({ account: person })).toMatchObject({
      on: ["review"],
      who: person,
    });
    expect(
      await restsOn({ account: person }, { account: person + 1 }),
    ).not.toHaveProperty("who");
    expect(
      await restsOn(
        { account: person },
        { account: person + 1, answeredAt: 5 },
      ),
    ).toMatchObject({ who: person });
    // Once they all have, it waits for nothing (githost#981).
    expect(await restsOn({ account: person, answeredAt: 5 })).toMatchObject({
      on: [],
    });
    expect(await lastRun()).toMatchObject({ answered: person });
    // Whoever merged it ended that wait too, and needn't have written anything (githost#981).
    expect(
      await restsOn({ account: person, answeredAt: 6, merged: true }),
    ).toMatchObject({ on: [] });
    expect(await lastRun()).toMatchObject({ answered: null });
    // Nor has whoever closed its question without answering (githost#1089).
    expect(
      await restsOn({ account: person, answeredAt: 7, closed: true }),
    ).toMatchObject({ on: [] });
    expect(await lastRun()).toMatchObject({ answered: null });
    // Its home hears of that as it's merged: nothing else would tell it that the wait is over.
    await restsOn({ account: person });
    expect(await lastRun()).toMatchObject({ rests: { on: ["review"] } });
    await inAccount(AGENT, (c) => {
      const merge = { by: person, repoId: 1, number: 7 };
      SessionOps.takeMerge(c, merge, Date.now());
    });
    expect(await lastRun()).toMatchObject({
      rests: { on: [] },
      answered: null,
    });
    // Asleep, it still waits for what it waited for, and what it started is gone (githost#981).
    await restsOn({ account: person });
    await move(moveOf(id, 2, "asleep"));
    expect(await lastRun()).toMatchObject({
      state: "asleep",
      resting: null,
      rests: { on: ["review"], who: person, started: null },
    });
    // The review is in, and githost couldn't wake it for that: its home hears that the wait is over (githost#1028).
    const wrote = (number: number) =>
      inAccount(AGENT, (c) => {
        SessionOps.takeAnswers(c, [
          { by: person, at: Date.now() + 1, on: { repoId: 1, number } },
        ]);
      });
    await wrote(8);
    expect(await lastRun()).toMatchObject({ rests: { on: ["review"] } });
    await wrote(7);
    expect(await lastRun()).toMatchObject({
      state: "asleep",
      rests: { on: [] },
      answered: person,
    });
    // Woken, its old turn's end isn't this session's rest.
    await move(moveOf(id, 3, "running"));
    await check(Date.now() + R);
    expect(await lastRun()).toMatchObject({ state: "running", resting: null });
  });

  it("is told of the rest after a turn that was over before its runner said it's up, at a start and at a wake (#981)", async () => {
    await world();
    const id = await started();
    const turn = async (n: number): Promise<void> => {
      for (const state of ["working", "idle"]) {
        const answer = await call(
          AGENT,
          await seal("agent"),
          "POST",
          "/session/usage",
          {
            session: id,
            turns: [{ turn: turnId("t", n), state, at: Date.now(), usage: [] }],
          },
        );
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      }
    };
    /** Its rest checks waiting, taken; then the check as if its rest had lasted. */
    const checked = (): Promise<number> =>
      inAccount(AGENT, (c) => {
        const waiting = c.sql
          .exec(
            "DELETE FROM actor_queue WHERE type = 'session/resting' RETURNING messageId",
          )
          .toArray().length;
        SessionOps.tellResting(
          c,
          { session: id },
          Date.now() + Session.RESTING_TOLD_MS,
        );
        return waiting;
      });

    // The check its turn's end asked for comes while it's still starting, and finds nothing to tell.
    await turn(1);
    expect(await checked()).toBe(1);
    expect(await lastRun()).toMatchObject({ state: "starting", resting: null });
    await move(moveOf(id, 1, "running"));
    expect(await checked()).toBe(1);
    expect(await lastRun()).toMatchObject({
      state: "running",
      resting: anyNumber,
    });

    // Woken for a message it answers at once. Its rest before that sleep isn't taken for this one.
    await move(moveOf(id, 2, "asleep"));
    await move(moveOf(id, 3, "running"));
    expect(await checked()).toBe(0);
    expect(await lastRun()).toMatchObject({ state: "running", resting: null });
    await move(moveOf(id, 4, "asleep"));
    await inAccount(AGENT, (c) => {
      SessionSql.markWoken(
        c.sql,
        { accountId: AGENT, id },
        null,
        Date.now() + 1,
      );
    });
    await new Promise((go) => setTimeout(go, 5));
    await turn(2);
    await move(moveOf(id, 5, "running"));
    expect(await checked()).toBe(1);
    expect(await lastRun()).toMatchObject({
      state: "running",
      resting: anyNumber,
    });
  });

  it("is told whether its last turn's end waits on something, also once the session has ended (githost#834)", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const rested = (as: "waiting" | "idle"): Promise<void> =>
      inAccount(AGENT, (c) => {
        const live = SessionSql.selectLive(c.sql, AGENT);
        if (live === undefined) throw new Error("no session");
        SessionOps.keepRest(c, live, {
          as,
          on: as === "waiting" ? ["review"] : [],
          what: [],
          personOnly: false,
          at: Date.now(),
          wakeAt: null,
          lookAt: null,
        });
      });
    // Nothing said yet: as far as githost knows, it waits on nothing.
    expect(await lastRun()).toMatchObject({ waits: false });
    await rested("waiting");
    await move(moveOf(id, 2, "asleep"));
    expect(await lastRun()).toMatchObject({ state: "asleep", waits: true });
    await move(moveOf(id, 3, "running"));
    await rested("idle");
    await move(moveOf(id, 4, "asleep"));
    expect(await lastRun()).toMatchObject({ state: "asleep", waits: false });
    await move(moveOf(id, 5, "running"));
    await rested("waiting");
    await move(moveOf(id, 6, "ended"));
    expect(await lastRun()).toMatchObject({ state: "none", waits: true });
  });

  it("says what stopped the agent that nobody chose, and what would put it right, as that changes", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    expect(await lastRun()).toMatchObject({ state: "running", stopped: null });
    // Its machine refuses to wake it: the same state, and now a stop about that machine.
    await move(
      moveOf(id, 2, "asleep", { why: "failed: no space left on device" }),
    );
    expect(await lastRun()).toMatchObject({
      state: "asleep",
      stopped: {
        cause: "disk-full",
        about: { kind: "runner", id: "r1" },
        until: null,
      },
    });
    // Its machine lost it: ended, unasked.
    await move(moveOf(id, 3, "ended", { why: "lost: stopped reporting" }));
    expect(await lastRun()).toMatchObject({
      state: "none",
      stopped: { cause: "machine-lost", about: { kind: "runner", id: "r1" } },
    });
  });

  it("says a spent budget above holds it once something would have woken it, until it runs", async () => {
    await world();
    const HOLDER = 1_099_511_799_999;
    await Money.holder(HOLDER, 5_000_000);
    await inAccount(AGENT, (c) => {
      Money.spendsFrom(c, HOLDER);
    });
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await inAccount(HOLDER, (c) => {
      Money.spent(c, 5_000_000, { agentId: AGENT });
    });
    const until = Date.now() + 500;
    await move(moveOf(id, 2, "asleep", { until }));
    expect(await lastRun()).toMatchObject({
      stopped: { cause: "limit" },
    });
    // The limit resets, and githost's own wake is refused: the budget is what holds it now.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const waited = await inAccount(AGENT, (c) =>
      spentBy(c, (counted) => SessionOps.tellWaited(counted, { session: id })),
    );
    expectWithin("session/waited", waited);
    const held = {
      state: "asleep",
      stopped: {
        cause: "budget",
        about: { kind: "account", id: String(HOLDER) },
      },
    };
    expect(await lastRun()).toMatchObject(held);
    // Refused again, it's the same stop: nothing more is said.
    const said = (await runsTold()).length;
    expect(await wakeCheck({})).toEqual({ wake: false, why: "budget" });
    await lastRun();
    expect(await runsTold()).toHaveLength(said);
    await move(moveOf(id, 3, "running"));
    expect(await lastRun()).toMatchObject({ state: "running", stopped: null });
  });

  it("says its own spent budget stops it before its first session and while one is open, until it's funded or someone stops it", async () => {
    await world();
    const money = (change: (c: Account.Context) => void) =>
      inAccount(AGENT, (c) => {
        change(c);
        c.storage.transactionSync(() => {
          SessionOps.restop(c);
        });
      });
    const budget = {
      stopped: {
        cause: "budget",
        about: { kind: "account", id: String(ACCOUNTS.person) },
        until: null,
      },
    };
    await money((c) => {
      Money.given(c, 5);
      Money.spent(c, 5);
    });
    expect(await lastRun()).toMatchObject({ state: "none", ...budget });
    await money((c) => {
      Money.given(c, 5);
    });
    expect(await lastRun()).toMatchObject({ state: "none", stopped: null });
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await money((c) => {
      Money.spent(c, 5);
    });
    expect(await lastRun()).toMatchObject({ state: "running", ...budget });
    // Someone stopped it: that's what it waits on now, and they chose it.
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await lastRun()).toMatchObject({ state: "none", stopped: null });
  });

  it("hears the agent's compact state and where it runs, a stale generation changing nothing", async () => {
    await world();
    const id = await started();
    const tell = (): Promise<void> =>
      inAccount(AGENT, (c) => SessionOps.tellListed(c, 0));
    const loads = (): Promise<number | undefined> =>
      inAccount(
        ACCOUNTS.person,
        (c) =>
          RunnerSql.selectLoads(c.sql, ACCOUNTS.person).find(
            (l) => l.runner.id === "r1",
          )?.live,
      );
    await tell();
    expect(await loads()).toBe(1);
    await move(moveOf(id, 1, "ended", { why: "crashed" }));
    await tell();
    expect(await loads()).toBe(0);
    // An older generation, arriving late, changes nothing.
    const stale = await call(
      ACCOUNTS.person,
      await serviceSeal("auth", "session", { for: AGENT }),
      "PUT",
      "/session/listed",
      {
        agentId: AGENT,
        generation: 1,
        compact: { state: "running", since: 1, session: id },
        runner: "r1",
        startedBy: null,
      },
    );
    expect(stale.status).toBe(204);
    expect(await loads()).toBe(0);
    // Only for itself.
    const other = await call(
      ACCOUNTS.person,
      await serviceSeal("auth", "session", { for: ACCOUNTS.stranger }),
      "PUT",
      "/session/listed",
      {
        agentId: AGENT,
        generation: 9,
        compact: { state: "running", since: 1, session: id },
        runner: "r1",
        startedBy: null,
      },
    );
    expect(other.status).toBe(403);
  });
});

/** A namespace whose objects answer every fetch 503, after `meanwhile` runs (the call's await). */
function failing(
  namespace: DurableObjectNamespace,
  meanwhile: () => void = () => undefined,
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, key): unknown {
            if (key !== "fetch") {
              const value: unknown = Reflect.get(stub, key);
              return value;
            }
            return () => {
              meanwhile();
              return Promise.resolve(
                Response.json(
                  { type: "unavailable", message: "The owner is down" },
                  { status: 503 },
                ),
              );
            };
          },
        });
    },
  });
}

/** The agent's queued session/listed messages: when each is due, and its attempt. */
function listedQueued(
  context: Account.Context,
): { scheduled: number; attempt: number }[] {
  return context.sql
    .exec<{ scheduled: number; payload: string }>(
      "SELECT scheduled, payload FROM actor_queue WHERE type = 'session/listed' ORDER BY messageId",
    )
    .toArray()
    .map((r) => {
      const payload: unknown = JSON.parse(r.payload);
      const attempt: unknown =
        typeof payload === "object" && payload !== null
          ? Reflect.get(payload, "attempt")
          : undefined;
      return {
        scheduled: r.scheduled,
        attempt: typeof attempt === "number" ? attempt : 0,
      };
    });
}

describe("a session's move, on its own row", () => {
  it("is one update, however much it says, and one told again writes nothing", async () => {
    await world();
    const id = await started();
    const ref = { accountId: AGENT, id };
    const seen: string[] = [];
    await runInDurableObject(stubOf("agent"), (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const sql = instance.context?.sql ?? state.storage.sql;
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (query: string, ...bindings: unknown[]) => {
          if (query.startsWith("UPDATE Session SET")) seen.push(query);
          return exec(query, ...bindings);
        },
      });
    });
    const updates = async (
      message: Inbound.SessionMovedMessage,
    ): Promise<string[]> => {
      seen.length = 0;
      await moveOnly(message);
      return [...seen];
    };
    expect(await updates(moveOf(id, 1, "running"))).toHaveLength(1);
    const until = Date.now() + 3_600_000;
    const limited = moveOf(id, 2, "asleep", { until });
    expect(await updates(limited)).toHaveLength(1);
    expect(await updates(limited)).toHaveLength(0);
    expect(
      await inAccount(AGENT, (c) => {
        const s = SessionSql.select(c.sql, ref);
        return [s?.state, s?.waitsUntil, s?.lastMoveSeq];
      }),
    ).toEqual(["asleep", until, 2]);
    expect(await updates(moveOf(id, 3, "running"))).toHaveLength(1);
    const why =
      "its last turn failed: The model refused its last turn, and would refuse it again.";
    expect(await updates(moveOf(id, 4, "asleep", { why }))).toHaveLength(1);
    expect(
      await inAccount(AGENT, (c) => {
        const s = SessionSql.select(c.sql, ref);
        return [s?.waitsUntil, s?.wakeRefused, s?.lastMoveSeq];
      }),
    ).toEqual([null, why, 4]);
  });
});

describe("where an agent runs, told to its owner", () => {
  it("is told as it starts and as it ends, and never as it sleeps and wakes where it was", async () => {
    await world();
    const id = await started();
    const told = (): Promise<number> =>
      inAccount(AGENT, async (c) => {
        const queued = listedQueued(c).length;
        await SessionOps.tellListed(c, 0);
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'session/listed'");
        return queued;
      });
    await told();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    await move(moveOf(id, 3, "running"));
    expect(await told()).toBe(0);
    await move(moveOf(id, 4, "ended", { why: "crashed" }));
    expect(await told()).toBe(1);
  });
});

describe("the owner's list, when its push fails", () => {
  it("keeps the mark through a failed push and retries it, so an end is never lost", async () => {
    await world();
    const id = await started();
    await inAccount(AGENT, (c) => SessionOps.tellListed(c, 0));
    const loads = (): Promise<number | undefined> =>
      inAccount(
        ACCOUNTS.person,
        (c) =>
          RunnerSql.selectLoads(c.sql, ACCOUNTS.person).find(
            (l) => l.runner.id === "r1",
          )?.live,
      );
    expect(await loads()).toBe(1);
    // The last change: it ended. Its message is lost (dropped); the push that runs fails.
    await move(moveOf(id, 1, "ended", { why: "crashed" }));
    const before = Date.now();
    await inAccount(AGENT, async (c) => {
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'session/listed' RETURNING messageId",
        )
        .toArray();
      await SessionOps.tellListed(
        {
          ...c,
          env: { ...c.env, AccountDomain: failing(c.env.AccountDomain) },
        },
        0,
      );
      expect(SessionSql.selectState(c.sql, AGENT)?.listedDirty).toBe(1);
      const queued = listedQueued(c);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.attempt).toBe(1);
      expect(queued[0]?.scheduled ?? 0).toBeGreaterThanOrEqual(
        before + Session.listedRetryMs(0),
      );
    });
    // Still stale at the owner, until the retry lands.
    expect(await loads()).toBe(1);
    await runInDurableObject(stubOf("agent"), (_instance, state) =>
      state.storage.sql
        .exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/listed' RETURNING messageId",
        )
        .toArray(),
    );
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await loads()).toBe(0);
    await inAccount(AGENT, (c) => {
      expect(SessionSql.selectState(c.sql, AGENT)?.listedDirty).toBe(0);
      expect(listedQueued(c)).toEqual([]);
    });
  });

  it("clears the mark only for the generation it told: a change during the push is told next", async () => {
    await world();
    // Started with its queue not yet run, so the owner hasn't been told.
    const answer = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/session",
      startBody(),
    );
    expect(answer.status).toBe(202);
    await inAccount(AGENT, async (c) => {
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'session/listed' RETURNING messageId",
        )
        .toArray();
      const told = SessionSql.selectState(c.sql, AGENT)?.listedGeneration;
      // The push lands, but the state changed while it was out.
      const landing: DurableObjectNamespace = new Proxy(c.env.AccountDomain, {
        get(target, prop): unknown {
          if (prop !== "getByName") {
            const value: unknown = Reflect.get(target, prop);
            return value;
          }
          return (name: string) => {
            SessionSql.markListed(c.sql, AGENT);
            return target.getByName(name);
          };
        },
      });
      await SessionOps.tellListed(
        { ...c, env: { ...c.env, AccountDomain: landing } },
        0,
      );
      const state = SessionSql.selectState(c.sql, AGENT);
      expect(state?.listedGeneration).toBe((told ?? 0) + 1);
      expect(state?.listedDirty).toBe(1);
      // Its successor is due now.
      const queued = listedQueued(c);
      expect(queued.map((q) => q.attempt)).toEqual([0]);
      expect(queued[0]?.scheduled ?? Infinity).toBeLessThanOrEqual(Date.now());
      await SessionOps.tellListed(c, 0);
      expect(SessionSql.selectState(c.sql, AGENT)?.listedDirty).toBe(0);
    });
  });
});

describe("retention", () => {
  it("keeps what a pruned session spent; a session ended reports late until it's pruned", async () => {
    await world();
    await inAccount(AGENT, (c) => {
      SessionSql.insert(
        c.sql,
        {
          accountId: AGENT,
          id: "old",
          runner: "r1",
          runnerOwnerId: ACCOUNTS.person,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: false,
          place: "computer",
        },
        1,
      );
    });
    const report = (session: string): Promise<{ status: number }> =>
      seal("agent").then((s) =>
        call(AGENT, s, "POST", "/session/usage", {
          session,
          turns: [
            {
              turn: turnId(session),
              state: "idle",
              at: Date.now(),
              usage: [
                {
                  model: "claude-opus-5-5",
                  input: 0,
                  output: 10,
                  cacheCreation: 0,
                  cacheRead: 0,
                },
              ],
            },
          ],
        }),
      );
    expect((await report("old")).status).toBe(200);
    const fromSession = async (on: string, session: string): Promise<number> =>
      (
        await call(
          AGENT,
          await principalSeal("agent", "full", false, on),
          "POST",
          "/session/usage",
          {
            session,
            turns: [
              {
                turn: turnId("old"),
                state: "idle",
                at: 1,
                usage: [
                  {
                    model: "claude-opus-5-5",
                    input: 0,
                    output: 10,
                    cacheCreation: 0,
                    cacheRead: 0,
                  },
                ],
              },
            ],
          },
        )
      ).status;
    // Another session's token never reports for a session still going.
    expect(await fromSession("later", "old")).toBe(403);
    // Its usage, by id and in the list.
    const byId = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/old",
      null,
    );
    expect(field(byId.body, "usage")).toMatchObject({
      activity: "idle",
      models: [
        { model: "claude-opus-5-5", uncached: 0, cached: 0, output: 10 },
      ],
    });
    const listed = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/list",
      null,
    );
    expect(field(listed.body, "sessions")).toMatchObject([
      { id: "old", usage: { activity: "idle" }, renewedBy: null },
    ]);
    expect((await report("nope")).status).toBe(404);
    await inAccount(AGENT, (c) => {
      SessionSql.move(
        c.sql,
        { accountId: AGENT, id: "old" },
        "ended",
        Date.now(),
        {
          why: "stopped",
        },
      );
    });
    // Ended (up to a week ago), it still takes what it used and couldn't report before: the same turn counts once.
    const counted = () => inAccount(AGENT, (c) => Money.stateOf(c).spent);
    expect(await counted()).toBe(200);
    expect((await report("old")).status).toBe(200);
    expect(await counted()).toBe(200);
    // A later session's own token reports it late too.
    expect(await fromSession("later", "old")).toBe(200);
    // Its last word was "working", but it has ended: it isn't working (sh-sysdog's break-it run).
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "UPDATE Session SET activity = 'working', activitySince = 0 WHERE accountId = ? AND id = ?",
        AGENT,
        "old",
      );
    });
    const ended = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/old",
      null,
    );
    expect(field(ended.body, "usage")).toMatchObject({ activity: "idle" });
    await inAccount(AGENT, (c) => {
      for (let i = 0; i < Session.KEEP_SESSIONS; i++)
        endedSession(c, "kept-" + String(i), 10 + i);
    });
    const before = await inAccount(AGENT, Money.stateOf);
    await started();
    const after = await inAccount(AGENT, (c) => ({
      session: SessionSql.select(c.sql, { accountId: AGENT, id: "old" }),
      budget: Money.stateOf(c),
      kept: SessionSql.select(c.sql, { accountId: AGENT, id: "kept-0" }),
    }));
    expect(after.session).toBeUndefined();
    expect(after.budget).toEqual(before);
    expect(after.kept).toBeDefined();
    // Pruned, it's no session at all.
    expect((await report("old")).status).toBe(404);
  });
});

// ---- The queue consumers

interface Outcome {
  readonly acked: boolean;
  readonly retried: number | null;
}

/** A batch of one message each, recording what the consumer did with each. */
function batchOf(
  queue: string,
  bodies: readonly { body: unknown; attempts: number }[],
): { batch: MessageBatch<unknown>; outcomes: Outcome[] } {
  const outcomes: Outcome[] = bodies.map(() => ({
    acked: false,
    retried: null,
  }));
  const messages: Message<unknown>[] = bodies.map((b, i) => ({
    id: "m" + String(i),
    timestamp: new Date(),
    body: b.body,
    attempts: b.attempts,
    ack: () => {
      outcomes[i] = { acked: true, retried: null };
    },
    retry: (options) => {
      outcomes[i] = { acked: false, retried: options?.delaySeconds ?? 0 };
    },
  }));
  return {
    batch: {
      queue,
      messages,
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      retryAll: () => undefined,
      ackAll: () => undefined,
    },
    outcomes,
  };
}

const workerEnv = (): Env => env;

describe("a line about an agent that didn't arrive", () => {
  const queued = (): Promise<number> =>
    inAccount(
      AGENT,
      (c) =>
        c.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'session/about'")
          .toArray().length,
    );
  /** Its maker told at `at`, their Inbox answering `status`. */
  const said = (status: number, at: number): Promise<void> =>
    inAccount(AGENT, async (c) => {
      if (c.entity.type !== "Bot") throw new Error("not an agent");
      const InboxDomain = answering(c.env.InboxDomain, status);
      await TellingOps.tellMaker(
        { context: { ...c, env: { ...c.env, InboxDomain } }, rid: "test" },
        c.entity,
        "mona/scout stopped: mona/site was deleted",
        "repo-deleted",
        at,
      );
    });
  const again = async (): Promise<void> => {
    await inAccount(AGENT, (c) => {
      c.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'session/about'",
      );
    });
    await runDurableObjectAlarm(stubOf("agent"));
  };
  const heard = async (): Promise<unknown[]> =>
    (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .map((m) => m.body)
      .filter((b) => String(field(b, "event")).startsWith("repo-deleted:"));

  it("is said again, as it was said at first, once their Inbox answers", async () => {
    await world();
    const at = Date.now() - 1000;
    await said(503, at);
    expect(await heard()).toEqual([]);
    expect(await queued()).toBe(1);
    await again();
    expect(await heard()).toMatchObject([
      {
        event: "repo-deleted:" + String(AGENT) + ":" + String(at),
        subject: { title: "mona/scout stopped: mona/site was deleted" },
      },
    ]);
    expect(await queued()).toBe(0);
  });

  it("isn't said again where it was refused for good, and is let go after an hour", async () => {
    await world();
    await said(404, Date.now());
    expect(await queued()).toBe(0);
    for (const [minutes, left] of [
      [59, 1],
      [61, 0],
    ] as const) {
      await inAccount(AGENT, async (c) => {
        await TellingOps.tellAboutAgain(
          {
            ...c,
            env: { ...c.env, InboxDomain: answering(c.env.InboxDomain, 503) },
          },
          {
            to: ACCOUNTS.person,
            title: "mona/scout stopped",
            url: "/mona/scout",
            kind: "repo-deleted",
            at: Date.now() - minutes * 60_000,
            attempt: 9,
          },
        );
      });
      expect(await queued(), String(minutes)).toBe(left);
      await inAccount(AGENT, (c) => {
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'session/about'");
      });
    }
  });
});

describe("the queue consumers", () => {
  it("githost-wake: wakes an asleep session on its runner, hears a took", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const wake: Inbound.WakeMessage = {
      kind: "wake",
      agentId: AGENT,
      authors: [ACCOUNTS.person],
      reasons: ["mention"],
      at: Date.now(),
    };
    const { batch, outcomes } = batchOf("githost-wake", [
      { body: wake, attempts: 1 },
      { body: { kind: "took", agentId: AGENT, at: Date.now() }, attempts: 1 },
    ]);
    await SessionQueue.consumeWakes(workerEnv(), batch);
    expect(outcomes).toEqual([
      { acked: true, retried: null },
      { acked: true, retried: null },
    ]);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "wake", session: id, agent: { login: "mona/scout" } },
    });
  });

  it("githost-wake: wakes it for a stranger, and reads a message with fields besides its own", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const { batch, outcomes } = batchOf("githost-wake", [
      {
        body: {
          kind: "wake",
          agentId: AGENT,
          authors: [ACCOUNTS.stranger],
          writers: [ACCOUNTS.person],
          reasons: ["mention"],
          at: Date.now(),
        },
        attempts: 1,
      },
    ]);
    await SessionQueue.consumeWakes(workerEnv(), batch);
    expect(outcomes).toEqual([{ acked: true, retried: null }]);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "wake", session: id },
    });
    expect(await newest()).toMatchObject({ wokenBy: ACCOUNTS.stranger });
  });

  it("keeps a message it can't read for the auth that can, which a deploy brings some seconds after repo", async () => {
    await world();
    const id = await started();
    const unread = {
      ...moveOf(id, 1, "running"),
      state: "a state yet to come",
    };
    for (const [attempts, delay] of [
      [1, 2],
      [2, 10],
      [3, 30],
    ] as const) {
      const { batch, outcomes } = batchOf("githost-session-moved", [
        { body: unread, attempts },
        { body: { kind: "a kind yet to come", agentId: AGENT }, attempts },
      ]);
      await SessionQueue.consumeSessionMoves(workerEnv(), batch);
      expect(outcomes).toEqual([
        { acked: false, retried: delay },
        { acked: false, retried: delay },
      ]);
    }
    expect(await newest()).toMatchObject({ state: "starting" });
  });

  it("retries what may pass (a throttle too) after 2, 10, then 30 s; acks a refusal that will answer the same", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "asleep"));
    const wake: Inbound.WakeMessage = {
      kind: "wake",
      agentId: AGENT,
      authors: [ACCOUNTS.person],
      reasons: ["mention"],
      at: Date.now(),
    };
    for (const [attempts, delay] of [
      [1, 2],
      [2, 10],
      [3, 30],
      [7, 30],
    ] as const) {
      await nextEnqueue("down");
      const { batch, outcomes } = batchOf("githost-wake", [
        { body: wake, attempts },
      ]);
      await SessionQueue.consumeWakes(workerEnv(), batch);
      expect(outcomes).toEqual([{ acked: false, retried: delay }]);
    }
    // A throttle or a timeout may pass later: retried, not acked.
    for (const status of [429, 408]) {
      await nextEnqueue({ status });
      const throttled = batchOf("githost-wake", [{ body: wake, attempts: 1 }]);
      await SessionQueue.consumeWakes(workerEnv(), throttled.batch);
      expect(throttled.outcomes, String(status)).toEqual([
        { acked: false, retried: 2 },
      ]);
    }
    // Another 4xx answers the same next time: acked.
    await nextEnqueue({ status: 422 });
    const invalid = batchOf("githost-wake", [{ body: wake, attempts: 1 }]);
    await SessionQueue.consumeWakes(workerEnv(), invalid.batch);
    expect(invalid.outcomes).toEqual([{ acked: true, retried: null }]);
    // A runner that refuses is a skip, acked.
    await nextEnqueue({ refuse: "sessions-full" });
    const refused = batchOf("githost-wake", [{ body: wake, attempts: 1 }]);
    await SessionQueue.consumeWakes(workerEnv(), refused.batch);
    expect(refused.outcomes).toEqual([{ acked: true, retried: null }]);
    // An agent with no Account answers 404: acked.
    const gone = batchOf("githost-session-moved", [
      {
        body: { ...moveOf(id, 2, "running"), agentId: 2 ** 40 + 99 },
        attempts: 1,
      },
      { body: moveOf(id, 2, "running"), attempts: 1 },
    ]);
    await SessionQueue.consumeSessionMoves(workerEnv(), gone.batch);
    expect(gone.outcomes).toEqual([
      { acked: true, retried: null },
      { acked: true, retried: null },
    ]);
    expect(await newest()).toMatchObject({ state: "running" });
  });
});

// ---- Each route's calls, counted at the bindings, against its row's `subrequests`.

function ceiling(key: string): number {
  const route = ACCOUNT_ROUTES.find((r) => r.method + " " + r.path === key);
  if (route === undefined) throw new Error("no route " + key);
  return route.subrequests;
}

/** A namespace that counts each object's fetch. */
function counting(
  namespace: DurableObjectNamespace,
  calls: string[],
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, key): unknown {
            if (key !== "fetch") {
              const value: unknown = Reflect.get(stub, key);
              return value;
            }
            return (...args: Parameters<typeof stub.fetch>) => {
              calls.push(name);
              return stub.fetch(...args);
            };
          },
        });
    },
  });
}

/** A bearer's seal, opened as the edge opens it. */
async function open(bearer: string) {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(
    new Request("https://x/", {
      headers: { Authorization: "Bearer " + bearer },
    }),
    { keys, self: "auth" },
  );
  if (opened === undefined) throw new Error("the seal didn't open");
  return opened;
}

/** Run an op at the agent as `bearer`, every call it makes to a Domain counted. */
async function counted(
  bearer: string,
  run: (access: Account.ContextAccess) => unknown,
): Promise<string[]> {
  const calls: string[] = [];
  const caller = await callerOf(bearer);
  await inAccount(AGENT, async (context) => {
    const countedEnv: Env = {
      ...context.env,
      AccountDomain: counting(context.env.AccountDomain, calls),
      TenantDomain: counting(context.env.TenantDomain, calls),
      InboxDomain: counting(context.env.InboxDomain, calls),
      RepoDomain: counting(context.env.RepoDomain, calls),
      RunnerQueueDomain: counting(context.env.RunnerQueueDomain, calls),
      KeysDomain: counting(context.env.KeysDomain, calls),
    };
    await run({
      context: { ...context, env: countedEnv },
      caller,
      rid: "test",
      admitted: { onlyAsAdmin: false, reason: undefined },
    });
  });
  return calls;
}

/** `owner/site` in the directory, and how its Repo says transcripts are kept. */
const SITE = 900;
async function site(
  how: { days: number | null; error?: string; owner?: number } | "down",
): Promise<string> {
  const ownerId = (how === "down" ? undefined : how.owner) ?? ACCOUNTS.person;
  const owner = await env.directory
    .prepare("SELECT login FROM accounts WHERE id = ?")
    .bind(ownerId)
    .first<{ login: string }>();
  await env.directory
    .prepare(
      "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) " +
        "VALUES (?, ?, 'site', 'site', 0, 'ready', 0) RETURNING id",
    )
    .bind(SITE, ownerId)
    .all();
  await runInDurableObject(
    env.RepoDomain.getByName("r" + String(SITE)),
    async (_instance, state) => {
      await state.storage.deleteAll();
      if (how === "down") await state.storage.put("down", true);
      else {
        if (how.days !== null)
          await state.storage.put("transcriptDays", how.days);
        if (how.error !== undefined)
          await state.storage.put("configError", how.error);
      }
    },
  );
  return (owner?.login ?? "") + "/site";
}

describe("how a session's transcript is kept", () => {
  const keptOf = (session: string): Promise<number | null | undefined> =>
    inAccount(
      AGENT,
      (c) =>
        TranscriptSql.select(c.sql, { accountId: AGENT, session })?.keepDays,
    );
  const appendAs = async (session: string): Promise<unknown> =>
    await inAccount(AGENT, async (context) => {
      const opened = await open(await runnerSeal("r1", "person"));
      return await TranscriptOps.appendTranscript(
        {
          context,
          caller: { kind: "claims", opened },
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
        },
        session,
        new URLSearchParams({ start: "0" }),
        new TextEncoder().encode("{}\n").buffer,
        Date.now(),
      );
    });

  it("off in the goal's repository: the job says so, and nothing is taken, even after it ends", async () => {
    await world();
    const repo = await site({ days: 0 });
    const id = await started({ goal: { repo, number: 7 } });
    expect(field((await jobs()).at(-1), "spec", "transcripts")).toBe(false);
    expect(await appendAs(id)).toEqual({ refused: "closed" });
    await move(moveOf(id, 1, "ended"));
    await inAccount(AGENT, async (c) => {
      const mark = TranscriptSql.selectRetention(c.sql, AGENT);
      if (mark !== undefined)
        await TranscriptOps.retain(c, mark.generation, Date.now() + 1000);
    });
    expect(await appendAs(id)).toEqual({ refused: "closed" });
  });

  it("its days, its default, or a repository that doesn't exist", async () => {
    await world();
    const repo = await site({ days: 7 });
    const id = await started({ goal: { repo, number: 7 } });
    expect(await keptOf(id)).toBe(7);
    expect(field((await jobs()).at(-1), "spec", "transcripts")).toBeUndefined();
    expect(await appendAs(id)).toEqual({ bytes: 3, final: false });
    expect(await keptOf(id)).toBe(7);
    await world();
    await site({ days: null });
    expect(await keptOf(await started({ goal: { repo, number: 7 } }))).toBe(
      undefined,
    );
    await world();
    expect(await keptOf(await started())).toBe(undefined);
  });

  it("a renewed session without a new goal keeps its setting", async () => {
    await world();
    const repo = await site({ days: 0 });
    const id = await started({ goal: { repo, number: 7 } });
    await move(moveOf(id, 1, "running"));
    const next = await started({ fresh: true, goal: null });
    expect(await keptOf(next)).toBe(0);
    expect(field((await jobs()).at(-1), "spec", "transcripts")).toBe(false);
  });

  it("a resumed conversation that kept none still keeps none, whatever its new goal's repository says", async () => {
    await world();
    const repo = await site({ days: 0 });
    const id = await started({ goal: { repo, number: 7 } });
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    await site({ days: 30 });
    const next = await started({ resume: true, goal: { repo, number: 8 } });
    expect(field((await jobs()).at(-1), "spec", "resumes")).toBe(id);
    expect(await keptOf(next)).toBe(0);
  });

  for (const [how, runner] of [
    ["by its owner's choice", null],
    ["by name", "githost"],
  ] as const)
    it(`an agent moved off its computer ${how} keeps none still, and its role, in a new conversation`, async () => {
      await world();
      const repo = await site({ days: 0 });
      const role = { program: "mona/program", role: "scout" };
      const id = await started({ goal: { repo, number: 7 }, role });
      await move(moveOf(id, 1, "running"));
      await move(moveOf(id, 2, "ended", { why: "stopped" }));
      await runInDurableObject(
        env.KeysDomain.getByName("a" + String(ACCOUNTS.person)),
        async (_i, state) => {
          await state.storage.put("kept", { kept: true });
        },
      );
      if (runner === null)
        await inAccount(ACCOUNTS.person, (c) => {
          PlaceSql.set(
            c.sql,
            AGENT,
            { place: "githost", runner: null },
            { id: ACCOUNTS.person, at: Date.now() },
          );
        });
      const next = await started({ resume: true, goal: null, runner });
      const session = await newest();
      expect(session).toMatchObject({
        id: next,
        resumes: null,
        guide: { role: "scout" },
      });
      expect(field(session, "runner")).not.toBe("r1");
      expect(await keptOf(next)).toBe(0);
    });

  it("only the agent's owner's repository decides: another's that says off changes nothing", async () => {
    await world();
    const repo = await site({ days: 0, owner: ACCOUNTS.admin });
    const id = await started({ goal: { repo, number: 7 } });
    expect(field((await jobs()).at(-1), "spec", "transcripts")).toBeUndefined();
    expect(await appendAs(id)).toEqual({ bytes: 3, final: false });
  });

  it("a config that doesn't parse refuses the start, naming the line", async () => {
    await world();
    const repo = await site({ days: null, error: "line 2: an empty value" });
    const answer = await start({ goal: { repo, number: 7 } });
    expect(answer.status).toBe(422);
    expect(text(answer.body, "message")).toContain("line 2: an empty value");
    expect(await jobs()).toEqual([]);
  });

  it("a repository that doesn't answer refuses the start, and nothing is recorded", async () => {
    await world();
    const repo = await site("down");
    const answer = await start({ goal: { repo, number: 7 } });
    expect(answer.status).toBe(503);
    expect(await jobs()).toEqual([]);
    expect(
      await inAccount(AGENT, (c) => SessionSql.selectLive(c.sql, AGENT)),
    ).toBeUndefined();
  });
});

describe("each route's calls, within its row", () => {
  it("a site administrator in the chain, no longer a member: the owner's Tenant, its own Account's check, then the owner's pick, the home and the runner", async () => {
    await world();
    // The worst a guard asks: the chain's membership (1), then the administrator's check (1).
    await setChain("agent", ["admin"]);
    await allowOnLaptop(ACCOUNTS.admin);
    const repo = await site({ days: null });
    const admin = await seal("admin");
    const self = "a" + String(ACCOUNTS.admin);
    const owner = "a" + String(ACCOUNTS.person);
    const runner = "rr1";
    const home = "t" + String(ACCOUNTS.person);
    let id = "";
    const runs: readonly [
      string,
      (a: Account.ContextAccess) => Promise<unknown>,
      readonly string[],
    ][] = [
      [
        "POST /session",
        async (a) => {
          const goal = { repo, number: 7 };
          const role = { role: "lead", program: "mona/program" };
          id =
            (
              await SessionOps.startSession(
                a,
                startBody({ goal, role }),
                Date.now(),
              )
            ).id ?? "";
        },
        // The goal's repository and the role's program: each its id from the directory (not a
        // Domain's call), then its Repo (the program's only asked whether the guide may be read).
        // Its runner hears from its queue.
        [home, self, "r" + String(SITE), "r" + String(PROGRAM), owner],
      ],
      [
        "PUT /session/goal",
        async (a) => {
          await SessionOps.setGoal(
            a,
            { goal: { repo, number: 8 }, message: "go" },
            Date.now(),
          );
        },
        // Its repository, asked whether the agent can open it.
        [home, self, "r" + String(SITE), runner],
      ],
      [
        "PUT /session/role",
        async (a) => {
          await SessionOps.setRole(
            a,
            { role: { role: "lead", program: "mona/program" } },
            Date.now(),
          );
        },
        // Whether it may be read; the read, and an asleep session's wake, are its queue's.
        [home, self, "r" + String(PROGRAM)],
      ],
      [
        "POST /session/wake",
        (a) => SessionOps.wakeSession(a, Date.now()),
        [home, self, runner],
      ],
      [
        "DELETE /session",
        (a) => SessionOps.endSession(a, Date.now()),
        [home, self, home, runner],
      ],
      [
        "PUT /stop",
        async (a) => {
          await SessionOps.stopAgent(a, { now: Date.now(), why: "" });
        },
        [home, self, home, runner],
      ],
      [
        "DELETE /stop",
        (a) => SessionOps.liftStop(a, Date.now()),
        [home, self, home],
      ],
    ];
    for (const [key, run, expected] of runs) {
      if (key === "PUT /session/goal") await move(moveOf(id, 1, "asleep"));
      const calls = await counted(admin, run);
      expect(calls, key).toEqual(expected);
      // Not made here: the directory's (D1), an agent with no budget of its own asking its chain
      // again for the budget above (at most 7, counted in spend.test.ts), and an agent recasting
      // reading its own grant (1, #236): its check, that, and the guide's.
      // Nor one that runs on githost when its computer is off or full, asking that computer's queue and
      // its owner for the container (2, place.test.ts).
      const d1 =
        {
          "POST /session": 2 + 7 + 2,
          // A move in the wake's place, for one asleep on a computer that's gone (githost#237): the
          // starter's login (the directory 1), their standing (2), the owner's pick, the gone
          // computer's queue, githost's container and its person told (1 each), less the wake: 6 more.
          "POST /session/wake": 7 + 6,
          "PUT /session/goal": 1,
          "PUT /session/role": 1 + 1,
        }[key] ?? 0;
      expect(calls.length + d1, key).toBe(ceiling(key));
    }
  });

  it("the consumers' and the readers' routes: none, the Inbox's asleep queued, but its list's, which asks a sleeping agent's computer whether it's there", async () => {
    await world();
    const id = await started();
    const service = (purpose: string): Promise<string> =>
      serviceSeal("auth", purpose, { for: AGENT });
    const person = await seal("person");
    const runs: readonly [
      string,
      string,
      (a: Account.ContextAccess) => unknown,
    ][] = [
      [
        "POST /session/moved",
        await service("runner-queue/moved"),
        (a) => SessionOps.sessionMoved(a, moveOf(id, 1, "asleep"), Date.now()),
      ],
      [
        "POST /session/wake-check",
        await service("inbox/wake"),
        (a) =>
          SessionOps.wakeCheck(
            a,
            {
              authors: [ACCOUNTS.person],
              at: Date.now(),
            },
            Date.now(),
          ),
      ],
      [
        "POST /session/covered",
        await service("inbox/wake"),
        (a) => SessionOps.covered(a, {}),
      ],
      [
        "POST /session/heard",
        await service("inbox/wake"),
        (a) => SessionOps.sessionHeard(a, { at: Date.now() }),
      ],
      ["GET /session", person, (a) => SessionOps.getSession(a)],
      [
        "GET /session/list",
        person,
        (a) => SessionOps.listSessions(a, new URLSearchParams()),
      ],
      [
        "GET /session/token",
        await runnerSeal("r1", "person"),
        (a) => SessionOps.sessionToken(a, id, Date.now()),
      ],
    ];
    for (const [key, bearer, run] of runs) {
      const calls = await counted(bearer, run);
      expect(calls, key).toEqual(key === "GET /session/list" ? ["rr1"] : []);
      expect(calls.length, key).toBeLessThanOrEqual(ceiling(key));
    }
    // A move that isn't to asleep, or not newer, calls nothing either.
    const moved = await counted(await service("runner-queue/moved"), (a) =>
      SessionOps.sessionMoved(a, moveOf(id, 1, "running"), Date.now()),
    );
    expect(moved).toEqual([]);
  });
});

describe("an agent's machine (program#394)", () => {
  const open = async (
    as: FixtureAccount | "agent",
    path = "/machine/ls?path=",
  ): Promise<{ status: number; type: unknown }> => {
    const answer = await call(AGENT, await seal(as), "GET", path, null).catch(
      () => ({ status: 0, body: null }),
    );
    return { status: answer.status, type: field(answer.body, "type") };
  };

  it("says what holds a start, and names a person's machine to that person alone", async () => {
    await world();
    await started();
    const heldOn = async (ask: unknown): Promise<unknown> => {
      const kept = await call(
        AGENT,
        await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
        "PUT",
        "/session/machine-ask",
        { ask },
      );
      expect(kept.status, JSON.stringify(kept.body)).toBe(204);
      const answer = await call(
        AGENT,
        await seal("person"),
        "GET",
        "/machine/ls?path=",
        null,
      );
      expect(answer).toMatchObject({ status: 409, body: { type: "starting" } });
      return field(answer.body, "held");
    };
    const garden = {
      account: ACCOUNTS.person,
      on: "codespace",
      reason: "sign-in",
      runner: { name: "fuzzy-garden-7x9", displayName: "garden" },
      at: Date.now(),
    };
    expect(await heldOn(garden)).toEqual({
      on: "codespace",
      reason: "sign-in",
      mine: true,
      machine: { name: "fuzzy-garden-7x9", displayName: "garden" },
    });
    // Someone else's: whoever opens the page learns that it waits, and neither where nor whose it is.
    expect(await heldOn({ ...garden, account: ACCOUNTS.stranger })).toEqual({
      on: "codespace",
      reason: "sign-in",
      mine: false,
      machine: null,
    });
    const studio = {
      ...garden,
      on: "computer",
      reason: "full",
      runner: { name: "studio", displayName: "studio" },
    };
    expect(await heldOn(studio)).toMatchObject({
      on: "computer",
      reason: "full",
      machine: { displayName: "studio" },
    });
    // Nothing holds it: it's only starting.
    expect(await heldOn(null)).toBeUndefined();
  });

  it("opens only for a person who may steer it, only while it runs, and records each arrival", async () => {
    await world();
    const id = await started();
    // Starting: no machine to open yet, and it isn't asleep, so nothing offers to wake it.
    expect(await open("person")).toMatchObject({
      status: 409,
      type: "starting",
    });
    await move(moveOf(id, 1, "running"));
    // Nobody else's, and never the agent's own.
    expect((await open("stranger")).status).toBe(404);
    expect((await open("agent")).status).toBe(404);
    // Its person: carried to the runner's queue (the test's stand-in answers 204), its answer as it came.
    expect((await open("person")).status).toBe(204);
    const acts = await inAccount(AGENT, (c) =>
      AuditSql.selectAfter(c.sql, 0, 50)
        .map((r) => r.entry)
        .filter((e) => e.what === "machine"),
    );
    expect(
      acts.map((e) => [e.who?.id, e.after?.["op"], e.after?.["session"]]),
    ).toEqual([[ACCOUNTS.person, "open", id]]);
    // A file read to show it isn't recorded; nor is a path, ever.
    await open("person", "/machine/file?path=notes%2Fsecret.md");
    const after = await inAccount(AGENT, (c) =>
      AuditSql.selectAfter(c.sql, 0, 50).filter(
        (r) => r.entry.what === "machine",
      ),
    );
    expect(after).toHaveLength(1);
    expect(JSON.stringify(after)).not.toContain("secret");
  });

  it("carries a file's digest from the page to the runner's queue, so the door can check the bytes", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const digest = "sha-256=:EUvRUfj7DFhkLSFw2krn18V5dyYKwsyJBTBsq2sqyrw=:";
    const res = await SessionClient.machine(
      { AccountDomain: env.AccountDomain, token: await seal("person") },
      { accountId: AGENT },
      "file",
      new Request("https://web/-/machine/file?path=x", {
        method: "PUT",
        body: "234",
        headers: { "content-digest": digest },
      }),
      null,
    );
    expect(res.status).toBe(204);
    const put = (await sentTo(env.RunnerQueueDomain, "rr1")).filter((s) =>
      s.path.startsWith("/machine/file"),
    );
    expect(put.map((s) => [s.method, s.body, s.digest])).toEqual([
      ["PUT", "234", digest],
    ]);
  });

  it("names whoever asked as a commit's author, whatever the page said", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const body = { files: ["a"], message: "First" };
    const res = await SessionClient.machine(
      { AccountDomain: env.AccountDomain, token: await seal("person") },
      { accountId: AGENT },
      "commit",
      new Request(
        "https://web/-/machine/commit?path=shop&author_name=hubot&author_name=x&author_email=hubot%40example.com",
        { method: "PUT", body: JSON.stringify(body) },
      ),
      null,
    );
    expect(res.status).toBe(204);
    const sent = (await sentTo(env.RunnerQueueDomain, "rr1")).filter((s) =>
      s.path.startsWith("/machine/commit"),
    );
    expect(sent.map((s) => [s.method, s.body])).toEqual([["PUT", body]]);
    const search = new URL(sent[0]?.path ?? "", "https://queue").searchParams;
    expect(search.get("path")).toBe("shop");
    expect(search.getAll("author_name")).toEqual(["mona"]);
    expect(search.getAll("author_email")).toEqual([
      `${String(ACCOUNTS.person)}+mona@noreply.127.0.0.1`,
    ]);
    const acts = await inAccount(AGENT, (c) =>
      AuditSql.selectAfter(c.sql, 0, 50)
        .map((r) => r.entry)
        .filter((e) => e.what === "machine"),
    );
    expect(acts.map((e) => [e.who?.id, e.after?.["op"]])).toEqual([
      [ACCOUNTS.person, "change"],
    ]);
  });

  it("opens for a person in its chain, never a site administrator; on someone's Claude login, only for them", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await setChain("agent", ["stranger"]);
    await setMembers("person", [], ["stranger"]);
    // A site administrator may steer it, but never reaches in: its work and its keys are its person's.
    expect((await open("admin")).status).toBe(404);
    expect((await open("stranger")).status).toBe(204);
    // Who it's by is the Account's word alone: a caller naming someone else is carried as themselves, so a
    // machine holding that person's secrets refuses them (the engine's mayOpenHolding).
    const claimed = await env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    ).fetch("https://auth/machine/ls?path=", {
      headers: {
        Authorization: "Bearer " + (await seal("stranger")),
        "x-githost-by": String(ACCOUNTS.person),
      },
    });
    expect(claimed.status).toBe(204);
    const machineCalls = (await sentTo(env.RunnerQueueDomain, "rr1")).filter(
      (s) => s.path.startsWith("/machine/"),
    );
    expect(machineCalls.map((s) => s.by)).toEqual([
      String(ACCOUNTS.stranger),
      String(ACCOUNTS.stranger),
    ]);
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      SessionSql.setRemoteControl(state.storage.sql, AGENT, {
        by: ACCOUNTS.person,
        at: Date.now(),
      });
    });
    // On the person's login: its chain may steer it, but only the person opens it.
    expect(await open("stranger")).toMatchObject({
      status: 403,
      type: "machine-login-person-only",
    });
    expect((await open("person")).status).toBe(204);
  });

  it("says what listens in it on a `ports` token, to someone the machine rule lets in now", async () => {
    await world();
    // The token each of them asked gh's tunnel with, at their own Account.
    for (const as of ["stranger", "admin"] as const) await construct(as);
    for (const as of ["person", "stranger", "admin"] as const)
      await rawToken(as, "personal", as);
    const id = await started();
    const ask = async (
      by: number,
      ports?: boolean,
    ): Promise<{ status: number; body: unknown }> => {
      const { token } = await mintTunnelToken(
        env.SERVICE_KEYS,
        {
          purpose: "ports",
          accountId: AGENT,
          codespace: undefined,
          by,
          openedWith: "t-personal",
        },
        Date.now(),
      );
      const res = await stubOf("agent").fetch("https://auth/codespace/tunnel", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("api", "tunnel", { anonymous: true })),
        },
        body: JSON.stringify({ token, ports }),
      });
      return { status: res.status, body: await res.json() };
    };
    // Not up yet: nothing listens there, and nothing is asked of it.
    expect(await ask(ACCOUNTS.person, true)).toEqual({
      status: 200,
      body: { agentId: AGENT, by: ACCOUNTS.person, ports: [] },
    });
    await move(moveOf(id, 1, "running"));
    expect((await ask(ACCOUNTS.person)).body).toMatchObject({ ports: null });
    expect((await ask(ACCOUNTS.person, true)).body).toMatchObject({
      ports: [
        { port: 5173, program: "node", since: 1_700_000_000_000 },
        { port: 5432, program: null, since: null },
      ],
    });
    // Someone who may not open it, whatever their token says, is told nothing.
    expect((await ask(ACCOUNTS.stranger, true)).status).toBe(404);
    expect((await ask(ACCOUNTS.admin, true)).status).toBe(404);
    const asked = (await sentTo(env.RunnerQueueDomain, "rr1")).filter(
      (s) => s.path === "/machine/ports",
    );
    expect(asked.map((s) => s.by)).toEqual([String(ACCOUNTS.person)]);
    // Reading them is no visit to record.
    expect(
      await inAccount(AGENT, (c) =>
        AuditSql.selectAfter(c.sql, 0, 50).filter(
          (r) => r.entry.what === "machine",
        ),
      ),
    ).toEqual([]);
    // Unanswered isn't "none": it says so, and a refusal of its door's own is passed on.
    const refuse = async (status: number): Promise<void> => {
      await runInDurableObject(
        env.RunnerQueueDomain.getByName("rr1"),
        async (_i, state) => {
          await state.storage.put("portsRefuse", status);
        },
      );
    };
    await refuse(503);
    expect((await ask(ACCOUNTS.person, true)).status).toBe(502);
    await refuse(403);
    expect(await ask(ACCOUNTS.person, true)).toMatchObject({
      status: 403,
      body: { type: "status-403" },
    });
  });

  it("carries gh's tunnel on its connect token alone, for the person it names, as that person", async () => {
    await world();
    // The token each of them asked gh's tunnel with, at their own Account.
    for (const as of ["stranger", "admin"] as const) await construct(as);
    for (const as of ["person", "stranger", "admin"] as const)
      await rawToken(as, "personal", as);
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await setChain("agent", ["stranger"]);
    await setMembers("person", [], ["stranger"]);
    const relay = async (
      token: string,
      claim?: string,
    ): Promise<{ status: number; type: unknown }> => {
      const res = await stubOf("agent").fetch("https://auth/codespace/relay", {
        headers: {
          Authorization:
            "Bearer " +
            (claim ??
              (await serviceSeal("web", "tunnel", { anonymous: true }))),
          "x-githost-tunnel": token,
        },
      });
      const text = await res.text();
      const body: unknown = text === "" ? null : JSON.parse(text);
      return { status: res.status, type: field(body, "type") };
    };
    const tokenFor = async (
      by: number,
      purpose: "connect" | "ports" = "connect",
      agentId = AGENT,
    ): Promise<string> =>
      (
        await mintTunnelToken(
          env.SERVICE_KEYS,
          {
            purpose,
            accountId: agentId,
            codespace: undefined,
            by,
            openedWith: "t-personal",
          },
          Date.now(),
        )
      ).token;
    // Only web's claim for this route, and only a connect token for this agent: anything else, not found.
    expect(
      (await relay(await tokenFor(ACCOUNTS.person), await seal("person")))
        .status,
    ).toBe(403);
    expect((await relay("ght1.x.y")).status).toBe(404);
    expect((await relay(await tokenFor(ACCOUNTS.person, "ports"))).status).toBe(
      404,
    );
    expect(
      (await relay(await tokenFor(ACCOUNTS.person, "connect", AGENT + 1)))
        .status,
    ).toBe(404);
    // Someone the machine rule refuses now, whatever their token says: a site administrator.
    expect((await relay(await tokenFor(ACCOUNTS.admin))).status).toBe(404);
    // Its person, and a person of its chain: carried as themselves, and recorded as a shell by them.
    expect((await relay(await tokenFor(ACCOUNTS.person))).status).toBe(204);
    expect((await relay(await tokenFor(ACCOUNTS.stranger))).status).toBe(204);
    const sent = (await sentTo(env.RunnerQueueDomain, "rr1")).filter((s) =>
      s.path.startsWith("/machine/"),
    );
    expect(sent.map((s) => [s.path, s.by])).toEqual([
      ["/machine/tunnel", String(ACCOUNTS.person)],
      ["/machine/tunnel", String(ACCOUNTS.stranger)],
    ]);
    // On the person's login, the chain's tokens stop opening it.
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      SessionSql.setRemoteControl(state.storage.sql, AGENT, {
        by: ACCOUNTS.person,
        at: Date.now(),
      });
    });
    expect(await relay(await tokenFor(ACCOUNTS.stranger))).toMatchObject({
      status: 403,
      type: "machine-login-person-only",
    });
    // And the page's door never carries a tunnel.
    expect((await open("person", "/machine/tunnel")).status).toBe(404);
  });

  it("wakes an asleep agent's machine for a visit, never the agent: an open job, and nothing for one running", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const before = (await jobs()).length;
    const wake = async (as: FixtureAccount): Promise<number> =>
      (await call(AGENT, await seal(as), "POST", "/machine/wake", null)).status;
    // Running: its machine is up already.
    expect(await wake("person")).toBe(202);
    expect(await jobs()).toHaveLength(before);
    await move(moveOf(id, 2, "asleep"));
    expect(await wake("stranger")).toBe(404);
    expect(await wake("admin")).toBe(404);
    expect(await wake("person")).toBe(202);
    const sent = await jobs();
    expect(sent).toHaveLength(before + 1);
    expect(sent.at(-1)).toMatchObject({
      spec: { kind: "open", session: id, by: "mona" },
    });
    // Asleep, its machine may be up for a visit: the door answers whether it is.
    expect((await open("person")).status).toBe(204);
  });

  it("wakes no machine past a limit for the month, and says what machines may cost only to who may raise it", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "asleep"));
    const refused = (
      code: string,
      until: number | null = Date.UTC(2027, 0, 1),
    ): Promise<void> =>
      runInDurableObject(
        env.TenantDomain.getByName("t" + String(ACCOUNTS.person)),
        async (_i, state) => {
          await state.storage.put("refused", {
            message: "past $20.00",
            limit: {
              code,
              account: "mona",
              plan: null,
              setBy: "account",
              used: 21,
              included: 20,
              refusedAt: 20,
              until,
              page: "https://githost.test/settings/billing",
            },
          });
        },
      );
    await refused("machine_time_limit");
    const before = (await jobs()).length;
    const owner = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/machine/wake",
      null,
    );
    expect(owner).toMatchObject({
      status: 403,
      body: { type: "over-limit", planLimit: { used: 21 } },
    });
    expect(await jobs()).toHaveLength(before);
    // Somebody else who may open its machine, and the owner on a token that can't change the account.
    const said = async (bearer: string): Promise<unknown> => {
      const caller = await callerOf(bearer);
      return await inAccount(AGENT, async (context) => {
        try {
          await MachineLimitOps.requireRoomToWake(
            {
              context,
              caller,
              rid: "test",
              admitted: { onlyAsAdmin: false, reason: undefined },
            },
            ACCOUNTS.person,
          );
          return undefined;
        } catch (error) {
          return error;
        }
      });
    };
    for (const bearer of [
      await seal("agent"),
      await principalSeal("person", "fine-grained"),
    ])
      expect(await said(bearer)).toMatchObject({
        status: 403,
        type: "over-limit",
        code: "machine_time_limit",
        planLimit: undefined,
        message:
          "mona's cloud machines have reached their limit for the month, so none starts until January 1 (UTC), or until the limit is raised",
      });
    // At $0 it's still reached as the month turns, so no day is named (#974).
    await refused("machine_time_limit", null);
    expect(await said(await seal("agent"))).toMatchObject({
      message:
        "mona's cloud machines have reached their limit for the month, so none starts until the limit is raised",
    });
    // A plan's minutes are said whole.
    await refused("ci_minutes_limit");
    expect(await said(await seal("agent"))).toMatchObject({
      planLimit: { code: "ci_minutes_limit" },
    });
  });

  it("says there's no machine where there's no session, and lets a start that's on its way be (program#474, 1452)", async () => {
    await world();
    // No session at all: nothing to wake, so not "asleep", which a page would offer to wake.
    expect(await open("person")).toMatchObject({
      status: 409,
      type: "no-machine",
    });
    const id = await started();
    // Starting (opening its page may have woken it): Wake leaves it be, and the page says it's starting.
    expect(
      (await call(AGENT, await seal("person"), "POST", "/machine/wake", null))
        .status,
    ).toBe(202);
    expect(
      (await jobs()).filter((j) => JSON.stringify(j).includes('"kind":"open"')),
    ).toHaveLength(0);
    expect(await open("person")).toMatchObject({
      status: 409,
      type: "starting",
    });
    // Ended: no machine again.
    await move(moveOf(id, 1, "running"));
    await move(moveOf(id, 2, "ended", { why: "stopped" }));
    expect(await open("person")).toMatchObject({
      status: 409,
      type: "no-machine",
    });
  });
});

describe("a session on a person's own machine, beside the runners' (its plugin began it)", () => {
  const begin = async (): Promise<string> => {
    const r = await call(
      AGENT,
      await seal("agent"),
      "POST",
      "/session/machine",
      {
        nativeId: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
        machine: { id: "0b5e2a4c-6f1d", name: "Studio" },
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return text(r.body, "session");
  };
  const leave = async (session: string, how: "ended" | "away") => {
    const r = await call(
      AGENT,
      await seal("agent"),
      "POST",
      "/session/machine/end",
      { session, how },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(204);
  };
  const stop = async () => {
    const r = await call(
      AGENT,
      await seal("person"),
      "DELETE",
      "/session",
      null,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(204);
  };

  it("has no machine to open, and says so rather than seeming asleep (program#474, 1452)", async () => {
    await world();
    await begin();
    const answer = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/machine/ls?path=",
      null,
    );
    expect(answer.status).toBe(409);
    expect(field(answer.body, "type")).toBe("in-claude-code");
  });

  it("tells its home it started, slept, came back and ended", async () => {
    await world();
    const id = await begin();
    // The same conversation again, still running: nothing happened.
    expect(await begin()).toBe(id);
    const running = { state: "running", cause: null, last: null };
    expect(await toldRuns()).toEqual([running]);
    await leave(id, "away");
    expect(await begin()).toBe(id);
    await leave(id, "ended");
    expect(await toldRuns()).toEqual([
      running,
      { state: "asleep", cause: null, last: null },
      running,
      { state: "none", cause: "closed", last: id },
    ]);
  });

  it("begins within its declared rows, with one session kept or every one (#220)", async () => {
    await world();
    let cursors: { rowsRead: number; rowsWritten: number }[] = [];
    await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
      (instance, state) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account");
        const sql = instance.context?.sql ?? state.storage.sql;
        const exec = sql.exec.bind(sql);
        Object.defineProperty(sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]) => {
            const cursor = exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          },
        });
      },
    );
    const measured = async (): Promise<{ read: number; written: number }> => {
      cursors = [];
      const id = await begin();
      await leave(id, "ended");
      cursors = [];
      const again = await begin();
      const rows = {
        read: cursors.reduce((n, c) => n + c.rowsRead, 0),
        written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
      };
      await leave(again, "ended");
      return rows;
    };
    const one = await measured();
    await inAccount(AGENT, (c) => {
      for (let i = 0; i < Session.KEEP_SESSIONS + Session.PRUNE_SESSIONS; i++)
        endedSession(c, "kept-" + String(i), 10 + i);
    });
    const every = await measured();
    const declared = ACCOUNT_ROUTES.find(
      (r) => r.method === "POST" && r.path === "/session/machine",
    )?.rows;
    // The class floor (10 read, 1 written) is the token check's, counted here too.
    expect(every.read).toBeLessThanOrEqual((declared?.read ?? 0) + 10);
    expect(every.written).toBeLessThanOrEqual((declared?.written ?? 0) + 1);
    expect(one.read).toBeLessThanOrEqual(every.read);
  });

  it("sleeps once nothing has listened for a while, and runs again when its own window does", async () => {
    await world();
    const id = await begin();
    const heard = async (body: unknown) => {
      const r = await call(
        AGENT,
        await serviceSeal("auth", "inbox/wake", { for: AGENT }),
        "POST",
        "/session/heard",
        body,
      );
      expect(r.status, JSON.stringify(r.body)).toBe(204);
    };
    const t = Date.now();
    // Said of before it began: it's about the session before.
    await heard({ at: t - 60_000, gone: true });
    expect(await newest()).toMatchObject({ id, state: "running" });
    // A take after the silence wins, whichever arrives first.
    await heard({ at: t + 2_000 });
    await heard({ at: t + 1_000, gone: true });
    expect(await newest()).toMatchObject({ id, state: "running" });
    await heard({ at: t + 3_000, gone: true });
    expect(await newest()).toMatchObject({ id, state: "asleep" });
    // Something of the agent's listens, a window whose session hasn't begun say: this one is still closed.
    await heard({ at: Date.now() + 4_000 });
    expect(await newest()).toMatchObject({ id, state: "asleep" });
    await heard({ at: Date.now() + 5_000, window: true });
    expect(await newest()).toMatchObject({ id, state: "running" });
    // Its home hears the nap and the return as they were.
    expect((await toldRuns()).map((run) => run.state)).toEqual([
      "running",
      "asleep",
      "running",
    ]);
  });

  it("a runner's session is its runner's to say: silence changes nothing", async () => {
    await world();
    const id = await started();
    await move(moveOf(id, 1, "running"));
    const r = await call(
      AGENT,
      await serviceSeal("auth", "inbox/wake", { for: AGENT }),
      "POST",
      "/session/heard",
      { at: Date.now() + 1_000, gone: true },
    );
    expect(r.status).toBe(204);
    expect(await newest()).toMatchObject({ id, state: "running" });
  });

  it("isn't renewed from githost: it's refused in words, and goes on", async () => {
    await world();
    const id = await begin();
    expect(await start({ fresh: true })).toMatchObject({
      status: 422,
      body: { type: "on-machine" },
    });
    expect(await newest()).toMatchObject({ id, state: "running" });
    expect(await jobs()).toEqual([]);
  });

  it("running, refuses a start; left asleep, gives way to one", async () => {
    await world();
    const id = await begin();
    expect((await start()).status).toBe(409);
    await leave(id, "away");
    const next = await started();
    expect(await newest()).toMatchObject({ id: next, runner: "r1" });
    const read = await call(
      AGENT,
      await seal("person"),
      "GET",
      "/session/" + id,
      null,
    );
    expect(read.body).toMatchObject({ state: "ended", endedWhy: "renewed" });
    // The start delivered what waited, so its home has been told.
    const told = (
      await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
    ).flatMap((sent) => {
      const events = field(sent.body, "events");
      return Array.isArray(events) ? (events as readonly unknown[]) : [];
    });
    expect(told).toContainEqual(
      having({
        type: "account/run",
        state: "none",
        last: id,
        cause: "renewed",
      }),
    );
  });

  it("stopped, isn't what a start resumes; the goal and the folder stay those of the runner's session before it", async () => {
    await world();
    const goal = { repo: "mona/site", number: 9 };
    const first = await started({ goal });
    await move(moveOf(first, 1, "running"));
    await stop();
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    await begin();
    await stop();
    expect((await toldRuns()).at(-1)).toMatchObject({
      state: "none",
      cause: "stopped",
    });

    const removed = await call(AGENT, await seal("person"), "POST", "/remove", {
      path: "program/.git",
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(202);
    expect((await jobs()).at(-1)).toMatchObject({
      spec: { kind: "remove", session: first },
    });

    const again = await start({ resume: true, goal: null });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body).toMatchObject({ resumes: first, runner: "r1", goal });
  });

  it("keeps the goal across it for a plain start too", async () => {
    await world();
    const goal = { repo: "mona/site", number: 9 };
    const first = await started({ goal });
    await move(moveOf(first, 1, "running"));
    await move(moveOf(first, 2, "ended", { why: "stopped" }));
    await leave(await begin(), "ended");
    await started({ goal: null });
    expect(await newest()).toMatchObject({ goal });
  });

  it("ends revoked when its agent is, with no job sent to a runner", async () => {
    await world();
    const id = await begin();
    const revoked = await call(
      AGENT,
      await seal("person"),
      "POST",
      "/revoke",
      null,
    );
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    await inAccount(AGENT, async (c) => {
      await SessionOps.tellStop(c, { session: id, by: "mona" });
      expect(SessionSql.select(c.sql, { accountId: AGENT, id })).toMatchObject({
        state: "ended",
        endedWhy: "revoked",
      });
    });
    expect((await toldRuns()).at(-1)).toMatchObject({
      state: "none",
      cause: "revoked",
    });
    expect(await jobs()).toEqual([]);
  });
});
