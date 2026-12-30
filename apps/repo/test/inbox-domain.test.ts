// The Inbox Domain itself: every contract fixture replayed against it (the callee's half of
// test/inbox-client.test.ts), and the invariants its writes keep: unread counts, read marks,
// settling (fold, priority, net nothing, any order), mutes, readability, the device cap and the
// push-service allowlist, quiet hours, the list's order, the agents' channel and the wake.
//
// Each test builds its world through the Domain's own routes. The ports are fakes on the instance
// (as RepoDomain's tests set theirs): the clock, which a test moves past a settle window; the push
// service; the wake queue; and the Tenant reads. The actor queue runs by calling the alarm.
import type { SqlStorage } from "@cloudflare/workers-types";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import * as Asks from "../src/inbox/slots/asks.ts";
import * as PutAwayOps from "../src/inbox/blocked/put-away-ops.ts";
import assignedRead from "../migrations/slots/0014-assigned-read.sql";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  WebSocket,
} from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import goneMigration from "../migrations/gone/0001-gone.sql";
import type * as Ctx from "../src/inbox/inbox-context.ts";
import type { InboxDomain } from "../src/inbox/inbox-domain.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as BlockedOps from "../src/inbox/blocked/blocked-ops.ts";
import * as ChainSql from "../src/inbox/chain/chain-sql.ts";
import * as PushOps from "../src/inbox/push/push-ops.ts";
import * as PushSql from "../src/inbox/push/push-sql.ts";
import * as SlotsOps from "../src/inbox/slots/slots-ops.ts";
import * as ThreadsSql from "../src/inbox/threads/threads-sql.ts";
import * as WatchesSql from "../src/inbox/watches/watches-sql.ts";
import * as InboxClient from "../src/inbox/inbox-client.ts";
import type { Role } from "../src/repo/actions.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type * as Timeline from "../src/tenant/timeline/timeline.ts";
import { HttpError } from "@githost/lib/http-error";
import * as QueueSql from "@githost/lib/queue-sql";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import { declared, ownRowsOf, rowsIn, rowsOf } from "./rows-of.ts";
import {
  DELIVERY_LINES,
  INBOX_ROUTES,
  RECHECKED,
} from "../src/inbox/inbox-routes.ts";
import { isObject } from "../src/tenant/tenant-parse.ts";
import { deliveryOf } from "../src/inbox/inbox-json.ts";
import { armMark } from "../src/inbox/inbox-marks.ts";
import * as RetentionOps from "../src/inbox/retention/retention-ops.ts";
import * as SlotsSql from "../src/inbox/slots/slots-sql.ts";
import {
  DEVICES_FULL_MESSAGE,
  MAX_DEVICES,
  PUSH_SERVICE_MESSAGE,
} from "../src/inbox/inbox.ts";
import type { IssuerName, Principal } from "@githost/lib/claims";
import {
  ACCOUNTS,
  REPOS,
  type Account,
  type Caller,
  type Fixture,
} from "./fixtures/fixture.ts";
import { INBOX_FIXTURES } from "./fixtures/inbox.ts";
import { acting, withCollab } from "./fixtures/collab-world.ts";
import { addAccount } from "./directory.ts";
import type { D1Like } from "@githost/directory/d1";
import { answersFor, JOB_ID, MODS_ID, reads } from "@githost/directory/read";
import {
  goalMessageId,
  isWakeQueueMessage,
  overMessageId,
} from "@githost/lib/inbound";
import { noStanding } from "../src/tenant/reach/agent-standing.ts";
import * as HeldOps from "../src/inbox/held/held-ops.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const A = ACCOUNTS;

const LOGINS: Readonly<Record<Account, string>> = {
  person: "mona",
  stranger: "hubot",
  org: "octo-org",
  member: "lisa",
  newOrg: "new-org",
  agent: "mona-bot",
  orgAgent: "octo-bot",
};

const KEYS: Partial<Readonly<Record<IssuerName, string>>> = {
  auth: TEST_KEYS.authPrivate,
  repo: TEST_KEYS.repoPrivate,
  api: TEST_KEYS.apiPrivate,
};

/** The grant version auth seals for person's agent, and its home holds (the fake's default). */
const AGENT_VERSION = 3;

function principal(as: Account): Principal {
  const owner = as === "agent" ? A.person : as === "orgAgent" ? A.org : null;
  return {
    kind: owner === null ? "user" : "agent",
    id: A[as],
    login: LOGINS[as],
    owner,
    chain: [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: owner === null ? null : AGENT_VERSION,
  };
}

async function sealFor(caller: Caller): Promise<string | null> {
  switch (caller.kind) {
    case "anonymous":
    case "runner":
      return null;
    case "seal":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: principal(caller.as),
      });
    case "service": {
      const key = KEYS[caller.iss];
      if (key === undefined) throw new Error("no test key for " + caller.iss);
      return testSeal({
        iss: caller.iss,
        key,
        sub: {
          kind: "service",
          purpose: caller.purpose,
          ...(caller.for === null
            ? { anonymous: true as const }
            : { for: A[caller.for] }),
        },
      });
    }
  }
}

// ---- the fakes ----

interface Fake {
  /** Added to the real clock: a test moves time past a settle window by raising it. */
  skew: number;
  pushes: { readonly endpoint: string; readonly push: Ctx.Push }[];
  pushOutcome: Ctx.PushOutcome;
  wakes: Inbox.WakeMessage[];
  wakeThrows: boolean;
  /** Whether a budget covers the agent, as auth answers when the Inbox asks; and how often it asked. */
  covered: boolean;
  covers: number;
  coversOwed: number;
  /** What it asked auth about a budget. */
  coverAsked: Inbox.WakeMessage[];
  /** A repository the Tenant says no one reads (every pair on it left out). */
  readable: Map<number, boolean>;
  /** A pair's role, as `<repoId>:<accountId>`; any other pair on a readable repository is read. */
  /** By "repo:account"; null for none, and "read" when it isn't said. */
  roles: Map<string, Role | null>;
  readableThrows: boolean;
  /** A Tenant that doesn't answer. */
  downTenant: number | null;
  readableCalls: number;
  /** A repository's Tenant, when it isn't mona's; null: the directory hasn't the repository. */
  homes: Map<number, number | null>;
  /** Each roles call's body. */
  asked: Reach.RolesBody[];
  /** Who stands in an organization, as `<orgId>:<accountId>`; anyone else is no one there. */
  version: number;
  /** The agent has been revoked or retired, as its home holds it. */
  ended: boolean;
  /** Who stands in for each retired agent. */
  heirs: Map<number, number>;
  /** Who sent a message, as the directory says. */
  senders: Map<number, Inbox.Sender>;
  /** The forwarded call that fails, once. */
  forwardFails: boolean;
  /** Which forwarded calls the person's Inbox, as an agent's heir, refuses, as it does one it can't read (400). */
  forwardRefuses: (body: object) => boolean;
  /** Outside calls made, by port. */
  calls: string[];
  /** The questions each person closed by Done, at their repository's Tenant (tenant.closeQuestions). */
  readonly closed: object[];
  /** The timeline copies each home was sent (tenant.recordMessages). */
  recorded: { homeId: number; body: Timeline.RecordBody }[];
  /** What the Inbox told repositories their comments' mentions were heard. */
  mentionsHeard: { repoId: number; heard: readonly unknown[] }[];
  /** Starts asked of auth (githost#813), and whether the next send fails. */
  starts: unknown[];
  startFails: number;
  /** Each session's state on its runner's queue, by session (githost#229); "fails" throws. */
  runnerStates: Map<string, string>;
  /** Runs while the runner's queue is asked, before it answers (githost#229's race). */
  whileAsked: (() => Promise<void>) | undefined;
  /** recordMessages fails: as a home that's down (500) or refuses (404); null answers. */
  recordFails: number | null;
  /** The agent's home doesn't know it (403 `no-grant`). */
  unknown: boolean;
}

const freshFake = (): Fake => ({
  skew: 0,
  pushes: [],
  pushOutcome: { kind: "sent" },
  wakes: [],
  wakeThrows: false,
  covered: true,
  covers: 0,
  coversOwed: 0,
  coverAsked: [],
  readable: new Map(),
  roles: new Map(),
  readableThrows: false,
  downTenant: null,
  readableCalls: 0,
  homes: new Map(),
  asked: [],
  version: AGENT_VERSION,
  ended: false,
  heirs: new Map(),
  senders: new Map(),
  forwardFails: false,
  forwardRefuses: () => false,
  calls: [],
  closed: [],
  recorded: [],
  mentionsHeard: [],
  starts: [],
  startFails: 0,
  runnerStates: new Map(),
  whileAsked: undefined,
  recordFails: null,
  unknown: false,
});

let fake: Fake = freshFake();

/**
 * The tests' clock: fixed at a day past the wall clock when the file loads, and moved only by
 * `fake.skew`. On the wall clock, every alarm the Inbox set was due at once, and workerd ran it
 * beside the drain a test was running itself: on a loaded machine the two raced, and a test saw a
 * queue half drained. A day ahead, every alarm falls after
 * the run, so only a test's own drains (runQueue) run, and what's due never depends on the machine.
 */
const CLOCK = Date.now() + 86_400_000;
const now = (): number => CLOCK + fake.skew;

const ports: Ctx.Ports = {
  now,
  push: {
    async send(address, push) {
      fake.calls.push("push");
      fake.pushes.push({ endpoint: address.endpoint, push });
      return fake.pushOutcome;
    },
  },
  wake: {
    async send(message) {
      fake.calls.push("wake");
      if (fake.wakeThrows) throw new Error("the wake queue is down");
      if (message.kind === "cover") {
        fake.covers++;
        fake.coverAsked.push(message);
        fake.coversOwed++;
      } else fake.wakes.push(message);
    },
  },
  heir: {
    async of(_r, accountId) {
      fake.calls.push("heir");
      const id = fake.heirs.get(accountId);
      return id === undefined ? null : { id, login: LOGINS.person };
    },
    async sender(_r, accountId) {
      fake.calls.push("sender");
      return fake.senders.get(accountId) ?? null;
    },
    async deliver(accountId, body) {
      fake.calls.push("forward");
      if (fake.forwardFails) {
        fake.forwardFails = false;
        throw new Error("the heir's Inbox is down");
      }
      if (accountId === A.person && fake.forwardRefuses(body))
        throw new HttpError({
          status: 400,
          type: "contract",
          message: "not one this Inbox can read",
        });
      await InboxClient.forwardDeliveries(
        await forwardAccess("i" + String(accountId)),
        { accountId },
        body,
      );
    },
    async message(accountId, body) {
      fake.calls.push("forward");
      if (fake.forwardFails) {
        fake.forwardFails = false;
        throw new Error("the heir's Inbox is down");
      }
      if (accountId === A.person && fake.forwardRefuses(body))
        throw new HttpError({
          status: 400,
          type: "contract",
          message: "not one this Inbox can read",
        });
      return InboxClient.forwardMessage(
        await forwardAccess("i" + String(accountId)),
        { accountId },
        body,
      );
    },
  },
  starts: {
    async send(message) {
      if (fake.startFails > 0) {
        fake.startFails--;
        throw new Error("the queue is down");
      }
      fake.starts.push(message);
    },
  },
  asker: {
    async answered(personId, body) {
      fake.calls.push("answered");
      await InboxClient.answered(
        await forwardAccess("i" + String(personId)),
        { accountId: personId },
        body,
      );
    },
  },
  held: {
    async answersFor(r, agent, recipient) {
      fake.calls.push("answersFor");
      return answersFor(r, agent, recipient);
    },
    async take(agent) {
      fake.calls.push("held");
      await InboxClient.held(await forwardAccess("i" + String(agent)), {
        accountId: agent,
      });
    },
  },
  repo: {
    async mentionsHeard(repoId, heard) {
      fake.mentionsHeard.push({ repoId, heard });
    },
  },
  runner: {
    async sessionState(runner, session) {
      fake.calls.push("sessionState " + runner);
      const state = fake.runnerStates.get(session);
      const meanwhile = fake.whileAsked;
      fake.whileAsked = undefined;
      if (meanwhile !== undefined) await meanwhile();
      if (state === "fails") throw new Error("the runner's queue is down");
      return state;
    },
  },
  tenant: {
    async ofRepos(_r, repoIds) {
      fake.calls.push("ofRepos");
      return new Map(
        repoIds.flatMap((id): [number, number][] => {
          const home = fake.homes.get(id);
          return home === null ? [] : [[id, home ?? A.person]];
        }),
      );
    },
    async standing(_homeId, accountId) {
      fake.calls.push("standing");
      if (fake.unknown) noStanding();
      return {
        accountId,
        version: fake.version,
        ended: fake.ended,
        stopped: null,
        stoppedBy: null,
        resumedAt: null,
        retiredAt: null,
      };
    },
    async closeQuestions(tenantId, accountId, body) {
      await Promise.resolve();
      fake.closed.push({ tenantId, accountId, ...body });
    },
    async recordMessages(homeId, body) {
      if (fake.recordFails !== null)
        throw new HttpError({
          status: fake.recordFails,
          type: "fake",
          message: "the home answered " + String(fake.recordFails),
        });
      fake.recorded.push({ homeId, body });
      return { recorded: body.messages.length };
    },
    async roles(tenantId, body) {
      fake.calls.push("roles");
      fake.readableCalls++;
      fake.asked.push(body);
      if (fake.readableThrows || tenantId === fake.downTenant)
        throw new Error("the Tenant is down");
      return {
        roles: body.repos
          .filter((repoId) => fake.readable.get(repoId) ?? true)
          .flatMap((repoId) =>
            body.accounts.flatMap((accountId) => {
              const role = fake.roles.get(
                String(repoId) + ":" + String(accountId),
              );
              return role === null
                ? []
                : [{ repoId, accountId, role: role ?? ("read" as const) }];
            }),
          ),
      };
    },
  },
};

/** repo's claim on another Inbox's forwarded routes, as the port signs it. */
async function forwardAccess(name: string): Promise<Inbox.DomainAccess> {
  return {
    InboxDomain: { getByName: () => stubOf(name) },
    token: (await sealFor(repoSvc("forward"))) ?? "",
  };
}

const inboxName = (as: Account): string => "i" + String(A[as]);
/**
 * An Inbox's stub whose every request first gives the object the test's ports. workerd evicts an
 * object that's been idle a while (one holding only a hibernating socket, for one), and the one it
 * starts in its place has the real ports: the wall clock, real pushes and wakes. Alone, a test rarely
 * waited that long; with four suites on one machine it did, and a delivery settled on the wall clock
 * while the test moved the fake one.
 */
const stubOf = (name: string): DurableObjectStub => {
  const stub = env.InboxDomain.getByName(name);
  return new Proxy(stub, {
    get(target, key, receiver): unknown {
      if (key !== "fetch") {
        const kept: unknown = Reflect.get(target, key, receiver);
        return kept;
      }
      return async (...args: Parameters<DurableObjectStub["fetch"]>) => {
        await withFakes(name);
        return target.fetch(...args);
      };
    },
  });
};

async function withFakes(name: string): Promise<void> {
  await runInDurableObject(
    env.InboxDomain.getByName(name),
    (d: InboxDomain) => {
      d.ports = ports;
      if (d.context !== undefined) d.context.ports = ports;
    },
  );
}

async function call(
  object: string,
  method: string,
  path: string,
  caller: Caller,
  body: unknown = null,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  const seal = await sealFor(caller);
  return stubOf(object).fetch("https://inbox.local" + path, {
    method,
    headers: {
      ...headers,
      ...(seal === null ? {} : { Authorization: "Bearer " + seal }),
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
}

/** A call that must succeed; its JSON answer, or null for 204. */
async function ok(
  object: string,
  method: string,
  path: string,
  caller: Caller,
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

const auth = (purpose: string): Caller => ({
  kind: "service",
  iss: "auth",
  purpose,
  for: null,
});
const repoSvc = (purpose: string): Caller => ({
  kind: "service",
  iss: "repo",
  purpose,
  for: null,
});
const as = (who: Account): Caller => ({ kind: "seal", as: who });

/** The person's seal carrying a fine-grained token over these repositories. */
async function tokenSeal(
  repos: readonly number[] | "all",
  scopes: Readonly<Record<string, "read" | "write">> = { metadata: "read" },
  who: Account = "person",
): Promise<string> {
  return testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      ...principal(who),
      token: {
        id: "t1",
        scopes,
        repos,
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    },
  });
}

/** `who`, an agent, looks in its own Inbox on a credential that says who's above it. */
async function chainOf(
  name: string,
  c: Inbox.Chain,
  who: "agent" | "orgAgent" = "agent",
): Promise<void> {
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      ...principal(who),
      owner: c.owner,
      chain: c.chain,
      grantVersion: AGENT_VERSION + c.version,
    },
  });
  // Its home holds the same version while it calls.
  fake.version = AGENT_VERSION + c.version;
  const res = await stubOf(name).fetch("https://inbox.local/threads/count", {
    headers: { Authorization: "Bearer " + seal },
  });
  fake.version = AGENT_VERSION;
  expect(res.status).toBe(200);
  await res.text();
}

/** A GET on a fine-grained token narrowed to these repositories; its JSON answer. */
async function tokenGet(
  object: string,
  path: string,
  repos: readonly number[] | "all",
  scopes?: Readonly<Record<string, "read" | "write">>,
): Promise<unknown> {
  const res = await stubOf(object).fetch("https://inbox.local" + path, {
    headers: { Authorization: "Bearer " + (await tokenSeal(repos, scopes)) },
  });
  expect(res.status, path).toBe(200);
  return res.json();
}

/**
 * Drain the Inbox's queue as it stands at the fake clock: run its alarm until nothing is due, so a
 * test waits on the work, never on a count of runs. A message a run left to retry (a call that
 * failed, as one can under a full run's load) is brought due by moving the clock to it; one a drain
 * running beside this one holds is waited for. Never past MAX_RUNS.
 */
async function runQueue(name: string): Promise<void> {
  const MAX_RUNS = 60;
  for (let i = 0; i < MAX_RUNS; i++) {
    await runInDurableObject(stubOf(name), (d: InboxDomain) => {
      // Given again each run: an evicted Inbox comes back with the real ports (stubOf).
      d.ports = ports;
      return d.alarm();
    });
    const left = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) => {
        const at = now();
        const { sql } = state.storage;
        const next = QueueSql.nextDue(sql);
        const retry = sql
          .exec<{ at: number | null }>(
            "SELECT MIN(scheduled) AS at FROM actor_queue WHERE attempts > 0",
          )
          .one().at;
        const claimed = QueueSql.memory(sql).running !== undefined;
        return { due: next !== null && next <= at, retry, claimed, now: at };
      },
    );
    if (left.retry !== null && left.retry > left.now)
      fake.skew += left.retry - left.now;
    else if (left.claimed) await new Promise((r) => setTimeout(r, 10));
    else if (!left.due) {
      // The wake consumer's part: a budget that covers the agent lets the lines in.
      if (fake.coversOwed === 0) return;
      fake.coversOwed = 0;
      if (fake.covered) await ok(name, "POST", "/let-in", auth("let-in"));
    }
  }
}

/** The wakes said, without the word that nothing listens any more (its own test has that). */
const said = (): Inbox.WakeMessage[] =>
  fake.wakes.filter((m) => m.kind !== "gone");

/** Move the clock past every settle window, then run the queue. */
async function settle(name: string, ms = 10 * 60_000): Promise<void> {
  fake.skew += ms;
  await runQueue(name);
}

async function fresh(who: Account): Promise<string> {
  const name = inboxName(who);
  await withFakes(name);
  await ok(name, "DELETE", "/", auth("delete"));
  await ok(name, "POST", "/", auth("construct"), { accountId: A[who] });
  return name;
}

const personRepo: Inbox.RepoRef = {
  repoId: REPOS.personRepo,
  tenantId: A.person,
  visibility: "public",
};

/** A delivery on issue `n` of `repo`, its state in facets (or none). */
function delivery(
  n: number,
  over: Partial<Inbox.Delivery> & { readonly event: string },
): Inbox.Delivery {
  return {
    repo: personRepo,
    subject: {
      type: "Issue",
      number: n,
      title: "Issue " + String(n),
      url: "/repos/" + String(REPOS.personRepo) + "/issues/" + String(n),
    },
    reason: "mention",
    involved: null,
    actor: { accountId: A.stranger, kind: "User", ownerId: null },
    retiredMentionId: null,
    watch: null,
    state: null,
    look: false,
    admin: false,
    at: 1_700_000_000_000 + n,
    ...over,
  };
}

const deliver = (name: string, d: Inbox.Delivery): Promise<unknown> =>
  ok(name, "POST", "/deliver", repoSvc("deliver"), d);

async function threadsOf(
  name: string,
  who: Account,
  query = "",
): Promise<Inbox.ThreadsAnswer> {
  const got = await ok(name, "GET", "/threads" + query, as(who));
  if (!isThreads(got)) throw new Error("not a threads answer");
  return got;
}

const isThreads = (v: unknown): v is Inbox.ThreadsAnswer =>
  typeof v === "object" && v !== null && "threads" in v && "next" in v;

const isStats = (v: unknown): v is Inbox.StatsAnswer =>
  typeof v === "object" && v !== null && "hours" in v;

type Counts = Omit<Inbox.StatsHour, "hour">;

/** The stats summed over the hours they span (a test's clock can cross an hour). */
async function statsOf(
  name: string,
  who: Account | Caller,
  path = "/stats",
): Promise<Counts> {
  const got = await ok(
    name,
    "GET",
    path,
    typeof who === "string" ? as(who) : who,
  );
  if (!isStats(got)) throw new Error("not a stats answer");
  const sum = {
    delivered: 0,
    pushed: 0,
    pushes: 0,
    taken: 0,
    takes: 0,
    nil: 0,
    fold: 0,
  };
  for (const h of got.hours) {
    sum.delivered += h.delivered;
    sum.pushed += h.pushed;
    sum.pushes += h.pushes;
    sum.taken += h.taken;
    sum.takes += h.takes;
    sum.nil += h.nil;
    sum.fold += h.fold;
  }
  return sum;
}

async function unread(name: string, who: Account): Promise<number> {
  const got = await ok(name, "GET", "/threads/count", as(who));
  return typeof got === "object" && got !== null && "unread" in got
    ? Number(got.unread)
    : -1;
}

const subscription = (endpoint: string): Inbox.Subscription => ({
  endpoint,
  keys: { p256dh: "BPk", auth: "aGk" },
});

// ---- the fixtures' world ----

/** test/fixtures/inbox.ts's world, through the routes: person's and agent's Inboxes, settled. */
async function buildWorld(): Promise<void> {
  fake = freshFake();
  for (const who of ["person", "stranger", "agent"] as const) {
    await withFakes(inboxName(who));
    await ok(inboxName(who), "DELETE", "/", auth("delete"));
  }
  const person = inboxName("person");
  await ok(person, "POST", "/", auth("construct"), { accountId: A.person });
  await ok(inboxName("agent"), "POST", "/", auth("construct"), {
    accountId: A.agent,
  });
  await deliver(
    person,
    INBOX_FIXTURES.theNotifydeliverConsumerDeliversAMention.body,
  );
  await ok(person, "POST", "/marks/feed", as("person"), {
    at: 1_700_000_000_000,
  });
  // Settled before the devices register, so none has been used yet.
  await settle(person);
  for (let i = 1; i <= MAX_DEVICES; i++)
    await ok(person, "PUT", "/devices/dev-" + String(i), as("person"), {
      subscription: subscription("https://push.example.test/" + String(i)),
      name: "Device " + String(i),
      quiet: null,
      renews: null,
    });
}

/** Same keys, and each value the same kind of JSON value (null matching null only). */
function sameShape(got: unknown, want: unknown): boolean {
  if (want === null || got === null) return want === got;
  if (Array.isArray(want)) return Array.isArray(got);
  if (typeof want !== "object") return typeof got === typeof want;
  if (typeof got !== "object" || Array.isArray(got)) return false;
  const g = Object.keys(got).toSorted();
  const w = Object.keys(want).toSorted();
  return JSON.stringify(g) === JSON.stringify(w);
}

async function replayAgainstDomain(
  f: Fixture<unknown, unknown>,
): Promise<void> {
  if (f.object === null) throw new Error("an Inbox fixture names its object");
  const res = await call(f.object.name, f.method, f.path, f.caller, f.body);
  const text = await res.text();
  expect({ status: res.status, text }).toMatchObject({ status: f.status });
  const got: unknown = text === "" ? null : JSON.parse(text);
  if (f.answer === null) {
    expect(got).toBeNull();
    return;
  }
  expect(typeof got).toBe("object");
  if (got === null || typeof got !== "object" || typeof f.answer !== "object")
    return;
  for (const field of f.match)
    expect(Reflect.get(got, field), field).toEqual(
      Reflect.get(f.answer, field),
    );
  for (const [field, want] of Object.entries(f.answer))
    if (!f.match.includes(field))
      expect(sameShape(Reflect.get(got, field), want), field).toBe(true);
}

describe("an Inbox started without its name", () => {
  it("is constructed by its own body and no other, and runs its alarm", async () => {
    const name = "i" + String(A.person + 700_000);
    const id = env.InboxDomain.idFromName(name).toString();
    const stub = env.InboxDomain.get(env.InboxDomain.idFromString(id));
    await runInDurableObject(stub, (_d: InboxDomain, state) => {
      expect(state.id.name).toBeUndefined();
    });
    const other = await call(name, "POST", "/", auth("construct"), {
      accountId: A.person,
    });
    expect(other.status).toBe(400);
    await ok(name, "POST", "/", auth("construct"), {
      accountId: A.person + 700_000,
    });
    await runInDurableObject(stub, async (d: InboxDomain) => {
      await d.alarm();
    });
  });
});

/** The directory names the agent, so that a message may reach it. */
async function listAgent(): Promise<void> {
  await addAccount(env.directory, { id: A.person, login: LOGINS.person });
  await env.directory
    .prepare(
      "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
    )
    .bind(A.agent, A.person)
    .run();
}

describe("the Inbox against its contract fixtures", () => {
  beforeEach(buildWorld);
  beforeEach(listAgent);
  for (const [key, f] of Object.entries(INBOX_FIXTURES))
    it(key + ": " + f.name, async () => {
      await replayAgainstDomain(f);
    });
});

// ---- the edge ----

describe("the Inbox's edge", () => {
  beforeEach(buildWorld);

  it("answers another principal's seal as if there were no Inbox", async () => {
    const res = await call(
      inboxName("person"),
      "GET",
      "/threads",
      as("stranger"),
    );
    expect(res.status).toBe(404);
    await res.text();
  });

  it("refuses an agent's older seal once its home holds a newer version", async () => {
    fake.version = AGENT_VERSION + 1;
    const res = await call(inboxName("agent"), "GET", "/threads", as("agent"));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: "grant-stale" });
  });

  it("answers 404 to everything but construction before it's constructed", async () => {
    const name = inboxName("stranger");
    const res = await call(name, "GET", "/threads", as("stranger"));
    expect(res.status).toBe(404);
    await res.text();
  });

  it("makes no outside call on a delivery: settling runs on the queue", async () => {
    const name = inboxName("person");
    fake.calls = [];
    await deliver(
      name,
      delivery(9, {
        event: "e-9",
        repo: { ...personRepo, visibility: "private" },
      }),
    );
    expect(fake.calls).toEqual([]);
    await settle(name);
    expect(fake.calls).toContain("roles");
  });

  it("lists what's ready however many newer threads there are, with the account's notices and no messages", async () => {
    const name = await fresh("person");
    await deliver(
      name,
      delivery(501, { event: "ready-review", reason: "review_requested" }),
    );
    await settle(name);
    await deliver(
      name,
      delivery(502, {
        event: "ready-notice",
        reason: "account",
        repo: null,
        actor: null,
        subject: {
          type: "AccountNotice",
          title: "A budget is spent",
          url: "/settings/billing",
        },
      }),
    );
    await settle(name);
    for (const n of [503, 504, 505]) {
      await deliver(
        name,
        delivery(n, { event: "ready-" + String(n), reason: "subscribed" }),
      );
      await settle(name);
    }
    const titles = async (query: string) =>
      (await threadsOf(name, "person", query)).threads.map(
        (t) => t.subject.title,
      );
    // Newest first, two to a page: what's ready isn't on the first page of the whole list.
    expect(await titles("?limit=2")).toEqual(["Issue 505", "Issue 504"]);
    expect(await titles("?ready=true&limit=2")).toEqual([
      "A budget is spent",
      "Issue 501",
    ]);
  });

  it("takes a message sent again with the same id once, and says it had arrived", async () => {
    const name = inboxName("person");
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    const send = async (
      as: Parameters<typeof ok>[3],
      text: string,
      sentId?: string,
    ): Promise<Inbox.MessageAnswer> =>
      (await ok(name, "POST", "/messages", as, {
        text,
        repoId: null,
        ...(sentId === undefined ? {} : { sentId }),
      })) as Inbox.MessageAnswer;
    const first = await send(as("agent"), "The build is green.", "one");
    expect(first.sentBefore).toBeUndefined();
    const again = await send(as("agent"), "The build is green.", "one");
    expect(again).toEqual({ ...first, sentBefore: { same: true } });
    const reworded = await send(as("agent"), "The build is red.", "one");
    expect(reworded).toEqual({ ...first, sentBefore: { same: false } });
    // Somebody else's id is theirs, and without one each send is its own.
    const theirs = await send(as("stranger"), "The build is green.", "one");
    expect(theirs.sentBefore).toBeUndefined();
    expect(theirs.messageId).not.toBe(first.messageId);
    await send(as("agent"), "The build is green.");
    await settle(name);
    const texts = (await threadsOf(name, "person")).threads.flatMap((t) =>
      t.subject.type === "Message" ? [t.text] : [],
    );
    expect(texts).toEqual([
      "The build is green.",
      "The build is green.",
      "The build is green.",
    ]);
    // Read since, it's still the one that arrived.
    const late = await send(as("agent"), "The build is green.", "one");
    expect(late.sentBefore).toEqual({ same: true });
  });

  it("takes what its person pressed as their message, once, and only from auth (githost#918)", async () => {
    const name = await fresh("agent");
    await listAgent();
    const body = {
      id: "5c8d15a04e8d25ff3c7aa",
      by: { id: A.person, login: LOGINS.person },
      text: "Allowed, once, until tomorrow: `make deploy`.",
    };
    const say = () =>
      ok(name, "POST", "/person-said", auth("person-said"), body);
    await say();
    await say();
    await settle(name);
    const said = (await threadsOf(name, "agent")).threads;
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ reason: "message", text: body.text });
    for (const other of [as("person"), as("agent"), auth("deliver")]) {
      const no = await call(name, "POST", "/person-said", other, body);
      expect(no.status).toBeGreaterThanOrEqual(400);
      // Left unread, it would hold the object, and a later test couldn't evict it.
      await no.text();
    }
  });

  it("takes a message from anyone, its own account and a stranger included, as a Message thread", async () => {
    const name = inboxName("person");
    // The directory names person a person: a message reaches them, from their own agents or anyone.
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    const sent = await ok(name, "POST", "/messages", as("agent"), {
      text: "Can you look at the kiosk build?\nIt drops a frame.",
      repoId: null,
    });
    expect(
      typeof sent === "object" && sent !== null && "messageId" in sent
        ? typeof sent.messageId
        : null,
    ).toBe("string");
    await settle(name);
    const list = await threadsOf(name, "person");
    const m = list.threads.find((t) => t.subject.type === "Message");
    expect(m).toMatchObject({
      reason: "message",
      subject: { title: "Can you look at the kiosk build?" },
      text: "Can you look at the kiosk build?\nIt drops a frame.",
      actor: { accountId: A.agent, kind: "Bot" },
    });
    // GitHub's list takes a repository's threads; GET /user/notices the account's own.
    await deliver(name, delivery(41, { event: "place-1" }));
    await settle(name);
    const places = async (place: string) =>
      (await threadsOf(name, "person", "?all=true&place=" + place)).threads.map(
        (t) => (t.repo === null ? "account" : "repository"),
      );
    expect(new Set(await places("account"))).toEqual(new Set(["account"]));
    expect(new Set(await places("repository"))).toEqual(
      new Set(["repository"]),
    );
    const bad = await call(
      name,
      "GET",
      "/threads?place=elsewhere",
      as("person"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
    // One reason's threads, whatever else is there.
    const all = (await threadsOf(name, "person", "?all=true")).threads;
    const messages = (
      await threadsOf(name, "person", "?all=true&reason=message")
    ).threads;
    expect(messages).toEqual(all.filter((t) => t.reason === "message"));
    expect(messages.length).toBeLessThan(all.length);
    const unknown = await call(
      name,
      "GET",
      "/threads?reason=messages",
      as("person"),
    );
    expect(unknown.status).toBe(400);
    await unknown.text();
    // To themself (a note to their own next session), and from someone under another root
    // (githost#105: anyone may message anyone).
    fake.calls = [];
    await ok(name, "POST", "/messages", as("person"), {
      text: "Note to self.",
      repoId: null,
    });
    await ok(name, "POST", "/messages", as("stranger"), {
      text: "Hello from elsewhere.",
      repoId: null,
    });
    // No Tenant is asked who may.
    expect(fake.calls).toEqual([]);
    await settle(name);
    const from = (await threadsOf(name, "person", "?all=true&reason=message"))
      .threads;
    expect(
      from
        .map((t) => [t.text, t.actor?.accountId])
        .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ["Can you look at the kiosk build?\nIt drops a frame.", A.agent],
      ["Hello from elsewhere.", A.stranger],
      ["Note to self.", A.person],
    ]);
  });

  it("reads as many rows to deliver, take and acknowledge, however many lines it has heard or left unheard", async () => {
    /** The rows each step reads with `heard` lines read long ago and `waiting` rung and unacknowledged. */
    const costOf = async (heard: number, waiting: number) => {
      const name = await fresh("agent");
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { ...principal("agent"), session: "s-1" },
      });
      const send = async (path: string): Promise<unknown> => {
        const res = await stubOf(name).fetch("https://inbox.local" + path, {
          method: "POST",
          headers: { Authorization: "Bearer " + seal },
        });
        expect(res.status, path).toBeLessThan(300);
        const text = await res.text();
        return text === "" ? null : JSON.parse(text);
      };
      // One real line, settled, whose rows the rest are copied from: the oldest, so a take finds it first.
      await deliver(name, delivery(1, { event: "first", at: 1 }));
      await settle(name, 2 * 60_000);
      await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
        const { sql } = state.storage;
        const copy = (n: number, prefix: string, read: boolean): void => {
          sql
            .exec(
              "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) " +
                "INSERT INTO slots (key, repo_id, repo, subject, reason, seen_facets, now_facets, said_facets, actor, by, " +
                "fired, delivered, rings, change, at, updated_at) " +
                "SELECT ? || n, repo_id, repo, subject, reason, now_facets, now_facets, said_facets, actor, by, " +
                "fired, iif(?, fired, NULL), rings, change, at + n, updated_at FROM slots, i WHERE key NOT LIKE '%|x%' RETURNING key",
              n,
              String(REPOS.personRepo) + "|Issue|x" + prefix,
              read ? 1 : 0,
            )
            .toArray();
          sql
            .exec(
              "INSERT INTO threads (key, repo_id, repo, subject, reason, unread, updated_at, actor) " +
                "SELECT s.key, s.repo_id, s.repo, s.subject, s.reason, ?, s.at, s.actor FROM slots s " +
                "WHERE s.key LIKE ? RETURNING key",
              read ? 0 : 1,
              String(REPOS.personRepo) + "|Issue|x" + prefix + "%",
            )
            .toArray();
        };
        copy(heard, "h", true);
        copy(waiting, "w", false);
      });
      const delivered = await rowsOf(stubOf(name), () =>
        deliver(name, delivery(9, { event: "later", at: 3 })),
      );
      let id = "";
      const taken = await rowsOf(stubOf(name), async () => {
        const got = (await send("/deliveries/take")) as {
          delivery: { deliveryId: string };
        };
        id = got.delivery.deliveryId;
      });
      // Its lines are remembered while it runs; restarted, it has only the id to go by.
      await evictDurableObject(env.InboxDomain.getByName(name));
      const acked = await rowsOf(stubOf(name), () =>
        send("/deliveries/" + id + "/ack"),
      );
      return { delivered, taken, acked };
    };
    // Both past what a take counts (two deliveries' worth), so both hand over and count as many.
    const small = await costOf(100, 100);
    const large = await costOf(2_000, 1_000);
    expect({
      delivered: large.delivered.read,
      taken: large.taken.read,
      acked: large.acked.read,
    }).toEqual({
      delivered: small.delivered.read,
      taken: small.taken.read,
      acked: small.acked.read,
    });
  });

  it("reads as many rows to take a line, however many it can't hand over yet stand before it (githost#1001)", async () => {
    /** What a take reads to hand over one line behind `n` others: read before they came, or waiting for a turn. */
    const costOf = async (n: number, kind: "read" | "waits") => {
      const name = await fresh("agent");
      await deliver(name, delivery(1, { event: "first", at: 1 }));
      await settle(name, 2 * 60_000);
      await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
        const { sql } = state.storage;
        const like = String(REPOS.personRepo) + "|Issue|x";
        sql
          .exec(
            "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) " +
              "INSERT INTO slots (key, repo_id, repo, subject, reason, seen_facets, now_facets, said_facets, actor, by, " +
              "fired, rings, change, at, updated_at) " +
              "SELECT ? || n, repo_id, repo, subject, reason, seen_facets, now_facets, said_facets, actor, by, " +
              "fired, rings, change, at - 1, updated_at FROM slots, i WHERE key NOT LIKE '%|x%' RETURNING key",
            n,
            like,
          )
          .toArray();
        sql
          .exec(
            "INSERT INTO threads (key, repo_id, repo, subject, reason, unread, updated_at, actor) " +
              "SELECT s.key, s.repo_id, s.repo, s.subject, s.reason, 1, s.at, s.actor FROM slots s " +
              "WHERE s.key LIKE ? RETURNING key",
            like + "%",
          )
          .toArray();
        // Each becomes what it is as githost makes it so, one write after another.
        if (kind === "read")
          sql.exec(
            "UPDATE threads SET unread = 0 WHERE key LIKE ?",
            like + "%",
          );
        else {
          sql.exec(
            "INSERT INTO asks (key, pending) SELECT key, '[7]' FROM slots WHERE key LIKE ?",
            like + "%",
          );
          sql.exec("UPDATE asks SET outside = 1 WHERE key LIKE ?", like + "%");
        }
      });
      let threads = 0;
      const rows = await rowsOf(stubOf(name), async () => {
        const got = (await ok(
          name,
          "POST",
          "/deliveries/take",
          as("agent"),
        )) as { delivery: { threads: unknown[] } | null };
        threads = got.delivery?.threads.length ?? 0;
      });
      return { threads, read: rows.read };
    };
    for (const kind of ["read", "waits"] as const) {
      // A take starts a turn, so those that wait go with it: enough of them for a full delivery each time.
      const few = await costOf(kind === "read" ? 3 : 50, kind);
      const many = await costOf(300, kind);
      expect(few.threads, kind).toBe(kind === "read" ? 1 : 20);
      expect(many, kind).toEqual(few);
    }
  });

  it("hands over a line read before it was taken once it's unread again, or rings again after its thread went (githost#1001)", async () => {
    const name = await fresh("agent");
    const taken = async (): Promise<number> => {
      fake.skew += 3 * 60_000;
      const got = (await ok(
        name,
        "POST",
        "/deliveries/take",
        as("agent"),
      )) as Inbox.TakeAnswer;
      return got.delivery?.threads.length ?? 0;
    };
    const write = (query: string): Promise<void> =>
      runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
        state.storage.sql.exec(query).toArray();
      });
    await deliver(name, delivery(1, { event: "first", at: 1 }));
    await settle(name, 2 * 60_000);
    const [thread] = (await threadsOf(name, "agent")).threads;
    await ok(
      name,
      "POST",
      "/threads/" + String(thread?.threadId) + "/read",
      as("agent"),
    );
    expect(await taken()).toBe(0);
    await write("UPDATE threads SET unread = 1");
    expect(await taken()).toBe(1);
    // Never acknowledged and read, its thread is taken by retention before its slot.
    await write("UPDATE threads SET unread = 0");
    expect(await taken()).toBe(0);
    await write("DELETE FROM threads");
    await deliver(name, delivery(2, { event: "second", at: 2 }));
    await settle(name, 2 * 60_000);
    expect(await taken()).toBe(1);
  });

  it("counts what's ready for a channel's hello past any number of lines that wait for a turn", async () => {
    const name = await fresh("agent");
    for (let i = 1; i <= 41; i++)
      await deliver(name, {
        ...delivery(i, { event: "w" + String(i), at: i }),
        subject: {
          type: "Issue",
          number: i,
          title: "Issue " + String(i),
          url: "/x",
        },
      });
    await settle(name, 2 * 60_000);
    // All but the newest were asked for only by others.
    const counts = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state) => {
        const { sql } = state.storage;
        sql.exec(
          "INSERT INTO asks (key, pending) SELECT key, '[7]' FROM slots ORDER BY at LIMIT 40",
        );
        sql.exec("UPDATE asks SET outside = 1");
        const count = (lane: SlotsSql.Lane): number =>
          SlotsSql.countReady(sql, now(), [], null, lane, 40);
        return [count(SlotsSql.LANE.now), count(SlotsSql.LANE.waits)];
      },
    );
    expect(counts).toEqual([1, 40]);
  });

  it("asks auth to start an agent that has never called its Inbox for each message to it, and none once it has (githost#813)", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    fake.starts = [];
    fake.startFails = 1;
    const write = async (from: Account): Promise<string> =>
      (
        (await ok(name, "POST", "/messages", as(from), {
          text: "Look at the build.",
          repoId: null,
        })) as { messageId: string }
      ).messageId;
    const id = await write("person");
    // The first send fails: it goes again, a minute on.
    await settle(name, 0);
    expect(fake.starts).toEqual([]);
    await settle(name, 60_000);
    expect(fake.starts).toEqual([
      {
        kind: "message-start",
        key: "m" + id,
        agentId: A.agent,
        message: id,
        by: { id: A.person, kind: "user", login: LOGINS.person },
        byOwner: null,
        at: expect.any(Number) as unknown,
      },
    ]);
    // auth telling it whom it answers to isn't a call of its own: a message still begins it (githost#835).
    await ok(name, "PUT", "/chain", auth("chain"), {
      owner: A.person,
      chain: [A.person],
      version: AGENT_VERSION + 1,
    });
    await write("person");
    await settle(name);
    expect(fake.starts).toHaveLength(2);
    // It has called: whatever it's doing, it's at work somewhere.
    await chainOf(name, { owner: A.person, chain: [A.person], version: 1 });
    await write("person");
    await settle(name);
    expect(fake.starts).toHaveLength(2);
    // A person's Inbox starts nobody.
    const person = await fresh("person");
    await ok(person, "POST", "/messages", as("agent"), {
      text: "Done.",
      repoId: null,
    });
    await settle(person);
    expect(fake.starts).toHaveLength(2);
  });

  it("asks for that start until the asking goes, however long it takes (githost#854)", async () => {
    const name = await fresh("agent");
    fake.starts = [];
    fake.startFails = 15;
    await ok(name, "POST", "/messages", as("person"), {
      text: "Look at the build.",
      repoId: null,
    });
    for (let i = 0; i < 15; i++) await settle(name, 1_800_000);
    expect(fake.starts).toEqual([]);
    await settle(name, 1_800_000);
    expect(fake.starts).toHaveLength(1);
  });

  it("costs an acknowledgment as much again for each mention it hears, and hears a line's newest 20", async () => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: "s-9" },
    });
    const send = async (name: string, path: string): Promise<unknown> => {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + seal },
      });
      expect(res.status, path).toBeLessThan(300);
      const text = await res.text();
      return text === "" ? null : JSON.parse(text);
    };
    // One line that `mentions` comments named the agent in, acknowledged: its rows, and what was heard.
    const ackOf = async (mentions: number) => {
      const name = await fresh("agent");
      fake.mentionsHeard = [];
      for (let i = 0; i < mentions; i++)
        await deliver(
          name,
          delivery(5, {
            event: "r" + String(REPOS.personRepo) + "." + String(100 + i),
            at: 1_700_000_000_000 + i,
          }),
        );
      await settle(name, 2 * 60_000);
      const taken = (await send(name, "/deliveries/take")) as {
        delivery: { deliveryId: string };
      };
      const rows = await rowsOf(stubOf(name), () =>
        send(name, "/deliveries/" + taken.delivery.deliveryId + "/ack"),
      );
      await settle(name, 2 * 60_000);
      const heard = fake.mentionsHeard.flatMap((m) =>
        m.heard.flatMap((h) =>
          isObject(h) && typeof h.seq === "number" ? [h.seq] : [],
        ),
      );
      return { rows, heard };
    };
    const one = await ackOf(1);
    const six = await ackOf(6);
    expect(one.heard).toEqual([100]);
    expect(six.heard).toEqual([100, 101, 102, 103, 104, 105]);
    // Past the first, each mention heard costs what the route declares for one.
    const each = INBOX_ROUTES.find(
      (r) => r.path === "/deliveries/:deliveryId/ack",
    )?.rows?.each;
    if (each === undefined) throw new Error("the ack declares nothing each");
    expect((six.rows.written - one.rows.written) / 5).toBeLessThanOrEqual(
      each.written,
    );
    expect((six.rows.read - one.rows.read) / 5).toBeLessThanOrEqual(each.read);
    const many = await ackOf(25);
    expect(many.heard).toEqual(Array.from({ length: 20 }, (_, i) => 105 + i));
  });

  it("tells a comment's repository when the agent it mentions heard it, and in which session", async () => {
    const name = await fresh("agent");
    // A comment's mention (its repository's event 42), and a line that isn't a comment's event.
    await deliver(
      name,
      delivery(5, { event: "r" + String(REPOS.personRepo) + ".42" }),
    );
    await deliver(name, delivery(6, { event: "n6" }));
    await settle(name, 2 * 60_000);
    expect(fake.mentionsHeard).toEqual([]);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: "s-9" },
    });
    const send = async (path: string): Promise<unknown> => {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + seal },
      });
      expect(res.status, path).toBeLessThan(300);
      const text = await res.text();
      return text === "" ? null : JSON.parse(text);
    };
    const taken = (await send("/deliveries/take")) as {
      delivery: { deliveryId: string };
    };
    // Taken, not yet acknowledged: not heard.
    await settle(name, 2 * 60_000);
    expect(fake.mentionsHeard).toEqual([]);
    await send("/deliveries/" + taken.delivery.deliveryId + "/ack");
    await settle(name, 2 * 60_000);
    expect(fake.mentionsHeard).toMatchObject([
      {
        repoId: REPOS.personRepo,
        heard: [{ seq: 42, accountId: A.agent, session: "s-9" }],
      },
    ]);
  });

  it.each<[string, (thread: string) => string, unknown]>([
    ["marks its thread read", (thread) => thread + "/read", null],
    ["marks it done", (thread) => thread + "/done", null],
    [
      "opens what it's on",
      () => "/subjects/read",
      { subjects: [{ repoId: REPOS.personRepo, type: "Issue", number: 5 }] },
    ],
    [
      "marks everything read",
      () => "/threads/read",
      { lastReadAt: 1_800_000_000_000, repoId: null },
    ],
  ])(
    "tells a comment's repository that the agent it mentions read it, when the agent %s with no session (githost#1065)",
    async (_how, path, body) => {
      const name = await fresh("agent");
      fake.mentionsHeard = [];
      await deliver(
        name,
        delivery(5, { event: "r" + String(REPOS.personRepo) + ".42" }),
      );
      await settle(name, 2 * 60_000);
      expect(fake.mentionsHeard).toEqual([]);
      const [thread] = (await threadsOf(name, "agent")).threads;
      await ok(
        name,
        "POST",
        path("/threads/" + String(thread?.threadId)),
        as("agent"),
        body,
      );
      await settle(name, 2 * 60_000);
      expect(fake.mentionsHeard.flatMap((m) => m.heard)).toMatchObject([
        { seq: 42, accountId: A.agent, session: null },
      ]);
    },
  );

  it("keeps a person's message as a note that steers the agent, and tells its home when its session heard it", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    fake.recorded = [];
    fake.recordFails = null;
    const sent = (await ok(name, "POST", "/messages", as("person"), {
      text: "Stop after the parser lands.",
      repoId: null,
    })) as Inbox.MessageAnswer;
    await settle(name, 2 * 60_000);
    expect(
      fake.recorded.flatMap((r) =>
        r.body.messages.map((m) => [r.homeId, m.direction, m.steering]),
      ),
    ).toEqual([[A.person, "received", true]]);
    // The agent's session takes it in: its home hears when, and in which session.
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: "s-7" },
    });
    const send = async (path: string): Promise<unknown> => {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + seal },
      });
      expect(res.status, path).toBeLessThan(300);
      const text = await res.text();
      return text === "" ? null : JSON.parse(text);
    };
    const taken = (await send("/deliveries/take")) as {
      delivery: { deliveryId: string };
    };
    fake.recorded = [];
    await send("/deliveries/" + taken.delivery.deliveryId + "/ack");
    await settle(name, 2 * 60_000);
    const heard = fake.recorded.flatMap((r) =>
      r.body.heard.map((h) => ({ ...h, homeId: r.homeId })),
    );
    expect(heard).toMatchObject([
      {
        homeId: A.person,
        id: sent.messageId,
        accountId: A.agent,
        session: "s-7",
        // As the session's conversation names it, where its answer is found (githost#874).
        delivery: taken.delivery.deliveryId.slice(0, 8),
      },
    ]);
  });

  it("refuses the session githost calls asleep until its runner's queue says it runs again (githost#229)", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: "s-9" },
    });
    const take = async (): Promise<{ status: number; body: unknown }> => {
      const res = await stubOf(name).fetch(
        "https://inbox.local/deliveries/take",
        { method: "POST", headers: { Authorization: "Bearer " + seal } },
      );
      const text = await res.text();
      return {
        status: res.status,
        body: text === "" ? null : JSON.parse(text),
      };
    };
    await ok(name, "POST", "/messages", as("person"), {
      text: "Look at the build.",
      repoId: null,
    });
    await settle(name, 2 * 60_000);
    const asleep = (at = 0) =>
      ok(name, "POST", "/asleep", auth("asleep"), {
        sessionId: "s-9",
        at,
        runner: "r-1",
      });
    // Asleep, its runner gone and the session still acting on its own: an orphan, handed nothing.
    await asleep();
    fake.runnerStates.set("s-9", "asleep");
    expect((await take()).body).toMatchObject({ delivery: null, moved: true });
    expect(fake.calls).toContain("sessionState r-1");
    // The queue can't be asked: try again, never "moved".
    fake.runnerStates.set("s-9", "fails");
    expect((await take()).status).toBe(503);
    // Woken, it's running on its queue before its runner resumes it: served, and asked no more.
    fake.runnerStates.set("s-9", "running");
    const woken = (await take()).body as {
      delivery: { threads: { text: string | null }[] } | null;
    };
    expect(woken.delivery?.threads[0]?.text).toBe("Look at the build.");
    fake.calls.length = 0;
    await take();
    expect(fake.calls).not.toContain("sessionState r-1");
    // A late word that it slept, after its wake, asks once and still serves a session that runs.
    await asleep();
    expect((await take()).status).toBe(200);
    expect(fake.calls).toContain("sessionState r-1");
    // Starting is running too: a session brought up again under its id takes while it starts.
    await asleep(1);
    fake.runnerStates.set("s-9", "starting");
    expect((await take()).status).toBe(200);
    fake.calls.length = 0;
    await take();
    expect(fake.calls).not.toContain("sessionState r-1");
    // Asleep again while a "running" from before it was on its way: that answer clears only its own mark.
    await asleep(2);
    fake.runnerStates.set("s-9", "running");
    fake.whileAsked = async () => {
      await asleep(3);
    };
    expect((await take()).status).toBe(200);
    fake.runnerStates.set("s-9", "asleep");
    expect((await take()).body).toMatchObject({ delivery: null, moved: true });
  });

  it("refuses a session that ended, and puts back what it took in after its end for the next (githost#279)", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    const sessionSend = async (session: string) => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { ...principal("agent"), session },
      });
      return async (
        path: string,
      ): Promise<{ status: number; body: unknown }> => {
        const res = await stubOf(name).fetch("https://inbox.local" + path, {
          method: "POST",
          headers: { Authorization: "Bearer " + seal },
        });
        const text = await res.text();
        return {
          status: res.status,
          body: text === "" ? null : JSON.parse(text),
        };
      };
    };
    type Taken = {
      delivery: {
        deliveryId: string;
        threads: { text: string | null; handedToEnded?: { endedAt: number } }[];
      } | null;
      moved?: true;
    };
    const ending = await sessionSend("s-7");
    await ok(name, "POST", "/messages", as("person"), {
      text: "Pick up the parser.",
      repoId: null,
    });
    await settle(name, 2 * 60_000);
    // The ending session takes and acknowledges it before its end is heard here.
    const late = (await ending("/deliveries/take")).body as Taken;
    expect(late.delivery?.threads[0]?.text).toBe("Pick up the parser.");
    expect(late.delivery?.threads[0]?.handedToEnded).toBeUndefined();
    const acked = await ending(
      "/deliveries/" + (late.delivery?.deliveryId ?? "") + "/ack",
    );
    expect(acked.status).toBe(204);
    // Its end arrives, from before that acknowledgment: what it took in waits again.
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-7",
      at: 0,
      ended: true,
    });
    // From now on it takes and acknowledges nothing, and is told so.
    expect((await ending("/deliveries/take")).body).toMatchObject({
      delivery: null,
      moved: true,
    });
    const refused = await ending(
      "/deliveries/" + (late.delivery?.deliveryId ?? "") + "/ack",
    );
    expect(refused.status).toBe(409);
    // The next session is handed it, saying it went to one that ended first.
    const next = await sessionSend("s-8");
    const again = (await next("/deliveries/take")).body as Taken;
    expect(again.delivery?.threads[0]?.text).toBe("Pick up the parser.");
    expect(again.delivery?.threads[0]?.handedToEnded).toEqual({ endedAt: 0 });
    expect(
      (await next("/deliveries/" + (again.delivery?.deliveryId ?? "") + "/ack"))
        .status,
    ).toBe(204);
    // Heard by a live session: nothing waits, and nothing more says it was put back.
    expect(
      ((await next("/deliveries/take")).body as Taken).delivery,
    ).toBeNull();
    // An end heard again, or of a session that took nothing after it, puts nothing back.
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-7",
      at: 0,
      ended: true,
    });
    expect(
      ((await next("/deliveries/take")).body as Taken).delivery,
    ).toBeNull();
  });

  it("gives a session again what its conversation lost, marked as given before, and all of it (githost#742)", async () => {
    const name = await fresh("agent");
    fake.recorded = [];
    const sessionCall = async (session: string) => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { ...principal("agent"), session },
      });
      return async (
        method: string,
        path: string,
        body?: unknown,
      ): Promise<unknown> => {
        const res = await stubOf(name).fetch("https://inbox.local" + path, {
          method,
          headers: { Authorization: "Bearer " + seal },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await res.text();
        expect(res.status, path + ": " + text).toBeLessThan(300);
        return text === "" ? null : JSON.parse(text);
      };
    };
    type Taken = {
      delivery: {
        deliveryId: string;
        threads: {
          text: string | null;
          change: { text: string } | null;
          givenBefore?: { at: number };
        }[];
      } | null;
    };
    const mine = await sessionCall("s-1");
    const take = async () =>
      ((await mine("POST", "/deliveries/take")) as Taken).delivery;
    /** What waits is taken and acknowledged: its lines, as `/deliveries/acknowledged` names them. */
    const hear = async (): Promise<string[]> => {
      await settle(name, 2 * 60_000);
      const d = await take();
      if (d === null) throw new Error("nothing was handed over");
      await mine("POST", "/deliveries/" + d.deliveryId + "/ack");
      return (d.deliveryId.match(/.{12}/g) ?? []).map((l) => l.slice(0, 8));
    };
    const acknowledged = async () =>
      (
        (await mine("GET", "/deliveries/acknowledged")) as {
          lines: { line: string; at: number }[];
        }
      ).lines.map((l) => l.line);
    const again = (lines: readonly string[]) =>
      mine("POST", "/deliveries/again", { lines });

    /** The issue's nth comment, which mentions it. */
    const comments = (v: number) =>
      delivery(1, {
        event: "c" + String(v),
        state: {
          v,
          now: { comments: String(v) },
          was: { comments: String(v - 1) },
        },
      });
    expect(await acknowledged()).toEqual([]);
    // A message, then two comments on one issue, each heard by itself.
    await ok(name, "POST", "/messages", as("person"), {
      text: "Do four things.",
      repoId: null,
    });
    const message = await hear();
    await deliver(name, comments(1));
    const first = await hear();
    await deliver(name, comments(2));
    const second = await hear();
    expect((await acknowledged()).toSorted()).toEqual(
      [...message, ...first, ...second].toSorted(),
    );
    // An ordinary wake finds them all, names none, and nothing comes back.
    expect(await again([])).toEqual({ again: 0 });
    expect(await take()).toBeNull();
    // Another session of the agent's says nothing of this one's.
    const other = await sessionCall("s-2");
    expect(await other("GET", "/deliveries/acknowledged")).toEqual({
      lines: [],
    });
    expect(
      await other("POST", "/deliveries/again", { lines: message }),
    ).toEqual({ again: 0 });

    // Lost: the message, and both comments, though the issue's line keeps only its last acknowledgment.
    expect(await again([...second, ...first, ...message])).toEqual({
      again: 2,
    });
    await settle(name);
    const back = await take();
    const threads = back?.threads ?? [];
    expect(threads).toHaveLength(2);
    for (const t of threads) expect(typeof t.givenBefore?.at).toBe("number");
    expect(threads.some((t) => t.text === "Do four things.")).toBe(true);
    expect(JSON.stringify(threads)).toContain("2 comments");
    // Named twice, as when an answer was lost: they're out already, and nothing doubles.
    expect(await again([...second, ...first, ...message])).toEqual({
      again: 0,
    });
    await mine("POST", "/deliveries/" + (back?.deliveryId ?? "") + "/ack");
    expect(await take()).toBeNull();
    // Its home hears it was given again, so the agent's stream can say so beside when it first heard it.
    await settle(name);
    const told = fake.recorded.flatMap((r) => r.body.heard);
    expect(told.map((h) => h.again === true)).toEqual([false, true]);

    // One no conversation ever holds isn't given forever.
    let line = await acknowledged();
    for (let n = 2; n <= 3; n++) {
      expect(await again(line)).toEqual({ again: 2 });
      line = await hear();
    }
    expect(await again(line)).toEqual({ again: 0 });
    expect(await take()).toBeNull();
  });

  it("says nothing of when an agent answered as its session's lines are given again (githost#1160)", async () => {
    const name = await fresh("agent");
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: "s-1" },
    });
    const mine = async (path: string, body?: unknown): Promise<unknown> => {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + seal },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      expect(res.status, path + ": " + text).toBeLessThan(300);
      return text === "" ? null : JSON.parse(text);
    };
    const take = async () => {
      const { delivery: d } = (await mine("/deliveries/take")) as {
        delivery: {
          deliveryId: string;
          threads: {
            reason: string;
            change: { items: { kind: string }[] } | null;
          }[];
        } | null;
      };
      if (d === null) throw new Error("nothing was handed over");
      const [line] = d.threads;
      return {
        id: d.deliveryId,
        reason: line?.reason,
        kinds: line?.change?.items.map((i) => i.kind),
      };
    };
    const at = (v: number, now: Record<string, string>) =>
      delivery(1, {
        event: "q" + String(v),
        state: {
          v,
          now,
          was: Object.fromEntries(Object.keys(now).map((k) => [k, ""])),
        },
      });
    await deliver(name, at(1, { mention: "c-1", answer: "e-1" }));
    await settle(name, 2 * 60_000);
    const first = await take();
    await mine("/deliveries/" + first.id + "/ack");
    // It answers there, and then its conversation loses the line.
    await deliver(name, {
      ...at(2, { answer: "" }),
      quiet: true,
      reason: null,
      actor: null,
    });
    const lines = (first.id.match(/.{12}/g) ?? []).map((l) => l.slice(0, 8));
    expect(await mine("/deliveries/again", { lines })).toEqual({ again: 1 });
    await settle(name);
    const again = await take();
    expect({ reason: again.reason, kinds: again.kinds }).toEqual({
      reason: first.reason,
      kinds: first.kinds,
    });
    // Asked and answered between two endings, what's told anew has only what was said there.
    await mine("/deliveries/" + again.id + "/ack");
    await deliver(name, at(3, { mention: "c-3" }));
    await settle(name, 2 * 60_000);
    const last = await take();
    await mine("/deliveries/" + last.id + "/ack");
    const both = [again.id, last.id].flatMap((id) =>
      (id.match(/.{12}/g) ?? []).map((l) => l.slice(0, 8)),
    );
    await mine("/deliveries/again", { lines: both });
    await settle(name);
    const anew = await take();
    expect(anew.reason).toBe("mention");
    expect(anew.kinds).not.toContain("event");
  });

  it("gives again everything a session lost, more than one delivery holds, within its rows (githost#742)", async () => {
    const name = await fresh("agent");
    const LOST = RECHECKED;
    for (let n = 1; n <= LOST; n++)
      await deliver(name, delivery(n, { event: "m" + String(n) }));
    await settle(name, 2 * 60_000);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: "s-7" },
    });
    const send = async (path: string, body?: unknown): Promise<unknown> => {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + seal },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(res.status, path).toBeLessThan(300);
      const text = await res.text();
      return text === "" ? null : JSON.parse(text);
    };
    /** Everything that waits, taken and acknowledged: each delivery's lines. */
    const hearAll = async (): Promise<string[][]> => {
      const all: string[][] = [];
      for (;;) {
        const { delivery: d } = (await send("/deliveries/take")) as {
          delivery: { deliveryId: string } | null;
        };
        if (d === null) return all;
        await send("/deliveries/" + d.deliveryId + "/ack");
        all.push(
          (d.deliveryId.match(/.{12}/g) ?? []).map((l) => l.slice(0, 8)),
        );
      }
    };
    const lines = (await hearAll()).flat();
    expect(lines).toHaveLength(LOST);
    let answer: unknown;
    const cost = await rowsOf(stubOf(name), async () => {
      answer = await send("/deliveries/again", { lines });
    });
    expect(answer).toEqual({ again: LOST });
    const rows = INBOX_ROUTES.find((r) => r.path === "/deliveries/again")?.rows;
    if (rows?.each === undefined) throw new Error("declares nothing each");
    expect(cost.read).toBeLessThanOrEqual(rows.read + rows.each.read * LOST);
    expect(cost.written).toBeLessThanOrEqual(
      rows.written + rows.each.written * LOST,
    );
    await settle(name);
    const back = await hearAll();
    expect(back.length).toBeGreaterThan(1);
    expect(back.flat()).toHaveLength(LOST);
  });

  it("gives the session that goes on from another what that one took in, and nothing twice (githost#742)", async () => {
    const name = await fresh("agent");
    const as_ = async (session: string) => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { ...principal("agent"), session },
      });
      return async (method: string, path: string, body?: unknown) => {
        const res = await stubOf(name).fetch("https://inbox.local" + path, {
          method,
          headers: { Authorization: "Bearer " + seal },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await res.text();
        return {
          status: res.status,
          body: text === "" ? null : (JSON.parse(text) as unknown),
        };
      };
    };
    type Call = Awaited<ReturnType<typeof as_>>;
    type Taken = {
      delivery: {
        deliveryId: string;
        threads: {
          subject: { number?: number };
          handedToEnded?: { endedAt: number };
        }[];
      } | null;
    };
    /** What waits, taken and acknowledged: each line's issue, and whether it went to another first. */
    const hear = async (by: Call): Promise<string[]> => {
      await settle(name, 2 * 60_000);
      const d = ((await by("POST", "/deliveries/take")).body as Taken).delivery;
      if (d === null) return [];
      await by("POST", "/deliveries/" + d.deliveryId + "/ack");
      return d.threads
        .map(
          (t) =>
            String(t.subject.number) +
            (t.handedToEnded === undefined ? "" : " again"),
        )
        .toSorted();
    };
    const acked = async (by: Call) =>
      (
        (await by("GET", "/deliveries/acknowledged")).body as {
          lines: { line: string; at: number }[];
        }
      ).lines;
    const left = (
      sessionId: string,
      at: number,
      next: Inbox.LeftBody["next"],
    ) => ok(name, "POST", "/left", auth("asleep"), { sessionId, at, next });

    const [one, two, three] = [
      await as_("s-1"),
      await as_("s-2"),
      await as_("s-3"),
    ];
    await deliver(name, delivery(1, { event: "l1" }));
    expect(await hear(one)).toEqual(["1"]);
    await deliver(name, delivery(2, { event: "l2" }));
    expect(await hear(one)).toEqual(["2"]);
    const newest = Math.max(...(await acked(one)).map((l) => l.at));

    // Its computer went offline, and the next one begins without its conversation: only what githost's
    // copy of it can't have is given again.
    await left("s-1", newest + 1, { since: newest });
    expect((await one("POST", "/deliveries/take")).body).toMatchObject({
      delivery: null,
      moved: true,
    });
    expect(await hear(two)).toEqual(["2 again"]);
    // Said twice, as when its answer was lost: nothing comes back.
    await left("s-1", newest + 1, { since: newest });
    expect(await hear(two)).toEqual([]);

    // The third goes on with the second's conversation: it's asked about what that one took in.
    const held = await acked(two);
    expect(held).toHaveLength(1);
    await left("s-2", newest + 2, { to: "s-3" });
    expect(await acked(three)).toEqual(held);
    expect(await hear(three)).toEqual([]);
    const lines = held.map((l) => l.line);
    expect((await three("POST", "/deliveries/again", { lines })).body).toEqual({
      again: 1,
    });
    expect(await hear(three)).toEqual(["2"]);

    // A restart of the third is told at once, and then doesn't start: the third goes on, takes what comes, and
    // answers again for what it took in (githost#1018).
    const four = await as_("s-4");
    const took = await acked(three);
    const refused = { delivery: null, moved: true };
    await left("s-3", newest + 3, { to: "s-4" });
    expect((await three("POST", "/deliveries/take")).body).toMatchObject(
      refused,
    );
    await left("s-4", newest + 4, { to: "s-3" });
    expect(await acked(three)).toEqual(took);
    await deliver(name, delivery(3, { event: "l3" }));
    expect((await four("POST", "/deliveries/take")).body).toMatchObject(
      refused,
    );
    expect(await hear(three)).toEqual(["3"]);
    // Restarted again since, for good: the first failure, said late, doesn't bring it back.
    await left("s-3", newest + 6, { to: "s-5" });
    await left("s-4", newest + 5, { to: "s-3" });
    expect((await three("POST", "/deliveries/take")).body).toMatchObject(
      refused,
    );
  });

  it("keeps a session's acknowledgment of a whole delivery, and an end that puts it all back, within their rows (githost#279)", async () => {
    const name = await fresh("agent");
    for (let n = 1; n <= DELIVERY_LINES; n++)
      await deliver(name, delivery(n, { event: "e" + String(n) }));
    await settle(name, 2 * 60_000);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: "s-5" },
    });
    const send = async (
      path: string,
      body?: unknown,
      method = "POST",
    ): Promise<unknown> => {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        method,
        headers: { Authorization: "Bearer " + seal },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(res.status, path).toBeLessThan(300);
      const text = await res.text();
      return text === "" ? null : JSON.parse(text);
    };
    const taken = (await send("/deliveries/take")) as {
      delivery: { deliveryId: string; threads: unknown[] };
    };
    expect(taken.delivery.threads).toHaveLength(DELIVERY_LINES);
    const acked = await rowsOf(stubOf(name), () =>
      send("/deliveries/" + taken.delivery.deliveryId + "/ack"),
    );
    // The same session is asked what its conversation holds, and lost it all (githost#742).
    const lines = (taken.delivery.deliveryId.match(/.{12}/g) ?? []).map((l) =>
      l.slice(0, 8),
    );
    const asked = await rowsOf(stubOf(name), () =>
      send("/deliveries/acknowledged", undefined, "GET"),
    );
    let answer: unknown;
    const lost = await rowsOf(stubOf(name), async () => {
      answer = await send("/deliveries/again", { lines });
    });
    expect(answer).toEqual({ again: DELIVERY_LINES });
    const back = (await send("/deliveries/take")) as typeof taken;
    expect(back.delivery.threads).toHaveLength(DELIVERY_LINES);
    const reacked = await rowsOf(stubOf(name), () =>
      send("/deliveries/" + back.delivery.deliveryId + "/ack"),
    );
    const ended = await rowsOf(stubOf(name), () =>
      ok(name, "POST", "/asleep", auth("asleep"), {
        sessionId: "s-5",
        at: 0,
        ended: true,
      }),
    );
    // Each line here is an item of both: a mention heard, and a line put back.
    const within = (path: string) => {
      const rows = INBOX_ROUTES.find(
        (r) => r.method === "POST" && r.path === path,
      )?.rows;
      if (rows?.each === undefined)
        throw new Error(path + " declares nothing each");
      return {
        read: rows.read + rows.each.read * DELIVERY_LINES,
        written: rows.written + rows.each.written * DELIVERY_LINES,
      };
    };
    const ack = within("/deliveries/:deliveryId/ack");
    const asleep = within("/asleep");
    const given = within("/deliveries/again");
    expect(asked.written).toBe(0);
    expect(asked.read).toBeLessThanOrEqual(
      INBOX_ROUTES.find((r) => r.path === "/deliveries/acknowledged")?.rows
        ?.read ?? 0,
    );
    expect(lost.written).toBeLessThanOrEqual(given.written);
    expect(lost.read).toBeLessThanOrEqual(given.read);
    expect(acked.written).toBeLessThanOrEqual(ack.written);
    expect(acked.read).toBeLessThanOrEqual(ack.read);
    // Its lines had been put back: each one's mark is read, and goes.
    expect(reacked.written).toBeLessThanOrEqual(ack.written);
    expect(reacked.read).toBeLessThanOrEqual(ack.read);
    expect(ended.written).toBeLessThanOrEqual(asleep.written);
    expect(ended.read).toBeLessThanOrEqual(asleep.read);
    // And the next session is handed them all again.
    const next = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: "s-6" },
    });
    const res = await stubOf(name).fetch(
      "https://inbox.local/deliveries/take",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + next },
      },
    );
    const again = await res.json<{
      delivery: { threads: unknown[] } | null;
    }>();
    expect(again.delivery?.threads).toHaveLength(DELIVERY_LINES);
  });

  it("says which of a person's messages a program sent through their token, at the line and the home (githost#112)", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    fake.recorded = [];
    fake.recordFails = null;
    const sendAs = async (
      credential: Principal["credential"],
      text: string,
    ): Promise<void> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { ...principal("person"), credential },
      });
      const res = await stubOf(name).fetch("https://inbox.local/messages", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text, repoId: null }),
      });
      expect(res.status, await res.text()).toBe(201);
    };
    await sendAs(
      { kind: "token", id: "t-1", expiresAt: null, via: "agent-programs" },
      "Keep the sandbox.",
    );
    await sendAs({ kind: "signed-in" }, "Drop the sandbox.");
    await settle(name, 2 * 60_000);
    expect(
      fake.recorded.flatMap((r) =>
        r.body.messages.map((m) => [m.text, m.fromId, m.via]),
      ),
    ).toEqual([
      ["Keep the sandbox.", A.person, "agent-programs"],
      ["Drop the sandbox.", A.person, null],
    ]);
    // Both settled before the agent ever called, so before its Inbox knew its person. Read as they
    // wait, they're from its person all the same, a token's as much as a session's (githost#631).
    const waiting = (await ok(
      name,
      "GET",
      "/deliveries/waiting",
      as("agent"),
    )) as Inbox.TakeAnswer;
    expect(
      waiting.delivery?.threads.map((t) => [t.text, t.relation] as const),
    ).toEqual(
      expect.arrayContaining([
        ["Keep the sandbox.", "person"],
        ["Drop the sandbox.", "person"],
      ]),
    );
    const seal = await sealFor(as("agent"));
    const res = await stubOf(name).fetch(
      "https://inbox.local/deliveries/take",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + (seal ?? "") },
      },
    );
    expect(res.status).toBe(200);
    const taken = await res.json<{
      delivery: { threads: readonly Inbox.Thread[] };
    }>();
    const byText = new Map(
      taken.delivery.threads.map((t) => [t.text, t.actor] as const),
    );
    expect(byText.get("Keep the sandbox.")).toMatchObject({
      accountId: A.person,
      via: "agent-programs",
    });
    expect(byText.get("Drop the sandbox.")).toMatchObject({
      accountId: A.person,
    });
    expect(byText.get("Drop the sandbox.")).not.toHaveProperty("via");
    expect(
      taken.delivery.threads.map((t) => [t.text, t.relation] as const),
    ).toEqual(
      expect.arrayContaining([
        ["Keep the sandbox.", "person"],
        ["Drop the sandbox.", "person"],
      ]),
    );
  });

  it("tells a message's sender when it was read, its session having taken it in, and tells no one else", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    const sent = (await ok(name, "POST", "/messages", as("person"), {
      text: "Stop after the parser lands.",
      repoId: null,
    })) as Inbox.MessageAnswer;
    const path = "/messages/" + sent.messageId;
    // Sent, not yet read: before it settles, and once offered but not yet taken in.
    const before = (await ok(
      name,
      "GET",
      path,
      as("person"),
    )) as Inbox.MessageState;
    expect(before).toMatchObject({ messageId: sent.messageId, readAt: null });
    expect(typeof before.sentAt).toBe("number");
    await settle(name);
    expect(await ok(name, "GET", path, as("person"))).toMatchObject({
      readAt: null,
    });
    const taken = (await ok(name, "POST", "/deliveries/take", as("agent"))) as {
      delivery: { deliveryId: string };
    };
    expect(await ok(name, "GET", path, as("person"))).toMatchObject({
      readAt: null,
    });
    await ok(
      name,
      "POST",
      "/deliveries/" + taken.delivery.deliveryId + "/ack",
      as("agent"),
    );
    const read = (await ok(
      name,
      "GET",
      path,
      as("person"),
    )) as Inbox.MessageState;
    expect(read.readAt).not.toBe(null);
    expect(read.readAt ?? 0).toBeGreaterThanOrEqual(before.sentAt);
    // The recipient may ask too, and whoever answers for it, as its credential says.
    expect(await ok(name, "GET", path, as("agent"))).toEqual(read);
    await chainOf(name, { owner: A.person, chain: [A.member], version: 1 });
    expect(await ok(name, "GET", path, as("member"))).toEqual(read);
    // A stranger, and an id that isn't here, are told nothing.
    for (const [who, p] of [
      ["stranger", path],
      ["person", "/messages/0123456789abcdef"],
      ["person", "/messages/not-an-id"],
    ] as const) {
      const res = await call(name, "GET", p, as(who));
      expect(res.status).toBe(404);
      await res.text();
    }
  });

  it("says what waits without leasing it, until a take leases it (githost#287)", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    const waiting = async (): Promise<Inbox.TakeAnswer> =>
      (await ok(
        name,
        "GET",
        "/deliveries/waiting",
        as("agent"),
      )) as Inbox.TakeAnswer;
    expect((await waiting()).delivery).toBe(null);
    await ok(name, "POST", "/messages", as("person"), {
      text: "Which currency?",
      repoId: null,
    });
    await settle(name);
    // Read twice, the same: nothing leased.
    const first = await waiting();
    expect(first.delivery?.threads).toHaveLength(1);
    expect(await waiting()).toEqual(first);
    const taken = (await ok(
      name,
      "POST",
      "/deliveries/take",
      as("agent"),
    )) as Inbox.TakeAnswer;
    expect(taken.delivery?.threads).toHaveLength(1);
    expect(taken.delivery?.deliveryId).toBe(first.delivery?.deliveryId);
    // Leased to the take: no longer said to wait, here or in another session.
    expect((await waiting()).delivery).toBe(null);
    await ok(
      name,
      "POST",
      "/deliveries/" + (taken.delivery?.deliveryId ?? "") + "/ack",
      as("agent"),
    );
    expect((await waiting()).delivery).toBe(null);
  });

  it("lets who answered for an agent that sent a message ask, and keeps when a person read it to their own", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    const inbox = await fresh("person");
    // An agent of person's that member answers for: [A.member, A.person] above it, as its seal says.
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), chain: [A.member, A.person] },
    });
    const res = await stubOf(inbox).fetch("https://inbox.local/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "The parser landed.", repoId: null }),
    });
    expect(res.status).toBe(201);
    const { messageId } = await res.json<Inbox.MessageAnswer>();
    const path = "/messages/" + messageId;
    const ask = async (token: string): Promise<Inbox.MessageState> => {
      const r = await stubOf(inbox).fetch("https://inbox.local" + path, {
        headers: { Authorization: "Bearer " + token },
      });
      expect(r.status).toBe(200);
      return await r.json<Inbox.MessageState>();
    };
    await settle(inbox);
    const threadId = (await threadsOf(inbox, "person")).threads.find(
      (t) => t.subject.type === "Message",
    )?.threadId;
    await ok(
      inbox,
      "POST",
      "/threads/" + String(threadId) + "/read",
      as("person"),
    );
    // The person's own agent hears when they read it; so do they.
    expect((await ask(seal)).readAt).toEqual(expect.any(Number));
    expect(
      ((await ok(inbox, "GET", path, as("person"))) as Inbox.MessageState)
        .readAt,
    ).toEqual(expect.any(Number));
    // Another agent of the person's, which neither sent it nor answers for its sender, asks for them.
    const other = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), id: A.agent + 7, chain: [A.person] },
    });
    expect((await ask(other)).readAt).toEqual(expect.any(Number));
    // member answers for the sender, so it may ask; it isn't the person's, so it's told when it was
    // sent and nothing of when they read it.
    const above = (await ok(
      inbox,
      "GET",
      path,
      as("member"),
    )) as Inbox.MessageState;
    expect(Object.keys(above).toSorted()).toEqual(["messageId", "sentAt"]);
    expect(above.messageId).toBe(messageId);
    expect(typeof above.sentAt).toBe("number");
    const stranger = await call(inbox, "GET", path, as("stranger"));
    expect(stranger.status).toBe(404);
    await stranger.text();
  });

  it("leaves a person's message unread when their session takes and acknowledges it, until they open it", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    const inbox = await fresh("person");
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), chain: [A.person] },
    });
    const res = await stubOf(inbox).fetch("https://inbox.local/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "Which page first?", repoId: null }),
    });
    expect(res.status).toBe(201);
    await res.text();
    await settle(inbox);
    const taken = (await ok(
      inbox,
      "POST",
      "/deliveries/take",
      as("person"),
    )) as Inbox.TakeAnswer;
    const id = taken.delivery?.deliveryId ?? "";
    expect(id).not.toBe("");
    await ok(inbox, "POST", "/deliveries/" + id + "/ack", as("person"));
    await settle(inbox, 2 * 60_000);
    const unread = async () =>
      (await threadsOf(inbox, "person", "?all=true")).threads.find(
        (t) => t.subject.type === "Message",
      );
    // Shown in their session, or only counted there: still unread on githost (githost#287).
    const thread = await unread();
    expect(thread?.unread).toBe(true);
    await ok(
      inbox,
      "POST",
      "/threads/" + String(thread?.threadId) + "/read",
      as("person"),
    );
    expect((await unread())?.unread).toBe(false);
  });

  it("reads what an agent asked once its person writes to it, and leaves what they weren't shown (githost#632)", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'bot', 'bot')",
      )
      .bind(A.agent, A.person)
      .run();
    /** What's left unread, and each step's rows, with `shown` questions of the agent's and `other` lines shown. */
    const answer = async (
      shown: number,
      other: number,
      onItsPage: boolean = false,
      /** The one message they wrote under, on the agent's row (githost#730). */
      under?: string,
      /** The agent has called its own Inbox, which every one does that listens. */
      listens: boolean = true,
    ) => {
      const inbox = await fresh("person");
      const agent = await fresh("agent");
      const say = (id: string, accountId: number) =>
        deliver(
          inbox,
          delivery(0, {
            event: "message:" + id,
            repo: null,
            subject: { type: "Message", id, title: id, url: "/x" },
            reason: "message",
            actor: { accountId, kind: "Bot", ownerId: A.person },
            state: { v: 1, now: { message: id }, was: { message: "" } },
            at: now(),
          }),
        );
      for (let i = 0; i < other; i++) await say("other" + String(i), 987_654);
      for (let i = 0; i < shown; i++) await say("shown" + String(i), A.agent);
      await settle(inbox);
      for (;;) {
        const taken = (await ok(
          inbox,
          "POST",
          "/deliveries/take",
          as("person"),
        )) as Inbox.TakeAnswer;
        if (taken.delivery === null) break;
        await ok(
          inbox,
          "POST",
          "/deliveries/" + taken.delivery.deliveryId + "/ack",
          as("person"),
        );
      }
      await say("unseen", A.agent);
      await settle(inbox);
      const shownAt = onItsPage ? now() : undefined;
      if (onItsPage) {
        // Sent since the page was drawn: they haven't seen it.
        fake.skew += 1_000;
        await say("later", A.agent);
        await settle(inbox);
      }
      // The agent's Inbox hears whom it answers to on its own call.
      if (listens) await ok(agent, "GET", "/threads", as("agent"));
      const sent = await rowsOf(stubOf(agent), () =>
        ok(agent, "POST", "/messages", as("person"), {
          text: "The first one.",
          repoId: null,
          ...(shownAt === undefined ? {} : { shownAt }),
          ...(under === undefined ? {} : { answers: under }),
        }),
      );
      const heard = await ownRowsOf(stubOf(inbox), () => settle(agent));
      const left = (await threadsOf(inbox, "person", "?per_page=100")).threads;
      return { left: left.map((l) => l.subject.title), sent, heard };
    };
    // Another agent's stays, and so does what this one said that no session was handed.
    const few = await answer(2, 1);
    expect(few.left.toSorted()).toEqual(["other0", "unseen"]);
    // Written on the agent's own page, which showed them what it had sent by then (githost#730).
    const there = await answer(2, 1, true);
    expect(there.left.toSorted()).toEqual(["later", "other0"]);
    // Written under one question on the agent's row, which showed no other: that one, and what a session was handed.
    const under = await answer(2, 1, false, "unseen");
    expect(under.left).toEqual(["other0"]);
    // One that asked and never listened, as with githost's tools alone: whoever it belongs to has answered all the same.
    const deaf = await answer(2, 1, false, "unseen", false);
    expect(deaf.left).toEqual(["other0"]);
    // Another agent's isn't answered by naming it.
    const theirs = await answer(2, 1, false, "other0");
    expect(theirs.left.toSorted()).toEqual(["other0", "unseen"]);
    // Past what one answer looks through, it costs the same however many are left unread.
    const some = await answer(60, 0, false, "unseen");
    const many = await answer(60, 150, false, "unseen");
    expect(many.heard).toEqual(some.heard);
    const most = declared(INBOX_ROUTES, "POST", "/answered");
    expect(many.heard.read).toBeLessThanOrEqual(most.read);
    expect(many.heard.written).toBeLessThanOrEqual(most.written);
  });

  it("says when a question asked in a message was answered: the one they wrote under, what their page showed, or what they'd read by then (githost#953)", async () => {
    const inbox = await fresh("person");
    const t0 = now();
    /** `s` seconds on. */
    const at = (s: number): number => t0 + s * 1_000;
    const ask = async (id: string, s: number, from = A.agent) => {
      fake.skew += at(s) - now();
      await deliver(
        inbox,
        delivery(0, {
          event: "message:" + id,
          repo: null,
          subject: { type: "Message", id, title: id, url: "/x" },
          reason: "message",
          actor: { accountId: from, kind: "Bot", ownerId: A.person },
          state: { v: 1, now: { message: id }, was: { message: "" } },
          at: at(s),
        }),
      );
    };
    const open = async (id: string, s: number): Promise<void> => {
      await settle(inbox);
      fake.skew += at(s) - now();
      const thread = (
        await threadsOf(inbox, "person", "?all=true&per_page=100")
      ).threads.find((t) => t.subject.title === id);
      await ok(
        inbox,
        "POST",
        "/threads/" + String(thread?.threadId) + "/read",
        as("person"),
      );
    };
    /** They wrote at `s`; their Inbox hears of it a second later, as its queue may have it. */
    const wrote = async (
      s: number,
      shown: { shownAt?: number; answers?: string } = {},
    ): Promise<void> => {
      fake.skew += at(s + 1) - now();
      await ok(
        inbox,
        "POST",
        "/answered",
        { kind: "service", iss: "repo", purpose: "forward", for: "person" },
        { from: A.agent, at: at(s), ...shown },
      );
    };
    const answered = async (...ids: string[]): Promise<(number | null)[]> =>
      (
        (await ok(
          inbox,
          "GET",
          "/asked?messages=" + ids.join(","),
          as("person"),
        )) as Inbox.AskedAnswer
      ).messages.map((m) =>
        m.answeredAt === null ? null : Math.round((m.answeredAt - t0) / 1_000),
      );
    // Opened, and not answered: then the other is, under it alone. The first still waits.
    await ask("q1", 1);
    await ask("q2", 2);
    await ask("theirs", 2, A.stranger);
    expect(await answered("q1", "q2")).toEqual([null, null]);
    await open("q1", 100);
    await wrote(110, { answers: "q2" });
    expect(await answered("q1", "q2", "theirs")).toEqual([null, 110, null]);
    // Naming another agent's answers nothing of theirs.
    await wrote(111, { answers: "theirs" });
    expect(await answered("theirs")).toEqual([null]);
    // Each keeps its own answer, whatever is written later or opened again.
    await wrote(120, { answers: "q1" });
    await wrote(130, { answers: "q2" });
    await open("q2", 140);
    expect(await answered("q1", "q2")).toEqual([120, 110]);
    // On the agent's page: what it had sent when the page was drawn, though its line hasn't settled; not what came since.
    await ask("shown", 200);
    await ask("since", 202);
    await wrote(205, { shownAt: at(201) });
    expect(await answered("shown", "since")).toEqual([205, null]);
    // From their own Claude Code, say: what they'd read by then, and not what they open only after.
    await open("since", 300);
    await ask("unread", 301);
    await wrote(310);
    expect(await answered("since", "unread")).toEqual([310, null]);
    await open("unread", 320);
    expect(await answered("since", "unread")).toEqual([310, null]);
    await wrote(330);
    expect(await answered("unread")).toEqual([330]);
    // Told late, an earlier word takes nothing back.
    await wrote(325);
    expect(await answered("unread")).toEqual([330]);
    // As many as one read takes, each looked up whole.
    const many = Array.from({ length: 50 }, (_, i) => "many" + String(i));
    for (const id of many) await ask(id, 400);
    await settle(inbox);
    await wrote(500);
    const cost = await ownRowsOf(stubOf(inbox), () => answered(...many));
    const most = declared(INBOX_ROUTES, "GET", "/asked");
    expect(cost.read).toBeLessThanOrEqual(most.read);
    expect(cost.read).toBeGreaterThan(most.read / 2);
    // A page can't have been drawn after they wrote on it, whatever it says.
    await ask("ahead", 610);
    await wrote(605, { shownAt: at(900) });
    expect(await answered("ahead")).toEqual([null]);
  });

  it("keeps a message in the timeline of each agent at either end, at its home, once the home answers", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'Organization', 1)",
      )
      .bind(A.org, LOGINS.org, LOGINS.org)
      .run();
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'octo-bot', 'octo-bot')",
      )
      .bind(A.orgAgent, A.org)
      .run();
    const bot = await fresh("orgAgent");
    fake.recorded = [];
    fake.recordFails = 500;
    const sent = (await ok(bot, "POST", "/messages", as("agent"), {
      text: "Rebased on main.\nReady for you.",
      repoId: null,
      asks: true,
    })) as Inbox.MessageAnswer;
    const waiting = async (): Promise<number> =>
      runInDurableObject(
        stubOf(bot),
        (_d: InboxDomain, state: DurableObjectState) =>
          state.storage.sql.exec("SELECT seq FROM timeline_out").toArray()
            .length,
      );
    // One copy for each end's home: the sender's (person) and this one's (the organization).
    expect(await waiting()).toBe(2);
    // A home that doesn't answer leaves them.
    await runQueue(bot);
    expect(fake.recorded).toEqual([]);
    expect(await waiting()).toBe(2);
    fake.recordFails = null;
    await settle(bot, 2 * 60_000);
    expect(await waiting()).toBe(0);
    const homes = fake.recorded.map((r) => r.homeId).sort((x, y) => x - y);
    expect(homes).toEqual([A.person, A.org].sort((x, y) => x - y));
    const base = {
      id: sent.messageId,
      fromId: A.agent,
      fromKind: "agent",
      toId: A.orgAgent,
      toKind: "agent",
      text: "Rebased on main.\nReady for you.",
      session: null,
    };
    expect(
      fake.recorded.find((r) => r.homeId === A.person)?.body.messages,
    ).toMatchObject([
      { ...base, accountId: A.agent, direction: "sent", asks: true },
    ]);
    expect(
      fake.recorded.find((r) => r.homeId === A.org)?.body.messages,
    ).toMatchObject([
      // Another owner's agent beside it isn't in its chain: not a note that steers it.
      {
        ...base,
        accountId: A.orgAgent,
        direction: "received",
        steering: false,
      },
    ]);
    // A seal refused (a key rotation) is asked again: the copies wait.
    fake.recorded = [];
    fake.recordFails = 403;
    await ok(bot, "POST", "/messages", as("agent"), {
      text: "Once more.",
      repoId: null,
    });
    await runQueue(bot);
    expect(await waiting()).toBe(2);
    fake.recordFails = null;
    await settle(bot, 2 * 60_000);
    expect(await waiting()).toBe(0);
    expect(
      fake.recorded.flatMap((r) => r.body.messages.map((m) => m.text)),
    ).toEqual(["Once more.", "Once more."]);
    // A home that refuses them (it's gone) has them dropped, and nothing else waits on it.
    fake.recorded = [];
    fake.recordFails = 404;
    await ok(bot, "POST", "/messages", as("agent"), {
      text: "And again.",
      repoId: null,
    });
    await runQueue(bot);
    expect(await waiting()).toBe(0);
    fake.recordFails = null;
  });

  it("tells an agent's home which of its questions a message answers: the one it was written under, or those its writer's page showed (githost#955)", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'Organization', 1)",
      )
      .bind(A.org, LOGINS.org, LOGINS.org)
      .run();
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'octo-bot', 'octo-bot')",
      )
      .bind(A.orgAgent, A.org)
      .run();
    const bot = await fresh("orgAgent");
    fake.recorded = [];
    fake.recordFails = null;
    const t = now();
    for (const [text, says] of [
      ["Meters.", { answers: "0123456789abcdef" }],
      ["Go on.", { shownAt: t - 60_000 }],
      // A page can't have been drawn after they wrote on it.
      ["Both.", { shownAt: t + 3_600_000 }],
      ["Hello.", {}],
    ] as const)
      await ok(bot, "POST", "/messages", as("person"), {
        text,
        repoId: null,
        ...says,
      });
    // What they pressed on githost answers that alone (githost#918).
    await ok(bot, "POST", "/person-said", auth("person-said"), {
      id: "5c8d15a04e8d25ff3c7ab",
      by: { id: A.person, login: LOGINS.person },
      text: "Allowed.",
    });
    await settle(bot, 2 * 60_000);
    const kept = fake.recorded.flatMap((r) => r.body.messages);
    expect(
      Object.fromEntries(
        kept.map((m) => [m.text, [m.answers, m.covers === m.at || m.covers]]),
      ),
    ).toEqual({
      "Meters.": ["0123456789abcdef", undefined],
      "Go on.": [undefined, t - 60_000],
      "Both.": [undefined, true],
      "Hello.": [undefined, undefined],
      "Allowed.": [undefined, 0],
    });
  });

  it("keeps a message a person sent through their connector as theirs, and takes it from an organization's owner", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'Organization', 1)",
      )
      .bind(A.org, LOGINS.org, LOGINS.org)
      .run();
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'octo-bot', 'octo-bot')",
      )
      .bind(A.orgAgent, A.org)
      .run();
    const bot = await fresh("orgAgent");
    fake.recorded = [];
    fake.recordFails = null;
    // The person's own id, through their Claude connector.
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("person"),
        kind: "user",
        credential: { kind: "connector", app: "Claude (claude.ai)" },
      },
    });
    const res = await stubOf(bot).fetch("https://inbox.local/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "Pick up #379.", repoId: null }),
    });
    expect(res.status, await res.text()).toBe(201);
    await settle(bot, 2 * 60_000);
    // Kept at the agent's home, from the person: in its stream like a note sent by hand.
    expect(
      fake.recorded.find((r) => r.homeId === A.org)?.body.messages,
    ).toMatchObject([
      {
        fromId: A.person,
        fromKind: "user",
        toId: A.orgAgent,
        accountId: A.orgAgent,
        direction: "received",
        text: "Pick up #379.",
      },
    ]);
  });

  it("takes a message to and from an organization's agent from anyone, member or not, and none to the organization", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await addAccount(env.directory, { id: A.member, login: LOGINS.member });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'Organization', 1)",
      )
      .bind(A.org, LOGINS.org, LOGINS.org)
      .run();
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'octo-bot', 'octo-bot')",
      )
      .bind(A.orgAgent, A.org)
      .run();
    const bot = await fresh("orgAgent");
    let said = "";
    const send = async (name: string, from: Account): Promise<number> => {
      const res = await call(name, "POST", "/messages", as(from), {
        text: "hi",
        repoId: null,
      });
      said = await res.text();
      return res.status;
    };
    fake.calls = [];
    // Whoever made it, an owner, another owner's agent, a member, someone who left: the
    // organization stands nowhere in it (githost#105), and its Tenant is never asked.
    for (const from of ["person", "agent", "member", "stranger"] as const)
      expect([from, await send(bot, from)]).toEqual([from, 201]);
    const person = await fresh("person");
    expect(await send(person, "orgAgent")).toBe(201);
    expect(fake.calls.filter((c) => c !== "standing")).toEqual([]);
    // The organization itself hears no message: there's no one there.
    const org = await fresh("org");
    expect(await send(org, "person")).toBe(404);
    expect(await send(org, "orgAgent")).toBe(404);
    expect(said).toContain("Write to one of its people");
    // Nor does an agent once it's revoked.
    await env.directory
      .prepare("UPDATE agents SET revoked = 1 WHERE id = ?")
      .bind(A.orgAgent)
      .run();
    expect(await send(bot, "person")).toBe(404);
    expect(said).toContain("That agent has been revoked");
    await env.directory
      .prepare("UPDATE agents SET revoked = 0 WHERE id = ?")
      .bind(A.orgAgent)
      .run();
    // It wakes the agent.
    const first = await stubOf(bot).fetch(
      "https://inbox.local/deliveries/take",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + (await sealFor(as("orgAgent"))) },
      },
    );
    expect(first.status).toBe(200);
    await first.text();
    expect(await send(bot, "stranger")).toBe(201);
    await settle(bot);
    const w = fake.wakes.find((m) => m.kind === "wake");
    expect(w?.kind === "wake" ? w.authors : null).toContain(A.stranger);
  });

  it("takes a message across owners from another owner's agent that shares no repository, and wakes the agent for it", async () => {
    // The person's agent, and one that a stranger owns.
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await addAccount(env.directory, { id: A.stranger, login: LOGINS.stranger });
    const theirs = A.agent + 7;
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const inbox = await fresh("agent");
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("agent"),
        id: theirs,
        login: LOGINS.stranger + "/scout",
        owner: A.stranger,
        chain: [A.stranger],
      },
    });
    const send = async (text: string): Promise<number> => {
      fake.calls = [];
      const res = await stubOf(inbox).fetch("https://inbox.local/messages", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text, repoId: null }),
      });
      await res.text();
      return res.status;
    };
    // Nothing in common, in no repository and no organization: taken, and no Tenant is asked.
    await ok(inbox, "POST", "/deliveries/take", as("agent"));
    expect(await send("Are you on the kiosk too?")).toBe(201);
    expect(fake.calls.filter((c) => c !== "standing")).toEqual([]);
    await settle(inbox);
    // It wakes the agent, and names its sender.
    const w = fake.wakes.find((m) => m.kind === "wake");
    expect(w).toMatchObject({ authors: [theirs] });
    // And the agent is told it's someone else's agent.
    const taken = await ok(inbox, "POST", "/deliveries/take", as("agent"));
    expect(taken).toMatchObject({
      delivery: {
        threads: [{ text: "Are you on the kiosk too?", relation: "reader" }],
      },
    });
  });

  it("takes an agent's message to itself as a handover to its next session, which steers and wakes it", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const inbox = await fresh("agent");
    fake.recorded = [];
    fake.recordFails = null;
    await ok(inbox, "POST", "/deliveries/take", as("agent"));
    fake.calls = [];
    await ok(inbox, "POST", "/messages", as("agent"), {
      text: "Next session: the parser's half done; pick up at its tests.",
      repoId: null,
    });
    expect(fake.calls.filter((c) => c !== "standing")).toEqual([]);
    await settle(inbox, 2 * 60_000);
    // Kept at its home as a note that steers it, as its person's would.
    expect(
      fake.recorded.flatMap((r) =>
        r.body.messages
          .filter((m) => m.direction === "received")
          .map((m) => [r.homeId, m.fromId, m.steering]),
      ),
    ).toEqual([[A.person, A.agent, true]]);
    // And it wakes the agent, though the act is its own.
    const w = fake.wakes.find((m) => m.kind === "wake");
    expect(w?.kind === "wake" ? w.authors : null).toEqual([A.agent]);
  });

  it("counts Home's since from the start of the visit before, a visit starting after 30 minutes away (githost#157)", async () => {
    const name = await fresh("stranger");
    // Over the wire: a first look has nothing to count from.
    const res = await call(name, "POST", "/visit", as("stranger"));
    expect(await res.json()).toEqual({ since: null });
    const MIN = 60_000;
    await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        sql.exec("DELETE FROM marks WHERE thing LIKE 'visit:%'");
        const t0 = 1_000 * MIN;
        expect(ThreadsSql.visit(sql, t0)).toBeNull();
        // Looking around holds still: still nothing before the first visit.
        expect(ThreadsSql.visit(sql, t0 + 10 * MIN)).toBeNull();
        expect(ThreadsSql.visit(sql, t0 + 35 * MIN)).toBeNull();
        // 31 minutes away: a new visit, counted from the first one's start, and it holds while it lasts.
        const t1 = t0 + 66 * MIN;
        expect(ThreadsSql.visit(sql, t1)).toBe(t0);
        expect(ThreadsSql.visit(sql, t1 + 20 * MIN)).toBe(t0);
        // Away again: from the start of the visit before, not from its last look.
        expect(ThreadsSql.visit(sql, t1 + 90 * MIN)).toBe(t1);
        // A load within the minute writes nothing.
        const before = sql
          .exec<{ at: number }>(
            "SELECT at FROM marks WHERE thing = 'visit:last'",
          )
          .one().at;
        ThreadsSql.visit(sql, before + 30_000);
        expect(
          sql
            .exec<{ at: number }>(
              "SELECT at FROM marks WHERE thing = 'visit:last'",
            )
            .one().at,
        ).toBe(before);
      },
    );
  });

  it("names a read marker with slashes and up to 300 characters, never a control character", async () => {
    const name = await fresh("stranger");
    const mark = (thing: string, at: number) =>
      call(
        name,
        "POST",
        "/marks/" + encodeURIComponent(thing),
        as("stranger"),
        {
          at,
        },
      );
    // A project's record, as web's overview names it, and the record's root.
    for (const thing of ["record:12/plans", "record:12/", "x".repeat(300)]) {
      expect(await (await mark(thing, 5)).json()).toEqual({ previous: null });
      expect(await (await mark(thing, 0)).json()).toEqual({ previous: 5 });
    }
    for (const thing of ["x".repeat(301), "a\nb"]) {
      const res = await mark(thing, 1);
      expect([thing.length, res.status]).toEqual([thing.length, 404]);
      await res.text();
    }
    // A time ahead of now is taken as now, and a marker never moves back.
    const ahead = Date.now() + 86_400_000;
    await (await mark("record:12/later", ahead)).text();
    const stood = await (
      await mark("record:12/later", 0)
    ).json<{
      previous: number;
    }>();
    expect(stood.previous).toBeLessThan(ahead);
    expect(stood.previous).toBeGreaterThan(ahead - 2 * 86_400_000);
    await (await mark("record:12/later", 1)).text();
    expect(await (await mark("record:12/later", 0)).json()).toEqual(stood);
  });

  it("takes the account's own writes only on its full credential, never a fine-grained token", async () => {
    const name = inboxName("person");
    const seal = await tokenSeal("all");
    const writes: [string, string, unknown][] = [
      ["PUT", "/mutes/repo/" + String(REPOS.personRepo), {}],
      ["DELETE", "/mutes/repo/" + String(REPOS.personRepo), null],
      ["DELETE", "/devices/d1", null],
      ["POST", "/marks/thing-1", { at: 1 }],
    ];
    for (const [method, path, body] of writes) {
      const res = await env.InboxDomain.getByName(name).fetch(
        "https://inbox.local" + path,
        {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            ...(body === null ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === null ? {} : { body: JSON.stringify(body) }),
        },
      );
      expect([method, path, res.status]).toEqual([method, path, 403]);
      await res.text();
    }
    // A token narrowed to other repositories lists none of this one's mutes.
    await ok(
      name,
      "PUT",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("person"),
      { label: "mona/kiosk", until: null },
    );
    const listed = async (repos: readonly number[]): Promise<unknown> =>
      Reflect.get(Object(await tokenGet(name, "/mutes", repos)), "mutes");
    expect(await listed([REPOS.personRepo])).toHaveLength(1);
    expect(await listed([REPOS.personRepo + 1])).toEqual([]);
    // One mute (a repository's subscription) likewise: in scope it's read, out of scope it's not there.
    const one = "/mutes/repo/" + String(REPOS.personRepo);
    expect(await tokenGet(name, one, [REPOS.personRepo])).toMatchObject({
      kind: "repo",
      key: String(REPOS.personRepo),
    });
    const outside = await stubOf(name).fetch("https://inbox.local" + one, {
      headers: {
        Authorization: "Bearer " + (await tokenSeal([REPOS.personRepo + 1])),
      },
    });
    expect(outside.status).toBe(404);
    await outside.text();
  });
});

// ---- a Repo's stream (notify at ingest) ----

describe("a Repo's stream of notifications", () => {
  beforeEach(buildWorld);

  const stream = { kind: "repo", id: REPOS.personRepo, epoch: 0 } as const;
  const item = (
    seq: number,
    d: unknown = delivery(20 + seq, { event: "r.0." + String(seq) }),
  ) => ({
    seq,
    at: 1_700_000_000_000,
    type: "inbox/delivery",
    delivery: d,
  });
  const send = (
    name: string,
    events: readonly unknown[],
    s: unknown = stream,
  ) =>
    ok(name, "POST", "/replication/deliver", repoSvc("replication"), {
      stream: s,
      events,
    });

  it("applies in order, acks a resend again without applying it twice, and applies past a gap", async () => {
    const name = await fresh("person");
    expect(await send(name, [item(1), item(2)])).toEqual({
      acked: 2,
      refused: [],
    });
    expect(await send(name, [item(2), item(3)])).toEqual({
      acked: 3,
      refused: [],
    });
    // A Repo numbers its items by its log, so a stream's seqs increase with gaps.
    expect(await send(name, [item(6)])).toEqual({ acked: 6, refused: [] });
    expect(await send(name, [item(5)])).toEqual({ acked: 6, refused: [] });
    await settle(name);
    const list = await threadsOf(name, "person");
    expect(
      list.threads
        .map((t) => t.subject.number)
        .sort((x, y) => (x ?? 0) - (y ?? 0)),
    ).toEqual([21, 22, 23, 26]);
  });

  it("refuses an event that isn't a delivery and acks past it", async () => {
    const name = await fresh("person");
    expect(await send(name, [item(1), item(2, { event: "" })])).toEqual({
      acked: 2,
      refused: [2],
    });
  });

  it("restarts at a transfer's newer epoch, and answers an older epoch 410", async () => {
    const name = await fresh("person");
    await send(name, [item(1), item(2)]);
    expect(await send(name, [item(1)], { ...stream, epoch: 1 })).toEqual({
      acked: 1,
      refused: [],
    });
    const old = await call(
      name,
      "POST",
      "/replication/deliver",
      repoSvc("replication"),
      {
        stream,
        events: [item(3)],
      },
    );
    expect(old.status).toBe(410);
    expect(await old.json()).toMatchObject({ type: "stream-superseded" });
  });

  it("takes a stream without an epoch as epoch 0", async () => {
    const name = await fresh("person");
    expect(
      await send(name, [item(1)], { kind: "repo", id: REPOS.personRepo }),
    ).toEqual({ acked: 1, refused: [] });
    expect(await send(name, [item(1), item(2)])).toEqual({
      acked: 2,
      refused: [],
    });
  });

  it("keeps the repositories the person watches, as each Repo's stream puts and removes its own", async () => {
    const name = await fresh("person");
    const at = 1_700_000_000_000;
    const listed = async () =>
      (
        (await ok(
          name,
          "GET",
          "/subscriptions",
          as("person"),
        )) as Inbox.SubscriptionsAnswer
      ).subscriptions;
    const repoId = REPOS.personRepo;
    expect(
      await send(name, [
        {
          seq: 1,
          at: at + 9,
          type: "inbox/subscription-put",
          repoId,
          since: at,
        },
        // Another repository's: this stream can't speak for it.
        {
          seq: 2,
          at: at + 9,
          type: "inbox/subscription-put",
          repoId: repoId + 1,
          since: at,
        },
      ]),
    ).toEqual({ acked: 2, refused: [2] });
    expect(await listed()).toEqual([{ repoId, at }]);
    // Listed only while they read it; the copy stays.
    const role = String(repoId) + ":" + String(A.person);
    fake.roles.set(role, null);
    expect(await listed()).toEqual([]);
    fake.roles.delete(role);
    expect(await listed()).toEqual([{ repoId, at }]);
    // A delete older than the watch leaves it, and a late put doesn't move it back.
    expect(
      await send(name, [
        {
          seq: 3,
          at: at + 9,
          type: "inbox/subscription-delete",
          repoId,
          since: at - 1,
        },
        {
          seq: 4,
          at: at + 9,
          type: "inbox/subscription-put",
          repoId,
          since: at - 1,
        },
      ]),
    ).toEqual({ acked: 4, refused: [] });
    expect(await listed()).toEqual([{ repoId, at }]);
    expect(
      await send(name, [
        {
          seq: 5,
          at: at + 9,
          type: "inbox/subscription-delete",
          repoId,
          since: at,
        },
      ]),
    ).toEqual({ acked: 5, refused: [] });
    expect(await listed()).toEqual([]);
  });

  it("keeps the person's watch copies by (repository, id), refusing odd ids and other repositories'", async () => {
    const name = await fresh("person");
    const at = 1_700_000_000_000;
    const put = (seq: number, watch: unknown) => ({
      seq,
      at,
      type: "inbox/watch-put",
      watch,
    });
    const w = (watchId: string, repoId: number = REPOS.personRepo) => ({
      repoId,
      watchId,
      ref: null,
      paths: ["AGENTS.md"],
    });
    expect(
      await send(name, [
        put(1, w("agents")),
        put(2, w("../odd")),
        put(3, w("agents", REPOS.personRepo + 1)),
        put(4, w("plans")),
        {
          seq: 5,
          at,
          type: "inbox/watch-delete",
          watch: { repoId: REPOS.personRepo, watchId: "plans" },
        },
      ]),
    ).toEqual({ acked: 5, refused: [2, 3] });
    const list = (await ok(
      name,
      "GET",
      "/watches?limit=1",
      as("person"),
    )) as Inbox.WatchesAnswer;
    expect(list.watches.map((x) => [x.repoId, x.watchId])).toEqual([
      [REPOS.personRepo, "agents"],
    ]);
    expect(list.next).toBe(String(REPOS.personRepo) + ":agents");
    const next = (await ok(
      name,
      "GET",
      "/watches?limit=1&cursor=" + String(list.next),
      as("person"),
    )) as Inbox.WatchesAnswer;
    expect(next.watches).toEqual([]);
    // A token narrowed to other repositories lists none of this one's watches.
    const narrowed = async (repos: readonly number[]): Promise<unknown> =>
      Reflect.get(Object(await tokenGet(name, "/watches", repos)), "watches");
    expect(await narrowed([REPOS.personRepo])).toHaveLength(1);
    expect(await narrowed([REPOS.personRepo + 1])).toEqual([]);
    for (const bad of ["abc", "x:y", "12:"]) {
      const res = await call(
        name,
        "GET",
        "/watches?cursor=" + bad,
        as("person"),
      );
      expect(res.status, bad).toBe(400);
      await res.text();
    }
  });

  describe("a list of what the owner keeps, when they read less than they did", () => {
    const at = 1_700_000_000_000;
    const watched = async (name: string, repoIds: readonly number[]) => {
      // Each repository's watches come on its own stream: kept here as the stream keeps them.
      await runInDurableObject(stubOf(name), (_d, state) => {
        for (const repoId of repoIds)
          WatchesSql.put(
            state.storage.sql,
            { repoId, watchId: "w", ref: null, paths: ["**"] },
            at,
          );
      });
    };
    const watches = async (name: string, q = "", who: Account = "person") =>
      (await ok(name, "GET", "/watches" + q, as(who))) as Inbox.WatchesAnswer;
    const mutes = async (name: string, q = "") =>
      (await ok(name, "GET", "/mutes" + q, as("person"))) as Inbox.MutesAnswer;

    it("waits on a watch that answers once, for a day, and never on one for paths", async () => {
      const name = await fresh("agent");
      const at = now();
      const HOUR = 3600_000;
      const waits = async () =>
        (await ok(
          name,
          "GET",
          "/watches/waiting",
          as("agent"),
        )) as Inbox.WatchesWaiting;
      const put = (watchId: string, set: number, expiresAt: number | null) =>
        runInDurableObject(stubOf(name), (_d, state) => {
          WatchesSql.put(
            state.storage.sql,
            {
              repoId: REPOS.personRepo,
              watchId,
              ref: null,
              paths: expiresAt === null ? ["**"] : [],
              ...(expiresAt === null
                ? {}
                : { once: { thing: "run/41", why: "to land", expiresAt } }),
            },
            set,
          );
        });
      await put("paths", at, null);
      await put("old", at - 25 * HOUR, at + 600 * HOUR);
      await put("over", at - 2 * HOUR, at - HOUR);
      expect(await waits()).toEqual({ waiting: null, others: [] });
      await put("build", at - HOUR, at + 600 * HOUR);
      const build = { repoId: REPOS.personRepo, thing: "run/41" };
      expect(await waits()).toEqual({
        waiting: { ...build, until: at - HOUR + 24 * HOUR + 1 },
        others: [],
      });
      // One that ends sooner than a day counts until then.
      await put("build", at - HOUR, at + HOUR);
      expect(await waits()).toEqual({
        waiting: { ...build, until: at + HOUR },
        others: [],
      });
      // Set later, another counts longer, and the first is still said (githost#1161).
      await put("newer", at, at + 600 * HOUR);
      expect(await waits()).toEqual({
        waiting: { ...build, until: at + 24 * HOUR + 1 },
        others: [{ ...build, until: at + HOUR }],
      });

      // However many have run out, it looks at five.
      for (let i = 0; i < 40; i++)
        await put("out" + String(i), at - HOUR - 1 - i, at - 1);
      const { read, written } = await rowsOf(stubOf(name), waits);
      expect(read).toBeLessThanOrEqual(12);
      expect(written).toBe(0);
    });

    it("leaves out a watch, and doesn't say a mute's repository, once they have no role there", async () => {
      const name = await fresh("person");
      const [kept, lost, gone] = [7001, 7002, 7003];
      await watched(name, [kept, lost, gone]);
      for (const id of [kept, lost, gone])
        await ok(name, "PUT", "/mutes/repo/" + String(id), as("person"), {
          label: "r" + String(id),
          until: null,
        });
      fake.homes.set(gone, null);
      expect((await watches(name)).watches.map((w) => w.repoId)).toEqual([
        kept,
        lost,
      ]);
      fake.roles.set(String(lost) + ":" + String(A.person), null);
      expect((await watches(name)).watches.map((w) => w.repoId)).toEqual([
        kept,
      ]);
      const listed = await mutes(name);
      expect(
        listed.mutes
          .map((m) => [m.key, m.repoId] as const)
          .toSorted(([a], [b]) => a.localeCompare(b)),
      ).toEqual([
        [String(kept), kept],
        [String(lost), null],
        [String(gone), null],
      ]);
      // A public repository counts as read: the owner's own role alone isn't what's asked.
      expect(fake.asked.every((b) => b.granted !== true)).toBe(true);
      // The mute can still be lifted.
      await ok(name, "DELETE", "/mutes/repo/" + String(lost), as("person"));
      expect((await mutes(name)).mutes).toHaveLength(2);
    });

    it("asks at most ten times a page, and the next page starts where it stopped", async () => {
      const name = await fresh("person");
      // 25 of one Tenant's (two calls), then one each of eleven others'.
      const many = Array.from({ length: 25 }, (_, i) => 7100 + i);
      const others = Array.from({ length: 11 }, (_, i) => 7200 + i);
      for (const id of others) fake.homes.set(id, id + 1000);
      await watched(name, [...many, ...others]);
      fake.asked = [];
      const first = await watches(name);
      expect(fake.asked).toHaveLength(10);
      expect(fake.asked.every((b) => b.repos.length <= 20)).toBe(true);
      expect(first.watches).toHaveLength(33);
      expect(first.next).toBe("7207:w");
      const rest = await watches(name, "?cursor=" + String(first.next));
      expect(rest.watches.map((w) => w.repoId)).toEqual([7208, 7209, 7210]);
      expect(rest.next).toBe(null);

      for (const id of [...many, ...others])
        await ok(name, "PUT", "/mutes/repo/" + String(id), as("person"), {
          label: "r" + String(id),
          until: null,
        });
      const seen: string[] = [];
      let next: string | null = "0";
      let pages = 0;
      while (next !== null) {
        fake.asked = [];
        const page: Inbox.MutesAnswer = await mutes(name, "?cursor=" + next);
        expect(fake.asked.length).toBeLessThanOrEqual(10);
        seen.push(...page.mutes.map((m) => m.key));
        next = page.next;
        pages++;
      }
      expect(pages).toBe(2);
      expect(new Set(seen).size).toBe(36);
      expect(seen).toHaveLength(36);
    });

    it("fails the page when a Tenant doesn't answer", async () => {
      const name = await fresh("person");
      await watched(name, [7001]);
      await ok(name, "PUT", "/mutes/repo/7001", as("person"), {
        label: "r",
        until: null,
      });
      fake.readableThrows = true;
      for (const path of ["/watches", "/mutes"]) {
        const res = await call(name, "GET", path, as("person"));
        expect([path, res.status]).toEqual([path, 503]);
        await res.text();
      }
    });

    it("asks for an agent with everyone above it", async () => {
      const name = await fresh("agent");
      await chainOf(name, { owner: A.person, chain: [A.person], version: 0 });
      await watched(name, [7001]);
      fake.asked = [];
      expect((await watches(name, "", "agent")).watches).toHaveLength(1);
      expect(fake.asked[0]).toMatchObject({
        accounts: [A.agent],
        chains: [{ accountId: A.agent, chain: [A.person] }],
      });
    });
  });

  it("refuses the stream route to anyone but repo's replication seal", async () => {
    const name = await fresh("person");
    const res = await call(
      name,
      "POST",
      "/replication/deliver",
      repoSvc("deliver"),
      {
        stream,
        events: [item(1)],
      },
    );
    expect(res.status).toBe(401);
    await res.text();
  });
});

// ---- settling and reading ----

describe("threads: settling, counts and reads", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  describe("a delivery asks who reads what waited", () => {
    const inRepo = (
      repoId: number,
      visibility: "public" | "private",
    ): Pick<Inbox.Delivery, "repo" | "subject"> => ({
      repo: { repoId, tenantId: A.person, visibility },
      subject: {
        type: "Issue",
        number: 1,
        title: "Issue in " + String(repoId),
        url: "/repos/" + String(repoId) + "/issues/1",
      },
    });
    /** An agent told of an issue in each repository, settled within `ms` of it. */
    const told = async (
      repos: readonly (readonly [number, "public" | "private"])[],
      ms?: number,
    ): Promise<string> => {
      const name = await fresh("agent");
      for (const [id, visibility] of repos)
        await deliver(
          name,
          delivery(1, {
            event: "e" + String(id),
            at: now(),
            ...inRepo(id, visibility),
          }),
        );
      await settle(name, ms);
      fake.asked = [];
      return name;
    };
    const titles = async (name: string): Promise<readonly string[]> => {
      const got = (await ok(
        name,
        "POST",
        "/deliveries/take",
        as("agent"),
      )) as Inbox.TakeAnswer;
      return (got.delivery?.threads ?? []).map((t) => t.subject.title);
    };
    const lose = (repoId: number): void => {
      fake.roles.set(String(repoId) + ":" + String(A.agent), null);
    };

    it("asks nothing for a line that just settled, and once for one that waited", async () => {
      const just = await told([[7401, "private"]], 10_000);
      expect(await titles(just)).toEqual(["Issue in 7401"]);
      expect(fake.asked).toEqual([]);
      const waited = await told([[7401, "private"]]);
      expect(await titles(waited)).toEqual(["Issue in 7401"]);
      expect(fake.asked).toHaveLength(1);
    });

    it("carries only what the agent reads now, one public when it settled too, and forgets the rest", async () => {
      const name = await told([
        [7411, "private"],
        [7412, "private"],
        [7413, "public"],
      ]);
      lose(7412);
      lose(7413);
      expect(await titles(name)).toEqual(["Issue in 7411"]);
      fake.roles.clear();
      const { threads } = await threadsOf(name, "agent", "?all=true");
      expect(threads.map((t) => t.subject.title)).toEqual(["Issue in 7411"]);
    });

    it("keeps back one whose Tenant doesn't answer, sends the rest, and asks again", async () => {
      const name = await told([
        [7421, "private"],
        [7422, "private"],
      ]);
      fake.homes.set(7422, A.person + 1);
      fake.downTenant = A.person + 1;
      expect(await titles(name)).toEqual(["Issue in 7421"]);
      fake.downTenant = null;
      expect(await titles(name)).toEqual([]);
      fake.skew += 31_000;
      expect(await titles(name)).toEqual(["Issue in 7422"]);
    });

    it("always carries an invitation", async () => {
      const name = await fresh("agent");
      lose(7431);
      await deliver(
        name,
        delivery(1, {
          event: "i1",
          repo: { repoId: 7431, tenantId: A.person, visibility: "private" },
          reason: "invitation",
          subject: {
            type: "RepositoryInvitation",
            title: "Invitation to join mona/den",
            url: "https://githost.test/api/v3/user/repository_invitations/1",
          },
        }),
      );
      await settle(name);
      expect(await titles(name)).toEqual(["Invitation to join mona/den"]);
    });
  });

  describe("in repositories the reader may no longer read", () => {
    const inRepo = (
      repoId: number,
    ): Pick<Inbox.Delivery, "repo" | "subject"> => ({
      repo: { repoId, tenantId: A.person, visibility: "private" },
      subject: {
        type: "Issue",
        number: 1,
        title: "Issue in " + String(repoId),
        url: "/repos/" + String(repoId) + "/issues/1",
      },
    });
    const tell = async (name: string, repoIds: readonly number[]) => {
      for (const id of repoIds)
        await deliver(
          name,
          delivery(1, { event: "e" + String(id), ...inRepo(id) }),
        );
      await settle(name);
    };
    const lose = (repoId: number): void => {
      fake.roles.set(String(repoId) + ":" + String(A.person), null);
    };

    it("leaves out a thread whose repository its reader can't read now, in the list and alone, and stops counting it", async () => {
      const name = await fresh("person");
      await tell(name, [7301, 7302]);
      const before = (await threadsOf(name, "person")).threads;
      const lost = before.find((t) => t.subject.title === "Issue in 7302");
      const kept = before.find((t) => t.subject.title === "Issue in 7301");
      if (lost === undefined || kept === undefined) throw new Error("threads");
      expect(await unread(name, "person")).toBe(2);
      lose(7302);
      const after = await threadsOf(name, "person", "?all=true");
      expect(after.threads.map((t) => t.threadId)).toEqual([kept.threadId]);
      expect(JSON.stringify(after)).not.toContain("7302");
      const alone = await call(
        name,
        "GET",
        "/threads/" + String(lost.threadId),
        as("person"),
      );
      expect(alone.status).toBe(404);
      await alone.text();
      // The count follows, and it isn't back by itself.
      expect(await unread(name, "person")).toBe(1);
    });

    it("tells what was addressed to them again, unread, once they can read the repository again, and not what they'd read or only followed (githost#794)", async () => {
      const name = await fresh("person");
      const say = (n: number, id: number, over: Partial<Inbox.Delivery>) =>
        deliver(
          name,
          delivery(n, { event: "a" + String(n), ...inRepo(id), ...over }),
        );
      await say(1, 7351, {
        reason: "assign",
        state: { v: 1, now: { assigned: "1" }, was: { assigned: "0" } },
      });
      await say(2, 7352, {
        reason: "assign",
        state: { v: 1, now: { assigned: "1" }, was: { assigned: "0" } },
      });
      await say(3, 7353, { reason: "comment" });
      await settle(name);
      const at = (list: Inbox.ThreadsAnswer): string[] =>
        list.threads.map((t) => t.subject.title).toSorted();
      const before = await threadsOf(name, "person");
      expect(at(before)).toHaveLength(3);
      const read = before.threads.find(
        (t) => t.subject.title === "Issue in 7352",
      );
      await ok(
        name,
        "POST",
        "/threads/" + String(read?.threadId) + "/read",
        as("person"),
      );
      for (const id of [7351, 7352, 7353]) lose(id);
      expect(at(await threadsOf(name, "person", "?all=true"))).toEqual([]);
      expect(await unread(name, "person")).toBe(0);
      await settle(name, 60_000);
      expect(at(await threadsOf(name, "person", "?all=true"))).toEqual([]);
      for (const id of [7351, 7352, 7353])
        fake.roles.set(String(id) + ":" + String(A.person), "read");
      await settle(name, 600_000);
      const after = await threadsOf(name, "person");
      expect(at(after)).toEqual(["Issue in 7351"]);
      expect(after.threads[0]?.change?.items).toEqual([
        { kind: "assigned", on: true, by: A.stranger },
      ]);
      expect(await unread(name, "person")).toBe(1);
    });

    it("shows a thread it couldn't check by its type alone, and asks again on the next read", async () => {
      const name = await fresh("person");
      await tell(name, [7311]);
      fake.readableThrows = true;
      const page = await threadsOf(name, "person");
      expect(page.threads).toMatchObject([
        {
          repo: null,
          hidden: "unchecked",
          subject: { type: "Issue", title: "", url: "/notifications" },
          actor: null,
          change: null,
        },
      ]);
      expect(JSON.stringify(page)).not.toContain("Issue in 7311");
      const at = "/threads/" + String(page.threads[0]?.threadId);
      expect(await ok(name, "GET", at, as("person"))).toEqual(page.threads[0]);
      fake.readableThrows = false;
      expect((await threadsOf(name, "person")).threads).toMatchObject([
        { repo: { repoId: 7311 }, subject: { title: "Issue in 7311" } },
      ]);
    });

    it("doesn't say what another repository it can't read wrote", async () => {
      const name = await fresh("person");
      await deliver(
        name,
        delivery(1, {
          event: "r1",
          ...inRepo(7321),
          reason: "author",
          state: {
            v: 1,
            now: {
              referenced: JSON.stringify({
                from: "public",
                number: 9,
                title: "Their plan",
                words: "see #1",
                repoId: 7322,
              }),
            },
            was: { referenced: "" },
          },
        }),
      );
      await settle(name);
      expect(JSON.stringify(await threadsOf(name, "person"))).toContain(
        "Their plan",
      );
      lose(7322);
      const [t] = (await threadsOf(name, "person")).threads;
      expect(t?.repo?.repoId).toBe(7321);
      expect(t?.change?.items).toEqual([
        { kind: "referenced", from: "private" },
      ]);
      expect(JSON.stringify(t)).not.toContain("Their plan");
    });

    it("always names the repository of an invitation to it", async () => {
      const name = await fresh("person");
      lose(7331);
      await deliver(
        name,
        delivery(1, {
          event: "i1",
          repo: { repoId: 7331, tenantId: A.person, visibility: "private" },
          reason: "invitation",
          subject: {
            type: "RepositoryInvitation",
            title: "Invitation to join mona/den",
            url: "https://githost.test/api/v3/user/repository_invitations/1",
          },
        }),
      );
      await settle(name);
      expect((await threadsOf(name, "person")).threads).toMatchObject([
        { repo: { repoId: 7331 } },
      ]);
    });

    it("tells it of its own role taken away there, by name, and holds anyone else's line about one (githost#686)", async () => {
      const name = await fresh("person");
      lose(7335);
      const notice = (
        event: string,
        reason: Inbox.Reason,
        title: string,
      ): Inbox.Delivery =>
        delivery(1, {
          event,
          repo: { repoId: 7335, tenantId: A.person, visibility: "private" },
          reason,
          subject: {
            type: "AccountNotice",
            title,
            url: "https://githost.test/mona/den",
          },
        });
      // Its own role: it held it until this act, so the name is nothing new, and it no longer reads there.
      await deliver(
        name,
        notice("r1", "role", "mona removed your role in mona/den."),
      );
      // The same act told to someone else (an agent's person) is held to reading the repository.
      await deliver(
        name,
        notice("r2", "account", "mona removed scout's role in mona/den."),
      );
      await settle(name);
      const { threads } = await threadsOf(name, "person", "?all=true");
      expect(threads).toMatchObject([
        {
          repo: { repoId: 7335 },
          subject: { title: "mona removed your role in mona/den." },
        },
      ]);
      expect(JSON.stringify(threads)).not.toContain("scout");
    });

    it("holds anything else that carries the reason role, like any other line (githost#686)", async () => {
      const name = await fresh("person");
      lose(7336);
      await deliver(
        name,
        delivery(1, {
          event: "r1",
          ...inRepo(7336),
          reason: "role",
        }),
      );
      await settle(name);
      const { threads } = await threadsOf(name, "person", "?all=true");
      expect(JSON.stringify(threads)).not.toContain("7336");
    });

    it("asks at most ten Tenants a page, and the next page starts where it stopped", async () => {
      const name = await fresh("person");
      const ids = Array.from({ length: 12 }, (_, i) => 7340 + i);
      await tell(name, ids);
      for (const id of ids) fake.homes.set(id, id + 1000);
      fake.asked = [];
      const first = await threadsOf(name, "person");
      expect(fake.asked).toHaveLength(10);
      expect(first.threads).toHaveLength(10);
      const last = first.threads.at(-1);
      expect(first.next).toBe(
        String(last?.updatedAt) + "." + String(last?.threadId),
      );
      const rest = await threadsOf(
        name,
        "person",
        "?cursor=" + String(first.next),
      );
      expect(rest.next).toBe(null);
      expect(
        [...first.threads, ...rest.threads]
          .map((t) => t.repo?.repoId ?? 0)
          .toSorted((a, b) => a - b),
      ).toEqual(ids);
    });
  });

  it("counts unread threads, and reads and done take them out", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "a" }));
    await deliver(name, delivery(2, { event: "b" }));
    await deliver(name, delivery(3, { event: "c" }));
    expect(await unread(name, "stranger")).toBe(0);
    await settle(name);
    expect(await unread(name, "stranger")).toBe(3);
    const list = await threadsOf(name, "stranger");
    const [first, second] = list.threads;
    if (first === undefined || second === undefined) throw new Error("threads");
    await ok(
      name,
      "POST",
      "/threads/" + String(first.threadId) + "/read",
      as("stranger"),
    );
    expect(await unread(name, "stranger")).toBe(2);
    await ok(
      name,
      "POST",
      "/threads/" + String(second.threadId) + "/done",
      as("stranger"),
    );
    expect(await unread(name, "stranger")).toBe(1);
    // Every signed-in page's header asks for this count: it reads the unread open threads alone
    // (threads_unread), never every open thread the Inbox has kept.
    const plan = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ detail: string }>(
            "EXPLAIN QUERY PLAN SELECT COUNT(*) AS n FROM threads INDEXED BY threads_unread WHERE unread = 1 AND done = 0 AND 1",
          )
          .toArray()
          .map((r) => r.detail)
          .join(" "),
    );
    expect(plan).toMatch(/threads_unread/);
    // Counted to at most UNREAD_MOST, whatever the Inbox holds: the header needs "9+", no more.
    await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) => {
        for (let i = 0; i < ThreadsSql.UNREAD_MOST + 20; i++)
          state.storage.sql.exec(
            "INSERT INTO threads (key, subject, reason, updated_at) VALUES (?, '{}', 'mention', ?)",
            "0|Issue|many-" + String(i),
            i,
          );
      },
    );
    expect(await unread(name, "stranger")).toBe(ThreadsSql.UNREAD_MOST);
    const all = await threadsOf(name, "stranger", "?all=true");
    expect(all.threads.map((t) => t.threadId)).not.toContain(second.threadId);
    expect(
      all.threads.find((t) => t.threadId === first.threadId),
    ).toMatchObject({
      unread: false,
      change: null,
    });
    const gone = await call(
      name,
      "GET",
      "/threads/" + String(second.threadId),
      as("stranger"),
    );
    expect(gone.status).toBe(404);
    await gone.text();
  });

  it("forgets a thread 152 days after its last update, and keeps a newer one", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "old-1" }));
    await deliver(name, delivery(2, { event: "old-2" }));
    await settle(name);
    expect(
      (await threadsOf(name, "stranger", "?all=true")).threads,
    ).toHaveLength(2);
    fake.skew += RetentionOps.KEEP_MS + 3_600_000;
    await deliver(name, delivery(3, { event: "new-3", at: now() }));
    await settle(name);
    const left = (await threadsOf(name, "stranger", "?all=true")).threads;
    expect(left.map((t) => t.subject.title)).toEqual(["Issue 3"]);
  });

  it("forgets old slots a page at a time, keeps what's newer or due, and walks them again a week on", async () => {
    const name = await fresh("stranger");
    const page = RetentionOps.PRUNE_PAGE;
    const inObject = <T>(f: (sql: SqlStorage) => T): Promise<T> =>
      runInDurableObject(stubOf(name), (_: InboxDomain, state) =>
        f(state.storage.sql),
      );
    const slots = (): Promise<readonly string[]> =>
      inObject((sql) =>
        sql
          .exec<{ key: string }>("SELECT key FROM slots ORDER BY key")
          .toArray()
          .map((r) => r.key),
      );
    /** `n` slots that settled at `at`, named so they sort by `prefix`. */
    const put = (prefix: string, n: number, at: number): Promise<unknown> =>
      inObject((sql) =>
        sql
          .exec(
            "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) " +
              "INSERT INTO slots (key, subject, reason, seen_facets, now_facets, at, updated_at) " +
              "SELECT ? || printf('%05d', n), '{}', 'mention', '{}', '{}', ?, ? FROM i RETURNING key",
            n,
            prefix,
            at,
            at,
          )
          .toArray(),
      );
    await deliver(name, delivery(1, { event: "arms" }));
    await settle(name);
    const start = now();
    await put("a", page + 10, start);
    await put("b", 1, start + RetentionOps.KEEP_MS);
    await put("c", page, start);
    await put("d", 1, start);
    await inObject((sql) =>
      sql.exec("UPDATE slots SET due = 9e15 WHERE key = 'd00001'").toArray(),
    );
    fake.skew += RetentionOps.KEEP_MS + 3_600_000;
    await runQueue(name);
    expect(await slots()).toEqual(["b00001", "d00001"]);
    // Old again, but the walk has only just ended: the next delivery's prune leaves it.
    await put("e", 1, start);
    await deliver(name, delivery(2, { event: "again", at: now() }));
    await settle(name);
    expect(await slots()).toContain("e00001");
    fake.skew += RetentionOps.KEEP_MS + 3_600_000;
    await runQueue(name);
    expect(await slots()).toEqual(["d00001"]);
  });

  it("forgets old slots by the page: a turn reads no more from an Inbox that holds twice as many", async () => {
    const costOf = async (slots: number): Promise<number> => {
      const name = await fresh("stranger");
      const start = now();
      await deliver(name, delivery(1, { event: "arms" }));
      await settle(name);
      fake.skew += RetentionOps.KEEP_MS + 3_600_000;
      await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
        const { sql } = state.storage;
        sql
          .exec(
            "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) " +
              "INSERT INTO slots (key, subject, reason, seen_facets, now_facets, at, updated_at) " +
              "SELECT printf('a%05d', n), '{}', 'mention', '{}', '{}', 1, iif(n <= 10, ?, ?) FROM i RETURNING key",
            slots,
            start,
            now(),
          )
          .toArray();
        sql
          .exec(
            "INSERT INTO asks (key, pending) SELECT key, '[]' FROM slots WHERE key LIKE 'a%' RETURNING key",
          )
          .toArray();
      });
      const one = async (): Promise<void> => {
        await runInDurableObject(stubOf(name), async (d: InboxDomain) => {
          const context = d.view(reads(env.directory));
          if (context === undefined) throw new Error("the Inbox isn't open");
          await RetentionOps.prune(
            { context },
            { type: "retention/prune", bit: 1 },
          );
        });
      };
      const { read } = await rowsOf(stubOf(name), one);
      const asks = await runInDurableObject(
        stubOf(name),
        (_: InboxDomain, state) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM asks")
            .one().n,
      );
      expect(asks).toBe(slots - 10);
      return read;
    };
    const page = RetentionOps.PRUNE_PAGE;
    const once = await costOf(page + 500);
    expect(await costOf(2 * (page + 500))).toBe(once);
    // Each slot that goes also forgets its last acknowledgment by a session (githost#279): a seek
    // apiece, here 10.
    expect(once).toBeLessThanOrEqual(page + 160);
  });

  it("marks read up to a time, in one repository only when it names one", async () => {
    const name = await fresh("stranger");
    const other: Inbox.RepoRef = { ...personRepo, repoId: 601 };
    await deliver(name, delivery(1, { event: "a", at: 1000 }));
    await deliver(name, delivery(2, { event: "b", at: 2000, repo: other }));
    await deliver(name, delivery(3, { event: "c", at: 3000 }));
    await settle(name);
    await ok(name, "POST", "/threads/read", as("stranger"), {
      lastReadAt: 2500,
      repoId: REPOS.personRepo,
    });
    const left = await threadsOf(name, "stranger");
    expect(
      left.threads.map((t) => t.updatedAt).toSorted((a, b) => a - b),
    ).toEqual([2000, 3000]);
    await ok(name, "POST", "/threads/read", as("stranger"), {
      lastReadAt: 2500,
      repoId: null,
    });
    expect(
      (await threadsOf(name, "stranger")).threads.map((t) => t.updatedAt),
    ).toEqual([3000]);
  });

  it("undoes marking everything read: what that read is unread and asks again, and nothing else (githost#157)", async () => {
    const name = await fresh("stranger");
    // More than a page, so the rest goes a turn at a time, each way.
    const many = 120;
    for (let n = 1; n <= many; n++)
      await deliver(
        name,
        delivery(n, { event: "e" + String(n), at: 1000 + n }),
      );
    await settle(name);
    const unread = async () =>
      runInDurableObject(stubOf(name), (_: InboxDomain, state) =>
        state.storage.sql
          .exec<{ thread_id: number }>(
            "SELECT thread_id FROM threads WHERE unread = 1 AND done = 0 ORDER BY thread_id",
          )
          .toArray()
          .map((r) => r.thread_id),
      );
    const all = await unread();
    expect(all).toHaveLength(many);
    const at = (id: number | undefined, what: string) =>
      ok(name, "POST", "/threads/" + String(id) + what, as("stranger"));
    // One read before, and one put away after: neither is that press's.
    await at(all[3], "/read");
    fake.skew += 1000;
    const pressed = (await ok(name, "POST", "/threads/read", as("stranger"), {
      lastReadAt: 1_000_000,
      repoId: null,
    })) as Inbox.ReadAnswer;
    await settle(name);
    expect(await unread()).toEqual([]);
    await at(all[5], "/done");
    const undo = () =>
      call(name, "POST", "/threads/unread", as("stranger"), { at: pressed.at });
    expect((await undo()).status).toBe(204);
    await settle(name);
    expect(await unread()).toEqual(
      all.filter((id) => id !== all[3] && id !== all[5]),
    );
    // Once.
    expect((await undo()).status).toBe(409);
  });

  it("reads what it was told of an agent's goal once its owner calls the goal, and nothing told since (githost#895)", async () => {
    const name = await fresh("person");
    const say = (id: string, from: number) =>
      deliver(
        name,
        delivery(0, {
          event: "message:" + id,
          repo: null,
          subject: { type: "Message", id, title: id, url: "/x" },
          reason: "message",
          actor: { accountId: from, kind: "Bot", ownerId: A.person },
          state: { v: 1, now: { message: id }, was: { message: "" } },
        }),
      );
    const called = (at: number, done: boolean, gone?: true) =>
      ok(
        name,
        "POST",
        "/subjects/judged",
        { kind: "service", iss: "auth", purpose: "deliver", for: "person" },
        { repoId: null, number: null, from: A.agent, at, done, gone },
      );
    const unread = async () =>
      new Set((await threadsOf(name, "person")).threads.map((t) => t.text));
    const claimed = goalMessageId(A.agent, 1_000);
    const again = goalMessageId(A.agent, 2_000);
    const others = goalMessageId(A.stranger, 1_000);
    await say(claimed, A.agent);
    await say(others, A.stranger);
    await say("aa", A.agent);
    await settle(name);
    expect(await unread()).toEqual(new Set([claimed, others, "aa"]));
    // Its agent gone, retired say: nobody called the goal, so it's still to be read.
    await called(1_500, true, true);
    expect((await unread()).size).toBe(3);
    await called(1_500, false);
    expect(await unread()).toEqual(new Set([others, "aa"]));
    // Said again since: it stands through a late call of the one before, and is read by its own.
    await say(again, A.agent);
    await called(1_500, false);
    await settle(name);
    expect(await unread()).toEqual(new Set([again, others, "aa"]));
    await called(2_500, true);
    expect(await unread()).toEqual(new Set([others, "aa"]));
    // Called before it had rung: it never does.
    await say(goalMessageId(A.agent, 3_000), A.agent);
    await called(3_500, true);
    await settle(name);
    expect(await unread()).toEqual(new Set([others, "aa"]));
    // As many as it looks through, all unread.
    for (let i = 0; i < 12; i++)
      await say(goalMessageId(A.agent, 4_000 + i), A.agent);
    await settle(name);
    const used = await ownRowsOf(stubOf(name), () => called(5_000, true));
    // Its declaration has the issue's thread besides (12 and 9).
    expect(used).toEqual({ read: 80, written: 40 });
    expect((await unread()).size).toBe(4);
  });

  it("hears a message once however often it comes, without keeping its event", async () => {
    const name = await fresh("stranger");
    const message = delivery(0, {
      event: "message:aa",
      repo: null,
      subject: { type: "Message", id: "aa", title: "Hi.", url: "/x" },
      reason: "message",
      state: { v: 1, now: { message: "Hi." }, was: { message: "" } },
    });
    // Again while it settles, once it has, and once it's read.
    await deliver(name, message);
    await deliver(name, message);
    await settle(name);
    await deliver(name, message);
    await settle(name);
    const [thread, ...more] = (await threadsOf(name, "stranger")).threads;
    expect(thread?.text).toBe("Hi.");
    expect(more).toEqual([]);
    await ok(
      name,
      "POST",
      "/threads/" + String(thread?.threadId) + "/read",
      as("stranger"),
    );
    await deliver(name, message);
    await settle(name);
    expect((await threadsOf(name, "stranger")).threads).toEqual([]);
    const kept = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state) =>
        state.storage.sql.exec("SELECT event FROM seen").toArray(),
    );
    expect(kept).toEqual([]);
  });

  it("reads as many rows for a page of unread threads however many read ones are newer, and goes on to them", async () => {
    const costOf = async (read: number) => {
      const name = await fresh("stranger");
      return runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
        const { sql } = state.storage;
        // Ten unread threads, and `read` read ones newer than all of them.
        for (let i = 1; i <= 10 + read; i++) {
          sql.exec(
            "INSERT INTO threads (key, subject, reason, unread, updated_at) VALUES (?, ?, 'mention', ?, ?)",
            "0|Issue|" + String(i),
            JSON.stringify({ type: "Issue", title: String(i), url: "/" }),
            i <= 10 ? 1 : 0,
            i,
          );
          sql.exec(
            "INSERT INTO slots (key, subject, reason, seen_facets, now_facets, at, updated_at) VALUES (?, '{}', 'mention', '{}', '{}', 1, 1)",
            "0|Issue|" + String(i),
          );
        }
        const cursors: { readonly rowsRead: number }[] = [];
        const metered = new Proxy(sql, {
          get: (target, p): unknown =>
            p === "exec"
              ? (...args: Parameters<SqlStorage["exec"]>) => {
                  const cursor = target.exec(...args);
                  cursors.push(cursor);
                  return cursor;
                }
              : Reflect.get(target, p),
        });
        const page = (cursor: string | null) => {
          cursors.length = 0;
          const after =
            cursor === null
              ? null
              : {
                  updatedAt: Number(cursor.split(".")[0]),
                  threadId: Number(cursor.split(".")[1]),
                };
          const answer = ThreadsSql.list(
            metered,
            {
              all: false,
              participating: false,
              since: null,
              before: null,
              repoId: null,
              cursor,
              limit: 10,
            },
            after,
            null,
          );
          return {
            titles: answer.threads.map((t) => t.subject.title),
            next: answer.next,
            read: cursors.reduce((n, c) => n + c.rowsRead, 0),
          };
        };
        const first = page(null);
        // Followed to its end, the list reaches every unread thread.
        const found: string[] = [...first.titles];
        let next = first.next;
        let pages = 1;
        while (next !== null && pages < 1_000) {
          const p = page(next);
          found.push(...p.titles);
          next = p.next;
          pages++;
        }
        return { read: first.read, found: found.length };
      });
    };
    // Both past what any page walks (WALKED_LEAST, 200).
    const few = await costOf(300);
    const many = await costOf(2_000);
    expect(few.found).toBe(10);
    expect(many.found).toBe(10);
    expect(many.read).toBe(few.read);
    // Within what the route declares for a page of ten.
    const rows = INBOX_ROUTES.find((r) => r.path === "/threads")?.rows;
    if (rows?.each === undefined)
      throw new Error("the list declares nothing each");
    expect(few.read).toBeLessThanOrEqual(rows.read + 10 * rows.each.read);
  });

  it("skips to a page by number at a row a thread passed over, and lists what a cursor would", async () => {
    const name = await fresh("stranger");
    const got = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state) => {
        const { sql } = state.storage;
        // Three to each time, so a page ends among threads of one time.
        for (let i = 1; i <= 400; i++) {
          sql.exec(
            "INSERT INTO threads (key, subject, reason, updated_at) VALUES (?, ?, 'mention', ?)",
            "0|Issue|" + String(i),
            JSON.stringify({ type: "Issue", title: String(i), url: "/" }),
            Math.floor(i / 3),
          );
          sql.exec(
            "INSERT INTO slots (key, subject, reason, seen_facets, now_facets, at, updated_at) VALUES (?, '{}', 'mention', '{}', '{}', 1, 1)",
            "0|Issue|" + String(i),
          );
        }
        const cursors: { readonly rowsRead: number }[] = [];
        const metered = new Proxy(sql, {
          get: (target, p): unknown =>
            p === "exec"
              ? (...args: Parameters<SqlStorage["exec"]>) => {
                  const cursor = target.exec(...args);
                  cursors.push(cursor);
                  return cursor;
                }
              : Reflect.get(target, p),
        });
        const page = (skip: number, limit: number) => {
          cursors.length = 0;
          const answer = ThreadsSql.list(
            metered,
            {
              all: true,
              participating: false,
              since: null,
              before: null,
              repoId: null,
              cursor: null,
              limit,
              skip,
            },
            null,
            null,
          );
          return {
            titles: answer.threads.map((t) => t.subject.title),
            next: answer.next,
            read: cursors.reduce((n, c) => n + c.rowsRead, 0),
          };
        };
        return {
          all: page(0, 400).titles,
          first: page(0, 10),
          far: page(300, 10),
          end: page(395, 10),
          past: page(400, 10),
        };
      },
    );
    expect(got.all).toHaveLength(400);
    expect(got.first.titles).toEqual(got.all.slice(0, 10));
    expect(got.far.titles).toEqual(got.all.slice(300, 310));
    expect(got.end.titles).toEqual(got.all.slice(395));
    expect(got.past).toMatchObject({ titles: [], next: null });
    expect(got.far.read - got.first.read).toBeLessThanOrEqual(310);
  });

  it("pages past a thread it can't show: a short page still says where the next begins", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "a", at: 1000 }));
    await deliver(name, delivery(2, { event: "b", at: 2000 }));
    await deliver(name, delivery(3, { event: "c", at: 3000 }));
    await settle(name);
    // The middle thread's subject is one this version no longer understands: it's left out.
    await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
      state.storage.sql.exec(
        "UPDATE threads SET subject = '{}' WHERE updated_at = 2000",
      );
    });
    const first = await threadsOf(name, "stranger", "?limit=2");
    expect(first.threads.map((t) => t.updatedAt)).toEqual([3000]);
    if (first.next === null) throw new Error("the list ended early");
    const rest = await threadsOf(
      name,
      "stranger",
      "?limit=2&cursor=" + encodeURIComponent(first.next),
    );
    expect(rest.threads.map((t) => t.updatedAt)).toEqual([1000]);
    expect(rest.next).toBeNull();
    const many = await call(name, "GET", "/threads?limit=101", as("stranger"));
    expect(many.status).toBe(400);
    await many.text();
  });

  it("reading a subject moves what was seen: the next change says only what's new", async () => {
    const name = await fresh("stranger");
    const comments = (v: number, n: number): Inbox.Delivery =>
      delivery(4, {
        event: "c" + String(v),
        reason: "comment",
        state: {
          v,
          now: { comments: String(n) },
          was: { comments: String(n - 1) },
        },
      });
    await deliver(name, comments(1, 1));
    await deliver(name, comments(2, 2));
    await settle(name);
    const [t1] = (await threadsOf(name, "stranger")).threads;
    expect(t1?.change?.items).toEqual([{ kind: "comments", count: 2 }]);
    await ok(name, "POST", "/subjects/read", as("stranger"), {
      subjects: [
        { repoId: REPOS.personRepo, type: "Issue", number: 4, path: null },
      ],
    });
    expect(await unread(name, "stranger")).toBe(0);
    await deliver(name, comments(3, 3));
    await settle(name);
    const [t2] = (await threadsOf(name, "stranger")).threads;
    expect(t2?.change?.items).toEqual([{ kind: "comments", count: 1 }]);
  });

  it("reads a page's subject as of when the page was drawn: what came since stays unread, settled or not (githost#793)", async () => {
    const name = await fresh("stranger");
    const drawn = now();
    const comments = (v: number, at: number): Inbox.Delivery =>
      delivery(4, {
        event: "d" + String(v),
        reason: "comment",
        at,
        state: {
          v,
          now: { comments: String(v) },
          was: { comments: String(v - 1) },
        },
      });
    const look = (asOf: number) =>
      ok(name, "POST", "/subjects/read", as("stranger"), {
        subjects: [{ repoId: REPOS.personRepo, type: "Issue", number: 4 }],
        asOf,
      });
    // Nothing of it here yet: no line to put back.
    expect(await look(drawn)).toEqual({ unread: 0, thread: null });
    // On the page, though it reaches the Inbox after it was drawn.
    await deliver(name, comments(1, drawn - 1_000));
    expect(await look(drawn)).toMatchObject({ unread: 0 });
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
    // Written after: still settling when they looked, then settled.
    await deliver(name, comments(2, drawn + 1_000));
    await look(drawn);
    await settle(name);
    expect(await look(drawn)).toEqual({ unread: 1, thread: null });
    expect(await unread(name, "stranger")).toBe(1);
    // Read, it says which line that was, for marking it unread again.
    const id = (await threadsOf(name, "stranger")).threads[0]?.threadId;
    expect(await look(drawn + 1_000)).toEqual({ unread: 0, thread: id });
    await ok(
      name,
      "POST",
      "/threads/" + String(id) + "/unread",
      as("stranger"),
    );
    expect(await unread(name, "stranger")).toBe(1);
  });

  it("quotes each comment by its author, takes back one deleted unheard, and forgets words once heard", async () => {
    const name = await fresh("stranger");
    const said = (id: number, by: number, words: string): string =>
      JSON.stringify({ by, at: id * 1000, words, more: false, passages: [] });
    const post = (v: number, id: number, by: number, words: string) =>
      delivery(6, {
        event: "w" + String(v),
        reason: "comment",
        state: {
          v,
          now: {
            comments: String(v),
            ["wrote:comment:" + String(id)]: said(id, by, words),
          },
          was: { comments: String(v - 1), ["wrote:comment:" + String(id)]: "" },
        },
      });
    await deliver(name, post(1, 11, ACCOUNTS.person, "First."));
    await deliver(name, post(2, 12, ACCOUNTS.agent, "Second."));
    // The first is deleted before anyone heard it.
    await deliver(
      name,
      delivery(6, {
        event: "d3",
        reason: "comment",
        state: {
          v: 3,
          now: { comments: "1", "wrote:comment:11": "" },
          was: { comments: "2", "wrote:comment:11": "" },
        },
      }),
    );
    await settle(name);
    const [t1] = (await threadsOf(name, "stranger")).threads;
    expect(t1?.change?.items).toEqual([
      { kind: "comments", count: 1 },
      {
        kind: "wrote",
        what: "comment",
        id: 12,
        by: ACCOUNTS.agent,
        at: 12_000,
        words: "Second.",
        more: false,
        passages: [],
      },
    ]);
    // Its plain line leaves the words to the front, which names their authors.
    expect(t1?.change?.text).toBe("1 comment");
    await ok(name, "POST", "/subjects/read", as("stranger"), {
      subjects: [
        { repoId: REPOS.personRepo, type: "Issue", number: 6, path: null },
      ],
    });
    await deliver(name, post(4, 13, ACCOUNTS.person, "Third."));
    await settle(name);
    const [t2] = (await threadsOf(name, "stranger")).threads;
    expect(
      t2?.change?.items.flatMap((c) => (c.kind === "wrote" ? [c.words] : [])),
    ).toEqual(["Third."]);
    // Heard words aren't kept: the slot holds only the one still unheard.
    const held = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state) =>
        state.storage.sql
          .exec<{ now: string }>("SELECT now_facets AS now FROM slots")
          .toArray()
          .map((r) => {
            const v: unknown = JSON.parse(r.now);
            return typeof v === "object" && v !== null ? Object.keys(v) : [];
          }),
    );
    expect(held.flat().filter((k) => k.startsWith("wrote:"))).toEqual([
      "wrote:comment:13",
    ]);
  });

  describe("the whole texts an unread line keeps (githost#1160)", () => {
    // JSON writes a control character out as six characters, and seven once it's inside another text.
    const LONG = "\u0001".repeat(4_000);
    const KEY = (id: number): string => "wrote:comment:" + String(id);
    const said = (id: number, by: number, text = LONG): string =>
      JSON.stringify({
        by,
        at: id * 1000,
        words: "w" + String(id),
        more: true,
        passages: ["@mona … " + String(id) + "?"],
        whole: { text, more: true },
      });
    const post = (id: number, by: number, asks = false) =>
      delivery(6, {
        event: "w" + String(id),
        state: {
          v: id,
          now: {
            mention: "c-" + String(id),
            [KEY(id)]: said(id, by),
            ...(asks ? { answer: KEY(id) } : {}),
          },
          was: { mention: "", [KEY(id)]: "", ...(asks ? { answer: "" } : {}) },
        },
        actor: { accountId: by, kind: "User", ownerId: null },
      });
    const row = (name: string) =>
      runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
        const r = state.storage.sql
          .exec<{ now: string; seen: string; size: number }>(
            "SELECT now_facets AS now, seen_facets AS seen, length(CAST(seen_facets AS BLOB)) + length(CAST(now_facets AS BLOB)) + " +
              "coalesce(length(CAST(said_facets AS BLOB)), 0) + coalesce(length(CAST(change AS BLOB)), 0) AS size FROM slots",
          )
          .one();
        const ids = (held: string): number[] =>
          Object.entries(JSON.parse(held) as Record<string, [string]>)
            .filter(([k, [v]]) => k.startsWith("wrote:") && v.includes("whole"))
            .map(([k]) => Number(k.split(":")[2]))
            .toSorted((a, b) => a - b);
        return { size: r.size, whole: ids(r.now), seen: ids(r.seen) };
      });
    /** Half the 2 MB a row may hold. */
    const ROOM = 1_000_000;

    it("are the question's, the latest three and the latest of three authors, however many and long the comments are", async () => {
      const name = await fresh("person");
      await deliver(name, post(1, A.member, true));
      await deliver(name, post(2, A.agent));
      for (let id = 3; id <= 21; id++)
        await deliver(name, post(id, A.stranger));
      await settle(name);
      const { size, whole } = await row(name);
      expect(whole).toEqual([1, 2, 19, 20, 21]);
      expect(size).toBeLessThan(ROOM);
      // Every one of them edited: only the same ones have it again.
      for (let id = 2; id <= 21; id++)
        await deliver(
          name,
          delivery(6, {
            event: "e" + String(id),
            reason: null,
            rewrite: true,
            state: {
              v: 100 + id,
              now: { [KEY(id)]: said(id, id === 2 ? A.agent : A.stranger) },
              was: { [KEY(id)]: "" },
            },
          }),
        );
      await settle(name);
      expect((await row(name)).whole).toEqual([1, 2, 19, 20, 21]);
      // Read, both copies are in the row.
      for (const t of (await threadsOf(name, "person")).threads)
        await ok(
          name,
          "POST",
          "/threads/" + String(t.threadId) + "/read",
          as("person"),
        );
      const read = await row(name);
      expect(read.seen).toEqual([1, 2, 19, 20, 21]);
      expect(read.size).toBeLessThan(ROOM);
    });

    it("may go from words a session was handed, which it still hears once", async () => {
      const name = await fresh("agent");
      const take = async () =>
        (await ok(name, "POST", "/deliveries/take", as("agent"))) as {
          delivery: { deliveryId: string } | null;
        };
      const hear = (taken: { delivery: { deliveryId: string } | null }) =>
        ok(
          name,
          "POST",
          "/deliveries/" + String(taken.delivery?.deliveryId) + "/ack",
          as("agent"),
        );
      for (let id = 1; id <= 3; id++) await deliver(name, post(id, A.stranger));
      await settle(name);
      const first = await take();
      // Two more come while it reads: the first two lose their whole text in the row.
      for (let id = 4; id <= 5; id++) await deliver(name, post(id, A.stranger));
      expect((await row(name)).whole).toEqual([3, 4, 5]);
      await hear(first);
      await settle(name);
      const [line] = (await threadsOf(name, "agent")).threads;
      expect(
        line?.change?.items.flatMap((c) => (c.kind === "wrote" ? [c.id] : [])),
      ).toEqual([4, 5]);
      await hear(await take());
      await settle(name);
      expect((await take()).delivery).toBeNull();
    });

    it("don't include what the reader wrote there", async () => {
      const name = await fresh("person");
      await deliver(name, post(1, A.stranger));
      for (let id = 2; id <= 9; id++)
        await deliver(name, {
          ...post(id, A.person),
          reason: null,
          look: true,
        });
      expect((await row(name)).whole).toEqual([1]);
    });
  });

  it("rings for a run that waits for approval, once for all its workflows, and stops once it's approved, read or not", async () => {
    const name = await fresh("stranger");
    const runs = (v: number, facets: Record<string, [string, string]>) =>
      delivery(8, {
        event: "a" + String(v),
        reason: "approval_requested",
        at: v * 1000,
        state: {
          v,
          was: Object.fromEntries(
            Object.entries(facets).map(([k, [was]]) => ["approval:" + k, was]),
          ),
          now: Object.fromEntries(
            Object.entries(facets).map(([k, [, now]]) => [
              "approval:" + k,
              now,
            ]),
          ),
        },
      });
    await deliver(name, runs(1, { ci: ["", "h1"] }));
    await deliver(name, runs(2, { lint: ["", "h1"] }));
    await settle(name);
    const [t1] = (await threadsOf(name, "stranger")).threads;
    expect(t1).toMatchObject({ reason: "approval_requested" });
    expect(t1?.change?.items).toEqual([{ kind: "approval_requested" }]);
    expect(await unread(name, "stranger")).toBe(1);
    // One approved, the other still waits; both, and it waits for no one.
    await deliver(name, runs(3, { ci: ["h1", ""] }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(1);
    await deliver(name, runs(4, { lint: ["h1", ""] }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
    // A newer push asks again; read, its approval by someone else is no news.
    await deliver(name, runs(5, { ci: ["", "h2"] }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(1);
    await ok(name, "POST", "/subjects/read", as("stranger"), {
      subjects: [
        { repoId: REPOS.personRepo, type: "Issue", number: 8, path: null },
      ],
    });
    await deliver(name, runs(6, { ci: ["h2", ""] }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
  });

  describe("words edited or deleted after they were told", () => {
    const KEY = "wrote:comment:11";
    const said = (words: string): string =>
      JSON.stringify({
        by: ACCOUNTS.person,
        at: 11_000,
        words,
        more: false,
        passages: [],
      });
    const posted = (words: string) =>
      delivery(6, {
        event: "p1",
        reason: "comment",
        state: {
          v: 1,
          now: { comments: "1", [KEY]: said(words) },
          was: { comments: "0", [KEY]: "" },
        },
      });
    const rewritten = (v: number, words: string | null) =>
      delivery(6, {
        event: "e" + String(v) + ".words",
        reason: null,
        rewrite: true,
        state: {
          v,
          now: { [KEY]: words === null ? "" : said(words) },
          was: { [KEY]: "" },
        },
      });
    const wordsOf = (t: Inbox.Thread | undefined): string[] =>
      (t?.change?.items ?? []).flatMap((c) =>
        c.kind === "wrote" ? [c.words] : [],
      );
    /** Everything the Inbox stores of its slots and pushes, as text. */
    const stored = (name: string): Promise<string> =>
      runInDurableObject(stubOf(name), (_: InboxDomain, state) =>
        JSON.stringify([
          state.storage.sql.exec("SELECT * FROM slots").toArray(),
          state.storage.sql.exec("SELECT * FROM push_queue").toArray(),
        ]),
      );

    it("replaces them in a line still waiting and in an unread one, and rings nobody", async () => {
      const name = await fresh("stranger");
      await deliver(name, posted("The old secret."));
      await deliver(name, rewritten(2, "First new."));
      await settle(name);
      const [waited] = (await threadsOf(name, "stranger")).threads;
      expect(wordsOf(waited)).toEqual(["First new."]);
      await deliver(name, rewritten(3, "Second new."));
      // The old words go at once; the new ones settle, which asks who may read them.
      expect(wordsOf((await threadsOf(name, "stranger")).threads[0])).toEqual(
        [],
      );
      await settle(name);
      const [edited] = (await threadsOf(name, "stranger")).threads;
      expect(wordsOf(edited)).toEqual(["Second new."]);
      expect(edited?.change?.text).toBe("1 comment");
      expect(edited?.updatedAt).toBe(waited?.updatedAt);
      // An older edit arriving late changes nothing.
      await deliver(name, {
        ...rewritten(2, "First new."),
        event: "late.words",
      });
      await settle(name);
      expect(wordsOf((await threadsOf(name, "stranger")).threads[0])).toEqual([
        "Second new.",
      ]);
      // Deleted: the line stays, with nothing quoted, and nothing stored says any of it.
      await deliver(name, rewritten(4, null));
      const [gone] = (await threadsOf(name, "stranger")).threads;
      expect(gone?.unread).toBe(true);
      expect(wordsOf(gone)).toEqual([]);
      expect(await stored(name)).not.toMatch(/old secret|First new|Second new/);
      expect(await statsOf(name, "stranger")).toMatchObject({ delivered: 1 });
    });

    it("follows the sentence that named an issue: edited, edited again with nothing between, then deleted", async () => {
      const REF = "referenced:7.2.11";
      const ref = (words: string): string =>
        JSON.stringify({ from: "here", number: 2, title: "Billing", words });
      const named = (v: number, words: string | null, event: string) =>
        delivery(6, {
          event,
          reason: v === 1 ? "subscribed" : null,
          ...(v === 1 ? {} : { rewrite: true }),
          state: {
            v,
            now: { [REF]: words === null ? "" : ref(words) },
            was: { [REF]: "" },
          },
        });
      const refWords = (t: Inbox.Thread | undefined): string[] =>
        (t?.change?.items ?? []).flatMap((c) =>
          c.kind === "referenced" && c.from === "here" ? [c.words] : [],
        );
      const name = await fresh("stranger");
      await deliver(name, named(1, "#6 leaks the old secret.", "x1"));
      await settle(name);
      expect(refWords((await threadsOf(name, "stranger")).threads[0])).toEqual([
        "#6 leaks the old secret.",
      ]);
      await deliver(name, named(4, "#6 is fine.", "n4a"));
      // Another repository's text edited twice with no event of its own between: the same version,
      // and the later words stand.
      await deliver(name, named(4, "#6 is fine now.", "n4b"));
      await settle(name);
      const [edited] = (await threadsOf(name, "stranger")).threads;
      expect(refWords(edited)).toEqual(["#6 is fine now."]);
      expect(edited?.change?.text).toBe(
        'mentioned in #2 "Billing": "#6 is fine now."',
      );
      // Deleted, or edited to name it no more: the line it made is taken back.
      await deliver(name, named(5, null, "n5"));
      await settle(name);
      expect((await threadsOf(name, "stranger")).threads).toEqual([]);
      expect(await stored(name)).not.toMatch(/old secret|is fine/);
    });

    it("writes nothing but the stream's place where none of them is held", async () => {
      const name = await fresh("stranger");
      await deliver(name, rewritten(2, "New."));
      const rows = await runInDurableObject(
        stubOf(name),
        (_: InboxDomain, state) =>
          ["slots", "threads", "seen", "push_queue"].map(
            (t) =>
              state.storage.sql
                .exec<{ n: number }>("SELECT COUNT(*) AS n FROM " + t)
                .one().n,
          ),
      );
      expect(rows).toEqual([0, 0, 0, 0]);
    });

    it("says nothing to whoever holds none of them, or has read them, muted or not", async () => {
      const name = await fresh("stranger");
      await deliver(name, rewritten(2, "New."));
      await settle(name);
      expect((await threadsOf(name, "stranger")).threads).toEqual([]);
      await deliver(name, {
        ...posted("Old."),
        event: "p3",
        state: {
          v: 3,
          now: { comments: "1", [KEY]: said("Old.") },
          was: { comments: "0", [KEY]: "" },
        },
      });
      await settle(name);
      await ok(name, "POST", "/subjects/read", as("stranger"), {
        subjects: [
          { repoId: REPOS.personRepo, type: "Issue", number: 6, path: null },
        ],
      });
      await deliver(name, rewritten(4, "New again."));
      await settle(name);
      expect(await unread(name, "stranger")).toBe(0);
      expect(await stored(name)).not.toMatch(/Old\.|New/);
    });

    it("gives none of the new words to someone who lost the repository, and takes the old ones back", async () => {
      fake = freshFake();
      const name = await fresh("stranger");
      const on = String(REPOS.personRepo) + ":" + String(A.stranger);
      const hidden = {
        repo: { ...personRepo, visibility: "private" as const },
      };
      fake.roles.set(on, "read");
      // Public when they were told, private since: the edit says which.
      await deliver(name, posted("The old secret."));
      await settle(name);
      expect(wordsOf((await threadsOf(name, "stranger")).threads[0])).toEqual([
        "The old secret.",
      ]);
      await deliver(name, { ...rewritten(2, "Still yours."), ...hidden });
      await settle(name);
      expect(wordsOf((await threadsOf(name, "stranger")).threads[0])).toEqual([
        "Still yours.",
      ]);
      fake.roles.set(on, null);
      await deliver(name, { ...rewritten(3, "Not yours."), ...hidden });
      expect(wordsOf((await threadsOf(name, "stranger")).threads[0])).toEqual(
        [],
      );
      await settle(name);
      expect(JSON.stringify(await threadsOf(name, "stranger"))).not.toMatch(
        /old secret|Still yours|Not yours/,
      );
      expect(await stored(name)).not.toMatch(
        /old secret|Still yours|Not yours/,
      );
    });

    it("replaces them in a push held for quiet hours, which goes when it was going to", async () => {
      fake = freshFake();
      const name = await fresh("stranger");
      const minute = Math.floor(((now() + 10 * 60_000) % 86_400_000) / 60_000);
      await ok(name, "PUT", "/devices/quiet", as("stranger"), {
        subscription: subscription("https://push.example.test/quiet"),
        name: "Phone",
        quiet: {
          start: (minute + 1435) % 1440,
          end: (minute + 120) % 1440,
          zone: "UTC",
        },
        renews: null,
      });
      await deliver(name, posted("The old secret."));
      await settle(name);
      expect(fake.pushes).toEqual([]);
      await deliver(name, rewritten(2, "Corrected."));
      expect(await stored(name)).not.toContain("old secret");
      await settle(name, 3 * 60 * 60_000);
      expect(fake.pushes.map((p) => p.push.body)).toEqual([
        "You commented \u00b7 1 new comment \u00b7 \u201cCorrected.\u201d",
      ]);
    });

    it("gives an agent whose lease ran out the new words, and one that took the old ones nothing more", async () => {
      const name = await fresh("agent");
      const take = async (): Promise<Inbox.Taken | null> => {
        const got = await ok(name, "POST", "/deliveries/take", as("agent"));
        return (got as Inbox.TakeAnswer).delivery;
      };
      await deliver(name, { ...posted("Old."), reason: "mention" });
      await settle(name);
      expect(wordsOf((await take())?.threads[0])).toEqual(["Old."]);
      await deliver(name, rewritten(2, "New."));
      await settle(name, 5 * 60_000);
      const again = await take();
      expect(wordsOf(again?.threads[0])).toEqual(["New."]);
      // Edited once more while the session holds it: what it took in is heard, and nothing rings.
      await deliver(name, rewritten(3, "Newer."));
      await ok(
        name,
        "POST",
        "/deliveries/" + String(again?.deliveryId) + "/ack",
        as("agent"),
      );
      await settle(name);
      expect(await take()).toBeNull();
    });
  });

  it("folds into an unread thread silently, and rings again only when the reason rises", async () => {
    const name = await fresh("stranger");
    await deliver(
      name,
      delivery(5, {
        event: "c1",
        reason: "comment",
        at: 1000,
        state: { v: 1, now: { comments: "1" }, was: { comments: "0" } },
      }),
    );
    await settle(name);
    await deliver(
      name,
      delivery(5, {
        event: "c2",
        reason: "comment",
        at: 2000,
        state: { v: 2, now: { comments: "2" }, was: { comments: "1" } },
      }),
    );
    await settle(name);
    const [folded] = (await threadsOf(name, "stranger")).threads;
    expect(folded).toMatchObject({ updatedAt: 1000, reason: "comment" });
    expect(folded?.change?.items).toEqual([{ kind: "comments", count: 2 }]);
    await deliver(
      name,
      delivery(5, {
        event: "r3",
        reason: "review_requested",
        at: 3000,
        state: { v: 3, now: { review: "1" }, was: { review: "0" } },
      }),
    );
    await settle(name);
    const [rang] = (await threadsOf(name, "stranger")).threads;
    expect(rang).toMatchObject({ updatedAt: 3000, reason: "review_requested" });
    expect(await statsOf(name, "stranger")).toMatchObject({
      delivered: 2,
      fold: 1,
    });
  });

  it("settles a change undone within its window to nothing, in either order", async () => {
    for (const order of [
      [1, 2],
      [2, 1],
    ] as const) {
      const name = await fresh("stranger");
      for (const v of order)
        await deliver(
          name,
          delivery(6, {
            event: "as" + String(v),
            reason: "assign",
            state: {
              v,
              now: { assigned: v === 1 ? "1" : "0" },
              was: { assigned: v === 1 ? "0" : "1" },
            },
          }),
        );
      await settle(name);
      expect(await unread(name, "stranger")).toBe(0);
      expect(await statsOf(name, "stranger")).toMatchObject({
        delivered: 0,
        nil: 1,
      });
    }
  });

  it("rings a request in two seconds, whatever slower change its subject also has", async () => {
    const ask = (v: number, reason: Inbox.Reason): Inbox.Delivery =>
      delivery(7, {
        event: "q" + String(v),
        reason,
        state:
          reason === "state_change"
            ? { v, now: { state: "closed" }, was: { state: "open" } }
            : { v, now: { assigned: "1" }, was: { assigned: "0" } },
      });
    for (const order of [
      ["assign"],
      ["state_change", "assign"],
      ["assign", "state_change"],
    ] as const) {
      const name = await fresh("stranger");
      for (const [i, reason] of order.entries())
        await deliver(name, ask(i + 1, reason));
      await settle(name, 1_000);
      expect(await unread(name, "stranger"), order.join()).toBe(0);
      await settle(name, 1_500);
      expect(await unread(name, "stranger"), order.join()).toBe(1);
    }
    // A slower change alone still waits for more.
    const name = await fresh("stranger");
    await deliver(name, ask(1, "state_change"));
    await settle(name, 5_000);
    expect(await unread(name, "stranger")).toBe(0);
    await settle(name, 26_000);
    expect(await unread(name, "stranger")).toBe(1);
  });

  it("settles a line whose deadline moved while another waits longer, at its own time", async () => {
    const name = await fresh("stranger");
    const at0 = 1_700_000_000_000;
    const on = (n: number, v: number, reason: Inbox.Reason): Promise<unknown> =>
      deliver(
        name,
        delivery(n, { event: "w" + String(v), reason, at: at0 + v }),
      );
    // One that waits 30 s, so the turn that fires the next line leaves a successor for it.
    await on(1, 1, "state_change");
    await on(2, 2, "comment");
    await settle(name, 5_500);
    expect(await unread(name, "stranger")).toBe(1);
    // A second comment moves the third line's deadline past the turn queued for its first.
    await on(3, 3, "comment");
    await settle(name, 3_000);
    await on(3, 4, "comment");
    await settle(name, 2_500);
    expect(await unread(name, "stranger")).toBe(1);
    await settle(name, 3_000);
    expect(await unread(name, "stranger")).toBe(2);
  });

  it("says whose act named or assigned its owner, but not of a team's mention (githost#1198)", async () => {
    const name = await fresh("stranger");
    const by = (reason: Inbox.Reason, n: number, facet: string) =>
      deliver(
        name,
        delivery(n, {
          event: "by-" + String(n),
          reason,
          actor: { accountId: A.agent, kind: "Bot", ownerId: A.person },
          state: { v: 5, now: { [facet]: "1" }, was: { [facet]: "" } },
        }),
      );
    await by("mention", 21, "mention");
    await by("assign", 22, "assigned");
    await by("team_mention", 23, "mention");
    await settle(name);
    const { threads } = await threadsOf(name, "stranger");
    const items = (n: number) =>
      threads.find((t) => t.subject.number === n)?.change?.items;
    expect(items(21)).toEqual([{ kind: "mentioned", by: A.agent }]);
    expect(items(22)).toEqual([{ kind: "assigned", on: true, by: A.agent }]);
    expect(items(23)).toEqual([{ kind: "mentioned" }]);
    // One that said it needs an answer, and another that named it after.
    const names = (event: string, who: number, v: number, asks: boolean) =>
      deliver(
        name,
        delivery(24, {
          event,
          reason: "mention",
          actor: { accountId: who, kind: "Bot", ownerId: A.person },
          state: {
            v,
            now: { mention: event, ...(asks ? { answer: event } : {}) },
            was: { mention: "", ...(asks ? { answer: "" } : {}) },
          },
        }),
      );
    await names("asks", A.agent, 6, true);
    await names("thanks", A.orgAgent, 7, false);
    await settle(name);
    const after = await threadsOf(name, "stranger");
    expect(
      after.threads.find((t) => t.subject.number === 24)?.change?.items,
    ).toEqual([{ kind: "mentioned", by: A.orgAgent, asker: A.agent }]);
  });

  it("ignores an event it has seen; a late older version moves what was seen, not what is", async () => {
    const name = await fresh("stranger");
    const d = delivery(7, {
      event: "same",
      reason: "assign",
      state: { v: 5, now: { assigned: "1" }, was: { assigned: "0" } },
    });
    await deliver(name, d);
    await deliver(name, d);
    await settle(name);
    const list = await threadsOf(name, "stranger");
    expect(list.threads).toHaveLength(1);
    expect(list.threads[0]?.change?.items).toEqual([
      { kind: "assigned", on: true, by: A.stranger },
    ]);
    // Another subject: assigned at 5, and late, unassigned at 3. Before 3 it was assigned, as it is.
    await deliver(name, {
      ...d,
      subject: { ...d.subject, number: 8 },
      event: "eight",
    });
    await deliver(name, {
      ...d,
      subject: { ...d.subject, number: 8 },
      event: "older",
      state: { v: 3, now: { assigned: "0" }, was: { assigned: "1" } },
    });
    await settle(name);
    const after = await threadsOf(name, "stranger");
    expect(after.threads.map((t) => t.subject.number)).toEqual([7]);
  });

  it("lists newest first, a page at a time", async () => {
    const name = await fresh("stranger");
    for (const n of [1, 2, 3])
      await deliver(
        name,
        delivery(n, { event: "p" + String(n), at: n * 1000 }),
      );
    await settle(name);
    const page1 = await threadsOf(name, "stranger", "?limit=2");
    expect(page1.threads.map((t) => t.updatedAt)).toEqual([3000, 2000]);
    expect(page1.next).not.toBeNull();
    const page2 = await threadsOf(
      name,
      "stranger",
      "?limit=2&cursor=" + encodeURIComponent(page1.next ?? ""),
    );
    expect(page2.threads.map((t) => t.updatedAt)).toEqual([1000]);
    expect(page2.next).toBeNull();
  });

  it("fires a private repository's slot only once the principal reads it", async () => {
    const name = await fresh("stranger");
    const secret: Inbox.RepoRef = {
      ...personRepo,
      repoId: 777,
      visibility: "private",
    };
    fake.readable.set(777, false);
    await deliver(name, delivery(1, { event: "x", repo: secret }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
    expect(fake.readableCalls).toBe(1);
    // The Tenant failing: the slot waits and settles once it answers, with no new delivery.
    fake.readable.set(777, true);
    fake.readableThrows = true;
    await deliver(name, delivery(2, { event: "y", repo: secret }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
    fake.readableThrows = false;
    await settle(name);
    // The one it was mentioned in before it could read it, too.
    expect(await unread(name, "stranger")).toBe(2);
  });

  it("tells a team's member nothing of a private repository they can't read", async () => {
    const name = await fresh("stranger");
    const secret: Inbox.RepoRef = {
      ...personRepo,
      repoId: 778,
      visibility: "private",
    };
    fake.readable.set(778, false);
    await deliver(
      name,
      delivery(1, { event: "t", repo: secret, reason: "team_mention" }),
    );
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
  });

  it("tells an invitation to a private repository its invitee can't read yet: it's what lets them in", async () => {
    const name = await fresh("stranger");
    const secret: Inbox.RepoRef = {
      ...personRepo,
      repoId: 780,
      visibility: "private",
    };
    fake.readable.set(780, false);
    await deliver(
      name,
      delivery(1, {
        event: "invitation-1",
        repo: secret,
        reason: "invitation",
        subject: {
          type: "RepositoryInvitation",
          title: "Invitation to join mona/secret",
          url: "/api/v3/user/repository_invitations/1",
        },
      }),
    );
    // An ask: it rings in two seconds.
    await settle(name, 2_000);
    expect(await unread(name, "stranger")).toBe(1);
  });

  it("keeps a line addressed to someone who can't read it yet, and tells them once they can", async () => {
    const name = await fresh("agent");
    const secret: Inbox.RepoRef = {
      ...personRepo,
      repoId: 778,
      visibility: "private",
    };
    fake.readable.set(778, false);
    const said = (n: number, over: Partial<Inbox.Delivery>) =>
      deliver(
        name,
        delivery(n, { event: "late" + String(n), repo: secret, ...over }),
      );
    await said(1, {
      reason: "assign",
      state: { v: 1, now: { assigned: "1" }, was: { assigned: "0" } },
    });
    await said(2, { reason: "comment" });
    await settle(name);
    // Nothing is listed, counted, offered or waking, and what it only followed is gone.
    expect(await unread(name, "agent")).toBe(0);
    expect((await threadsOf(name, "agent")).threads).toEqual([]);
    expect(
      await ok(name, "POST", "/deliveries/take", as("agent")),
    ).toMatchObject({ delivery: null });
    expect(fake.wakes).toEqual([]);
    const held = (): Promise<string[]> =>
      runInDurableObject(
        env.InboxDomain.getByName(name),
        (_: InboxDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ key: string }>("SELECT key FROM slots")
            .toArray()
            .map((r) => r.key),
      );
    expect(await held()).toHaveLength(1);
    // An hour on, it's given the repository; it hears within as long again.
    await settle(name, 3_600_000);
    expect(await unread(name, "agent")).toBe(0);
    fake.readable.set(778, true);
    await settle(name, 4_500_000);
    expect((await threadsOf(name, "agent")).threads).toMatchObject([
      { reason: "assign" },
    ]);
  });

  it("gives up after a week on what someone never comes to read, and keeps only so many from one repository", async () => {
    const name = await fresh("agent");
    const secret: Inbox.RepoRef = {
      ...personRepo,
      repoId: 778,
      visibility: "private",
    };
    fake.readable.set(778, false);
    const count = (): Promise<number> =>
      runInDurableObject(
        env.InboxDomain.getByName(name),
        (_: InboxDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM slots")
            .one().n,
      );
    await deliver(
      name,
      delivery(1, { event: "w1", repo: secret, reason: "assign" }),
    );
    let asked = 0;
    for (let day = 0; day < 8; day++) {
      fake.calls = [];
      await settle(name, 86_400_000);
      asked += fake.calls.filter((c) => c.startsWith("roles")).length;
    }
    expect(await count()).toBe(0);
    expect(asked).toBeLessThan(10);
    // A stranger's own repository fills its places and no one else's.
    const other: Inbox.RepoRef = { ...secret, repoId: 779 };
    fake.readable.set(779, false);
    for (let n = 0; n < 30; n++)
      await deliver(
        name,
        delivery(100 + n, {
          event: "m" + String(n),
          repo: other,
          reason: "mention",
        }),
      );
    await settle(name);
    expect(await count()).toBe(20);
    await deliver(
      name,
      delivery(1, { event: "w2", repo: secret, reason: "assign" }),
    );
    await settle(name);
    expect(await count()).toBe(21);
    fake.readable.set(778, true);
    await settle(name);
    expect((await threadsOf(name, "agent")).threads).toMatchObject([
      { reason: "assign" },
    ]);
  });

  it("delivers an account notice at once, as its own thread", async () => {
    const name = await fresh("stranger");
    await ok(name, "POST", "/deliver", auth("deliver"), {
      ...delivery(0, { event: "notice-1" }),
      repo: null,
      subject: {
        type: "AccountNotice",
        title: "80% used",
        url: "/settings/billing",
      },
      reason: "account",
      actor: null,
    });
    expect(await unread(name, "stranger")).toBe(1);
    expect((await threadsOf(name, "stranger")).threads[0]).toMatchObject({
      repo: null,
      reason: "account",
    });
  });

  it("keeps a change of what somebody may do out of what's ready for them, and of what went wrong (githost#1175)", async () => {
    const name = await fresh("stranger");
    const notice = (event: string, reason: string, title: string) =>
      ok(name, "POST", "/deliver", auth("deliver"), {
        ...delivery(0, { event }),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: event,
          title,
          url: "/orgs/o/people",
        },
        reason,
        actor: null,
      });
    await notice("access-org-1", "access", "ada made you an owner of o.");
    expect(await unread(name, "stranger")).toBe(1);
    const ready = () => ok(name, "GET", "/ready", as("stranger"));
    expect(JSON.stringify(await ready())).not.toContain("made you an owner");
    // One that did go wrong is there, so the read isn't simply empty.
    await notice("stopped-1", "account", "scout stopped.");
    expect(JSON.stringify(await ready())).toContain("scout stopped.");
  });

  it("folds account notices that share a cause into one line, counting the agents (program#393 journey 6)", async () => {
    const name = await fresh("stranger");
    const ended = (n: number, agent: number) =>
      ok(name, "POST", "/deliver", auth("deliver"), {
        ...delivery(0, { event: "ended:" + String(agent) + ":" + String(n) }),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: "runner:r1:1000",
          title: "agent-" + String(agent) + " stopped without being asked",
          url: "/agents/stranger/agent-" + String(agent),
          many: {
            title: "{n} of your agents stopped at once, without being asked",
            url: "/agents",
          },
        },
        reason: "account",
        actor: { accountId: agent, kind: "Bot", ownerId: null },
      });
    await ended(1, 2 ** 40 + 1);
    expect((await threadsOf(name, "stranger")).threads).toMatchObject([
      {
        subject: {
          title: "agent-1099511627777 stopped without being asked",
          url: "/agents/stranger/agent-1099511627777",
        },
      },
    ]);
    await ended(2, 2 ** 40 + 2);
    await ended(3, 2 ** 40 + 3);
    // The same agent again counts once.
    await ended(4, 2 ** 40 + 3);
    const { threads } = await threadsOf(name, "stranger");
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({
      unread: true,
      subject: {
        title: "3 of your agents stopped at once, without being asked",
        url: "/agents",
      },
    });
    // Another cause is a line of its own.
    await ok(name, "POST", "/deliver", auth("deliver"), {
      ...delivery(0, { event: "ended:9:9" }),
      repo: null,
      subject: {
        type: "AccountNotice",
        id: "runner:r2:2000",
        title: "agent-9 stopped without being asked",
        url: "/agents/stranger/agent-9",
        many: { title: "{n} of your agents stopped at once", url: "/agents" },
      },
      reason: "account",
      actor: { accountId: 2 ** 40 + 9, kind: "Bot", ownerId: null },
    });
    expect((await threadsOf(name, "stranger")).threads).toHaveLength(2);
  });

  it("keeps one line about an agent: unread again for each new thing wrong, and read once it's over (githost#821)", async () => {
    const name = await fresh("stranger");
    const says = (event: string, title: string, over: boolean) =>
      ok(name, "POST", "/deliver", auth("deliver"), {
        ...delivery(0, { event }),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: "agent:9",
          title,
          url: "/agents/stranger/agent-9",
        },
        reason: "account",
        actor: { accountId: 2 ** 40 + 9, kind: "Bot", ownerId: null },
        ...(over ? { settled: true } : {}),
      });
    const lines = async (): Promise<unknown[]> =>
      (await threadsOf(name, "stranger", "?all=true")).threads.map((t) => [
        t.subject.title,
        t.unread,
      ]);
    await says("ended:9:1", "agent-9 couldn't fetch its repository", false);
    // Read, and then something else goes wrong: news again.
    const [first] = (await threadsOf(name, "stranger")).threads;
    await ok(
      name,
      "POST",
      "/threads/" + String(first?.threadId) + "/read",
      as("stranger"),
    );
    expect(await unread(name, "stranger")).toBe(0);
    await says("ended:9:2", "agent-9 ran out of disk space", false);
    expect(await lines()).toEqual([["agent-9 ran out of disk space", true]]);
    await says("over:9:2", "agent-9 was started again", true);
    expect(await lines()).toEqual([["agent-9 was started again", false]]);
    await says("ended:9:3", "agent-9 stopped without being asked", false);
    expect(await lines()).toEqual([
      ["agent-9 stopped without being asked", true],
    ]);
  });

  it("takes an account notice that's no news as read already (githost#821)", async () => {
    const name = await fresh("stranger");
    const retired = (event: string, quiet: boolean) =>
      ok(name, "POST", "/deliver", auth("deliver"), {
        ...delivery(0, { event }),
        repo: null,
        subject: {
          type: "AccountNotice",
          title: event + " was retired",
          url: "/agents/stranger/one",
        },
        reason: "state_change",
        actor: null,
        ...(quiet ? { quiet: true } : {}),
      });
    await retired("one", true);
    await retired("two", false);
    // Again: what was told changes nothing.
    await retired("one", true);
    expect(await unread(name, "stranger")).toBe(1);
    // One line for several agents too, until one of them is news.
    const waits = (agent: number, quiet: boolean) =>
      ok(name, "POST", "/deliver", auth("deliver"), {
        ...delivery(0, { event: "waiting:" + String(agent) }),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: "limit:1",
          title: "agent-" + String(agent) + " is waiting",
          url: "/agents",
          many: { title: "{n} are waiting", url: "/agents" },
        },
        reason: "state_change",
        actor: { accountId: 2 ** 40 + agent, kind: "Bot", ownerId: null },
        ...(quiet ? { quiet: true } : {}),
      });
    await waits(1, true);
    await waits(2, true);
    expect(await unread(name, "stranger")).toBe(1);
    await waits(3, false);
    expect(await unread(name, "stranger")).toBe(2);
    expect(
      new Map(
        (await threadsOf(name, "stranger", "?all=true")).threads.map((t) => [
          t.subject.title,
          t.unread,
        ]),
      ),
    ).toEqual(
      new Map([
        ["one was retired", false],
        ["two was retired", true],
        ["3 are waiting", true],
      ]),
    );
  });

  it("settles a folded line when its cause is over, and makes none where there wasn't one (githost#229)", async () => {
    const name = await fresh("stranger");
    const lost = (agent: number) =>
      ok(name, "POST", "/deliver", auth("deliver"), {
        ...delivery(0, { event: "lost:" + String(agent) }),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: "runner-lost:r1:1000",
          title:
            "studio went offline: agent-" + String(agent) + " stopped with it",
          url: "/agents/stranger/agent-" + String(agent),
          many: {
            title: "studio went offline: {n} of your agents stopped with it",
            url: "/agents",
          },
        },
        reason: "account",
        actor: { accountId: agent, kind: "Bot", ownerId: null },
      });
    const back = (id: string, event: string) =>
      ok(name, "POST", "/deliver", auth("deliver"), {
        ...delivery(0, { event }),
        repo: null,
        subject: {
          type: "AccountNotice",
          id,
          title: "studio is back online",
          url: "/settings/runners/r1",
        },
        reason: "account",
        actor: null,
        settled: true,
      });
    await lost(2 ** 40 + 1);
    await lost(2 ** 40 + 2);
    expect(await unread(name, "stranger")).toBe(1);
    const wentOn = (agent: number) =>
      ok(name, "POST", "/deliver", auth("deliver"), {
        ...delivery(0, { event: "over:" + String(agent) }),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: "runner-lost:r1:1000",
          title: "agent-" + String(agent % 2 ** 40) + " was started again",
          url: "/agents",
        },
        reason: "account",
        actor: { accountId: agent, kind: "Bot", ownerId: null },
        settled: true,
      });
    // One of them went on without the computer: the line counts who's left, and still asks.
    await lost(2 ** 40 + 3);
    await wentOn(2 ** 40 + 3);
    await wentOn(2 ** 40 + 3);
    expect(await unread(name, "stranger")).toBe(1);
    const counts = async (): Promise<string> =>
      (await threadsOf(name, "stranger", "?all=true")).threads[0]?.subject
        .title ?? "";
    expect(await counts()).toContain("2 ");
    await back("runner-lost:r1:1000", "back:r1:2000");
    expect(await unread(name, "stranger")).toBe(0);
    // Settled whole already: one of them going on later changes nothing it says.
    const settledAs = await counts();
    await wentOn(2 ** 40 + 1);
    expect(await counts()).toBe(settledAs);
    // Read, so no longer gone wrong, and saying what's so now.
    expect(
      (await threadsOf(name, "stranger", "?all=true")).threads,
    ).toMatchObject([
      {
        unread: false,
        subject: {
          title: "studio is back online",
          url: "/settings/runners/r1",
        },
      },
    ]);
    // A computer back whose going stopped nobody: no line is made.
    await back("runner-lost:r1:3000", "back:r1:4000");
    expect(
      (await threadsOf(name, "stranger", "?all=true")).threads,
    ).toHaveLength(1);
    // Settling is for a folded account notice alone.
    const refused = await call(name, "POST", "/deliver", auth("deliver"), {
      ...delivery(0, { event: "back:x" }),
      repo: null,
      subject: { type: "AccountNotice", title: "x", url: "/x" },
      reason: "account",
      actor: null,
      settled: true,
    });
    expect(refused.status).toBe(400);
  });

  it("refuses a delivery sealed for another account, and takes one sealed for its own (repo's key asks)", async () => {
    const name = await fresh("stranger");
    const forPerson = await call(
      name,
      "POST",
      "/deliver",
      { kind: "service", iss: "repo", purpose: "deliver", for: "person" },
      delivery(0, { event: "key-ask:1:1" }),
    );
    expect(forPerson.status).toBe(403);
    await ok(
      name,
      "POST",
      "/deliver",
      { kind: "service", iss: "repo", purpose: "deliver", for: "stranger" },
      delivery(0, { event: "key-ask:1:2" }),
    );
  });
});

// ---- mutes ----

describe("involved: what a delivery's item makes searchable", () => {
  beforeEach(buildWorld);

  const involved = (title: string, updatedAt: number): Inbox.Involved => ({
    kind: "issue",
    key: "7",
    title,
    authorId: A.stranger,
    updatedAt,
  });

  const search = async (q: string): Promise<string[]> => {
    const a = await ok(
      inboxName("person"),
      "GET",
      "/involved?q=" + q,
      as("person"),
    );
    expect(a).toMatchObject({ next: null });
    const items: unknown = Reflect.get(Object(a), "items");
    return Array.isArray(items)
      ? items.map((i: unknown) => String(Reflect.get(Object(i), "title")))
      : [];
  };

  it("indexes an item, replaces it when it changes, and keeps the newer one", async () => {
    const name = inboxName("person");
    await deliver(
      name,
      delivery(7, { event: "inv-1", involved: involved("Rounding bug", 10) }),
    );
    expect(await search("rounding")).toEqual(["Rounding bug"]);
    // The same item again, newer: one row, the new title searchable and the old one gone.
    await deliver(
      name,
      delivery(7, { event: "inv-2", involved: involved("Penny drift", 20) }),
    );
    expect(await search("penny")).toEqual(["Penny drift"]);
    expect(await search("rounding")).toEqual([]);
    // An older snapshot arriving late changes nothing.
    await deliver(
      name,
      delivery(7, { event: "inv-3", involved: involved("Stale", 15) }),
    );
    expect(await search("stale")).toEqual([]);
  });

  it("keeps what an item is called and not its text, and forgets it after 152 days", async () => {
    const name = inboxName("person");
    const start = CLOCK;
    // Text a sender adds isn't kept.
    const long = {
      ...involved("Long report", start),
      key: "8",
      body: "the zeppelin's password",
    };
    await deliver(name, delivery(8, { event: "inv-long", involved: long }));
    expect(await search("report")).toEqual(["Long report"]);
    expect(await search("zeppelin")).toEqual([]);
    const found = await ok(name, "GET", "/involved?q=report", as("person"));
    expect(JSON.stringify(found)).not.toContain("zeppelin");
    // Past retention, a newer delivery's prune takes the old item, index and all.
    fake.skew += RetentionOps.KEEP_MS + 3_600_000;
    await deliver(
      name,
      delivery(7, {
        event: "inv-new",
        at: start + fake.skew,
        involved: involved("Fresh", start + fake.skew),
      }),
    );
    await settle(name);
    expect(await search("report")).toEqual([]);
    expect(await search("fresh")).toEqual(["Fresh"]);
    const far = await call(name, "GET", "/involved?cursor=1000", as("person"));
    expect(far.status).toBe(400);
    await far.text();
  });
});

describe("mutes", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  it("holds at most 1,000 mutes in force (watches are written in the Repo Domain)", async () => {
    const name = await fresh("stranger");
    await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
      for (let i = 0; i < 1_000; i++) {
        state.storage.sql.exec(
          "INSERT INTO mutes (kind, key, target, repo_id, label, until, created_at) VALUES ('thread', ?, ?, NULL, 'm', NULL, 0)",
          String(i + 1),
          String(i + 1),
        );
      }
    });
    const mute = await call(
      name,
      "PUT",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("stranger"),
      { label: "mona/kiosk", until: null },
    );
    expect(mute.status).toBe(422);
    expect(await mute.json()).toMatchObject({ type: "too-many-mutes" });
  });

  it("a repository mute drops what waits and what comes, until it's lifted", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "m1" }));
    await ok(
      name,
      "PUT",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("stranger"),
      {
        label: "mona/kiosk",
        until: null,
      },
    );
    await deliver(name, delivery(2, { event: "m2" }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
    const listed = await ok(name, "GET", "/mutes", as("stranger"));
    expect(listed).toMatchObject({
      mutes: [{ kind: "repo", key: "501" }],
      next: null,
    });
    expect(
      await ok(name, "GET", "/mutes/repo/501", as("stranger")),
    ).toMatchObject({ kind: "repo", key: "501", repoId: 501 });
    await ok(
      name,
      "DELETE",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("stranger"),
    );
    const gone = await call(name, "GET", "/mutes/repo/501", as("stranger"));
    expect(gone.status).toBe(404);
    await gone.text();
    await deliver(name, delivery(3, { event: "m3" }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(1);
  });

  it("a thread mute holds only that subject, and a mute until a time ends then", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "t1" }));
    await settle(name);
    const [t] = (await threadsOf(name, "stranger")).threads;
    if (t === undefined) throw new Error("no thread");
    await ok(
      name,
      "POST",
      "/threads/" + String(t.threadId) + "/read",
      as("stranger"),
    );
    const muted = await ok(
      name,
      "PUT",
      "/mutes/thread/" + String(t.threadId),
      as("stranger"),
      {
        label: "Issue 1",
        until: now() + 60 * 60_000,
      },
    );
    // The thread's subject, so a list names it ("Issue #1") without reading the thread.
    expect(muted).toMatchObject({
      key: String(t.threadId),
      target: String(REPOS.personRepo) + "|Issue|1",
    });
    await deliver(name, delivery(1, { event: "t2", at: 2000 }));
    await deliver(name, delivery(2, { event: "t3" }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(1);
    fake.skew += 2 * 60 * 60_000;
    await deliver(name, delivery(1, { event: "t4", at: 3000 }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(2);
    const missing = await call(
      name,
      "PUT",
      "/mutes/thread/999",
      as("stranger"),
      { label: "x", until: null },
    );
    expect(missing.status).toBe(404);
    await missing.text();
  });
});

// ---- devices and pushes ----

describe("push: devices, the allowlist, quiet hours", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  const put = (
    name: string,
    id: string,
    endpoint: string,
    extra: Partial<Inbox.DevicePut> = {},
  ) =>
    call(name, "PUT", "/devices/" + id, as("stranger"), {
      subscription: subscription(endpoint),
      name: "Phone",
      quiet: null,
      renews: null,
      ...extra,
    });

  it("refuses a device past the cap, readably, and a renewal isn't one more", async () => {
    const name = await fresh("stranger");
    for (let i = 1; i <= MAX_DEVICES; i++) {
      const res = await put(
        name,
        "d" + String(i),
        "https://fcm.googleapis.com/fcm/send/" + String(i),
      );
      expect(res.status).toBe(200);
      await res.text();
    }
    const full = await put(
      name,
      "d11",
      "https://fcm.googleapis.com/fcm/send/11",
    );
    expect(full.status).toBe(422);
    expect(await full.json()).toEqual({
      type: "full",
      message: DEVICES_FULL_MESSAGE,
    });
    const renewed = await put(
      name,
      "d11",
      "https://fcm.googleapis.com/fcm/send/11b",
      {
        name: null,
        renews: "d1",
      },
    );
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toMatchObject({
      deviceId: "d11",
      name: "Phone",
      pushService: "fcm.googleapis.com",
    });
    const listed = await ok(name, "GET", "/devices", as("stranger"));
    expect(
      typeof listed === "object" && listed !== null && "devices" in listed
        ? Array.isArray(listed.devices)
        : false,
    ).toBe(true);
    const ids =
      typeof listed === "object" &&
      listed !== null &&
      "devices" in listed &&
      Array.isArray(listed.devices)
        ? listed.devices.map((d: unknown) =>
            typeof d === "object" && d !== null && "deviceId" in d
              ? d.deviceId
              : null,
          )
        : [];
    expect(ids).toHaveLength(MAX_DEVICES);
    expect(ids).not.toContain("d1");
    expect(JSON.stringify(listed)).not.toContain("send/");
  });

  it("allows only a known push service's endpoint", async () => {
    const name = await fresh("stranger");
    for (const endpoint of [
      "https://169.254.169.254/latest",
      "http://fcm.googleapis.com/fcm/send/1",
      "https://user:pw@fcm.googleapis.com/fcm/send/1",
      "https://evil.example/push.apple.com",
      "not a url",
    ]) {
      const res = await put(name, "x", endpoint);
      expect(res.status, endpoint).toBe(422);
      expect(await res.json()).toEqual({
        type: "push-service",
        message: PUSH_SERVICE_MESSAGE,
      });
    }
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/1",
      "https://updates.push.services.mozilla.com/wpush/v2/1",
      "https://web.push.apple.com/1",
      "https://wns2-par02p.notify.windows.com/w/?token=1",
      "https://push.example.test/operator",
    ]) {
      const res = await put(name, "y", endpoint);
      expect(res.status, endpoint).toBe(200);
      await res.text();
    }
  });

  it("holds a push in quiet hours, and sends it when they end", async () => {
    const name = await fresh("stranger");
    const start = now() + 10 * 60_000;
    const minute = Math.floor((start % 86_400_000) / 60_000);
    await (await put(name, "loud", "https://push.example.test/loud")).text();
    await (
      await put(name, "quiet", "https://push.example.test/quiet", {
        quiet: {
          start: (minute + 1435) % 1440,
          end: (minute + 120) % 1440,
          zone: "UTC",
        },
      })
    ).text();
    await deliver(name, delivery(1, { event: "q1" }));
    await settle(name);
    expect(fake.pushes.map((p) => p.endpoint)).toEqual([
      "https://push.example.test/loud",
    ]);
    expect(fake.pushes[0]?.push).toMatchObject({
      title: "#1 Issue 1",
      body: "You were mentioned",
    });
    await settle(name, 3 * 60 * 60_000);
    expect(fake.pushes.map((p) => p.endpoint)).toEqual([
      "https://push.example.test/loud",
      "https://push.example.test/quiet",
    ]);
  });

  it("rings again for what an agent now stands still for, though the first ring was never opened (githost#918)", async () => {
    const name = await fresh("stranger");
    const phone = await put(name, "phone", "https://push.example.test/phone");
    expect(phone.status).toBe(200);
    await phone.text();
    const start = now();
    const said = (n: number, waits: string, step: string, quiet = false) => {
      const v = start + n;
      return deliver(name, {
        ...delivery(0, { event: "ring/" + String(v) }),
        repo: null,
        subject: {
          type: "PermissionAsk",
          id: String(A.agent),
          title: "scout asks: " + step,
          url: "/agents/mona/scout#question",
        },
        reason: "permission_ask",
        state: {
          v,
          now: { ask: "1", wants: "ask you something", step, waits },
          was: {},
        },
        at: v,
        ...(quiet ? { quiet: true } : {}),
      });
    };
    const rung = async () => {
      await settle(name);
      await settle(name);
      return fake.pushes.length;
    };
    await said(10, "1", "Which database?");
    expect(await rung()).toBe(1);
    // Never opened, and Claude Code stands still for another.
    await said(20, "held", "Which region?");
    expect(await rung()).toBe(2);
    expect(fake.pushes[1]?.push).toMatchObject({
      title: "scout asks: Which region?",
      body: "It's waiting for your answer",
    });
    // The line goes back to the first one, which is no news. It's one line all along.
    await said(30, "1", "Which database?", true);
    expect(await rung()).toBe(2);
    expect(await unread(name, "stranger")).toBe(1);
    expect((await threadsOf(name, "stranger")).threads).toHaveLength(1);
  });

  it("sends an account notice that says so, held through quiet hours, and none once it's settled or read (githost#841)", async () => {
    const name = await fresh("stranger");
    for (let i = 0; i < MAX_DEVICES; i++)
      await (
        await put(
          name,
          "p" + String(i),
          "https://push.example.test/p" + String(i),
        )
      ).text();
    const start = now();
    let n = 0;
    const notice = (title: string, over: Partial<Inbox.Delivery> = {}) =>
      deliver(
        name,
        delivery(0, {
          event: "asks" + String(n++),
          at: start + n,
          repo: null,
          subject: {
            type: "AccountNotice",
            id: "agent:" + String(A.agent),
            title,
            url: "/agents/mona/scout#asks",
          },
          reason: "account",
          state: null,
          ...over,
        }),
      );
    const push = "mona/scout is waiting for you";
    const sent = () => fake.pushes.map((p) => [p.push.title, p.push.body]);
    // Most go no further than the page.
    await notice("mona/scout's disk is filling");
    await settle(name);
    expect(sent()).toEqual([]);
    // Settled before the queue runs, and one that says something newer.
    await notice("It wants to run a command on studio", { push });
    await notice("It has its answer", { settled: true });
    await settle(name);
    await notice("It wants to run a command on studio", { push });
    await notice("mona/scout's disk is filling");
    await settle(name);
    expect(sent()).toEqual([]);
    await notice("It wants to edit a file on studio", { push });
    await settle(name);
    await settle(name);
    expect(sent()).toEqual(
      Array.from({ length: MAX_DEVICES }, () => [
        push,
        "It wants to edit a file on studio",
      ]),
    );
    expect(fake.pushes[0]?.push.url).toBe("/agents/mona/scout#asks");
    // Once it has settled, the next one goes too.
    await notice("It has its answer", { settled: true });
    await notice("It wants to run a command on studio", { push });
    await settle(name);
    await settle(name);
    expect(sent()).toHaveLength(2 * MAX_DEVICES);
    // Held for quiet hours, and settled in them.
    const quiet = await fresh("stranger");
    const minute = Math.floor((now() % 86_400_000) / 60_000);
    const hours = { start: (minute + 1435) % 1440, end: (minute + 120) % 1440 };
    await (
      await put(quiet, "q", "https://push.example.test/q", {
        quiet: { ...hours, zone: "UTC" },
      })
    ).text();
    fake.pushes.length = 0;
    const held = (title: string, over: Partial<Inbox.Delivery>) =>
      deliver(
        quiet,
        delivery(0, {
          event: "held" + String(n++),
          at: start + n,
          repo: null,
          subject: { type: "AccountNotice", id: "agent:1", title, url: "/x" },
          reason: "account",
          state: null,
          ...over,
        }),
      );
    await held("It wants to run a command on studio", { push });
    await settle(quiet);
    await held("It has its answer", { settled: true });
    await settle(quiet, 3 * 60 * 60_000);
    expect(sent()).toEqual([]);
    // Or its line has said something else in them; what still stands goes when they end.
    await held("It wants to run a command on studio", { push });
    await settle(quiet, 22 * 60 * 60_000);
    fake.pushes.length = 0;
    await held("It wants to edit a file on studio", { push });
    await settle(quiet);
    await held("mona/scout's disk is filling", {});
    await settle(quiet, 3 * 60 * 60_000);
    expect(sent()).toEqual([]);
    await settle(quiet, 21 * 60 * 60_000);
    await held("It wants to edit a file on studio", { push });
    await settle(quiet);
    expect(sent()).toEqual([]);
    await settle(quiet, 3 * 60 * 60_000);
    expect(sent()).toEqual([[push, "It wants to edit a file on studio"]]);
  });

  it("queues a notice's push within its rows, however many wait (githost#841)", async () => {
    const name = await fresh("stranger");
    for (let i = 0; i < MAX_DEVICES; i++)
      await (
        await put(
          name,
          "p" + String(i),
          "https://push.example.test/p" + String(i),
        )
      ).text();
    const used = await runInDurableObject(
      stubOf(name),
      async (object: InboxDomain) => {
        const { context } = object;
        if (context === undefined) throw new Error("no context");
        const { sql } = context;
        const at = now();
        for (const d of PushSql.listDevices(sql))
          for (let i = 0; i < 60; i++) {
            const key = "k" + String(i);
            const push = {
              key,
              title: "t",
              body: "b",
              url: "/",
              threadId: 9,
              at,
            };
            PushSql.queuePush(
              sql,
              d.device.deviceId,
              null,
              push,
              at + 9e6,
              at + 9e7,
            );
          }
        const threadId = ThreadsSql.foldNotice(
          sql,
          {
            key: "account|AccountNotice|agent:1",
            repo: null,
            subject: {
              type: "AccountNotice",
              id: "agent:1",
              title: "t",
              url: "/x",
            },
            reason: "account",
            at,
            actor: null,
            relation: null,
            role: null,
            retiredMentionId: null,
            retiredMentionAt: null,
            watch: null,
          },
          true,
        );
        expect(threadId).toBeDefined();
        const message: PushOps.NoticeMessage = {
          type: "push/notice",
          key: "account|AccountNotice|agent:1",
          title: "t",
          body: "b",
          url: "/x",
          at,
        };
        return await rowsIn(sql, () =>
          PushOps.queueNotice({ context }, message),
        );
      },
    );
    expect(used).toEqual(PushOps.noticePolicy.rows);
    // The delivery itself only queues that, within what it declares.
    const came = await rowsOf(stubOf(name), () =>
      deliver(
        name,
        delivery(0, {
          event: "newer",
          at: now(),
          repo: null,
          subject: {
            type: "AccountNotice",
            id: "agent:1",
            title: "t",
            url: "/x",
          },
          reason: "account",
          state: null,
          push: "mona/scout is waiting for you",
        }),
      ),
    );
    const most = declared(INBOX_ROUTES, "POST", "/deliver");
    expect(came.read).toBeLessThanOrEqual(most.read);
    expect(came.written).toBeLessThanOrEqual(most.written);
  });

  it("keeps a push about what they're looking at until they've looked away, and sends it only if it's still unread (githost#793)", async () => {
    const name = await fresh("stranger");
    await (await put(name, "p", "https://push.example.test/p")).text();
    const look = (n: number, over: object) =>
      ok(name, "POST", "/subjects/read", as("stranger"), {
        subjects: [{ repoId: REPOS.personRepo, type: "Issue", number: n }],
        ...over,
      });
    // No thread yet for either: they're looking when the first thing comes.
    const drawn = now();
    for (const n of [1, 2])
      await look(n, { asOf: drawn, viewingUntil: drawn + 15 * 60_000 });
    for (const n of [1, 2])
      await deliver(
        name,
        delivery(n, { event: "v" + String(n), at: drawn + 1_000 }),
      );
    await settle(name);
    expect(await unread(name, "stranger")).toBe(2);
    expect(fake.pushes).toEqual([]);
    await look(2, {});
    await settle(name, 20 * 60_000);
    expect(fake.pushes.map((p) => p.push)).toMatchObject([
      { title: "#1 Issue 1" },
    ]);
  });

  it("sends a push that waited as soon as they've looked away (githost#793)", async () => {
    const name = await fresh("stranger");
    await (await put(name, "p", "https://push.example.test/p")).text();
    const drawn = now();
    const look = (viewingUntil: number) =>
      ok(name, "POST", "/subjects/read", as("stranger"), {
        subjects: [{ repoId: REPOS.personRepo, type: "Issue", number: 1 }],
        asOf: drawn,
        viewingUntil,
      });
    await look(drawn + 15 * 60_000);
    await deliver(name, delivery(1, { event: "w1", at: drawn + 1_000 }));
    await settle(name);
    expect(fake.pushes).toEqual([]);
    await look(now());
    await settle(name, 1_000);
    expect(fake.pushes).toHaveLength(1);
  });

  it("keeps a thread for later: unread again, its mention ready again, with no push for it (githost#793)", async () => {
    const name = await fresh("stranger");
    await (await put(name, "p", "https://push.example.test/p")).text();
    const words = JSON.stringify({
      by: A.person,
      at: 1_000,
      words: "@stranger, look",
      more: false,
      passages: ["@stranger, look"],
    });
    await deliver(
      name,
      delivery(4, {
        event: "k1",
        reason: "mention",
        state: {
          v: 1,
          now: { mention: "1", "wrote:1": words },
          was: { mention: "0", "wrote:1": "" },
        },
      }),
    );
    await settle(name);
    const ready = async () =>
      ((await ok(name, "GET", "/ready", as("stranger"))) as Inbox.ReadyAnswer)
        .groups;
    const first = await ready();
    expect(first).toHaveLength(1);
    const [t] = (await threadsOf(name, "stranger")).threads;
    const at = "/threads/" + String(t?.threadId);
    await ok(name, "POST", at + "/read", as("stranger"));
    expect(await unread(name, "stranger")).toBe(0);
    expect(await ready()).toEqual([]);
    const pushes = fake.pushes.length;
    // An hour on, it still says when it was asked, not that it's just now (githost#157).
    fake.skew += 3_600_000;
    await ok(name, "POST", at + "/unread", as("stranger"));
    const [again] = (await threadsOf(name, "stranger")).threads;
    expect(now() - (again?.askedAt ?? now())).toBeGreaterThanOrEqual(3_600_000);
    expect(await unread(name, "stranger")).toBe(1);
    expect(await ready()).toEqual(first);
    expect((await threadsOf(name, "stranger")).threads).toMatchObject([
      { threadId: t?.threadId, unread: true, change: t?.change },
    ]);
    await settle(name);
    expect(fake.pushes).toHaveLength(pushes);
  });

  it("reads a push's own thread before it goes, and none of the others the Inbox keeps", async () => {
    const costOf = async (threads: number): Promise<number> => {
      const name = await fresh("stranger");
      await (await put(name, "p", "https://push.example.test/p")).text();
      const at = now();
      await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
        const { sql } = state.storage;
        sql
          .exec(
            "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) " +
              "INSERT INTO threads (thread_id, key, subject, reason, unread, updated_at) " +
              "SELECT n, 't' || n, '{}', 'mention', n = 1, n FROM i RETURNING key",
            threads,
          )
          .toArray();
        for (const threadId of [1, 2])
          PushSql.queuePush(
            sql,
            "p",
            null,
            {
              key: "t" + String(threadId),
              title: "Issue " + String(threadId),
              body: "",
              url: "/",
              threadId,
              at,
            },
            at,
            at + 3_600_000,
          );
        const message: PushOps.DrainMessage = { type: "push/drain", bit: 1 };
        armMark(sql, PushSql.DRAIN_MARK, at, message.bit, message);
      });
      fake.pushes = [];
      const { read } = await rowsOf(stubOf(name), () => runQueue(name));
      // The second was read before it went.
      expect(fake.pushes.map((p) => p.push.title)).toEqual(["Issue 1"]);
      return read;
    };
    const few = await costOf(100);
    expect(await costOf(2_000)).toBe(few);
  });

  it("sends what a drain cut off between two pushes had left, and not what it had sent", async () => {
    const name = await fresh("stranger");
    await (await put(name, "p", "https://push.example.test/p")).text();
    const at = now();
    const sent: string[] = [];
    const left = await runInDurableObject(
      stubOf(name),
      async (d: InboxDomain) => {
        const context = d.view(reads(env.directory));
        if (context === undefined) throw new Error("the Inbox isn't open");
        const { sql } = context;
        for (const key of ["a", "b", "c"])
          PushSql.queuePush(
            sql,
            "p",
            null,
            { key, title: key, body: key, url: "/", threadId: 1, at },
            at,
            at + 3_600_000,
          );
        const message: PushOps.DrainMessage = { type: "push/drain", bit: 1 };
        armMark(sql, PushSql.DRAIN_MARK, at, message.bit, message);
        const drainWith = (send: Ctx.Ports["push"]["send"]): Promise<void> =>
          PushOps.drain(
            {
              context: {
                ...context,
                ports: { ...context.ports, now: () => at, push: { send } },
              },
            },
            message,
          );
        // The object stops while the second push is on its way: nothing after that send happens.
        await new Promise<void>((cutOff) => {
          void drainWith((_, push) => {
            if (push.key === "b") {
              cutOff();
              return new Promise(() => {});
            }
            sent.push(push.key);
            return Promise.resolve({ kind: "sent" });
          });
        });
        // The queue runs the same message again.
        await drainWith((_, push) => {
          sent.push(push.key);
          return Promise.resolve({ kind: "sent" });
        });
        return PushSql.nextPushDue(sql);
      },
    );
    expect(sent).toEqual(["a", "b", "c"]);
    expect(left).toBeNull();
  });

  it("sends no push for what was read before the drain, and removes a device that's gone", async () => {
    const name = await fresh("stranger");
    await (await put(name, "p", "https://push.example.test/p")).text();
    fake.pushOutcome = { kind: "gone" };
    await deliver(name, delivery(1, { event: "g1" }));
    await settle(name);
    expect(fake.pushes).toHaveLength(1);
    expect(await ok(name, "GET", "/devices", as("stranger"))).toEqual({
      devices: [],
    });
    const test = await call(name, "POST", "/devices/p/test", as("stranger"));
    expect(test.status).toBe(404);
    await test.text();
  });

  it("forgets an hour past the week when a new hour is counted, and keeps the hour it adds to", async () => {
    const name = await fresh("stranger");
    const hour = 3_600_000;
    const t0 = 1_000 * hour;
    const hours = () =>
      runInDurableObject(
        stubOf(name),
        (_: InboxDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ hour: number; takes: number }>(
              "SELECT hour, takes FROM stats ORDER BY hour",
            )
            .toArray()
            .map((r) => [r.hour, r.takes]),
      );
    await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) => {
        PushSql.count(state.storage.sql, { takes: 1 }, t0);
        PushSql.count(state.storage.sql, { takes: 1 }, t0 + 1);
      },
    );
    expect(await hours()).toEqual([[1_000, 2]]);
    await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) => {
        PushSql.count(
          state.storage.sql,
          { takes: 1 },
          t0 + PushSql.STATS_HOURS * hour,
        );
      },
    );
    expect(await hours()).toEqual([[1_000 + PushSql.STATS_HOURS, 1]]);
  });

  it("answers a test push with what the service said, and counts by the hour", async () => {
    const name = await fresh("stranger");
    await (await put(name, "t", "https://push.example.test/t")).text();
    fake.pushOutcome = { kind: "retry", after: 0 };
    expect(await ok(name, "POST", "/devices/t/test", as("stranger"))).toEqual({
      result: "retry",
    });
    fake.pushOutcome = { kind: "sent" };
    await deliver(name, delivery(1, { event: "s1" }));
    await settle(name);
    expect(await statsOf(name, "stranger")).toEqual({
      delivered: 1,
      pushed: 1,
      pushes: 1,
      taken: 0,
      takes: 0,
      nil: 0,
      fold: 0,
    });
    // A site administrator reads them on api's seal for them, and for nothing else; `hours` from
    // 1 to a week.
    const admin: Caller = {
      kind: "service",
      iss: "api",
      purpose: "notification-stats",
      for: "person",
    };
    expect(await statsOf(name, admin, "/stats?hours=1")).toMatchObject({
      delivered: 1,
      pushes: 1,
    });
    for (const [path, caller, status] of [
      ["/stats?hours=0", admin, 400],
      ["/stats?hours=169", admin, 400],
      ["/stats", { ...admin, purpose: "inbox" }, 401],
      ["/threads", admin, 401],
    ] as const) {
      const res = await call(name, "GET", path, caller);
      expect([path, res.status]).toEqual([path, status]);
      await res.text();
    }
  });
});

// ---- the agents' channel and the wake ----

/** Open the agent's channel; its frames as they come. */
async function openChannel(
  name: string,
  path = "/channel",
): Promise<{ ws: WebSocket; frames: Inbox.ChannelFrame[] }> {
  const res = await call(name, "GET", path, as("agent"), null, {
    Upgrade: "websocket",
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (ws === null) throw new Error("no WebSocket");
  const frames: Inbox.ChannelFrame[] = [];
  ws.addEventListener("message", (e) => {
    if (typeof e.data !== "string") return;
    const v: unknown = JSON.parse(e.data);
    if (
      typeof v === "object" &&
      v !== null &&
      "kind" in v &&
      (v.kind === "hello" || v.kind === "ready" || v.kind === "answered")
    )
      frames.push(
        v.kind === "answered"
          ? { kind: "answered" }
          : v.kind === "hello"
            ? { kind: "hello", pending: "pending" in v ? Number(v.pending) : 0 }
            : readyOf(v),
      );
  });
  ws.accept();
  return { ws, frames };
}

function readyOf(v: object): Inbox.ChannelFrame {
  const delivery = "delivery" in v ? takenOf(v.delivery) : null;
  if (delivery === null) throw new Error("not a ready frame");
  return { kind: "ready", delivery };
}

/** A delivery as it came over the wire; null for null. */
function takenOf(d: unknown): Inbox.Taken | null {
  if (d === null) return null;
  if (
    typeof d === "object" &&
    "deliveryId" in d &&
    typeof d.deliveryId === "string" &&
    "leaseUntil" in d &&
    typeof d.leaseUntil === "number" &&
    "more" in d &&
    typeof d.more === "number" &&
    "threads" in d &&
    Array.isArray(d.threads)
  )
    return {
      deliveryId: d.deliveryId,
      leaseUntil: d.leaseUntil,
      more: d.more,
      threads: d.threads.filter(isThread),
    };
  throw new Error("not a delivery");
}

const isThread = (v: unknown): v is Inbox.Thread =>
  typeof v === "object" && v !== null && "threadId" in v && "subject" in v;

/**
 * Wait for what a socket carries: a frame arrives on its own, after the drain that sent it. It
 * waits only as long as that takes, up to UNTIL_MS: a second was enough alone and not with four
 * suites at once on one machine, so the bound is for a machine that's busy.
 */
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const by = Date.now() + UNTIL_MS;
  while (Date.now() < by) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  if (await check()) return;
  throw new Error("timed out");
}

const UNTIL_MS = 15_000;
/** When the Inbox last handled its last channel's close (in memory), or undefined. */
const closedAt = (name: string): Promise<number | undefined> =>
  runInDurableObject(
    stubOf(name),
    (d: InboxDomain) => d.context?.channelClosedAt,
  );

const openSockets = (name: string): Promise<number> =>
  runInDurableObject(
    stubOf(name),
    (_d: InboxDomain, state: DurableObjectState) =>
      state.getWebSockets().length,
  );

/** The agent's access, on a session of its own where one is named. */
const accessOf = async (name: string, session?: string) => ({
  InboxDomain: { getByName: () => stubOf(name) },
  token: await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      ...principal("agent"),
      ...(session === undefined ? {} : { session }),
    },
  }),
});

describe("the agents' channel and the wake", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  it("refuses a plain GET: the channel is a WebSocket", async () => {
    const name = await fresh("agent");
    const res = await call(name, "GET", "/channel", as("agent"));
    expect(res.status).toBe(426);
    await res.text();
  });

  it("says hello, sends what settles as a ready frame, and stops offering it once acked", async () => {
    // From someone who writes there: nothing is asked about its budget first.
    fake.roles.set(
      String(REPOS.personRepo) + ":" + String(A.stranger),
      "write",
    );
    const name = await fresh("agent");
    const { ws, frames } = await openChannel(name);
    await until(() => frames.length >= 1);
    expect(frames[0]).toEqual({ kind: "hello", pending: 0 });
    await deliver(name, delivery(1, { event: "w1" }));
    await settle(name);
    await until(() => frames.length >= 2);
    const ready = frames[1];
    if (ready?.kind !== "ready") throw new Error("not ready");
    const d = ready.delivery;
    expect(d.threads).toHaveLength(1);
    expect(d.threads[0]).toMatchObject({ reason: "mention", unread: true });
    // Not said twice on one channel; unacked for two minutes, the next is offered it, with the same id.
    await settle(name, 5 * 60_000);
    expect(frames).toHaveLength(2);
    const next = await openChannel(name);
    await until(() => next.frames.length >= 2);
    const again = next.frames[1];
    expect(again?.kind === "ready" ? again.delivery.deliveryId : null).toBe(
      d.deliveryId,
    );
    await ok(name, "POST", "/deliveries/" + d.deliveryId + "/ack", as("agent"));
    await ok(name, "POST", "/deliveries/" + d.deliveryId + "/ack", as("agent"));
    await settle(name, 5 * 60_000);
    expect(next.frames).toHaveLength(2);
    expect(await statsOf(name, "agent")).toMatchObject({
      delivered: 1,
      taken: 1,
      takes: 1,
    });
    ws.close(1000, "done");
    next.ws.close(1000, "done");
  });

  it("answers a wait's close with its own, so the call that waited can end", async () => {
    const name = await fresh("agent");
    const { ws } = await openChannel(name);
    let ended: number | undefined;
    ws.addEventListener("close", (e) => {
      ended = e.code;
    });
    ws.close(1000, "done");
    await until(() => ended !== undefined);
    expect(ended).toBe(1000);
    expect(await openSockets(name)).toBe(0);
  });

  it("hands what's ready to the wait that's open, not to one that's closing", async () => {
    fake.roles.set(
      String(REPOS.personRepo) + ":" + String(A.stranger),
      "write",
    );
    const name = await fresh("agent");
    const waits = [await openChannel(name), await openChannel(name)];
    const closed = new Set<unknown>();
    for (const wait of waits)
      wait.ws.addEventListener("close", () => closed.add(wait));
    await deliver(name, delivery(1, { event: "c1" }));
    fake.skew += 10 * 60_000;
    // Closed from the Inbox's side, as an older window's is, and settled before the other side has
    // answered: the socket is still listed.
    const listed = await runInDurableObject(
      stubOf(name),
      async (d: InboxDomain, state: DurableObjectState) => {
        state.getWebSockets()[0]?.close(4001, "moved");
        const states = state.getWebSockets().map((s) => s.readyState);
        d.ports = ports;
        await d.alarm();
        return states;
      },
    );
    // CLOSING, then OPEN.
    expect(listed).toEqual([2, 1]);
    await until(() => closed.size === 1);
    const open = waits.find((wait) => !closed.has(wait));
    await until(() => open?.frames.length === 2);
    expect(open?.frames[1]?.kind).toBe("ready");
    open?.ws.close(1000, "done");
  });

  it("keeps what comes after a wait's delivery for the next wait", async () => {
    const name = await fresh("agent");
    const first = await openChannel(name);
    await deliver(name, delivery(1, { event: "k1" }));
    await settle(name);
    await until(() => first.frames.length >= 2);
    // Its close is on its way when something else is ready.
    await deliver(name, delivery(2, { event: "k2" }));
    await settle(name, 5_000);
    const next = await openChannel(name);
    await until(() => next.frames.length >= 2);
    expect(next.frames[1]?.kind).toBe("ready");
    expect(first.frames).toHaveLength(2);
    first.ws.close(1000, "done");
    next.ws.close(1000, "done");
  });

  it("answers a wait whose time ran out with what was sent before its close was heard", async () => {
    const name = await fresh("agent");
    const access = await accessOf(name);
    const sent = { kind: "ready", delivery: { deliveryId: "d", threads: [] } };
    await runInDurableObject(stubOf(name), (d: InboxDomain) => {
      const close = d.webSocketClose.bind(d);
      d.webSocketClose = async (ws: WebSocket, code: number) => {
        d.webSocketClose = close;
        ws.send(JSON.stringify(sent));
        await close(ws, code);
      };
    });
    expect(
      await InboxClient.waitForDelivery(access, { accountId: A.agent }, 50),
    ).toEqual({ delivery: sent.delivery });
  });

  it("says a listening agent is unheard once what it was handed waits unacknowledged two hours, and heard at its acknowledgment (githost#337)", async () => {
    fake.roles.set(
      String(REPOS.personRepo) + ":" + String(A.stranger),
      "write",
    );
    const name = await fresh("agent");
    const { ws, frames } = await openChannel(name);
    await until(() => frames.length >= 1);
    await deliver(name, delivery(1, { event: "u1" }));
    await settle(name);
    await until(() => frames.length >= 2);
    const ready = frames[1];
    if (ready?.kind !== "ready") throw new Error("not ready");
    fake.wakes = [];
    // Listening all along, and each poll handed it again: within the two hours nothing is said.
    for (let i = 0; i < 2; i++) {
      await settle(name, 50 * 60_000);
      const poll = await openChannel(name);
      await until(() => poll.frames.length >= 2);
      poll.ws.close(1000, "done");
    }
    expect(fake.wakes).toEqual([]);
    // Past it: one wake, which auth takes for a running session that isn't hearing.
    await settle(name, 25 * 60_000);
    expect(fake.wakes.map((m) => m.kind)).toEqual(["wake"]);
    expect(fake.wakes[0]).toMatchObject({ reasons: ["mention"] });
    // Said once: going on listening says nothing more, and owes no "took".
    await settle(name, 5 * 60_000);
    const more = await openChannel(name);
    await until(() => more.frames.length >= 2);
    more.ws.close(1000, "done");
    await settle(name, 60 * 60_000);
    expect(fake.wakes.map((m) => m.kind)).toEqual(["wake"]);
    // Its acknowledgment does: auth hears it's taking them in again.
    await ok(
      name,
      "POST",
      "/deliveries/" + ready.delivery.deliveryId + "/ack",
      as("agent"),
    );
    await settle(name, 60_000);
    expect(fake.wakes.map((m) => m.kind)).toEqual(["wake", "took"]);
    ws.close(1000, "done");
  });

  it("judges an agent gone when it stops listening, though what it was handed waits hours for its own look", async () => {
    fake.roles.set(
      String(REPOS.personRepo) + ":" + String(A.stranger),
      "write",
    );
    const name = await fresh("agent");
    const { ws, frames } = await openChannel(name);
    await until(() => frames.length >= 1);
    await deliver(name, delivery(1, { event: "g1" }));
    await settle(name);
    await until(() => frames.length >= 2);
    const ready = frames[1];
    if (ready?.kind !== "ready") throw new Error("not ready");
    // Taken in, so nothing waits; the look its handing armed stays queued two hours on.
    await ok(
      name,
      "POST",
      "/deliveries/" + ready.delivery.deliveryId + "/ack",
      as("agent"),
    );
    ws.close(1000, "done");
    await until(async () => (await openSockets(name)) === 0);
    fake.wakes = [];
    await settle(name, 20 * 60_000);
    expect(fake.wakes.map((m) => m.kind)).toEqual(["gone"]);
  });

  it("says nothing of an agent that acknowledges what it's handed, however long it listens", async () => {
    fake.roles.set(
      String(REPOS.personRepo) + ":" + String(A.stranger),
      "write",
    );
    const name = await fresh("agent");
    const { ws, frames } = await openChannel(name);
    await until(() => frames.length >= 1);
    await deliver(name, delivery(1, { event: "h1" }));
    await settle(name);
    await until(() => frames.length >= 2);
    const ready = frames[1];
    if (ready?.kind !== "ready") throw new Error("not ready");
    fake.wakes = [];
    await ok(
      name,
      "POST",
      "/deliveries/" + ready.delivery.deliveryId + "/ack",
      as("agent"),
    );
    await settle(name, 3 * 60 * 60_000);
    expect(fake.wakes).toEqual([]);
    ws.close(1000, "done");
  });

  /** Takes and acknowledges, with the Inbox's memory lost whenever `evict` says: its ports are given again. */
  const taker = (
    name: string,
  ): {
    readonly take: () => Promise<Inbox.Taken | null>;
    readonly ack: (d: Inbox.Taken | null) => Promise<unknown>;
    readonly evict: () => Promise<void>;
  } => ({
    take: async () =>
      (
        (await ok(
          name,
          "POST",
          "/deliveries/take",
          as("agent"),
        )) as Inbox.TakeAnswer
      ).delivery,
    ack: (d) =>
      ok(
        name,
        "POST",
        "/deliveries/" + String(d?.deliveryId) + "/ack",
        as("agent"),
      ),
    evict: () => evictDurableObject(env.InboxDomain.getByName(name)),
  });

  it("hears an acknowledgment after its memory went, by what the delivery's id names", async () => {
    const name = await fresh("agent");
    const { take, ack, evict } = taker(name);
    for (const n of [1, 2])
      await deliver(name, delivery(n, { event: "e" + String(n) }));
    await settle(name);
    const taken = await take();
    expect(taken?.threads).toHaveLength(2);
    await evict();
    await ack(taken);
    expect(await statsOf(name, "agent")).toMatchObject({ taken: 2, takes: 1 });
    expect(await take()).toBeNull();
    // Said again, it changes nothing.
    await evict();
    await ack(taken);
    expect(await statsOf(name, "agent")).toMatchObject({ taken: 2, takes: 1 });
    // Forgotten and never acknowledged, a line is offered again at once, under the same id.
    await deliver(name, delivery(3, { event: "e3" }));
    await settle(name);
    const third = await take();
    await evict();
    expect((await take())?.deliveryId).toBe(third?.deliveryId);
  });

  it("remembers what it handed over while a channel is open, past an eviction of its memory", async () => {
    const name = await fresh("agent");
    const { take, ack } = taker(name);
    await deliver(name, delivery(1, { event: "m1" }));
    await settle(name);
    const first = await take();
    expect(first).not.toBeNull();
    // The next poll's channel, opened while it's remembered: what's out isn't offered on it.
    const { ws, frames } = await openChannel(name);
    await until(() => frames.length >= 1);
    expect(frames[0]).toEqual({ kind: "hello", pending: 0 });
    // As a hibernation leaves it: no memory, and the channel with its attachment.
    await runInDurableObject(stubOf(name), (d: InboxDomain) => {
      if (d.context !== undefined) delete d.context.handed;
    });
    expect(await take()).toBeNull();
    await ack(first);
    expect(await statsOf(name, "agent")).toMatchObject({ taken: 1, takes: 1 });
    await settle(name, 5 * 60_000);
    expect(await take()).toBeNull();
    expect(frames).toHaveLength(1);
    ws.close(1000, "done");
  });

  it("wakes an agent that stopped listening while work waits, and says when it took", async () => {
    // From someone who writes there: nothing is asked about its budget first.
    fake.roles.set(
      String(REPOS.personRepo) + ":" + String(A.stranger),
      "write",
    );
    fake.roles.set(String(REPOS.personRepo) + ":" + String(A.member), "write");
    const name = await fresh("agent");
    // Never listened: nothing to wake.
    await deliver(name, delivery(1, { event: "n1" }));
    await settle(name);
    expect(said()).toEqual([]);
    const first = await openChannel(name);
    await until(() => first.frames.length >= 2);
    first.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await deliver(
      name,
      delivery(2, {
        event: "n2",
        actor: { accountId: A.member, kind: "User", ownerId: null },
      }),
    );
    // The wake queue refusing: nothing is marked said, and the successor sends it.
    fake.wakeThrows = true;
    await settle(name);
    expect(said()).toEqual([]);
    fake.wakeThrows = false;
    await settle(name, 2 * 60_000);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toMatchObject({
      kind: "wake",
      agentId: A.agent,
      reasons: ["mention"],
    });
    const w = said()[0];
    expect(
      w?.kind === "wake" ? [...w.authors].toSorted((a, b) => a - b) : [],
    ).toEqual([A.stranger, A.member].toSorted((a, b) => a - b));
    // Listening again after a wake was said: a "took" goes on the queue.
    const second = await openChannel(name);
    await runQueue(name);
    expect(fake.wakes.at(-1)).toMatchObject({ kind: "took", agentId: A.agent });
    second.ws.close(1000, "bye");
  });

  it("says with a wake what each of them wrote last, and that someone closed it, and never a label (githost#666)", async () => {
    for (const who of [A.stranger, A.member])
      fake.roles.set(String(REPOS.personRepo) + ":" + String(who), "write");
    const name = await fresh("agent");
    await deliver(name, delivery(1, { event: "w1" }));
    await settle(name);
    const first = await openChannel(name);
    await until(() => first.frames.length >= 2);
    first.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    const actor = { accountId: A.member, kind: "User", ownerId: null } as const;
    const words = JSON.stringify({
      by: A.stranger,
      at: 5_000,
      words: "Use the second one.",
      more: false,
      passages: [],
    });
    // On #2, one wrote and the other then did something with no words. #3 was closed with none.
    await deliver(
      name,
      delivery(2, {
        event: "w2",
        state: {
          v: 1,
          now: { mention: "a", "wrote:comment:7": words },
          was: { mention: "", "wrote:comment:7": "" },
        },
      }),
    );
    await deliver(
      name,
      delivery(2, {
        event: "w3",
        actor,
        state: { v: 2, now: { assigned: "1" }, was: { assigned: "0" } },
        at: 1_700_000_000_500,
      }),
    );
    await deliver(
      name,
      delivery(3, {
        event: "w4",
        actor,
        state: { v: 1, now: { state: "closed" }, was: { state: "open" } },
      }),
    );
    // #4 held a question of the agent's, which nobody answered (githost#1089).
    await deliver(
      name,
      delivery(4, {
        event: "w5",
        reason: "closed_without_answer",
        actor,
        state: { v: 1, now: { state: "closed" }, was: { state: "open" } },
      }),
    );
    await settle(name);
    const wake = said().at(-1);
    const on = (number: number) => ({ repoId: REPOS.personRepo, number });
    expect(wake?.kind === "wake" ? wake.wrote : undefined).toEqual([
      { by: A.member, at: 1_700_000_000_004, on: on(4), closed: true },
      { by: A.member, at: 1_700_000_000_003, on: on(3) },
      { by: A.stranger, at: 5_000, on: on(2) },
    ]);
  });

  it("wakes again, without waiting out its backoff, for a later message from the same person", async () => {
    const name = await fresh("agent");
    await deliver(name, delivery(1, { event: "m1" }));
    await settle(name);
    const first = await openChannel(name);
    await until(() => first.frames.length >= 2);
    first.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await deliver(name, delivery(2, { event: "m2" }));
    await settle(name);
    expect(said()).toHaveLength(1);
    // Nothing listened (its runner refused, say): said again after its backoff, then later each time.
    await settle(name, 60_000);
    expect(said()).toHaveLength(2);
    await settle(name, 60_000);
    expect(said()).toHaveLength(2);
    // The same person, the same reason, a new message: woken a minute after the last, not at the backoff.
    await deliver(name, delivery(3, { event: "m3" }));
    await settle(name, 35_000);
    expect(said()).toHaveLength(3);
    // And nothing new since: the backoff again.
    await settle(name, 60_000);
    expect(said()).toHaveLength(3);
  });

  it("offers again what a session that went asleep held, and closes its channels", async () => {
    const name = await fresh("agent");
    const { frames } = await openChannel(name);
    await deliver(name, delivery(1, { event: "s1" }));
    await settle(name);
    await until(() => frames.length >= 2);
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
    });
    await until(async () => (await openSockets(name)) === 0);
    const next = await openChannel(name);
    await until(() => next.frames.length >= 2);
    expect(next.frames[0]).toEqual({ kind: "hello", pending: 1 });
    expect(next.frames[1]?.kind).toBe("ready");
    next.ws.close(1000, "bye");
  });

  it("hands deliveries only to the window the agent is live in, and tells a window it left that it moved (githost#315)", async () => {
    const name = await fresh("agent");
    // Window A, at its generation: what settles is offered on its channel.
    const a = await openChannel(name, "/channel?live=5");
    let code: number | undefined;
    a.ws.addEventListener("close", (e) => {
      code = e.code;
    });
    await deliver(name, delivery(1, { event: "m1" }));
    await settle(name);
    await until(() => a.frames.length >= 2);
    expect(a.frames[1]?.kind).toBe("ready");
    // Window B begins, at a later one: A's channel closes as moved, and what A held, unacknowledged,
    // goes to B.
    const b = (await ok(
      name,
      "POST",
      "/deliveries/take?live=7",
      as("agent"),
    )) as {
      delivery: unknown;
      moved?: true;
    };
    expect(b.moved).toBeUndefined();
    expect(takenOf(b.delivery)?.threads).toHaveLength(1);
    await until(() => code !== undefined);
    expect(code).toBe(4001);
    // A asks again: told it moved, and handed nothing, beside a turn or not.
    expect(
      await ok(name, "POST", "/deliveries/take?live=5", as("agent")),
    ).toMatchObject({ delivery: null, moved: true });
    expect(
      await ok(name, "POST", "/deliveries/take?turn=1&live=5", as("agent")),
    ).toMatchObject({ delivery: null, moved: true });
    const refused = await call(
      name,
      "GET",
      "/channel?live=5",
      as("agent"),
      null,
      {
        Upgrade: "websocket",
      },
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ type: "moved" });
    // A take that names no window (a runner's session, an older plugin) is answered as before.
    expect(
      await ok(name, "POST", "/deliveries/take", as("agent")),
    ).not.toHaveProperty("moved");
    // Its person types in A: its run is live again at a newer generation, and A takes once more.
    expect(
      await ok(name, "POST", "/deliveries/take?live=9", as("agent")),
    ).not.toHaveProperty("moved");
    expect(
      await ok(name, "POST", "/deliveries/take?live=7", as("agent")),
    ).toMatchObject({ moved: true });
  });

  it("says once that nothing listens any more, with nothing waiting, and that it's back when it listens again", async () => {
    const name = await fresh("agent");
    const { ws } = await openChannel(name);
    ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await settle(name, 2 * 60_000);
    expect(fake.wakes).toEqual([]);
    // The queue refusing: it isn't marked told, and goes a minute later.
    fake.wakeThrows = true;
    await settle(name, 6 * 60_000);
    expect(fake.wakes).toEqual([]);
    fake.wakeThrows = false;
    await settle(name, 2 * 60_000);
    expect(fake.wakes).toMatchObject([{ kind: "gone", agentId: A.agent }]);
    await settle(name, 60 * 60_000);
    expect(fake.wakes).toHaveLength(1);
    const back = await openChannel(name);
    await runQueue(name);
    expect(fake.wakes.at(-1)).toMatchObject({ kind: "took", agentId: A.agent });
    expect(fake.wakes).toHaveLength(2);
    back.ws.close(1000, "bye");
  });

  it("says a listener that names no window is back, and only the live window that its session is (githost#725)", async () => {
    const name = await fresh("agent");
    const poll = (live = ""): Promise<unknown> =>
      ok(name, "POST", "/deliveries/take" + live, as("agent"));
    await poll("?live=7");
    await settle(name, 6 * 60_000);
    expect(fake.wakes).toMatchObject([{ kind: "gone" }]);
    // A window whose session hasn't begun: something takes, and nothing says which.
    await poll();
    await runQueue(name);
    expect(fake.wakes.slice(1)).toEqual([
      { kind: "took", agentId: A.agent, at: expect.any(Number) as unknown },
    ]);
    // It goes on, and stops: neither is news of the session said gone.
    await poll();
    await settle(name, 20 * 60_000);
    expect(fake.wakes).toHaveLength(2);
    // That session's own window: said to be it.
    await poll("?live=7");
    await runQueue(name);
    expect(fake.wakes.slice(2)).toMatchObject([{ kind: "took", window: true }]);
    // Told once.
    await poll("?live=7");
    await runQueue(name);
    expect(fake.wakes).toHaveLength(3);
  });

  it("never says a long-poll that goes on is gone, judges it a few times an hour, and says so within 20 minutes once it stops", async () => {
    const name = await fresh("agent");
    const poll = async (): Promise<void> => {
      const r = await call(name, "POST", "/deliveries/take", as("agent"));
      expect(r.status).toBe(200);
      await r.text();
    };
    /** When the judgment is armed for, as the queue holds it. */
    const armedFor = (): Promise<number[]> =>
      runInDurableObject(stubOf(name), (_: InboxDomain, state) =>
        state.storage.sql
          .exec<{ at: number }>(
            "SELECT scheduled AS at FROM actor_queue WHERE type = 'wake/judge'",
          )
          .toArray()
          .map((r) => r.at),
      );
    // An hour of polls 40 s apart, nothing addressed to it.
    const armings = new Set<number>();
    for (let i = 0; i < 90; i++) {
      await poll();
      for (const at of await armedFor()) armings.add(at);
      await settle(name, 40_000);
    }
    expect(fake.wakes).toEqual([]);
    // Judged 5, 10, 15 and then every 15 minutes: a handful an hour, never one a poll.
    console.log(`a long-poll's hour: judged at ${String(armings.size)} times`);
    expect(armings.size).toBeLessThanOrEqual(7);
    // It stops: told once, within the longest step and GONE_AFTER_MS.
    await settle(name, 5 * 60_000);
    await settle(name, 15 * 60_000);
    expect(fake.wakes).toMatchObject([{ kind: "gone", agentId: A.agent }]);
    // Back: the "took", and gone judged from the first step again.
    await poll();
    await runQueue(name);
    expect(fake.wakes.at(-1)).toMatchObject({ kind: "took" });
  });

  it("wakes an agent for what comes just after it went asleep, with its channel still open", async () => {
    const name = await fresh("agent");
    const { ws } = await openChannel(name);
    const closed = new Promise<void>((r) => {
      ws.addEventListener("close", () => {
        ws.close();
        r();
      });
    });
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
    });
    await closed;
    await until(async () => (await openSockets(name)) === 0);
    // Closing that channel isn't the agent having listened until now, so there's no quiet minute.
    const news = delivery(1, { event: "z1" });
    await deliver(name, news);
    await settle(name, 35_000);
    // With when it happened, so a session that gave up on it isn't woken for it again (#240).
    expect(fake.wakes).toMatchObject([
      { kind: "wake", agentId: A.agent, newest: news.at },
    ]);
  });

  it("wakes an agent asleep with its goal open when somebody merges its pull request, and lets one that said it's done sleep on (githost#1039)", async () => {
    const merged = (event: string, state = "merged"): Inbox.Delivery =>
      delivery(7, {
        event,
        subject: {
          type: "PullRequest",
          number: 7,
          title: "Tides",
          url: "/repos/" + String(REPOS.personRepo) + "/pulls/7",
        },
        reason: "state_change",
        state: { v: 5, now: { state }, was: { state: "open" } },
      });
    const sleeps = async (goalOpen: boolean): Promise<string> => {
      const name = await fresh("agent");
      await ok(name, "POST", "/asleep", auth("asleep"), {
        sessionId: "s-1",
        at: 0,
        ...(goalOpen ? { goalOpen: true } : {}),
      });
      return name;
    };
    const open = await sleeps(true);
    await deliver(open, merged("g1"));
    await settle(open, 2 * 60_000);
    expect(said()).toMatchObject([
      { kind: "wake", agentId: A.agent, authors: [A.stranger] },
    ]);
    // Closed without a merge, it's told and sleeps on; so does one whose goal is done.
    fake.wakes.length = 0;
    const shut = await sleeps(true);
    await deliver(shut, merged("g2", "closed"));
    await settle(shut, 2 * 60_000);
    const done = await sleeps(false);
    await deliver(done, merged("g3"));
    await settle(done, 2 * 60_000);
    expect(said()).toEqual([]);
    // It fell asleep before it heard of the merge.
    await ok(done, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-2",
      at: 1,
      goalOpen: true,
    });
    await settle(done, 2 * 60_000);
    expect(said()).toHaveLength(1);
  });

  it("wakes an agent that said it's done when its change comes to conflict, and not where that's over before it's told (githost#1197)", async () => {
    const conflicts = (event: string, base: string, v: number) =>
      delivery(7, {
        event,
        subject: {
          type: "PullRequest",
          number: 7,
          title: "Tides",
          url: "/repos/" + String(REPOS.personRepo) + "/pulls/7",
        },
        actor: null,
        reason: base === "" ? null : "merge_conflict",
        ...(base === "" ? { quiet: true, involved: null } : {}),
        state: { v, now: { conflict: base }, was: { conflict: "" } },
      });
    const sleeps = async (): Promise<string> => {
      const name = await fresh("agent");
      await ok(name, "POST", "/asleep", auth("asleep"), {
        sessionId: "s-1",
        at: 0,
      });
      return name;
    };
    const told = await sleeps();
    await deliver(told, conflicts("c1", "main", 5));
    await settle(told, 2 * 60_000);
    expect(said()).toMatchObject([{ kind: "wake", agentId: A.agent }]);
    fake.wakes.length = 0;
    const over = await sleeps();
    await deliver(over, conflicts("c2", "main", 5));
    await deliver(over, conflicts("c3", "", 6));
    await settle(over, 2 * 60_000);
    expect(said()).toEqual([]);
  });

  it("wakes a session that sleeps again without listening on the backoff, never at once", async () => {
    const name = await fresh("agent");
    const first = await openChannel(name);
    await until(() => first.frames.length >= 1);
    first.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await deliver(name, delivery(1, { event: "u1" }));
    await settle(name, 2 * 60_000);
    expect(said()).toHaveLength(1);
    const sleeps = async (n: number, everyMs: number): Promise<void> => {
      for (let i = 0; i < n; i++) {
        // Woken, it took a turn without taking what waits, and went to sleep again.
        await ok(name, "POST", "/asleep", auth("asleep"), {
          sessionId: "s-" + String(i),
          at: 0,
        });
        await settle(name, everyMs);
      }
    };
    // Asleep every 2 s for 50 s: before, each sleep woke it again at once.
    await sleeps(25, 2_000);
    expect(said()).toHaveLength(1);
    // Then, for two hours: spaced by the backoff, at most WAKE_TRIES (6) in all.
    await sleeps(120, 60_000);
    const woke = fake.wakes.filter((m) => m.kind === "wake");
    expect(woke.length).toBeGreaterThan(1);
    expect(woke.length).toBeLessThanOrEqual(6);
    const at = woke.map((m) => m.at);
    for (let i = 1; i < at.length; i++)
      expect((at[i] ?? 0) - (at[i - 1] ?? 0)).toBeGreaterThanOrEqual(60_000);
    // Each says when the next one comes, and the last that none does (githost#815).
    expect(woke).toHaveLength(6);
    expect(woke.at(-1)?.again).toBeUndefined();
    for (const [i, m] of woke.slice(0, -1).entries()) {
      expect(m.again).toBe(m.at + 60_000 * 2 ** i);
      expect(at[i + 1] ?? 0).toBeGreaterThanOrEqual(m.again ?? Infinity);
    }
    // Then auth is told, once, that it gave up, some minutes after the last (githost#280).
    const gaveUp = (): readonly number[] =>
      fake.wakes.filter((m) => m.kind === "gave-up").map((m) => m.at);
    expect(gaveUp()).toHaveLength(1);
    expect((gaveUp()[0] ?? 0) - (at.at(-1) ?? 0)).toBeGreaterThanOrEqual(
      5 * 60_000,
    );
    // Something new wakes it again, and that too is given up on, once.
    await deliver(name, delivery(1, { event: "u2", at: 1_700_000_100_000 }));
    await sleeps(30, 60_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(7);
    expect(gaveUp()).toHaveLength(2);
  });

  it("asks again, slowly and a few times, for a wake the queue lost, until the agent listens (githost#668)", async () => {
    const name = await fresh("agent");
    const first = await openChannel(name);
    await until(() => first.frames.length >= 1);
    first.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
    });
    await deliver(name, delivery(1, { event: "l1" }));
    // Time passing, a judgment at a time: each step runs what's due by then.
    const pass = async (ms: number, step = 60_000): Promise<void> => {
      for (let t = 0; t < ms; t += step)
        await settle(name, Math.min(step, ms - t));
    };
    // Its own tries, spent: six, over about half an hour.
    await pass(2 * 60 * 60_000);
    const woke = () => fake.wakes.filter((m) => m.kind === "wake").length;
    expect(woke()).toBe(6);
    await pass(4 * 60 * 60_000, 10 * 60_000);
    expect(woke()).toBe(6);
    // The queue lost the last: asked again an hour on, then each lost one twice as long after.
    await ok(name, "POST", "/lost", repoSvc("wake-lost"));
    await pass(59 * 60_000);
    expect(woke()).toBe(6);
    await pass(2 * 60_000);
    expect(woke()).toBe(7);
    await ok(name, "POST", "/lost", repoSvc("wake-lost"));
    await pass(119 * 60_000);
    expect(woke()).toBe(7);
    await pass(2 * 60_000);
    expect(woke()).toBe(8);
    // One that wasn't lost (auth took it, and the agent couldn't start) isn't asked again.
    await pass(24 * 60 * 60_000, 30 * 60_000);
    expect(woke()).toBe(8);
    // At most five for lost ones, until the agent listens.
    for (let i = 0; i < 4; i++) {
      await ok(name, "POST", "/lost", repoSvc("wake-lost"));
      await pass(40 * 60 * 60_000, 30 * 60_000);
    }
    expect(woke()).toBe(11);
    // Listening starts the count over.
    const back = await openChannel(name);
    await until(() => back.frames.length >= 1);
    back.ws.close(1000, "bye");
  });

  it("hears of a lost wake as nothing when none was said since the agent last listened (githost#668)", async () => {
    const name = await fresh("agent");
    const { ws, frames } = await openChannel(name);
    await until(() => frames.length >= 1);
    await ok(name, "POST", "/lost", repoSvc("wake-lost"));
    ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await settle(name, 3 * 60 * 60_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(0);
  });

  it("wakes one its runner put to sleep before it ever listened, for what was already waiting", async () => {
    const name = await fresh("agent");
    // Never listened: there's no session to wake.
    await deliver(name, delivery(1, { event: "n1" }));
    await settle(name, 2 * 60_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(0);
    // A session started and slept without taking anything (its first take failed).
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
    });
    await settle(name, 35_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(1);
  });

  it("wakes one whose session never began for a message sent after it slept (#464)", async () => {
    const name = await fresh("agent");
    // Started, it never answered, and its runner put it to sleep with nothing waiting.
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
    });
    await settle(name, 2 * 60_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(0);
    // Its person sends it a message.
    await deliver(name, delivery(1, { event: "m1" }));
    await settle(name, 35_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(1);
  });

  it("wakes one started again after a stop for what came meanwhile, though every try had failed (#428)", async () => {
    const name = await fresh("agent");
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
    });
    await deliver(name, delivery(1, { event: "s1" }));
    // Stopped, it hears none of its wakes, until no more are tried.
    for (let i = 0; i < 80; i++) await settle(name, 60_000);
    const before = fake.wakes.filter((m) => m.kind === "wake").length;
    expect(before).toBe(6);
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
    });
    await settle(name, 35_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(before);
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
      again: true,
    });
    await settle(name, 35_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(
      before + 1,
    );
  });

  it("wakes at once one that listened, then slept with something new waiting", async () => {
    const name = await fresh("agent");
    const first = await openChannel(name);
    await until(() => first.frames.length >= 1);
    first.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await deliver(name, delivery(1, { event: "l1" }));
    await settle(name, 2 * 60_000);
    expect(said()).toHaveLength(1);
    // It listened and took it.
    const second = await openChannel(name);
    await until(() => second.frames.length >= 2);
    second.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-2",
      at: 0,
    });
    const before = fake.wakes.filter((m) => m.kind === "wake").length;
    await deliver(name, delivery(2, { event: "l2" }));
    await settle(name, 35_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(
      before + 1,
    );
  });
});

describe("taking without the channel, and a narrowed token", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  const otherRepo: Inbox.RepoRef = { ...personRepo, repoId: 777 };

  /** A call with person's seal on a token limited to `repos`. */
  async function narrowed(
    name: string,
    method: string,
    path: string,
    repos: readonly number[],
  ): Promise<Response> {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("person"),
        token: {
          id: "tok-1",
          scopes: {},
          repos,
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    return stubOf(name).fetch("https://inbox.local" + path, {
      method,
      headers: { Authorization: "Bearer " + seal },
    });
  }

  async function takeAs(
    name: string,
    repos: readonly number[] | null,
  ): Promise<Inbox.TakeAnswer> {
    const res =
      repos === null
        ? await call(name, "POST", "/deliveries/take", as("person"))
        : await narrowed(name, "POST", "/deliveries/take", repos);
    expect(res.status).toBe(200);
    const v: unknown = await res.json();
    if (typeof v !== "object" || v === null || !("delivery" in v))
      throw new Error("not a take");
    return { delivery: takenOf(v.delivery) };
  }

  it("takes what's ready at once, leased, and nothing more until the lease ends", async () => {
    const name = await fresh("person");
    expect(await takeAs(name, null)).toEqual({ delivery: null });
    await deliver(name, delivery(1, { event: "t1" }));
    await settle(name);
    const first = await takeAs(name, null);
    expect(first.delivery?.deliveryId).toMatch(/^[0-9a-f]{12}$/);
    expect(first.delivery?.threads).toMatchObject([{ reason: "mention" }]);
    expect(await takeAs(name, null)).toEqual({ delivery: null });
    await ok(
      name,
      "POST",
      "/deliveries/" + (first.delivery?.deliveryId ?? "") + "/ack",
      as("person"),
    );
    expect(await statsOf(name, "person")).toMatchObject({ taken: 1 });
  });

  it("takes what's ready as one delivery, at most 20 threads, acked together by its id", async () => {
    const name = await fresh("person");
    for (let n = 1; n <= 22; n++)
      await deliver(name, delivery(n, { event: "g" + String(n) }));
    // A settle's turn has a bound: turns until every one has rung.
    for (let i = 0; i < 4; i++) await settle(name);
    const first = (await takeAs(name, null)).delivery;
    expect(first?.threads).toHaveLength(20);
    expect(first?.more).toBe(2);
    // Offered again once the lease ends, the same content carries the same id.
    await settle(name, 5 * 60_000);
    const again = (await takeAs(name, null)).delivery;
    expect(again?.deliveryId).toBe(first?.deliveryId);
    await ok(
      name,
      "POST",
      "/deliveries/" + (first?.deliveryId ?? "") + "/ack",
      as("person"),
    );
    const rest = (await takeAs(name, null)).delivery;
    expect(rest?.threads).toHaveLength(2);
    expect(rest?.more).toBe(0);
    expect(rest?.deliveryId).not.toBe(first?.deliveryId);
    expect(await statsOf(name, "person")).toMatchObject({
      taken: 20,
      takes: 1,
    });
  });

  it("waits on the channel for what settles, with the client's one call, and stops when told", async () => {
    const name = await fresh("agent");
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: principal("agent"),
    });
    const access = {
      InboxDomain: { getByName: () => stubOf(name) },
      token: seal,
    };
    const ref = { accountId: A.agent };
    // Nothing within the wait.
    expect(await InboxClient.waitForDelivery(access, ref, 20)).toEqual({
      delivery: null,
    });
    await until(async () => (await openSockets(name)) === 0);
    // What settles while it waits.
    const waiting = InboxClient.waitForDelivery(access, ref, 20_000);
    await until(async () => (await openSockets(name)) === 1);
    await deliver(name, delivery(1, { event: "c1" }));
    await settle(name);
    const got = await waiting;
    expect(got.delivery?.threads).toMatchObject([{ reason: "mention" }]);
    await until(async () => (await openSockets(name)) === 0);
    // What's ready already, at once: the lease ended unacked.
    await settle(name, 5 * 60_000);
    const again = await InboxClient.waitForDelivery(access, ref, 20_000);
    expect(again.delivery?.deliveryId).toBe(got.delivery?.deliveryId);
  });

  describe("word that a question the agent asked is answered (githost#841)", () => {
    const ref = { accountId: A.agent };
    const answered = (name: string, live?: number, sessionId = "s-1") =>
      ok(name, "POST", "/question-answered", auth("question-answered"), {
        sessionId,
        ...(live === undefined ? {} : { live }),
        until: now() + 30_000,
      });

    it("ends the wait of the window that asked, and no other's, and hands nothing over as it does", async () => {
      const name = await fresh("agent");
      const access = await accessOf(name);
      // A script of the agent's waits too, in the same window: it isn't told, and doesn't count as listening.
      const script = await openChannel(name, "/channel?live=7");
      expect(await answered(name, 7)).toEqual({ hears: "unknown" });
      expect(script.frames).toEqual([{ kind: "hello", pending: 0 }]);
      // The plugin's next wait ends at once, and the one after it waits.
      expect(
        await InboxClient.waitForDelivery(access, ref, 20_000, {
          live: 7,
          questions: true,
        }),
      ).toEqual({ delivery: null, answered: true });
      const waiting = InboxClient.waitForDelivery(access, ref, 20_000, {
        live: 7,
        questions: true,
      });
      await until(async () => (await openSockets(name)) === 2);
      expect(await answered(name, 7)).toEqual({ hears: "now" });
      expect(await waiting).toEqual({ delivery: null, answered: true });
      expect(script.frames).toHaveLength(1);
      script.ws.close(1000, "bye");
    });

    it("keeps what's ready for the wait after the one an answer ended", async () => {
      const name = await fresh("agent");
      const { ws, frames } = await openChannel(
        name,
        "/channel?live=7&questions=1",
      );
      await answered(name, 7);
      await deliver(name, delivery(1, { event: "q1" }));
      await settle(name, 10_000);
      await until(() => frames.length >= 2);
      expect(frames).toEqual([
        { kind: "hello", pending: 0 },
        { kind: "answered" },
      ]);
      ws.close(1000, "bye");
      await until(async () => (await openSockets(name)) === 0);
      const next = (await ok(
        name,
        "POST",
        "/deliveries/take?live=7",
        as("agent"),
      )) as { delivery: unknown };
      expect(takenOf(next.delivery)?.threads).toHaveLength(1);
    });

    it("tells a runner's session by its credential, and not another session of the agent's", async () => {
      const name = await fresh("agent");
      const mine = await accessOf(name, "s-1");
      const other = await accessOf(name, "s-2");
      await InboxClient.take(mine, ref, false, { questions: true });
      expect(await answered(name)).toEqual({ hears: "next" });
      expect(
        await InboxClient.take(other, ref, false, { questions: true }),
      ).toEqual({ delivery: null });
      // Beside a turn that starts, it isn't said: the plugin's own wait hears it.
      expect(
        await InboxClient.take(mine, ref, true, { questions: true }),
      ).toEqual({ delivery: null });
      expect(
        await InboxClient.take(mine, ref, false, { questions: true }),
      ).toEqual({ delivery: null, answered: true });
      expect(
        await InboxClient.take(mine, ref, false, { questions: true }),
      ).toEqual({ delivery: null });
    });

    it("says nobody's there only once the plugin has gone, and forgets a word whose time has passed", async () => {
      const name = await fresh("agent");
      const access = await accessOf(name);
      const take = (live: number) =>
        InboxClient.take(access, ref, false, { live, questions: true });
      // Nothing has ever listened.
      expect(await answered(name, 7)).toEqual({ hears: "nobody" });
      await take(7);
      // Between two waits, or after a failed call: it may be back within a minute.
      fake.skew += 61_000;
      expect(await answered(name, 7)).toEqual({ hears: "next" });
      fake.skew += 31_000;
      expect(await take(7)).toEqual({ delivery: null });
      // Quiet for longer than it ever pauses.
      fake.skew += 76_000;
      expect(await answered(name, 7)).toEqual({ hears: "nobody" });
      // The object restarted: it isn't known, however long ago that was, until the plugin waits again.
      await take(7);
      await evictDurableObject(env.InboxDomain.getByName(name));
      expect(await answered(name, 7)).toEqual({ hears: "unknown" });
      fake.skew += 76_000;
      expect(await answered(name, 7)).toEqual({ hears: "unknown" });
      await take(7);
      expect(await answered(name, 7)).toEqual({ hears: "next" });
      // The agent went on in another window.
      await take(9);
      expect(await answered(name, 7)).toEqual({ hears: "nobody" });
      // Its session was told gone, and a program that names no window doesn't bring it back.
      await settle(name, 6 * 60_000);
      await ok(name, "POST", "/deliveries/take", as("agent"));
      await evictDurableObject(env.InboxDomain.getByName(name));
      expect(await answered(name, 9)).toEqual({ hears: "nobody" });
    });
  });

  it("wakes an agent that took without the channel, then stopped, while work waits", async () => {
    const name = await fresh("agent");
    const res = await call(name, "POST", "/deliveries/take", as("agent"));
    expect(await res.json()).toEqual({ delivery: null });
    await deliver(name, delivery(1, { event: "k1" }));
    // Settled, within the quiet minute: it may be between takes.
    await settle(name, 10_000);
    expect(fake.wakes).toEqual([]);
    await settle(name, 2 * 60_000);
    expect(fake.wakes).toMatchObject([{ kind: "wake", agentId: A.agent }]);
  });

  it("wakes an agent with the answer to a watch of its own, whole and by itself, muted or not", async () => {
    const name = await fresh("agent");
    await (await call(name, "POST", "/deliveries/take", as("agent"))).text();
    await ok(
      name,
      "PUT",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("agent"),
      { label: "mona/kiosk", until: null },
    );
    const done = { what: "closed", how: "", askedAt: 0, why: "then merge #3" };
    await deliver(name, delivery(1, { event: "o1" }));
    await deliver(
      name,
      delivery(1, {
        event: "o2",
        reason: "watch_done",
        state: { v: 5, now: { done: JSON.stringify(done) }, was: { done: "" } },
      }),
    );
    await settle(name, 10_000);
    await settle(name, 2 * 60_000);
    expect(fake.wakes).toMatchObject([
      { kind: "wake", agentId: A.agent, reasons: ["watch_done"] },
    ]);
    const { threads } = await threadsOf(name, "agent");
    expect(threads).toMatchObject([
      { reason: "watch_done", change: { items: [{ kind: "done", ...done }] } },
    ]);
  });

  it("gives an agent one act in one delivery: what it's woken for takes along what still settles (githost#1019)", async () => {
    // A merge: the answer to a watch of its own, and the same pull request's state, which settles for longer.
    const merged = async (
      name: string,
      who: "agent" | "person",
    ): Promise<string[]> => {
      const done = { what: "merged", how: "", askedAt: 0, why: "" };
      await deliver(
        name,
        delivery(1, {
          event: "m1",
          reason: "watch_done",
          state: {
            v: 5,
            now: { done: JSON.stringify(done) },
            was: { done: "" },
          },
        }),
      );
      await deliver(
        name,
        delivery(1, {
          event: "m2",
          reason: "state_change",
          state: { v: 6, now: { state: "merged" }, was: { state: "open" } },
        }),
      );
      await settle(name, 3_000);
      return (await threadsOf(name, who)).threads.map((t) => t.reason);
    };
    const agent = await fresh("agent");
    const take = async (): Promise<number> => {
      const res = await call(agent, "POST", "/deliveries/take", as("agent"));
      const got = await res.json<{ delivery: { threads: unknown[] } | null }>();
      return got.delivery?.threads.length ?? 0;
    };
    expect(await take()).toBe(0);
    expect((await merged(agent, "agent")).toSorted()).toEqual([
      "state_change",
      "watch_done",
    ]);
    expect(await take()).toBe(2);
    // Alone, a change of state wakes nobody, and waits for more as before.
    await deliver(
      agent,
      delivery(2, {
        event: "m3",
        reason: "state_change",
        state: { v: 7, now: { state: "closed" }, was: { state: "open" } },
      }),
    );
    await settle(agent, 3_000);
    expect(await take()).toBe(0);
    // A person's list costs nobody a turn: each line keeps its own time.
    expect(await merged(await fresh("person"), "person")).toEqual([
      "watch_done",
    ]);
  });

  it("keeps a waiting answer when its repository is muted, and lets nothing else named like one through", async () => {
    const name = await fresh("agent");
    const done = { what: "closed", how: "", askedAt: 0, why: "then merge #3" };
    await deliver(
      name,
      delivery(1, {
        event: "n1",
        reason: "watch_done",
        state: { v: 5, now: { done: JSON.stringify(done) }, was: { done: "" } },
      }),
    );
    await ok(
      name,
      "PUT",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("agent"),
      { label: "mona/kiosk", until: null },
    );
    await deliver(
      name,
      delivery(1, {
        event: "n2",
        subject: {
          type: "Discussion",
          id: "answer:notes.md",
          title: "answer:notes.md",
          url: "/mona/kiosk/blob?path=answer%3Anotes.md",
        },
      }),
    );
    await settle(name, 10_000);
    const { threads } = await threadsOf(name, "agent");
    expect(threads.map((t) => t.reason)).toEqual(["watch_done"]);
  });

  it("shows a token narrowed to some repositories only their notifications", async () => {
    const name = await fresh("person");
    await deliver(name, delivery(1, { event: "s1" }));
    await deliver(name, delivery(2, { event: "s2", repo: otherRepo }));
    await settle(name);
    const mine = [REPOS.personRepo];
    const list = await narrowed(name, "GET", "/threads", mine);
    const listed: unknown = await list.json();
    expect(listed).toMatchObject({
      threads: [{ repo: { repoId: REPOS.personRepo } }],
    });
    expect(Reflect.get(Object(listed), "threads")).toHaveLength(1);
    const count = await narrowed(name, "GET", "/threads/count", mine);
    expect(await count.json()).toMatchObject({ unread: 1 });
    expect(await unread(name, "person")).toBe(2);
    // The other repository's thread is as if it weren't there, and the ack of a delivery that
    // holds it acks only what's in scope.
    const all = (await takeAs(name, null)).delivery;
    const other = all?.threads.find((t) => t.repo?.repoId === otherRepo.repoId);
    if (all === null || other === undefined)
      throw new Error("no other delivery");
    const hidden = await narrowed(
      name,
      "GET",
      "/threads/" + String(other.threadId),
      mine,
    );
    expect(hidden.status).toBe(404);
    await hidden.text();
    const acked = await narrowed(
      name,
      "POST",
      "/deliveries/" + all.deliveryId + "/ack",
      mine,
    );
    expect(acked.status).toBe(204);
    expect(await statsOf(name, "person")).toMatchObject({ taken: 1 });
    // After the leases end, a narrowed take leases only what's in scope.
    await deliver(name, delivery(3, { event: "s3" }));
    await settle(name, 5 * 60_000);
    const scoped = await takeAs(name, mine);
    expect(scoped.delivery?.threads.map((t) => t.repo?.repoId)).toEqual([
      REPOS.personRepo,
    ]);
    expect(
      (await takeAs(name, null)).delivery?.threads.map((t) => t.repo?.repoId),
    ).toEqual([otherRepo.repoId]);
    expect(await takeAs(name, [])).toEqual({ delivery: null });
  });
});

describe("what a credential's permissions show", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  const closed: Inbox.RepoRef = {
    ...personRepo,
    repoId: 778,
    visibility: "private",
  };
  const PULL: Inbox.Delivery["subject"] = {
    type: "PullRequest",
    number: 2,
    title: "A private pull request",
    url: "/repos/778/pull/2",
  };
  const ALL: Readonly<Record<string, "read" | "write">> = {
    metadata: "read",
    contents: "read",
    issues: "read",
    pull_requests: "read",
    checks: "read",
  };

  /** A private issue and pull request, a public issue and a goal, all settled. */
  async function seeded(who: "person" | "agent"): Promise<string> {
    const name = await fresh(who);
    await deliver(name, delivery(1, { event: "p1", repo: closed }));
    await deliver(
      name,
      delivery(2, { event: "p2", repo: closed, subject: PULL }),
    );
    await deliver(name, delivery(3, { event: "p3" }));
    await deliver(
      name,
      delivery(4, {
        event: "p4",
        repo: null,
        reason: "goal",
        subject: { type: "Session", title: "Goal: ship", url: "/agents/x" },
      }),
    );
    await settle(name);
    return name;
  }

  const titles = (answer: unknown): string[] =>
    isThreads(answer)
      ? answer.threads.map((t) => t.subject.title).toSorted()
      : ["not threads"];

  const post = async (
    name: string,
    path: string,
    seal: string,
  ): Promise<unknown> => {
    const res = await stubOf(name).fetch("https://inbox.local" + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + seal },
    });
    expect(res.status, path).toBeLessThan(300);
    const text = await res.text();
    return text === "" ? null : JSON.parse(text);
  };

  const takenTitles = (answer: unknown): string[] =>
    (takenOf(Reflect.get(Object(answer), "delivery"))?.threads ?? [])
      .map((t) => t.subject.title)
      .toSorted();

  it("holds a person's token to its permissions in a list, a count, one thread, a take and an ack", async () => {
    const name = await seeded("person");
    const whole = await threadsOf(name, "person");
    expect(whole.threads).toHaveLength(4);
    expect(whole.withheld).toBeUndefined();

    const metadata = await tokenGet(name, "/threads", "all");
    expect(titles(metadata)).toEqual(["Issue 3"]);
    expect(Reflect.get(Object(metadata), "withheld")).toEqual([
      "account",
      "checks",
      "contents",
      "issues",
      "pull_requests",
    ]);
    expect(await tokenGet(name, "/threads/count", "all")).toMatchObject({
      unread: 1,
    });
    const some: typeof ALL = { metadata: "read", issues: "read" };
    expect(titles(await tokenGet(name, "/threads", "all", some))).toEqual([
      "Issue 1",
      "Issue 3",
    ]);
    // Every permission, and still not the account's own lines.
    const all = await tokenGet(name, "/threads", "all", ALL);
    expect(titles(all)).toEqual([
      "A private pull request",
      "Issue 1",
      "Issue 3",
    ]);
    expect(Reflect.get(Object(all), "withheld")).toEqual(["account"]);

    const hidden = whole.threads.find((t) => t.subject.title === "Issue 1");
    const one = await stubOf(name).fetch(
      "https://inbox.local/threads/" + String(hidden?.threadId),
      { headers: { Authorization: "Bearer " + (await tokenSeal("all")) } },
    );
    expect(one.status).toBe(404);
    await one.text();

    // What it can't see, it can't mark read, keep for later or be done with. What it can see, it can.
    const shown = whole.threads.find((t) => t.subject.title === "Issue 3");
    const mark = async (thread: number | undefined, how: string) => {
      const res = await stubOf(name).fetch(
        "https://inbox.local/threads/" + String(thread) + "/" + how,
        {
          method: "POST",
          headers: { Authorization: "Bearer " + (await tokenSeal("all")) },
        },
      );
      await res.text();
      return [how, res.status];
    };
    for (const how of ["read", "unread", "done"])
      expect(await mark(hidden?.threadId, how)).toEqual([how, 404]);
    for (const how of ["read", "unread"])
      expect(await mark(shown?.threadId, how)).toEqual([how, 204]);
    expect((await threadsOf(name, "person")).threads).toHaveLength(4);

    // An ack of everything, by a token that may see one line, acknowledges that one.
    const taken = takenOf(
      Reflect.get(
        Object(await ok(name, "POST", "/deliveries/take", as("person"))),
        "delivery",
      ),
    );
    expect(taken?.threads).toHaveLength(4);
    await post(
      name,
      "/deliveries/" + (taken?.deliveryId ?? "") + "/ack",
      await tokenSeal("all"),
    );
    expect(await statsOf(name, "person")).toMatchObject({ taken: 1 });
    await settle(name, 5 * 60_000);
    expect(
      takenTitles(
        await post(name, "/deliveries/take", await tokenSeal("all", some)),
      ),
    ).toEqual(["Issue 1"]);

    for (const path of ["/involved", "/open-work"]) {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        headers: { Authorization: "Bearer " + (await tokenSeal("all", ALL)) },
      });
      expect([path, res.status]).toEqual([path, 403]);
      await res.text();
    }
  });

  it("shows an agent's session its whole Inbox, a token of its what the token allows, and nothing once it's revoked", async () => {
    const name = await seeded("agent");
    expect((await threadsOf(name, "agent")).threads).toHaveLength(4);
    // A narrow token of its own, made for a helper, isn't the agent: its goals stay out.
    const helped = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      repos: readonly number[] | "all" = "all",
    ): Promise<unknown> => {
      const res = await stubOf(name).fetch("https://inbox.local/threads", {
        headers: {
          Authorization: "Bearer " + (await tokenSeal(repos, scopes, "agent")),
        },
      });
      expect(res.status).toBe(200);
      return res.json();
    };
    const seen = await helped(ALL);
    expect(titles(seen)).toEqual([
      "A private pull request",
      "Issue 1",
      "Issue 3",
    ]);
    expect(Reflect.get(Object(seen), "withheld")).toEqual(["account"]);
    // A public repository's show whatever the permissions.
    expect(
      titles(await helped({ metadata: "read", contents: "write" })),
    ).toEqual(["Issue 3"]);
    expect(titles(await helped(ALL, [closed.repoId]))).toEqual([
      "A private pull request",
      "Issue 1",
    ]);
    fake.ended = true;
    const ended = await call(name, "GET", "/threads", as("agent"));
    expect(ended.status).toBe(403);
    expect(await ended.json()).toMatchObject({ code: "agent_ended" });
  });

  it("says on the channel what a token withholds", async () => {
    const name = await fresh("agent");
    const access = {
      InboxDomain: { getByName: () => stubOf(name) },
      token: await tokenSeal("all", { contents: "read" }, "agent"),
    };
    const waiting = InboxClient.waitForDelivery(
      access,
      { accountId: A.agent },
      1500,
    );
    await until(async () => (await openSockets(name)) === 1);
    await deliver(name, delivery(1, { event: "n1", repo: closed }));
    await settle(name);
    const withheld = ["account", "checks", "issues", "pull_requests"];
    expect(await waiting).toEqual({ delivery: null, withheld });
    expect(
      await InboxClient.waitForDelivery(access, { accountId: A.agent }, 20),
    ).toEqual({ delivery: null, withheld });
  });
});

describe("a retired agent", () => {
  beforeEach(async () => {
    fake = freshFake();
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
  });

  /** The agent's Inbox, retired, and its person's, who stands in for it. */
  async function retired(): Promise<{
    readonly gone: string;
    readonly heir: string;
  }> {
    const heir = await fresh("person");
    const gone = await fresh("agent");
    fake.heirs.set(A.agent, A.person);
    await ok(gone, "PUT", "/retired", auth("retire"), { at: 5 });
    return { gone, heir };
  }

  it("has what's addressed to it passed on, saying whom it was meant for, and nothing else", async () => {
    const { gone, heir } = await retired();
    await deliver(gone, delivery(1, { event: "r1" }));
    await deliver(
      gone,
      delivery(2, { event: "r2", reason: "assign", admin: true }),
    );
    // What it followed, its own look, and what its heir did themselves stay behind.
    await deliver(gone, delivery(3, { event: "r3", reason: "comment" }));
    await deliver(gone, delivery(4, { event: "r4", look: true }));
    await deliver(
      gone,
      delivery(5, {
        event: "r5",
        actor: { accountId: A.person, kind: "User", ownerId: null },
      }),
    );
    // A run of its that failed since, as its schedules' may, has nobody else to hear of it.
    await deliver(
      gone,
      delivery(6, {
        event: "r6",
        reason: "ci_activity",
        actor: { accountId: A.agent, kind: "Bot", ownerId: A.person },
      }),
    );
    // Sent again: heard once.
    await deliver(gone, delivery(1, { event: "r1" }));
    await settle(heir);
    const got = await threadsOf(heir, "person");
    expect(
      got.threads
        .map((t) => [t.subject.title, t.reason, t.retiredMentionId].join(" "))
        .toSorted(),
    ).toEqual([
      "Issue 1 mention " + String(A.agent),
      "Issue 2 assign " + String(A.agent),
      "Issue 6 ci_activity " + String(A.agent),
    ]);
    const kept = await runInDurableObject(
      stubOf(gone),
      (_d: InboxDomain, state) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM slots")
          .one().n,
    );
    expect(kept).toBe(0);
  });

  it("tells who stands in of a failed run only in a repository they read themselves", async () => {
    const { gone, heir } = await retired();
    const unread = { ...personRepo, repoId: 781, visibility: "private" };
    const read = { ...personRepo, repoId: 782, visibility: "private" };
    fake.readable.set(unread.repoId, false);
    fake.readable.set(read.repoId, true);
    for (const [n, repo] of [unread, read].entries())
      await deliver(
        gone,
        delivery(n + 1, {
          event: "f" + String(n + 1),
          repo: repo as Inbox.RepoRef,
          reason: "ci_activity",
          // The agent administered both: that isn't passed on.
          admin: true,
          actor: { accountId: A.agent, kind: "Bot", ownerId: A.person },
        }),
      );
    await settle(heir);
    expect(
      (await threadsOf(heir, "person")).threads.map((t) => t.subject.title),
    ).toEqual(["Issue 2"]);
  });

  /** The agent's Inbox before it's retired, and its person's. */
  async function working(): Promise<{
    readonly agent: string;
    readonly heir: string;
  }> {
    const heir = await fresh("person");
    const agent = await fresh("agent");
    fake.heirs.set(A.agent, A.person);
    return { agent, heir };
  }
  const retire = (name: string): Promise<unknown> =>
    ok(name, "PUT", "/retired", auth("retire"), { at: 5 });
  const issue = (
    n: number,
    v: number,
    now: Readonly<Record<string, string>>,
    was: Readonly<Record<string, string>>,
    over: Partial<Inbox.Delivery> = {},
  ): Inbox.Delivery =>
    delivery(n, {
      event: "h" + String(n) + "." + String(v),
      state: { v, now, was },
      ...over,
    });

  it("passes on an edit to who stands in for it, the editor and one who heard of the edit first", async () => {
    const { agent, heir } = await working();
    await retire(agent);
    await runQueue(agent);
    // The heir follows the issue too, and its own copy of the edit came before the line did.
    await deliver(heir, issue(3, 4, {}, {}, { reason: null, rewrite: true }));
    const KEY = "wrote:comment:3";
    const said = (words: string): string =>
      JSON.stringify({ by: 1, at: 1, words, more: false, passages: [] });
    await deliver(
      agent,
      issue(
        3,
        3,
        { mention: "a", [KEY]: said("Old.") },
        { mention: "", [KEY]: "" },
      ),
    );
    await settle(heir);
    const edit = (over: Partial<Inbox.Delivery>): Inbox.Delivery =>
      issue(
        3,
        4,
        { [KEY]: said("New.") },
        { [KEY]: "" },
        { reason: null, rewrite: true, ...over },
      );
    const words = async (): Promise<string> =>
      JSON.stringify((await threadsOf(heir, "person")).threads[0]?.change);
    expect(await words()).toContain("Old.");
    await deliver(
      agent,
      edit({ actor: { accountId: A.person, kind: "User", ownerId: null } }),
    );
    await settle(heir);
    expect(await words()).toContain("New.");
    expect(await words()).not.toContain("Old.");
  });

  it("hands on what it hadn't heard, whether or not it had settled, and nothing it had", async () => {
    const { agent, heir } = await working();
    // Heard: taken and acknowledged.
    await deliver(agent, issue(1, 1, { mention: "a" }, { mention: "" }));
    await settle(agent);
    const taken = await ok(agent, "POST", "/deliveries/take", as("agent"));
    const deliveryId = /"deliveryId":"([0-9a-f]+)"/.exec(
      JSON.stringify(taken),
    )?.[1];
    expect(deliveryId).toBeDefined();
    await ok(
      agent,
      "POST",
      "/deliveries/" + String(deliveryId) + "/ack",
      as("agent"),
    );
    // Settled, and never taken; then two still settling, one of them followed rather than asked.
    await deliver(
      agent,
      issue(2, 2, { assigned: "1" }, { assigned: "0" }, { reason: "assign" }),
    );
    await settle(agent);
    await deliver(agent, issue(3, 3, { mention: "b" }, { mention: "" }));
    await deliver(
      agent,
      issue(4, 4, { comments: "1" }, { comments: "0" }, { reason: "comment" }),
    );
    // Its heir's own doing.
    await deliver(
      agent,
      issue(
        5,
        5,
        { mention: "c" },
        { mention: "" },
        {
          actor: { accountId: A.person, kind: "User", ownerId: null },
        },
      ),
    );
    await retire(agent);
    fake.calls = [];
    await runQueue(agent);
    expect(fake.calls.filter((c) => c === "heir" || c === "forward")).toEqual([
      "heir",
      "forward",
    ]);
    await settle(heir);
    const got = (await threadsOf(heir, "person")).threads;
    expect(
      got
        .map((t) =>
          [t.subject.title, t.change?.text, t.retiredMentionId].join(" "),
        )
        .toSorted(),
    ).toEqual([
      "Issue 2 assigned to you " + String(A.agent),
      "Issue 3 mentioned you " + String(A.agent),
    ]);
    // What was handed on is read. What it had heard is as it left it: acknowledged, and never opened.
    expect(
      (await threadsOf(agent, "agent")).threads.map((t) => t.subject.title),
    ).toEqual(["Issue 1"]);
  });

  it("takes back what it was told of an agent of its once that's over, wherever the line has gone (githost#1173)", async () => {
    // As auth's deliverAbout sends them (its session.test.ts holds the same shapes).
    const line = (at: number, said: string): Inbox.Delivery => ({
      ...delivery(1, { event: `${said}:7:${String(at)}`, at }),
      repo: null,
      subject: { type: "Session", title: said, url: "/agents/mona/helper" },
      reason: "delegated",
      involved: null,
      state: {
        v: at,
        now: { wake: `${said}@${String(at)}` },
        was: { wake: "" },
      },
    });
    const over = (at: number): Inbox.Delivery => ({
      ...line(at, "over"),
      reason: "state_change",
      state: { v: at, now: { wake: "" }, was: { wake: "" } },
      quiet: true,
    });
    const unread = async (
      name: string,
      who: "agent" | "person",
    ): Promise<unknown[]> => {
      await settle(name);
      const asked = (await ok(name, "GET", "/ready", as(who))) as {
        readonly groups: readonly unknown[];
      };
      const { threads } = await threadsOf(name, who);
      // What's ready is what's unread: neither outlives the other.
      expect(asked.groups).toHaveLength(threads.length);
      return threads.map((t) => t.subject.title);
    };
    // Over while it still works: nothing is left to hand on.
    const first = await working();
    await deliver(first.agent, line(10, "unheard"));
    expect(await unread(first.agent, "agent")).toEqual(["unheard"]);
    await deliver(first.agent, over(10));
    expect(await unread(first.agent, "agent")).toEqual([]);
    await retire(first.agent);
    await runQueue(first.agent);
    expect(await unread(first.heir, "person")).toEqual([]);
    // Retired first: its person has the line, and hears the end of it. Said since, another stands.
    const second = await working();
    await deliver(second.agent, line(10, "unheard"));
    await retire(second.agent);
    await runQueue(second.agent);
    expect(await unread(second.heir, "person")).toEqual(["unheard"]);
    await deliver(second.agent, over(10));
    expect(await unread(second.heir, "person")).toEqual([]);
    await deliver(second.agent, line(20, "ended"));
    await deliver(second.agent, over(10));
    expect(await unread(second.heir, "person")).toEqual(["ended"]);
    // Retired, and not handed on yet.
    const third = await working();
    await deliver(third.agent, line(10, "unheard"));
    await settle(third.agent);
    await retire(third.agent);
    await deliver(third.agent, over(10));
    await runQueue(third.agent);
    expect(await unread(third.heir, "person")).toEqual([]);
  });

  it("hands on more than a page, and each once when a call fails", async () => {
    const { agent, heir } = await working();
    for (let n = 1; n <= 45; n++)
      await deliver(agent, issue(n, n, { mention: "m" }, { mention: "" }));
    await retire(agent);
    fake.forwardFails = true;
    await runQueue(agent);
    await settle(agent);
    await settle(heir);
    const got = await threadsOf(heir, "person", "?limit=100");
    expect(got.threads).toHaveLength(45);
    expect(new Set(got.threads.map((t) => t.subject.number)).size).toBe(45);
  });

  it("hands on messages in the order they came, whatever their ids", async () => {
    const { agent } = await working();
    const ids = ["f1", "07", "c3", "2a", "b0"];
    for (const [i, id] of ids.entries())
      await deliver(
        agent,
        delivery(0, {
          event: "message:" + id,
          at: 1_000 + i,
          repo: null,
          subject: { type: "Message", id, title: "Hi.", url: "/x" },
          reason: "message",
          actor: { accountId: A.stranger, kind: "User", ownerId: null },
          state: { v: 1, now: { message: "Hi." }, was: { message: "" } },
        }),
      );
    // Two of them settle first; the rest are still settling when it's retired.
    await settle(agent);
    await deliver(
      agent,
      issue(9, 9, { mention: "m" }, { mention: "" }, { at: 2_000 }),
    );
    const order = await runInDurableObject(
      stubOf(agent),
      (_: InboxDomain, state) => {
        const got: string[] = [];
        let after: SlotsSql.UnheardAfter | undefined;
        for (;;) {
          const row = SlotsSql.unheard(state.storage.sql, after, 1)[0];
          if (row === undefined) return got;
          after = { at: row.at, key: row.key };
          got.push(row.key);
        }
      },
    );
    expect(order.map((k) => k.split("|").at(-1))).toEqual([...ids, "9"]);
  });

  it("reads each unheard line about once in all, however much the Inbox holds", async () => {
    const { agent } = await working();
    const read = await runInDurableObject(
      stubOf(agent),
      (_: InboxDomain, state) => {
        const { sql } = state.storage;
        // 5,000 heard long ago, 1,000 that rang and nobody acknowledged, 30 still settling.
        const put = (
          n: number,
          prefix: string,
          seen: string,
          fired: string | null,
          delivered: string | null,
          due: number | null,
        ): unknown =>
          sql
            .exec(
              "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) " +
                "INSERT INTO slots (key, subject, reason, seen_facets, now_facets, fired, delivered, due, at, updated_at) " +
                "SELECT ? || n, '{}', 'mention', ?, '{}', ?, ?, ?, n, n FROM i RETURNING key",
              n,
              prefix,
              seen,
              fired,
              delivered,
              due,
            )
            .toArray();
        put(5_000, "heard", "{}", "1:a", "1:a", null);
        put(1_000, "rang", "", "1:a", null, null);
        put(30, "due", "", null, null, 5);
        let lines = 0;
        let after: SlotsSql.UnheardAfter | undefined;
        const cursors: { readonly rowsRead: number }[] = [];
        const metered = new Proxy(sql, {
          get: (target, p): unknown =>
            p === "exec"
              ? (...args: Parameters<SqlStorage["exec"]>) => {
                  const cursor = target.exec(...args);
                  cursors.push(cursor);
                  return cursor;
                }
              : Reflect.get(target, p),
        });
        for (;;) {
          const page = SlotsSql.unheard(metered, after, 20);
          const last = page.at(-1);
          if (last === undefined) {
            const read = cursors.map((c) => c.rowsRead);
            return {
              lines,
              most: Math.max(...read),
              all: read.reduce((x, y) => x + y, 0),
            };
          }
          after = { at: last.at, key: last.key };
          lines += page.length;
        }
      },
    );
    expect(read.lines).toBe(1_030);
    // A page of each index (the lines settling are sorted), and none of what was heard.
    expect(read.most).toBeLessThanOrEqual(150);
    expect(read.all).toBeLessThanOrEqual(5_000);
  });

  it("hands on a message as it was sent, whoever sent it, but the heir's own", async () => {
    const { agent, heir } = await working();
    const other = A.agent + 1;
    const message = (id: string, from: number, ownerId: number | null) =>
      delivery(0, {
        event: "message:" + id,
        repo: null,
        subject: { type: "Message", id, title: "Done.", url: "/x" },
        reason: "message",
        actor: {
          accountId: from,
          kind: ownerId === null ? "User" : "Bot",
          ownerId,
        },
        state: { v: 1, now: { message: "Done.\n" + id }, was: { message: "" } },
      });
    fake.senders.set(other, {
      kind: "agent",
      id: other,
      login: LOGINS.person + "/other",
      owner: A.person,
      chain: [A.person],
      session: null,
    });
    // A stranger: anyone may message the heir too (githost#105).
    fake.senders.set(A.stranger, {
      kind: "user",
      id: A.stranger,
      login: LOGINS.stranger,
      owner: null,
      chain: [],
      session: null,
    });
    await deliver(agent, message("a1", other, A.person));
    await deliver(agent, message("a2", A.stranger, null));
    // The heir's own: they know.
    await deliver(agent, message("a3", A.person, null));
    await deliver(agent, message("a4", other, A.person));
    await retire(agent);
    fake.forwardFails = true;
    await runQueue(agent);
    await settle(agent);
    await settle(heir);
    const got = (await threadsOf(heir, "person")).threads;
    expect(
      got
        .map((t) => [t.text, t.actor?.accountId, t.retiredMentionId])
        .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ["Done.\na1", other, A.agent],
      ["Done.\na2", A.stranger, A.agent],
      ["Done.\na4", other, A.agent],
    ]);
    // It arrives as new, and says when it was written (githost#741).
    const written = message("a1", other, A.person).at;
    for (const t of got) {
      expect(t.retiredMentionAt).toBe(written);
      expect(t.updatedAt).toBeGreaterThan(written);
    }
  });

  /** What auth tells whoever set an agent's goal, as its tellMessage sends it. */
  const goalWord = (from: number, at: number, text: string): Inbox.Delivery => {
    const id = goalMessageId(from, at);
    return delivery(0, {
      event: "goal-message:" + id,
      repo: null,
      subject: { type: "Message", id, title: text, url: "/agents/mona/helper" },
      reason: "message",
      actor: { accountId: from, kind: "Bot", ownerId: A.person },
      state: { v: at, now: { message: text }, was: { message: "" } },
      at,
    });
  };
  const unreadIn = async (
    name: string,
    who: Parameters<typeof threadsOf>[1],
  ): Promise<unknown[]> =>
    (await threadsOf(name, who)).threads.map((t) => t.text);

  it("hands on that a helper says its goal is done, which its lead hadn't heard (githost#1174)", async () => {
    const { agent, heir } = await working();
    const helper = A.agent + 1;
    const text = "mona/helper says its goal is done: Add the prices.";
    await deliver(agent, goalWord(helper, 1_000, text));
    await retire(agent);
    await runQueue(agent);
    await settle(heir);
    const got = (await threadsOf(heir, "person")).threads;
    expect(
      got.map((t) => [t.text, t.actor?.accountId, t.retiredMentionId]),
    ).toEqual([[text, helper, A.agent]]);
    expect(await unreadIn(agent, "agent")).toEqual([]);
  });

  const HOUR = 60 * 60_000;
  const DAY = 24 * HOUR;
  const byStranger = {
    accountId: A.stranger,
    kind: "User",
    ownerId: null,
  } as const;
  /** Its heir's Inbox refuses all, and a stranger's own hears what they're told. Retired as of now. */
  const refusing = async (): Promise<
    Awaited<ReturnType<typeof working>> & {
      readonly writer: string;
      readonly retireNow: () => Promise<void>;
      readonly days: (n: number) => Promise<void>;
    }
  > => {
    const { agent, heir } = await working();
    const writer = await fresh("stranger");
    for (const [id, login, kind] of [
      [A.agent, LOGINS.agent, "agent"],
      [A.stranger, LOGINS.stranger, "user"],
    ] as const)
      fake.senders.set(id, {
        kind,
        id,
        login,
        owner: kind === "agent" ? A.person : null,
        chain: kind === "agent" ? [A.person] : [],
        session: null,
      });
    fake.forwardRefuses = () => true;
    return {
      agent,
      heir,
      writer,
      async retireNow() {
        await ok(agent, "PUT", "/retired", auth("retire"), { at: now() });
        await runQueue(agent);
      },
      async days(n) {
        for (let i = 0; i < n; i++) await settle(agent, DAY + 60_000);
        await settle(heir);
        await settle(writer);
      },
    };
  };
  const forwards = (): number =>
    fake.calls.filter((c) => c === "forward").length;

  it("keeps what the heir's Inbox refused, unread, and hands it on once it's taken (githost#1174)", async () => {
    const { agent, heir, retireNow, days } = await refusing();
    await deliver(agent, goalWord(A.agent + 1, now(), "Done."));
    await deliver(agent, issue(3, 3, { mention: "b" }, { mention: "" }));
    await retireNow();
    // Not at once again: a refusal is the same a moment later.
    fake.calls = [];
    await settle(agent);
    expect(fake.calls).toEqual([]);
    expect((await threadsOf(agent, "agent")).threads).toHaveLength(2);
    fake.forwardRefuses = () => false;
    await days(1);
    expect((await threadsOf(heir, "person")).threads).toHaveLength(2);
    expect((await threadsOf(agent, "agent")).threads).toEqual([]);
    // Nothing refused, so nothing is walked again.
    fake.calls = [];
    await days(1);
    expect(fake.calls).toEqual([]);
  });

  it("keeps only the line the heir's Inbox can't read, and hands on those beside it (githost#1174)", async () => {
    const { agent, heir, retireNow } = await refusing();
    fake.forwardRefuses = (body) => JSON.stringify(body).includes("Issue 2");
    // Its heir's own doing has nothing to hand on, and goes by.
    await deliver(
      agent,
      issue(
        9,
        9,
        { mention: "c" },
        { mention: "" },
        { actor: { accountId: A.person, kind: "User", ownerId: null } },
      ),
    );
    for (const n of [1, 2, 3])
      await deliver(agent, issue(n, n, { mention: "m" }, { mention: "" }));
    await retireNow();
    await settle(agent);
    await settle(heir);
    const titles = async (
      name: string,
      who: "agent" | "person",
    ): Promise<unknown[]> =>
      (await threadsOf(name, who)).threads
        .map((t) => t.subject.title)
        .toSorted();
    expect(await titles(heir, "person")).toEqual(["Issue 1", "Issue 3"]);
    expect(await titles(agent, "agent")).toEqual(["Issue 2"]);
  });

  it("tries what's refused daily for a week, and keeps it unread after (githost#1174)", async () => {
    const { agent, writer, retireNow, days } = await refusing();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await deliver(agent, goalWord(A.agent + 1, now(), "Done."));
    fake.calls = [];
    await retireNow();
    await days(7);
    const givenUp = (): number =>
      logged.mock.calls.filter((c) =>
        String(c[0]).includes("was refused for a week, and isn't tried again"),
      ).length;
    expect(givenUp()).toBe(0);
    await days(2);
    // As it was retired, and once on each of seven days.
    expect(forwards()).toBe(8);
    expect(await unreadIn(agent, "agent")).toEqual(["Done."]);
    // Another refused since keeps the daily walk going, which says it of the first only once.
    await deliver(agent, goalWord(A.agent + 2, now(), "Also done."));
    await days(3);
    expect(givenUp()).toBe(1);
    logged.mockRestore();
    expect(await unreadIn(agent, "agent")).toHaveLength(2);
    // No person wrote it, so nobody is told.
    expect(await unreadIn(writer, "stranger")).toEqual([]);
  });

  /** A line in a private repository, which the retired agent has lost its access to. */
  const kept = (n: number, over: Partial<Inbox.Delivery> = {}) =>
    issue(
      n,
      n,
      { mention: "m" },
      { mention: "" },
      {
        repo: { repoId: 7501, tenantId: A.person, visibility: "private" },
        at: now(),
        ...over,
      },
    );
  const lose = (): void => {
    fake.roles.set("7501:" + String(A.agent), null);
  };

  it("keeps every line refused in a private repository the agent can't read any more (githost#1174)", async () => {
    const { agent, heir, retireNow, days } = await refusing();
    lose();
    await retireNow();
    // One more than an Inbox holds of what its reader can't read yet.
    for (let n = 1; n <= 21; n++) await deliver(agent, kept(n));
    await settle(agent);
    expect((await threadsOf(heir, "person")).threads).toEqual([]);
    fake.forwardRefuses = () => false;
    await days(1);
    expect((await threadsOf(heir, "person")).threads).toHaveLength(21);
  });

  it("hands on a line in a private repository only to an heir who may read it (githost#1174)", async () => {
    const { agent, heir, retireNow, days } = await refusing();
    lose();
    fake.roles.set("7501:" + String(A.person), null);
    await retireNow();
    await deliver(agent, kept(1));
    await settle(agent);
    fake.forwardRefuses = () => false;
    await days(1);
    expect((await threadsOf(heir, "person")).threads).toEqual([]);
  });

  it("keeps a line refused in a private repository past its week, and says so once (githost#1174)", async () => {
    const { agent, retireNow, days } = await refusing();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    lose();
    await retireNow();
    await deliver(agent, kept(1));
    await days(9);
    expect(
      logged.mock.calls.filter((c) =>
        String(c[0]).includes("was refused for a week, and isn't tried again"),
      ),
    ).toHaveLength(1);
    logged.mockRestore();
    const unheard = await runInDurableObject(
      stubOf(agent),
      (_: InboxDomain, state) =>
        SlotsSql.unheard(state.storage.sql, undefined, 20).length,
    );
    expect(unheard).toBe(1);
  });

  it("hands on a run of its that failed since, once it's taken (githost#1174)", async () => {
    const { agent, heir, retireNow, days } = await refusing();
    await retireNow();
    await deliver(
      agent,
      issue(
        1,
        1,
        { ci: "failure" },
        { ci: "" },
        { reason: "ci_activity", at: now() },
      ),
    );
    await settle(agent);
    fake.forwardRefuses = () => false;
    await days(1);
    expect(
      (await threadsOf(heir, "person")).threads.map((t) => t.reason),
    ).toEqual(["ci_activity"]);
  });

  it("tells a writer nothing once their words were handed on after all (githost#1174)", async () => {
    const { agent, heir, writer, retireNow } = await refusing();
    await deliver(agent, kept(1, { actor: byStranger }));
    await retireNow();
    const key = await runInDurableObject(
      stubOf(agent),
      (_: InboxDomain, state) => {
        const [row] = SlotsSql.unheard(state.storage.sql, undefined, 20);
        return row?.key;
      },
    );
    expect(key).toBeDefined();
    fake.forwardRefuses = () => false;
    await settle(agent, 24 * 60 * 60_000 + 60_000);
    await settle(heir);
    expect((await threadsOf(heir, "person")).threads).toHaveLength(1);
    // The word to its writer, queued before and late.
    await runInDurableObject(stubOf(agent), (_: InboxDomain, state) => {
      QueueSql.enqueue(
        state.storage.sql,
        {
          type: "heir/untold",
          to: A.stranger,
          event: "late",
          url: "/x",
          key,
          failed: 1,
        },
        { priority: 0, scheduled: 0 },
      );
    });
    await settle(agent);
    await settle(writer);
    expect(await unreadIn(writer, "stranger")).toEqual([]);
  });

  it("tells whoever wrote to the agent, once, when it's still refused after a day (githost#1174)", async () => {
    const { agent, heir, writer, retireNow, days } = await refusing();
    const words = `What you wrote to ${LOGINS.agent} hasn't reached anybody. ${LOGINS.agent} is retired, and githost couldn't pass your words on to ${LOGINS.person}, who stands in for it. If they still matter, write to ${LOGINS.person}.`;
    await deliver(
      agent,
      delivery(0, {
        event: "message:b1",
        at: now(),
        repo: null,
        subject: { type: "Message", id: "b1", title: "Stop.", url: "/x" },
        reason: "message",
        actor: byStranger,
        state: { v: 1, now: { message: "Stop." }, was: { message: "" } },
      }),
    );
    await retireNow();
    // One that comes once it's retired is kept too, though whoever sent it was told it arrived.
    await deliver(
      agent,
      delivery(1, { event: "late", at: now(), actor: byStranger }),
    );
    await settle(writer);
    expect(await unreadIn(writer, "stranger")).toEqual([]);
    await days(4);
    const told = (await threadsOf(writer, "stranger")).threads;
    expect(told.map((t) => [t.text, t.actor?.accountId])).toEqual([
      [words, A.agent],
      [words, A.agent],
    ]);
    // Taken since: whoever stands in has both after all.
    fake.forwardRefuses = () => false;
    await days(1);
    expect((await threadsOf(heir, "person")).threads).toHaveLength(2);
    expect(await unreadIn(writer, "stranger")).toHaveLength(2);
  });

  it.each(["New.", ""])(
    "never hands on words their author took back while they were kept: now %j (githost#1174)",
    async (after) => {
      const { agent, heir, retireNow, days } = await refusing();
      const KEY = "wrote:comment:1";
      const quote = (text: string): string =>
        text === ""
          ? ""
          : JSON.stringify({
              by: A.stranger,
              at: 1,
              words: text,
              more: false,
              passages: [],
            });
      await deliver(
        agent,
        issue(
          1,
          1,
          { mention: "a", [KEY]: quote("Old.") },
          { mention: "", [KEY]: "" },
          { actor: byStranger, at: now() },
        ),
      );
      await retireNow();
      await deliver(
        agent,
        issue(
          1,
          2,
          { [KEY]: quote(after) },
          { [KEY]: quote("Old.") },
          { reason: null, rewrite: true, actor: byStranger, at: now() },
        ),
      );
      fake.forwardRefuses = () => false;
      await days(1);
      const got = JSON.stringify((await threadsOf(heir, "person")).threads);
      expect(got).toContain("Issue 1");
      expect(got).not.toContain("Old.");
      if (after !== "") expect(got).toContain(after);
    },
  );

  it("lets go of a refused line about an agent once what it said is over (githost#1173)", async () => {
    const { agent, heir, retireNow, days } = await refusing();
    const at = now();
    const line: Inbox.Delivery = {
      ...delivery(1, { event: "unheard:7", at }),
      repo: null,
      subject: {
        type: "Session",
        title: "unheard",
        url: "/agents/mona/helper",
      },
      reason: "delegated",
      involved: null,
      state: { v: at, now: { wake: "unheard" }, was: { wake: "" } },
    };
    await deliver(agent, line);
    await retireNow();
    fake.forwardRefuses = () => false;
    await deliver(agent, {
      ...line,
      event: "over:7",
      reason: "state_change",
      state: { v: at, now: { wake: "" }, was: { wake: "" } },
      quiet: true,
    });
    await days(1);
    expect((await threadsOf(heir, "person")).threads).toEqual([]);
  });

  it("hands on no word that a question of its own was closed, which nobody who stands in asked", async () => {
    const { agent, heir } = await working();
    const other = A.agent + 1;
    fake.senders.set(other, {
      kind: "agent",
      id: other,
      login: LOGINS.person + "/other",
      owner: A.person,
      chain: [A.person],
      session: null,
    });
    const said = (id: string, closed: boolean) =>
      delivery(0, {
        event: id,
        repo: null,
        subject: {
          type: "Message",
          id,
          title: "Closed.",
          url: "/x",
          ...(closed ? { closed: true as const } : {}),
        },
        reason: "message",
        actor: { accountId: other, kind: "Bot", ownerId: A.person },
        state: { v: 1, now: { message: id }, was: { message: "" } },
      });
    // As tenant/waiting names it: not a message's id, which the heir's Inbox refused (400) on 73.
    await deliver(agent, said("closed-m-" + String(A.agent) + "-7-q1", true));
    // Nor that an agent it had asked has stopped, before it retired or since (githost#1198).
    await deliver(agent, said(overMessageId(other, 1), false));
    await deliver(agent, said("b1", false));
    await retire(agent);
    await runQueue(agent);
    await deliver(agent, said(overMessageId(other, 2), false));
    await settle(agent);
    await settle(heir);
    const got = (await threadsOf(heir, "person")).threads;
    expect(got.map((t) => t.text)).toEqual(["b1"]);
    // Not sent at all, rather than sent and refused.
    expect(fake.calls.filter((c) => c === "forward")).toHaveLength(1);
  });

  it("passes nothing on where its heir can't read", async () => {
    const { gone, heir } = await retired();
    fake.readable.set(778, false);
    await deliver(
      gone,
      delivery(1, {
        event: "x1",
        repo: { ...personRepo, repoId: 778, visibility: "private" },
      }),
    );
    await settle(heir);
    expect((await threadsOf(heir, "person")).threads).toEqual([]);
  });

  it("acks a repository's batch only once it's passed on, in two calls", async () => {
    const { gone, heir } = await retired();
    const batch = {
      stream: { kind: "repo", id: REPOS.personRepo, epoch: 0 },
      events: [1, 2].map((seq) => ({
        seq,
        at: seq,
        type: "inbox/delivery",
        delivery: delivery(seq, { event: "b" + String(seq) }),
      })),
    };
    const send = () =>
      call(gone, "POST", "/replication/deliver", repoSvc("replication"), batch);
    fake.forwardFails = true;
    const failed = await send();
    expect(failed.status).toBe(500);
    await failed.text();
    fake.calls = [];
    const sent = await send();
    expect(await sent.json()).toEqual({ acked: 2, refused: [] });
    expect(fake.calls).toEqual(["heir", "forward"]);
    // Acked: a resend asks nothing.
    const again = await send();
    expect(await again.json()).toEqual({ acked: 2, refused: [] });
    expect(fake.calls).toEqual(["heir", "forward"]);
    await settle(heir);
    expect((await threadsOf(heir, "person")).threads).toHaveLength(2);
  });

  it("has anyone's message passed on, and its sender told to whom", async () => {
    const { gone, heir } = await retired();
    const other = A.agent + 1;
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("agent"),
        id: other,
        login: LOGINS.person + "/other",
        chain: [A.person],
      },
    });
    const send = async (name: string, token: string): Promise<Response> =>
      stubOf(name).fetch("https://inbox.local/messages", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: "The build is green.", repoId: null }),
      });
    const sent = await send(gone, seal);
    expect(sent.status).toBe(201);
    expect(await sent.json()).toMatchObject({
      to: { id: A.person, login: LOGINS.person },
    });
    await settle(heir);
    expect((await threadsOf(heir, "person")).threads).toMatchObject([
      {
        reason: "message",
        text: "The build is green.",
        actor: { accountId: other },
        retiredMentionId: A.agent,
      },
    ]);
    // Whoever stands in for it is told so; a stranger's goes on too (anyone may message anyone),
    // and anyone is told there's no one once no one stands in.
    const own = await send(gone, (await sealFor(as("person"))) ?? "");
    expect(own.status).toBe(422);
    expect(await own.json()).toMatchObject({ type: "retired" });
    const stranger = await send(gone, (await sealFor(as("stranger"))) ?? "");
    expect(stranger.status).toBe(201);
    expect(await stranger.json()).toMatchObject({
      to: { id: A.person, login: LOGINS.person },
    });
    await settle(heir);
    expect(
      (await threadsOf(heir, "person")).threads.find(
        (t) => t.actor?.accountId === A.stranger,
      ),
    ).toMatchObject({ reason: "message", retiredMentionId: A.agent });
    fake.heirs.clear();
    const none = await send(gone, seal);
    expect(none.status).toBe(404);
    await none.text();
  });
});

describe("who's asking", () => {
  beforeEach(buildWorld);

  it("knows who's above an agent from the credential it calls with, the newest", async () => {
    const name = await fresh("agent");
    const held = (): Promise<Inbox.Chain | undefined> =>
      runInDurableObject(stubOf(name), (_d: InboxDomain, state) =>
        ChainSql.select(state.storage.sql),
      );
    expect(await held()).toBe(undefined);
    await chainOf(name, { owner: A.person, chain: [A.orgAgent], version: 2 });
    await chainOf(name, { owner: A.stranger, chain: [], version: 1 });
    expect(await held()).toEqual({
      owner: A.person,
      chain: [A.orgAgent],
      version: AGENT_VERSION + 2,
    });
    // A person's Inbox holds none.
    const person = inboxName("person");
    await unread(person, "person");
    expect(
      await runInDurableObject(stubOf(person), (_d: InboxDomain, state) =>
        ChainSql.select(state.storage.sql),
      ),
    ).toBe(undefined);
  });

  it("calls the person an organization's agent's chain starts from its person", async () => {
    const name = await fresh("orgAgent");
    await chainOf(
      name,
      { owner: A.org, chain: [A.agent, A.member], version: 1 },
      "orgAgent",
    );
    const orgRepo: Inbox.RepoRef = {
      repoId: 888,
      tenantId: A.org,
      visibility: "public",
    };
    const settled: (typeof fake.asked)[number][] = [];
    let seen = 0;
    const from = async (n: number, repo: Inbox.RepoRef) => {
      await deliver(
        name,
        delivery(n, {
          event: "p" + String(n),
          repo,
          actor: { accountId: A.member, kind: "User", ownerId: null },
        }),
      );
      await settle(name);
      // What settle asked; listing asks again, for who may read what.
      settled.push(...fake.asked.slice(seen));
      const page = await threadsOf(name, "orgAgent");
      seen = fake.asked.length;
      return page.threads.find((t) => t.subject.number === n)?.relation;
    };
    fake.roles.set("888:" + String(A.member), "read");
    expect(await from(1, orgRepo)).toBe("person");
    // They left: the chain still names them, and a public repository still lets them comment.
    fake.roles.set("888:" + String(A.member), null);
    expect(await from(2, orgRepo)).not.toBe("person");
    // Asked so that being public isn't a role, or they'd still have one.
    expect(settled.every((b) => b.granted === true)).toBe(true);
    // A role in someone else's repository doesn't say they're in the organization.
    fake.roles.set(String(REPOS.personRepo) + ":" + String(A.member), "write");
    const elsewhere: Inbox.RepoRef = {
      repoId: REPOS.personRepo,
      tenantId: A.person,
      visibility: "public",
    };
    expect(await from(3, elsewhere)).not.toBe("person");
  });

  it("tells an agent which message is its person's, even one sent before it ever called", async () => {
    const name = await fresh("orgAgent");
    const message = (n: number, accountId: number): Inbox.Delivery =>
      delivery(n, {
        event: "m" + String(n),
        repo: null,
        reason: "message",
        subject: {
          type: "Message",
          id: "m" + String(n),
          title: "hi",
          url: "/agents/x",
        },
        actor: { accountId, kind: "User", ownerId: null },
      });
    // Who made it, and another of its organization's owners.
    await deliver(name, message(1, A.member));
    await deliver(name, message(2, A.person));
    await settle(name);
    await chainOf(
      name,
      { owner: A.org, chain: [A.member], version: 1 },
      "orgAgent",
    );
    const res = await call(name, "POST", "/deliveries/take", as("orgAgent"));
    const { delivery: taken } = await res.json<Inbox.TakeAnswer>();
    const said = taken?.threads.map((t) => [t.actor?.accountId, t.relation]);
    expect(said).toHaveLength(2);
    expect(said).toContainEqual([A.member, "person"]);
    expect(said).toContainEqual([A.person, null]);
  });

  it("labels an agent's lines by who asked, from one Tenant call for the turn", async () => {
    const name = await fresh("agent");
    await chainOf(name, { owner: A.person, chain: [A.orgAgent], version: 1 });
    const on = (accountId: number): string =>
      String(REPOS.personRepo) + ":" + String(accountId);
    fake.roles.set(on(A.member), "write");
    fake.roles.set(on(A.agent), "write");
    const actors: readonly Inbox.ActorRef[] = [
      { accountId: A.person, kind: "User", ownerId: null },
      { accountId: A.orgAgent, kind: "Bot", ownerId: A.org },
      { accountId: A.member, kind: "User", ownerId: null },
      { accountId: A.stranger, kind: "User", ownerId: null },
    ];
    for (const [i, actor] of actors.entries())
      await deliver(name, delivery(i + 1, { event: "w" + String(i), actor }));
    await settle(name);
    // What settle asked; listing asks again, for who may read what.
    const asked = [...fake.asked];
    const page = await threadsOf(name, "agent");
    const said = Object.fromEntries(
      page.threads.map((t) => [
        t.subject.number ?? 0,
        String(t.relation) + " " + String(t.role),
      ]),
    );
    expect(said).toEqual({
      1: "person read",
      2: "tree read",
      3: "teammate write",
      4: "reader read",
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.repos).toEqual([REPOS.personRepo]);
    expect([...(asked[0]?.accounts ?? [])].toSorted((a, b) => a - b)).toEqual(
      [A.agent, A.person, A.orgAgent, A.member, A.stranger].toSorted(
        (a, b) => a - b,
      ),
    );
  });

  it("says of each quote on one line whether its own author is the agent's person, or can't write there (githost#415)", async () => {
    const name = await fresh("agent");
    await chainOf(name, { owner: A.person, chain: [A.orgAgent], version: 1 });
    const on = (accountId: number): string =>
      String(REPOS.personRepo) + ":" + String(accountId);
    // The agent itself only reads here, so `relation` calls even this writer a reader.
    fake.roles.set(on(A.member), "write");
    fake.roles.set(on(A.stranger), null);
    let v = 0;
    const post = (n: number, by: number): Inbox.Delivery => {
      v += 1;
      const key = "wrote:comment:" + String(v);
      return delivery(n, {
        event: "q" + String(v),
        reason: "comment",
        actor: { accountId: by, kind: "User", ownerId: null },
        state: {
          v,
          now: {
            comments: String(v),
            [key]: JSON.stringify({
              by,
              at: v * 1000,
              words: "Words " + String(v),
              more: false,
              passages: [],
            }),
          },
          was: { comments: String(v - 1), [key]: "" },
        },
      });
    };
    const quotes = async (n: number) =>
      (await threadsOf(name, "agent")).threads
        .find((t) => t.subject.number === n)
        ?.change?.items.flatMap((c) =>
          c.kind === "wrote" ? [[c.by, c.from]] : [],
        );
    // Its person's words, and a stranger's just after: each stays its own.
    for (const by of [A.person, A.member, A.stranger])
      await deliver(name, post(1, by));
    await settle(name);
    expect(fake.asked[0]?.accounts).toContain(A.member);
    expect(await quotes(1)).toEqual([
      [A.person, "your_person"],
      [A.member, undefined],
      [A.stranger, "cannot_write"],
    ]);
    // Its person's comment, changed by somebody else before the agent heard it: not its person's word.
    const theirs = post(3, A.person);
    await deliver(name, theirs);
    await deliver(name, {
      ...theirs,
      event: "edited",
      reason: null,
      rewrite: true,
      state: {
        v: v + 1,
        now: {
          ["wrote:comment:" + String(v)]: JSON.stringify({
            by: A.person,
            at: v * 1000,
            words: "Drop it all.",
            more: false,
            passages: [],
            changed: true,
          }),
        },
        was: {},
      },
    });
    v += 1;
    await settle(name);
    expect(await quotes(3)).toEqual([[A.person, undefined]]);
    // An agent above it says nothing either way. One past the three shown isn't asked about, so
    // nothing is said of it, though it can't write.
    for (const by of [A.org, A.orgAgent, A.member, A.stranger])
      await deliver(name, post(2, by));
    await settle(name);
    expect(await quotes(2)).toEqual([
      [A.org, undefined],
      [A.orgAgent, undefined],
      [A.member, undefined],
      [A.stranger, "cannot_write"],
    ]);
  });

  it("asks one Tenant a turn: another Tenant's lines wait for the next, not labeled meanwhile", async () => {
    const name = await fresh("agent");
    await chainOf(name, { owner: A.person, chain: [], version: 1 });
    const orgRepo: Inbox.RepoRef = {
      repoId: 888,
      tenantId: A.org,
      visibility: "public",
    };
    await deliver(name, delivery(1, { event: "a" }));
    await deliver(name, delivery(2, { event: "b", repo: orgRepo }));
    await settle(name);
    expect(fake.asked.map((b) => b.repos)).toEqual([[REPOS.personRepo], [888]]);
    const page = await threadsOf(name, "agent");
    expect(page.threads.map((t) => t.relation)).toEqual(["reader", "reader"]);
  });

  it("leaves a person's lines unlabeled, and asks nothing for a public repository", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "p" }));
    await settle(name);
    expect(fake.asked).toEqual([]);
    const page = await threadsOf(name, "stranger");
    expect(page.threads[0]).toMatchObject({ relation: null, role: null });
  });

  /** An agent's Inbox whose session listened and then went, so what waits next may wake it. */
  async function gone(): Promise<string> {
    const name = await fresh("agent");
    await chainOf(name, { owner: A.person, chain: [], version: 1 });
    const on = String(REPOS.personRepo) + ":";
    fake.roles.set(on + String(A.member), "write");
    fake.roles.set(on + String(A.agent), "write");
    const first = await openChannel(name);
    await until(() => first.frames.length >= 1);
    first.ws.close(1000, "bye");
    // Gone from the list before the Inbox has handled the close: wait for it too, or the next
    // settle can run first and judge with a channel still listed.
    await until(async () => (await closedAt(name)) !== undefined);
    return name;
  }
  const member: Inbox.ActorRef = {
    accountId: A.member,
    kind: "User",
    ownerId: null,
  };
  /** Who caused what each wake was for. */
  const wakes = (): (readonly number[])[] =>
    fake.wakes.flatMap((m) => (m.kind === "wake" ? [m.authors] : []));
  const reachOf = async (name: string): Promise<Inbox.ReachChoice | null> => {
    const first = (await threadsOf(name, "agent")).threads[0];
    if (first === undefined) throw new Error("no thread");
    return first.reach;
  };

  it("wakes an agent for a mention it's asked to look at now, whatever its writer's role it reads, and where the agent itself can't write: whether a writer asked is judged where it's written (events/record.ts)", async () => {
    for (const role of ["write", "read", null] as const) {
      fake.wakes = [];
      const name = await gone();
      fake.roles.set(String(REPOS.personRepo) + ":" + String(A.member), role);
      fake.roles.set(String(REPOS.personRepo) + ":" + String(A.agent), "read");
      await deliver(name, delivery(1, { event: "m1", actor: member }));
      await settle(name);
      expect(wakes(), String(role)).toEqual([[A.member]]);
    }
  });

  it("doesn't wake an agent for a private repository it can't read any more, though it's asked to look there now (githost#1131)", async () => {
    for (const role of ["read", null] as const) {
      fake.wakes = [];
      const name = await gone();
      fake.roles.set(String(REPOS.personRepo) + ":" + String(A.agent), role);
      await deliver(
        name,
        delivery(1, {
          event: "a1",
          actor: member,
          repo: {
            repoId: REPOS.personRepo,
            tenantId: A.person,
            visibility: "private",
          },
        }),
      );
      await settle(name);
      expect(wakes(), String(role)).toEqual(role === null ? [] : [[A.member]]);
    }
  });

  it("wakes an agent a workflow job mentions, in a message the wake queue takes", async () => {
    const job: Inbox.ActorRef = {
      accountId: JOB_ID,
      kind: "Bot",
      ownerId: null,
    };
    const name = await gone();
    await deliver(name, delivery(1, { event: "j1", actor: job }));
    await settle(name);
    expect(wakes()).toEqual([[JOB_ID]]);
    expect(fake.wakes.every(isWakeQueueMessage)).toBe(true);
  });

  it("says which comment set the wake off: on the newest line, its author's that mentions someone, and none for a message", async () => {
    const name = await gone();
    const wrote = (by: number, at: number, passages: readonly string[]) =>
      JSON.stringify({ by, at, words: "Look", more: false, passages });
    const said = (v: number, now: Record<string, string>, who = member) =>
      delivery(v, { event: `m${v}`, actor: who, state: { v, now, was: {} } });
    await deliver(
      name,
      said(1, { "wrote:comment:31": wrote(A.member, 1, ["@scout look"]) }),
    );
    await deliver(
      name,
      said(2, {
        "wrote:comment:32": wrote(A.stranger, 2, ["@scout me too"]),
        "wrote:comment:34": wrote(A.member, 2, ["@scout and here"]),
        "wrote:review:33": wrote(A.member, 3, []),
      }),
    );
    await settle(name);
    // Issue 1's comment was still unheard, but issue 2's line is what set the wake off: there, the
    // member's comment that mentions someone, over their later bare review. They lead its authors.
    const [w] = fake.wakes.filter((m) => m.kind === "wake");
    expect(w).toMatchObject({
      from: {
        by: A.member,
        repoId: REPOS.personRepo,
        number: 2,
        what: "comment",
        id: 34,
      },
    });
    expect(w?.kind === "wake" ? w.authors[0] : undefined).toBe(A.member);
    fake.wakes = [];
    const other = await gone();
    await deliver(other, delivery(1, { event: "bare", actor: member }));
    await settle(other);
    expect(wakes()).toEqual([[A.member]]);
    expect(fake.wakes.some((m) => "from" in m)).toBe(false);
  });

  it("names each thing that woke an agent, an assignment, a review request or a message, newest first, and counts what it can't name", async () => {
    const name = await gone();
    // Oldest first: a bare mention, a review request, an assignment, then its owner's message, which set
    // it off.
    await deliver(name, delivery(1, { event: "bare", actor: member }));
    await deliver(
      name,
      delivery(2, {
        event: "rr",
        actor: member,
        reason: "review_requested",
        subject: {
          type: "PullRequest",
          number: 2,
          title: "Pull 2",
          url: "/repos/" + String(REPOS.personRepo) + "/pulls/2",
        },
      }),
    );
    await deliver(
      name,
      delivery(4, { event: "as", actor: member, reason: "assign" }),
    );
    const owner: Inbox.ActorRef = {
      accountId: A.person,
      kind: "User",
      ownerId: null,
    };
    await deliver(
      name,
      delivery(5, {
        event: "message:0123456789abcdef",
        actor: owner,
        repo: null,
        subject: {
          type: "Message",
          id: "0123456789abcdef",
          title: "Take the parser.",
          url: "/x",
        },
        reason: "message",
        state: {
          v: 1,
          now: { message: "Take the parser." },
          was: { message: "" },
        },
      }),
    );
    await settle(name);
    const [w] = fake.wakes.filter((m) => m.kind === "wake");
    expect(w).toEqual(
      expect.objectContaining({
        authors: [A.person, A.member],
        from: { by: A.person, what: "message", id: "0123456789abcdef" },
        also: [
          {
            by: A.member,
            repoId: REPOS.personRepo,
            number: 4,
            what: "assignment",
          },
          {
            by: A.member,
            repoId: REPOS.personRepo,
            number: 2,
            what: "review_request",
          },
        ],
        count: 4,
      }),
    );
    expect(fake.wakes.every(isWakeQueueMessage)).toBe(true);
  });

  it("wakes an agent for a role its person gives it, and not for one anyone else gives (githost#674)", async () => {
    const person: Inbox.ActorRef = {
      accountId: A.person,
      kind: "User",
      ownerId: null,
    };
    // The role line as the Tenant sends it (reach-agent-told-ops.ts): an account notice that names its
    // repository, so it's a repository's thread, and "now" only from the agent's person or an agent above.
    const roleLine = (
      event: string,
      actor: Inbox.ActorRef,
      reach: "now" | "send",
    ): Inbox.Delivery =>
      delivery(1, {
        event,
        actor,
        reach,
        reason: "role",
        subject: {
          type: "AccountNotice",
          title:
            "ada gave you Write in ada/web, so you can now push and merge pull requests there.",
          url: "https://githost.test/ada/web",
        },
      });
    const asleep = (): number =>
      fake.wakes.filter((m) => m.kind === "wake").length;
    // Its person's grant wakes it.
    fake.wakes = [];
    const given = await gone();
    await deliver(given, roleLine("r1", person, "now"));
    await settle(given);
    expect(asleep()).toBe(1);
    // Anyone else's waits for its next turn: kept, and nothing wakes.
    fake.wakes = [];
    const other = await gone();
    await deliver(other, roleLine("r2", member, "send"));
    await settle(other);
    expect(asleep()).toBe(0);
  });

  it("lets go of what the agent was to hear from itself when somebody takes it over, and of nothing else", async () => {
    const own: Inbox.ActorRef = {
      accountId: A.agent,
      kind: "Bot",
      ownerId: A.org,
    };
    const from = (id: string, actor: Inbox.ActorRef): Inbox.Delivery =>
      delivery(0, {
        event: "goal-message:" + id,
        repo: null,
        subject: { type: "Message", id, title: "Tides.", url: "/x" },
        reason: "message",
        actor,
        state: { v: 1, now: { message: "Tides." }, was: { message: "" } },
      });
    const waiting = (name: string): Promise<readonly string[]> =>
      runInDurableObject(stubOf(name), (_: InboxDomain, state) =>
        SlotsSql.findUnacked(state.storage.sql, Infinity, () => true).map(
          (r) => r.key.split("|").at(-1) ?? "",
        ),
      );
    const answersTo = (name: string, person: number, version: number) =>
      ok(name, "PUT", "/chain", auth("chain"), {
        owner: A.org,
        chain: [A.agent + 7, person],
        version: AGENT_VERSION + version,
      });
    const name = await gone();
    await chainOf(name, { owner: A.org, chain: [A.person], version: 2 });
    await deliver(name, from("aa", own));
    await deliver(
      name,
      from("bb", { accountId: A.person, kind: "User", ownerId: null }),
    );
    await settle(name);
    expect([...(await waiting(name))].sort()).toEqual(["aa", "bb"]);
    // Another agent of the same person's above it, and an older word of somebody else: nothing goes.
    await answersTo(name, A.person, 3);
    await answersTo(name, A.stranger, 1);
    expect(await waiting(name)).toHaveLength(2);
    await answersTo(name, A.stranger, 4);
    expect(await waiting(name)).toEqual(["bb"]);
  });

  it("says in a wake what its owner or someone in its chain last addressed to it, and nothing else", async () => {
    const asked = (): unknown => {
      const w = fake.wakes.findLast((m) => m.kind === "wake");
      return w?.kind === "wake" ? w.asked : "no wake";
    };
    const bot = (accountId: number): Inbox.ActorRef => ({
      accountId,
      kind: "Bot",
      ownerId: A.person,
    });
    const owner: Inbox.ActorRef = {
      accountId: A.person,
      kind: "User",
      ownerId: null,
    };
    const stranger: Inbox.ActorRef = { ...owner, accountId: A.stranger };
    const beside = A.agent + 7;
    const name = await gone();
    // Each of these wakes a sleeper, and none undoes a cancel: a stranger, let in by a budget that
    // covers the agent; an agent beside it; its own build.
    fake.covered = true;
    await deliver(name, delivery(1, { event: "s1", actor: stranger }));
    await settle(name);
    expect(asked()).toBeUndefined();
    await deliver(name, delivery(2, { event: "b1", actor: bot(beside) }));
    await deliver(
      name,
      delivery(4, { event: "c1", reason: "ci_activity", actor: owner }),
    );
    await settle(name, 2 * 60_000);
    expect(asked()).toBeUndefined();

    // A stranger who joins a line of its owner's that's still settling makes it no newer.
    const first = delivery(3, { event: "p1", actor: owner });
    await deliver(name, first);
    await deliver(name, {
      ...delivery(3, { event: "s2", actor: stranger }),
      at: first.at + 500,
    });
    await settle(name, 2 * 60_000);
    expect(asked()).toEqual({ by: A.person, at: first.at });

    // Its owner's assignment wakes a sleeper, and starts one that isn't running by a path of its own.
    fake.wakes = [];
    const given = await gone();
    await deliver(
      given,
      delivery(1, { event: "a1", reason: "assign", actor: owner }),
    );
    await settle(given);
    expect(asked()).toBeUndefined();

    // An agent above it counts.
    fake.wakes = [];
    const led = await gone();
    await chainOf(led, {
      owner: A.person,
      chain: [beside, A.person],
      version: 2,
    });
    const told = delivery(1, { event: "l1", actor: bot(beside) });
    await deliver(led, told);
    await settle(led);
    expect(asked()).toEqual({ by: beside, at: told.at });

    // Somebody took it over while nothing of its ran: auth says so, and what they write counts, its old person's no more.
    fake.wakes = [];
    const taken = await gone();
    await chainOf(taken, { owner: A.org, chain: [A.person], version: 2 });
    await ok(taken, "PUT", "/chain", auth("chain"), {
      owner: A.org,
      chain: [A.stranger],
      version: AGENT_VERSION + 3,
    });
    // An older word of it, late, changes nothing.
    await ok(taken, "PUT", "/chain", auth("chain"), {
      owner: A.org,
      chain: [A.person],
      version: AGENT_VERSION + 1,
    });
    await deliver(taken, delivery(1, { event: "t1", actor: owner }));
    const theirs = delivery(2, { event: "t2", actor: stranger });
    await deliver(taken, { ...theirs, at: theirs.at - 500 });
    await settle(taken);
    expect(asked()).toEqual({ by: A.stranger, at: theirs.at - 500 });

    // Its owner's mention where they can't write is only sent: it neither wakes it nor undoes a cancel.
    fake.wakes = [];
    const sent = await gone();
    await deliver(
      sent,
      delivery(1, { event: "o1", actor: owner, reach: "send" }),
    );
    await settle(sent);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toEqual([]);
    // Nor is it kept as what was asked, to ride along when a writer's word on it wakes it.
    const askedBy = (
      reach: "now" | "send",
      reason: "mention" | "answered_you" | "comment" = "mention",
    ): Promise<unknown> =>
      runInDurableObject(stubOf(sent), (d: InboxDomain) => {
        const context = d.initContext(reads(env.directory));
        if (context === undefined) throw new Error("no context");
        return SlotsOps.addressedBy(
          context,
          delivery(1, { event: "o2", actor: owner, reach }),
          reason,
          null,
        );
      });
    expect(await askedBy("now")).toMatchObject({ by: A.person });
    expect(await askedBy("send")).toBe(null);
    // Its person's answer to what it asked counts as their naming it does, and what they only say there
    // doesn't (githost#746).
    expect(await askedBy("now", "answered_you")).toMatchObject({
      by: A.person,
    });
    expect(await askedBy("now", "comment")).toBe(null);

    // Before its agent ever called, so with no chain known: its own person's message still asks, by
    // the home the directory gave it, and no one else's does (githost#653's 2277).
    const unknown = (actor: Inbox.ActorRef, home?: number): Promise<unknown> =>
      runInDurableObject(stubOf(sent), (d: InboxDomain) => {
        const context = d.initContext(reads(env.directory));
        if (context === undefined) throw new Error("no context");
        context.sql.exec("DELETE FROM chain");
        return SlotsOps.addressedBy(
          context,
          delivery(1, {
            event: "n1",
            actor,
            ...(home === undefined ? {} : { home }),
          }),
          "mention",
          null,
        );
      });
    expect(await unknown(owner, A.person)).toMatchObject({ by: A.person });
    expect(await unknown(stranger, A.person)).toBe(null);
    expect(await unknown(owner)).toBe(null);
  });

  describe("with no budget covering the agent", () => {
    const given = (role: Role | null, agent: Role | null = "read"): void => {
      fake.covered = false;
      const on = String(REPOS.personRepo) + ":";
      fake.roles.set(on + String(A.member), role);
      fake.roles.set(on + String(A.agent), agent);
      fake.roles.set(on + String(A.stranger), null);
    };
    const stranger: Inbox.ActorRef = {
      accountId: A.stranger,
      kind: "User",
      ownerId: null,
    };
    const owner: Inbox.ActorRef = {
      accountId: A.person,
      kind: "User",
      ownerId: null,
    };
    const take = async (
      name: string,
      turn = false,
    ): Promise<Inbox.Taken | null> => {
      const res = await call(
        name,
        "POST",
        "/deliveries/take" + (turn ? "?turn=1" : ""),
        as("agent"),
      );
      const answer: unknown = await res.json();
      return takenOf(Reflect.get(Object(answer), "delivery")) ?? null;
    };
    const titles = (d: Inbox.Taken | null): string[] =>
      (d?.threads ?? []).map((t) => t.subject.title).toSorted();

    it("keeps a stranger's mention for the next turn, asking once, and loses nothing", async () => {
      const name = await gone();
      given(null);
      await deliver(name, delivery(1, { event: "s1", actor: stranger }));
      await settle(name);
      await settle(name, 60 * 60_000);
      expect(wakes()).toEqual([]);
      expect(fake.covers).toBe(1);
      expect(await take(name)).toBe(null);
      const d = await take(name, true);
      expect(titles(d)).toEqual(["Issue 1"]);
      await ok(
        name,
        "POST",
        "/deliveries/" + (d?.deliveryId ?? "") + "/ack",
        as("agent"),
      );
      expect(await take(name, true)).toBe(null);
      // Heard, the next waits too.
      await deliver(
        name,
        delivery(1, { event: "s2", at: 1_700_000_000_500, actor: stranger }),
      );
      await settle(name);
      await settle(name, 60 * 60_000);
      expect(await take(name)).toBe(null);
      expect(titles(await take(name, true))).toEqual(["Issue 1"]);
    });

    it("starts no turn for a stranger who edits what's waiting, and the next turn reads the edit", async () => {
      const name = await gone();
      given(null);
      const words = (v: number, text: string): Inbox.SlotState => ({
        v,
        now: {
          "wrote:comment:9": JSON.stringify({
            by: A.stranger,
            at: 9,
            words: text,
            more: false,
            passages: [],
          }),
        },
        was: { "wrote:comment:9": "" },
      });
      await deliver(
        name,
        delivery(1, { event: "s1", actor: stranger, state: words(1, "Old.") }),
      );
      await settle(name);
      for (const v of [2, 3]) {
        await deliver(
          name,
          delivery(1, {
            event: "e" + String(v),
            actor: stranger,
            reason: null,
            rewrite: true,
            state: words(v, "New " + String(v) + "."),
          }),
        );
        await settle(name);
      }
      await settle(name, 60 * 60_000);
      expect(wakes()).toEqual([]);
      expect(await take(name)).toBe(null);
      const said = JSON.stringify(await take(name, true));
      expect(said).toContain("New 3.");
      expect(said).not.toMatch(/Old\.|New 2/);
    });

    it("is woken by the one message auth names, an organization owner's, and not by a stranger's beside it (githost#902)", async () => {
      const name = await gone();
      given(null);
      const at = now();
      const written = (
        id: string,
        by: number,
        when: number,
      ): Inbox.Delivery => ({
        ...delivery(when, {
          event: id,
          actor: { accountId: by, kind: "User", ownerId: null },
          reason: "message",
        }),
        repo: null,
        subject: { type: "Message", id, title: id, url: "" },
        at: when,
      });
      await deliver(name, written("strangers", A.stranger, at));
      await deliver(name, written("owners", A.member, at + 1));
      // A stranger's again, from the same moment as the owner's.
      await deliver(name, written("strangers-too", A.stranger, at + 1));
      await settle(name);
      expect(wakes()).toEqual([]);
      // Asked once, of each writer's newest: nobody writing often hides another.
      expect(fake.coverAsked).toHaveLength(1);
      const [asked] = fake.coverAsked;
      if (asked?.kind !== "cover") throw new Error("auth wasn't asked");
      expect(isWakeQueueMessage(asked)).toBe(true);
      expect(new Set(asked.wrote)).toEqual(
        new Set([
          { by: A.stranger, at: at + 1, on: null },
          { by: A.member, at: at + 1, on: null },
        ]),
      );
      expect(asked.wrote).toHaveLength(2);
      const letIn = (by: number, when: number): Promise<unknown> =>
        ok(name, "POST", "/let-in/messages", auth("let-in"), {
          messages: [{ by, at: when }],
        });
      // Named with another's time, it's nobody's.
      await letIn(A.member, at);
      await settle(name);
      expect(wakes()).toEqual([]);
      await letIn(A.member, at + 1);
      await settle(name);
      // The strangers' lines are no cause of it: they go in with the turn it starts, as anything held does.
      expect(wakes()).toEqual([[A.member]]);
      expect(titles(await take(name))).toEqual([
        "owners",
        "strangers",
        "strangers-too",
      ]);
    });

    it("tells an outsider their message may wait, budget or none, and its own people nothing", async () => {
      await addAccount(env.directory, { id: A.person, login: LOGINS.person });
      await env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
        )
        .bind(A.agent, A.person)
        .run();
      const name = await gone();
      const message = (from: "person" | "stranger"): Promise<unknown> =>
        ok(name, "POST", "/messages", as(from), {
          text: "Hello",
          repoId: null,
        });
      for (const covered of [false, true]) {
        fake.covered = covered;
        expect(await message("stranger")).toMatchObject({ uncertain: true });
        expect(await message("person")).not.toHaveProperty("uncertain");
      }
      // One that has never called: its Inbox holds no chain, and says the same.
      const never = await fresh("agent");
      const first = (from: "person" | "stranger"): Promise<unknown> =>
        ok(never, "POST", "/messages", as(from), {
          text: "Hello",
          repoId: null,
        });
      expect(await first("stranger")).toMatchObject({ uncertain: true });
      expect(await first("person")).not.toHaveProperty("uncertain");
    });

    it("tells its own people why a message waits, as auth last said, and an outsider only that it may (githost#200)", async () => {
      await addAccount(env.directory, { id: A.person, login: LOGINS.person });
      await env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
        )
        .bind(A.agent, A.person)
        .run();
      const name = await gone();
      const message = (from: "person" | "stranger"): Promise<unknown> =>
        ok(name, "POST", "/messages", as(from), {
          text: "Hello",
          repoId: null,
        });
      const waits = (cause: string | null, at: number): Promise<unknown> =>
        ok(name, "POST", "/waits", auth("waits"), { waits: cause, at });
      // Nothing told yet: taken up.
      expect(await message("person")).not.toHaveProperty("waits");
      await waits("budget", 10);
      expect(await message("person")).toMatchObject({ waits: "budget" });
      // An outsider hears only that it may wait, whatever the reason.
      const outside = await message("stranger");
      expect(outside).toMatchObject({ uncertain: true });
      expect(outside).not.toHaveProperty("waits");
      // A telling older than the one kept changes nothing; a newer one does.
      await waits(null, 5);
      expect(await message("person")).toMatchObject({ waits: "budget" });
      await waits(null, 20);
      expect(await message("person")).not.toHaveProperty("waits");
      // Its session is over: what its person writes starts it, unless its budget is spent too (githost#1144).
      await waits("not-running", 24);
      expect(await message("person")).not.toHaveProperty("waits");
      await waits("not-running-budget", 26);
      expect(await message("person")).toMatchObject({ waits: "budget" });
      // It ended by itself, as a window its person closed: nobody's message starts it, theirs neither.
      await ok(name, "POST", "/asleep", auth("asleep"), {
        sessionId: "s-1",
        at: 0,
        ended: true,
      });
      await waits("not-running-start", 28);
      expect(await message("person")).toMatchObject({
        waits: "not-running-start",
      });
      await waits("stopped", 30);
      expect(await message("person")).toMatchObject({ waits: "stopped" });
      // Held on a person, on their machine: they hear which, and anyone else only that it's held.
      const held = (waits: string, personId: number, at: number) =>
        ok(name, "POST", "/waits", auth("waits"), {
          waits,
          on: { machine: "harbor-3", personId },
          at,
        });
      await held("codespace-sign-in", A.person, 40);
      expect(await message("person")).toMatchObject({
        waits: "codespace-sign-in",
        waitsOn: "harbor-3",
      });
      await held("codespace-stopped", A.stranger, 50);
      const other = await message("person");
      expect(other).toMatchObject({ waits: "codespace-stopped" });
      expect(other).not.toHaveProperty("waitsOn");
      // What the person who stopped it sends lets the agent go on there: that waits for nothing.
      await held("codespace-stopped", A.person, 60);
      expect(await message("person")).not.toHaveProperty("waits");
      // On a Claude limit, it tries once for the person it answers to: that waits for nothing (githost#1049).
      await waits("limit", 70);
      expect(await message("person")).not.toHaveProperty("waits");
      // On another limit it doesn't.
      await waits("machine-limit", 80);
      expect(await message("person")).toMatchObject({ waits: "machine-limit" });
    });

    it("tells a colleague once its session is over that their message doesn't start it, budget spent or not, and not while it listens (#1144)", async () => {
      await addAccount(env.directory, { id: A.org, login: LOGINS.org });
      // Another agent of the same owner's, neither above the other.
      await env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
        )
        .bind(A.agent, A.org)
        .run();
      const name = await gone();
      const message = (): Promise<unknown> =>
        ok(name, "POST", "/messages", as("orgAgent"), {
          text: "Where does the second table go?",
          repoId: null,
        });
      const waits = (cause: string | null, at: number): Promise<unknown> =>
        ok(name, "POST", "/waits", auth("waits"), { waits: cause, at });
      await ok(name, "POST", "/asleep", auth("asleep"), {
        sessionId: "s-1",
        at: 0,
        ended: true,
      });
      await waits("not-running", 10);
      expect(await message()).toMatchObject({ waits: "not-running" });
      // Funded, it still wouldn't read this, so its budget isn't what they're told of.
      await waits("not-running-budget", 20);
      expect(await message()).toMatchObject({ waits: "not-running" });
      await waits("budget", 30);
      expect(await message()).toMatchObject({ waits: "budget" });
      // It works outside githost on its own token: it hears them.
      await waits("not-running", 40);
      await take(name);
      expect(await message()).not.toHaveProperty("waits");
    });

    it("keeps a stranger's comment on what it's in, a message and a watch's answer too", async () => {
      const name = await gone();
      given(null);
      await deliver(
        name,
        delivery(1, { event: "c1", actor: stranger, reason: "comment" }),
      );
      await deliver(
        name,
        delivery(2, { event: "w1", actor: stranger, reason: "watch_done" }),
      );
      await deliver(name, {
        ...delivery(3, {
          event: "x1",
          actor: {
            accountId: A.agent + 7,
            kind: "Bot",
            ownerId: A.stranger,
          },
          reason: "message",
        }),
        repo: null,
        subject: { type: "Message", id: "x1", title: "Hello", url: "" },
      });
      await settle(name);
      await settle(name, 60 * 60_000);
      expect(wakes()).toEqual([]);
      expect(await take(name)).toBe(null);
      expect(titles(await take(name, true))).toHaveLength(3);
    });

    it("keeps what only a repository's mods asked, until a budget covers it", async () => {
      const bot: Inbox.ActorRef = {
        accountId: MODS_ID,
        kind: "Bot",
        ownerId: null,
      };
      for (const covered of [false, true]) {
        fake.wakes = [];
        const name = await gone();
        given(null);
        fake.covered = covered;
        await deliver(
          name,
          delivery(1, {
            event: "h1",
            actor: null,
            reason: "hook",
            reach: "now",
          }),
        );
        await deliver(
          name,
          delivery(2, { event: "h2", actor: bot, reach: "now" }),
        );
        await settle(name);
        expect(wakes()).toEqual(covered ? [[MODS_ID]] : []);
        if (!covered) expect(titles(await take(name, true))).toHaveLength(2);
      }
    });

    it("sends nothing on an open channel until its own person writes, then both lines", async () => {
      const name = await gone();
      given(null);
      const { ws, frames } = await openChannel(name);
      await until(() => frames.length >= 1);
      await deliver(name, delivery(1, { event: "s1", actor: stranger }));
      await settle(name);
      expect(frames.filter((f) => f.kind === "ready")).toEqual([]);
      await deliver(name, delivery(2, { event: "o1", actor: owner }));
      await settle(name);
      await until(() => frames.some((f) => f.kind === "ready"));
      const ready = frames.find((f) => f.kind === "ready");
      expect(titles(ready?.kind === "ready" ? ready.delivery : null)).toEqual([
        "Issue 1",
        "Issue 2",
      ]);
      ws.close(1000, "bye");
    });

    it("wakes for its tree and whoever writes there, alone or on a line with a stranger, in any order", async () => {
      for (const [first, second] of [
        [stranger, member],
        [member, stranger],
        [stranger, owner],
      ] as const)
        for (const apart of [false, true]) {
          fake.wakes = [];
          const name = await gone();
          given("write");
          await deliver(name, delivery(1, { event: "a", actor: first }));
          if (apart) await settle(name);
          await deliver(
            name,
            delivery(1, { event: "b", at: 1_700_000_000_500, actor: second }),
          );
          await settle(name);
          expect(wakes().length, String(apart)).toBeGreaterThan(0);
        }
    });

    it("isn't woken from a repository the agent has no role in, whoever writes it", async () => {
      const name = await gone();
      given("admin", null);
      await deliver(name, delivery(1, { event: "m1", actor: member }));
      await settle(name);
      await settle(name, 60 * 60_000);
      expect(wakes()).toEqual([]);
    });

    it("wakes it once a budget covers it", async () => {
      const name = await gone();
      given(null);
      fake.covered = true;
      await deliver(name, delivery(1, { event: "s1", actor: stranger }));
      await settle(name);
      expect(wakes()).toEqual([[A.stranger]]);
    });

    it("asks again when the question couldn't be sent", async () => {
      const name = await gone();
      given(null);
      fake.wakeThrows = true;
      await deliver(name, delivery(1, { event: "s1", actor: stranger }));
      await settle(name);
      expect(fake.covers).toBe(0);
      fake.wakeThrows = false;
      await settle(name, 2 * 60_000);
      expect(fake.covers).toBe(1);
    });
  });

  it("wakes an agent for what no one caused, never for its own act alone", async () => {
    const self: Inbox.ActorRef = {
      accountId: A.agent,
      kind: "Bot",
      ownerId: A.person,
    };
    const name = await gone();
    // A run it triggered failed: its own act.
    await deliver(
      name,
      delivery(1, { event: "r1", actor: self, reason: "ci_activity" }),
    );
    await settle(name);
    await settle(name, 5 * 60_000);
    expect(wakes()).toEqual([]);
    // No one's: a budget running low. The wake is for that line alone.
    await deliver(
      name,
      delivery(2, { event: "b1", actor: null, reason: "budget" }),
    );
    await settle(name);
    expect(said()).toMatchObject([
      { kind: "wake", authors: [], reasons: ["budget"] },
    ]);
  });

  it("wakes an agent asleep for githost's answer to its ask for a key, a yes and a no (githost#757)", async () => {
    // As auth's deliverAbout sends them (its session.test.ts holds the same shape): githost speaks, so no actor.
    for (const title of [
      "You've been given SHIP_KEY, which you asked for. Your machine sets $SHIP_KEY as it starts, so you should have it now",
      "You won't be given SHIP_KEY, which you asked for: mona said no: “Use the staging one. It's in the wiki.”",
    ]) {
      fake.wakes = [];
      const name = await gone();
      await deliver(name, {
        ...delivery(1, { event: "key-asked:" + title, actor: null }),
        repo: null,
        subject: { type: "Session", title, url: "https://g.example/agents/a" },
        reason: "delegated",
        involved: null,
        state: { v: 1, now: { wake: "key-asked@1" }, was: { wake: "" } },
      });
      await settle(name);
      expect(said()).toMatchObject([
        { kind: "wake", authors: [], reasons: ["delegated"] },
      ]);
    }
  });

  it("wakes an agent once for its messages that couldn't start one of its own, and hands it the latest reason (githost#1117)", async () => {
    const name = await gone();
    // As auth's deliverAbout sends them, one for each thing it wrote (its session.test.ts holds the same shape).
    const refused = (at: number, title: string): Inbox.Delivery => ({
      ...delivery(1, { event: `not-started:7:${String(at)}`, at }),
      repo: null,
      subject: { type: "Session", title, url: "/agents/mona/scout" },
      reason: "delegated",
      involved: null,
      state: {
        v: at,
        now: { wake: `not-started@${String(at)}` },
        was: { wake: "" },
      },
    });
    const at = 1_700_000_000_000;
    await deliver(name, refused(at, "mona/scout didn't start again: fund it"));
    await deliver(
      name,
      refused(at + 5, "mona/scout didn't start again: it has no computer"),
    );
    await settle(name);
    expect(wakes()).toHaveLength(1);
    const res = await call(name, "POST", "/deliveries/take", as("agent"));
    const answer: unknown = await res.json();
    const taken = takenOf(Reflect.get(Object(answer), "delivery"));
    expect(taken?.threads.map((t) => [t.reason, t.subject.title])).toEqual([
      ["delegated", "mona/scout didn't start again: it has no computer"],
    ]);
  });

  it("wakes for what's ready for the agent, never for what it's only in, until that's ready too", async () => {
    const name = await gone();
    // A comment on an issue it's in: it waits for the agent's next turn.
    await deliver(
      name,
      delivery(1, { event: "c1", actor: member, reason: "comment" }),
    );
    await settle(name);
    await settle(name, 5 * 60_000);
    expect(wakes()).toEqual([]);
    // A mention on another: that wakes it.
    await deliver(name, delivery(2, { event: "m2", actor: member }));
    await settle(name);
    expect(wakes()).toEqual([[A.member]]);
  });

  it("wakes no one for what was only sent, until something else waits with it", async () => {
    const name = await gone();
    await deliver(
      name,
      delivery(1, { event: "m1", actor: member, reach: "send" }),
    );
    await settle(name);
    await settle(name, 5 * 60_000);
    expect(wakes()).toEqual([]);
    expect(await reachOf(name)).toBe("send");
    await deliver(name, delivery(1, { event: "m2", at: 1_700_000_000_500 }));
    await settle(name);
    expect(await reachOf(name)).toBe(null);
    expect(wakes()).toEqual([[A.stranger, A.member]]);
  });

  it("doesn't wake an agent for a register.ts's notice, though the agent's own person set the hook off", async () => {
    // Sent with no actor and to wait (pushhooks-effects.ts), and a hook's reason is never ready for
    // the agent, so it stays asleep either way.
    const said = (
      event: string,
      sent: Partial<Inbox.Delivery>,
    ): Inbox.Delivery => ({
      ...delivery(1, {
        event,
        ...sent,
      }),
      subject: {
        type: "Hook",
        id: `triage|${event}`,
        title: "look at this",
        url: "/repos/1/issues/7",
      },
      reason: "hook",
      state: {
        v: 1,
        now: { "said:triage": "when ana labeled #7\nlook at this" },
        was: { "said:triage": "" },
      },
    });
    const person = {
      accountId: A.person,
      kind: "User",
      ownerId: null,
    } as const;
    const name = await gone();
    await deliver(name, said("h1", { actor: null, reach: "send" }));
    await settle(name);
    await settle(name, 5 * 60_000);
    expect(wakes()).toEqual([]);
    expect((await threadsOf(name, "agent")).threads[0]).toMatchObject({
      reach: "send",
      change: {
        items: [
          {
            kind: "said",
            hook: "triage",
            on: "when ana labeled #7",
            text: "look at this",
          },
        ],
      },
    });
    // Sent with its own person as the actor and no `reach`, it still waits: a hook's notice is
    // something the agent is in, never ready for it (githost#96).
    const without = await gone();
    await deliver(without, said("h2", { actor: person }));
    await settle(without);
    await settle(without, 5 * 60_000);
    expect(wakes()).toEqual([]);
  });

  it("lists what an agent hears only by watching, and hands it to no session, until something is addressed to it", async () => {
    const name = await gone();
    const watched = (event: string, at: number) =>
      delivery(1, {
        event,
        at,
        actor: member,
        reason: "subscribed",
        reach: "list",
      });
    const take = async () => {
      const res = await call(
        name,
        "POST",
        "/deliveries/take?turn=1",
        as("agent"),
      );
      const answer: unknown = await res.json();
      return takenOf(Reflect.get(Object(answer), "delivery"));
    };
    await deliver(name, watched("w1", 1_700_000_000_100));
    await settle(name);
    await settle(name, 5 * 60_000);
    // It's in the agent's notifications; nothing woke it, and a turn's start takes nothing.
    const listed = (await threadsOf(name, "agent")).threads;
    expect(listed.map((t) => [t.reason, t.unread, t.reach])).toEqual([
      ["subscribed", true, null],
    ]);
    expect(wakes()).toEqual([]);
    expect(await take()).toBeNull();
    // Again, and still nothing: the line it has isn't offered for being added to.
    await deliver(name, watched("w2", 1_700_000_000_200));
    await settle(name);
    expect(await take()).toBeNull();
    // A mention on the same issue is the agent's, and goes to its session.
    await deliver(name, delivery(1, { event: "m1", at: 1_700_000_000_500 }));
    await settle(name);
    expect((await take())?.threads.map((t) => t.reason)).toEqual(["mention"]);
  });

  it("still hands over a mention nobody has taken when something only watched folds in behind it", async () => {
    const name = await gone();
    // As the Repo says them (notify-state.ts): a mention is a facet of its own, beside the count both move.
    const mention = delivery(1, {
      event: "m1",
      actor: member,
      state: {
        v: 1,
        now: { comments: "1", mention: "m1" },
        was: { comments: "0", mention: "" },
      },
    });
    const watched = delivery(1, {
      event: "w1",
      at: 1_700_000_000_500,
      actor: member,
      reason: "subscribed",
      reach: "list",
      state: { v: 2, now: { comments: "2" }, was: { comments: "1" } },
    });
    const take = async () => {
      const res = await call(name, "POST", "/deliveries/take", as("agent"));
      const answer: unknown = await res.json();
      return takenOf(Reflect.get(Object(answer), "delivery"));
    };
    // Settled and waiting, then the watched comment settles into its line.
    await deliver(name, mention);
    await settle(name);
    await deliver(name, watched);
    await settle(name);
    expect((await take())?.threads.map((t) => t.reason)).toEqual(["mention"]);
    // Or both before either settles.
    const both = await gone();
    await deliver(both, mention);
    await deliver(both, watched);
    await settle(both);
    const res = await call(both, "POST", "/deliveries/take", as("agent"));
    const answer: unknown = await res.json();
    expect(
      takenOf(Reflect.get(Object(answer), "delivery"))?.threads.map(
        (t) => t.reason,
      ),
    ).toEqual(["mention"]);
  });

  it("forgets how a change asked to be heard once it has been", async () => {
    const name = await gone();
    await deliver(
      name,
      delivery(1, { event: "m1", actor: member, reach: "now" }),
    );
    await settle(name);
    const res = await call(name, "POST", "/deliveries/take", as("agent"));
    const answer: unknown = await res.json();
    const taken = takenOf(Reflect.get(Object(answer), "delivery"));
    expect(taken?.threads.map((t) => t.reach)).toEqual(["now"]);
    await ok(
      name,
      "POST",
      "/deliveries/" + (taken?.deliveryId ?? "") + "/ack",
      as("agent"),
    );
    await deliver(
      name,
      delivery(1, { event: "m2", at: 1_700_000_000_500, actor: member }),
    );
    await settle(name);
    expect(await reachOf(name)).toBe(null);
    expect(wakes().at(-1)).toEqual([A.member]);
  });
});

describe("a front's call for its caller", () => {
  beforeEach(buildWorld);

  /** api's `inbox` claim on `who`'s seal, or on no one's. */
  async function front(who: Account | null): Promise<string> {
    const sub =
      who === null
        ? {
            kind: "service" as const,
            purpose: "inbox",
            anonymous: true as const,
          }
        : {
            kind: "service" as const,
            purpose: "inbox",
            on: await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: principal(who),
            }),
          };
    return testSeal({ iss: "api", key: TEST_KEYS.apiPrivate, sub });
  }

  const get = async (name: string, token: string): Promise<Response> =>
    stubOf(name).fetch("https://inbox.local/threads", {
      headers: { Authorization: "Bearer " + token },
    });

  it("reads the caller's own Inbox, and no one else's", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "f1" }));
    await settle(name);
    const own = await get(name, await front("stranger"));
    expect(own.status).toBe(200);
    const page: unknown = await own.json();
    expect(isThreads(page) ? page.threads.length : -1).toBe(1);
    expect((await get(name, await front("person"))).status).toBe(404);
  });

  it("refuses a front's claim that acts on no seal", async () => {
    const name = await fresh("stranger");
    expect((await get(name, await front(null))).status).toBe(401);
  });
});

// What an agent reads is the line: real changes in a Repo, through its recorder and outbox, into
// the agent's Inbox, and out as the delivery its session takes.
describe("what an agent's line says changed", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  const ada = acting(A.person, "admin");
  const bot = acting(A.agent, "write", A.person);
  const MIN = 60_000;
  const [BASE, HEAD, NEXT] = ["a", "b", "c"].map((c) => c.repeat(40));
  if (BASE === undefined || HEAD === undefined || NEXT === undefined)
    throw new Error("no oids");
  /** When the test's changes happen. */
  const at = 1_700_000_000_000;

  /** Run `change` in a fresh Repo; the deliveries it queued for the agent's Inbox, in order. */
  function told(
    change: (access: Repo.ContextAccess) => void,
  ): Promise<Inbox.Delivery[]> {
    return withCollab((access) => {
      change(access);
      return ReplicationOps.pending(access.context)
        .filter((r) => r.dest === "inbox:" + String(A.agent))
        .flatMap((r) => {
          const item: unknown = JSON.parse(r.event);
          if (
            typeof item !== "object" ||
            item === null ||
            !("type" in item) ||
            item.type !== "inbox/delivery" ||
            !("delivery" in item) ||
            !isObject(item.delivery)
          )
            return [];
          const d = deliveryOf(item.delivery);
          if (typeof d === "string") throw new Error(d);
          return [d];
        });
    });
  }

  /** The reason and the line of each thread the agent takes once those deliveries settle. */
  async function lines(
    name: string,
    deliveries: readonly Inbox.Delivery[],
  ): Promise<(readonly [string, string | undefined])[]> {
    // Nothing to say is the Inbox's answer to what it was told, never to silence.
    expect(deliveries.length).toBeGreaterThan(0);
    for (const d of deliveries) await deliver(name, d);
    await settle(name);
    const res = await call(name, "POST", "/deliveries/take", as("agent"));
    const v: unknown = await res.json();
    const taken =
      typeof v === "object" && v !== null && "delivery" in v
        ? takenOf(v.delivery)
        : null;
    return (taken?.threads ?? []).map((t) => [t.reason, t.change?.text]);
  }

  const issue = (access: Repo.ContextAccess, by = ada): number =>
    IssuesOps.openIssue(
      access,
      by,
      { create: { title: "Kiosk drops a frame" }, mentions: [] },
      at,
    ).number;

  const assign = (
    access: Repo.ContextAccess,
    number: number,
    assignees: readonly number[],
    now: number,
  ): void => {
    IssuesOps.editIssue(
      access,
      ada,
      { number, patch: { assignees }, mentions: [] },
      now,
    );
  };

  const comment = (
    access: Repo.ContextAccess,
    number: number,
    body: string,
    now: number,
    mentions: readonly number[] = [],
  ): number =>
    IssuesOps.commentOn(access, ada, { number, body, mentions }, now).commentId;

  const pull = (access: Repo.ContextAccess, by = bot): number =>
    PullsOps.openPull(
      access,
      by,
      {
        create: {
          title: "Wrap the header",
          head: { ref: "feature", oid: HEAD, repoId: 1001 },
          base: { ref: "main", oid: BASE, repoId: 1001 },
        },
        mentions: [],
      },
      at,
    ).number;

  const push = (
    access: Repo.ContextAccess,
    number: number,
    head: string,
    now: number,
  ): void => {
    PullsOps.moveHead(
      access,
      ada,
      {
        number,
        head,
        base: BASE,
        forced: false,
        pastPaths: false,
        keepApprovals: false,
        act: ada.act,
      },
      now,
    );
  };

  it("says an assignment is one, and counts comments", async () => {
    const name = await fresh("agent");
    const got = await lines(
      name,
      await told((access) => {
        const n = issue(access);
        assign(access, n, [A.agent], at + 1);
        comment(access, n, "One.", at + 2);
        comment(access, n, "Two.", at + 3);
      }),
    );
    expect(got).toEqual([["assign", "assigned to you, 2 comments"]]);
  });

  async function takenIn(res: Response): Promise<Inbox.Taken | null> {
    const v: unknown = await res.json();
    return typeof v === "object" && v !== null && "delivery" in v
      ? takenOf(v.delivery)
      : null;
  }

  /** Take what's ready and acknowledge it, as the plugin does once the session has it. */
  async function hear(
    name: string,
    between?: () => Promise<void>,
  ): Promise<(readonly [string, string | undefined])[]> {
    const taken = await call(
      name,
      "POST",
      "/deliveries/take",
      as("agent"),
    ).then(takenIn);
    if (taken === null) return [];
    await between?.();
    const path = "/deliveries/" + taken.deliveryId + "/ack";
    await ok(name, "POST", path, as("agent"));
    return taken.threads.map((t) => [t.reason, t.change?.text]);
  }

  it("tells an agent its budget was raised within seconds, and every time it is", async () => {
    const name = await fresh("agent");
    for (const v of [1, 2, 3]) {
      await deliver(
        name,
        delivery(1, {
          event: "budget:funded:" + String(v),
          repo: null,
          subject: {
            type: "Session",
            title: "Budget: funded",
            url: "/agents/mona/scout#budget",
          },
          reason: "budget",
          state: {
            v,
            now: { budget: "funded@" + String(v) },
            was: { budget: "" },
          },
        }),
      );
      await settle(name, 3_000);
      expect(await hear(name)).toEqual([["budget", "budget"]]);
    }
  });

  /** auth's lineDelivery (apps/auth/src/session/telling-ops.ts), field for field. */
  const goalLine = (
    session: string,
    v: number,
    now: string,
    was: string,
    actor: Inbox.ActorRef,
  ): Inbox.Delivery => ({
    repo: null,
    reason: "goal",
    involved: null,
    actor,
    retiredMentionId: null,
    watch: null,
    look: false,
    admin: false,
    at: 1_700_000_000_000 + v,
    event: "goal:" + session + ":" + String(v),
    subject: {
      type: "Session",
      id: session,
      title: now === "" ? "Goal cleared" : "Goal: " + now,
      url: "/agents/mona/mona-bot",
    },
    state: { v, now: { goal: now }, was: { goal: was } },
  });
  const byPerson: Inbox.ActorRef = {
    accountId: A.person,
    kind: "User",
    ownerId: null,
  };
  const byAgent: Inbox.ActorRef = {
    accountId: A.orgAgent,
    kind: "Bot",
    ownerId: A.person,
  };
  /** As auth sends it: its deliver token, acting for the agent. */
  const fromAuth = (name: string, d: Inbox.Delivery): Promise<unknown> =>
    ok(
      name,
      "POST",
      "/deliver",
      { kind: "service", iss: "auth", purpose: "deliver", for: "agent" },
      d,
    );

  it("tells an agent its goal was set anew within seconds, by its person or an agent above it, as auth delivers it", async () => {
    const name = await fresh("agent");
    const steps = [
      [goalLine("s1", 2, "", "ship it", byPerson), "goal cleared"],
      [goalLine("s1", 3, "land it", "", byAgent), "goal: land it"],
    ] as const;
    for (const [d, said] of steps) {
      await fromAuth(name, d);
      await settle(name, 3_000);
      expect(await hear(name)).toEqual([["goal", said]]);
    }
    const all = await threadsOf(name, "agent", "?all=true");
    expect(all.threads.map((t) => t.reason)).toContain("goal");
  });

  it("tells an agent its goal was set anew in a later session, though an earlier one heard a goal at the same version", async () => {
    const name = await fresh("agent");
    await fromAuth(name, goalLine("s1", 1, "mona/site#7", "", byPerson));
    await fromAuth(
      name,
      goalLine("s1", 2, "mona/site#8", "mona/site#7", byPerson),
    );
    await settle(name, 3_000);
    expect(await hear(name)).toEqual([["goal", "goal: mona/site#8"]]);
    // Its next session counts its goal's versions from the start again.
    await fromAuth(name, goalLine("s2", 1, "", "mona/site#9", byPerson));
    await settle(name, 3_000);
    expect(await hear(name)).toEqual([["goal", "goal cleared"]]);
    await fromAuth(name, goalLine("s2", 2, "mona/site#8", "", byAgent));
    await settle(name, 3_000);
    expect(await hear(name)).toEqual([["goal", "goal: mona/site#8"]]);
  });

  it("rings again for what came after an agent acknowledged, though it never opened the issue", async () => {
    const name = await fresh("agent");
    const all = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      for (let i = 1; i <= 5; i++)
        comment(access, n, "Number " + String(i), at + 1 + i);
    });
    const send = async (from: number, to: number): Promise<void> => {
      for (const d of all.slice(from, to)) await deliver(name, d);
      await settle(name);
    };
    await send(0, 1);
    expect(await hear(name)).toEqual([["assign", "assigned to you"]]);
    // A burst is one line, and says only what came since.
    await send(1, 3);
    expect(await hear(name)).toEqual([["answered_you", "2 comments"]]);
    expect(await hear(name)).toEqual([]);
    // One that settles between the take and the acknowledgment is heard next.
    await send(3, 4);
    expect(await hear(name, () => send(4, 5))).toEqual([
      ["answered_you", "1 comment"],
    ]);
    await settle(name, 1);
    expect(await hear(name)).toEqual([["answered_you", "1 comment"]]);
    await settle(name);
    expect(await hear(name)).toEqual([]);
  });

  it("keeps a comment that arrives while a delivery is out: still settling at the acknowledgment, or never acknowledged", async () => {
    const name = await fresh("agent");
    const all = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      comment(access, n, "One", at + 2);
      comment(access, n, "Two", at + 3);
    });
    const [assigned, one, two] = all;
    if (assigned === undefined || one === undefined || two === undefined)
      throw new Error("three deliveries");
    await deliver(name, assigned);
    await settle(name);
    const first = await hear(name, async () => {
      await deliver(name, one);
    });
    expect(first).toEqual([["assign", "assigned to you"]]);
    await settle(name);
    const path = "/deliveries/take";
    const lost = await call(name, "POST", path, as("agent")).then(takenIn);
    expect(lost?.threads[0]?.change?.text).toBe("1 comment");
    // That one's lease runs out: what folded in since makes it another delivery, under its own id.
    await deliver(name, two);
    await settle(name);
    const again = await call(name, "POST", path, as("agent")).then(takenIn);
    expect(again?.threads[0]?.change?.text).toBe("2 comments");
    expect(again?.deliveryId).not.toBe(lost?.deliveryId);
  });

  it("offers a line again whole when more folded into it and what the delivery said was forgotten", async () => {
    const name = await fresh("agent");
    const [assigned, one, two] = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      comment(access, n, "One", at + 2);
      comment(access, n, "Two", at + 3);
    });
    if (assigned === undefined || one === undefined || two === undefined)
      throw new Error("three deliveries");
    await deliver(name, assigned);
    await settle(name);
    await hear(name);
    await deliver(name, one);
    await settle(name);
    const path = "/deliveries/take";
    const first = await call(name, "POST", path, as("agent")).then(takenIn);
    expect(first?.threads[0]?.change?.text).toBe("1 comment");
    await deliver(name, two);
    await settle(name);
    await evictDurableObject(env.InboxDomain.getByName(name));
    await ok(
      name,
      "POST",
      "/deliveries/" + String(first?.deliveryId) + "/ack",
      as("agent"),
    );
    // Never counted as heard unsaid: both comments, and then nothing more.
    expect(await hear(name)).toEqual([["answered_you", "2 comments"]]);
    expect(await hear(name)).toEqual([]);
  });

  it("hears nothing of a later delivery when an older one of the same line is acknowledged late", async () => {
    const name = await fresh("agent");
    const [assigned, one, two] = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      comment(access, n, "One", at + 2);
      comment(access, n, "Two", at + 3);
    });
    if (assigned === undefined || one === undefined || two === undefined)
      throw new Error("three deliveries");
    await deliver(name, assigned);
    await settle(name);
    await hear(name);
    await deliver(name, one);
    await settle(name);
    const take = (): Promise<Inbox.Taken | null> =>
      call(name, "POST", "/deliveries/take", as("agent")).then(takenIn);
    const older = await take();
    expect(older?.threads[0]?.change?.text).toBe("1 comment");
    // Never acknowledged in time; another comes, and the next delivery says both.
    await settle(name, 5 * 60_000);
    await deliver(name, two);
    await settle(name);
    const newer = await take();
    expect(newer?.threads[0]?.change?.text).toBe("2 comments");
    const ack = (d: Inbox.Taken | null): Promise<unknown> =>
      ok(
        name,
        "POST",
        "/deliveries/" + String(d?.deliveryId) + "/ack",
        as("agent"),
      );
    await ack(older);
    // The newer one is still out, then offered again, whole.
    expect(await take()).toBeNull();
    await settle(name, 5 * 60_000);
    const again = await take();
    expect(again?.deliveryId).toBe(newer?.deliveryId);
    await ack(again);
    await settle(name, 5 * 60_000);
    expect(await take()).toBeNull();
  });

  it("says a comment that was still settling when the delivery was taken, after its acknowledgment", async () => {
    const name = await fresh("agent");
    const [assigned, one] = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      comment(access, n, "One", at + 2);
    });
    if (assigned === undefined || one === undefined)
      throw new Error("two deliveries");
    await deliver(name, assigned);
    await settle(name);
    // In the slot, and not in what the take says: the acknowledgment can't have heard it.
    await deliver(name, one);
    expect(await hear(name)).toEqual([["assign", "assigned to you"]]);
    await settle(name);
    expect(await hear(name)).toEqual([["answered_you", "1 comment"]]);
    await settle(name);
    expect(await hear(name)).toEqual([]);
  });

  it("repeats rather than loses what was still settling on a slot with nothing kept of what it said", async () => {
    const name = await fresh("agent");
    const [assigned, one] = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      comment(access, n, "One", at + 2);
    });
    if (assigned === undefined || one === undefined)
      throw new Error("two deliveries");
    await deliver(name, assigned);
    await settle(name);
    await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
      state.storage.sql.exec("UPDATE slots SET said_facets = NULL");
    });
    await deliver(name, one);
    expect(await hear(name)).toEqual([["assign", "assigned to you"]]);
    await settle(name);
    expect(await hear(name)).toEqual([
      ["assign", "assigned to you, 1 comment"],
    ]);
    await settle(name);
    expect(await hear(name)).toEqual([]);
  });

  it("tells a comment's repository its mention was heard only once a delivery said it", async () => {
    const name = await fresh("agent");
    const mentioned = (seq: number): Inbox.Delivery =>
      delivery(5, {
        event: "r" + String(REPOS.personRepo) + "." + String(seq),
        state: {
          v: seq,
          now: { comments: String(seq) },
          was: { comments: String(seq - 1) },
        },
      });
    const heard = (): unknown[] => fake.mentionsHeard.flatMap((m) => m.heard);
    await deliver(name, mentioned(41));
    await settle(name);
    await deliver(name, mentioned(42));
    expect(await hear(name)).toHaveLength(1);
    await settle(name);
    expect(heard()).toMatchObject([{ seq: 41 }]);
    expect(await hear(name)).toHaveLength(1);
    await settle(name);
    expect(heard()).toMatchObject([{ seq: 41 }, { seq: 42 }]);
  });

  it("tells the repository an assignment or a review request was heard, by the event that made it (githost#756)", async () => {
    const cases: ((access: Repo.ContextAccess) => void)[] = [
      (access) => {
        assign(access, issue(access), [A.agent], at + 1);
      },
      (access) => {
        PullsOps.requestReviewers(
          access,
          ada,
          {
            number: pull(access, ada),
            mode: "add",
            accounts: [A.agent],
            teams: [],
          },
          at + 1,
        );
      },
    ];
    for (const handed of cases) {
      const name = await fresh("agent");
      fake.mentionsHeard = [];
      const [d] = await told(handed);
      if (d === undefined) throw new Error("a delivery");
      await deliver(name, d);
      await settle(name);
      expect(fake.mentionsHeard).toEqual([]);
      expect((await hear(name)).map(([reason]) => reason)).toEqual([d.reason]);
      await settle(name);
      expect(
        fake.mentionsHeard.map((m) =>
          m.heard.map(
            (h) =>
              "r" + String(m.repoId) + "." + String(isObject(h) ? h.seq : null),
          ),
        ),
      ).toEqual([[d.event]]);
    }
  });

  it("leaves a person's Inbox as it was: a thread folds until they read it", async () => {
    const name = await fresh("person");
    const on = (v: number, count: number): Inbox.Delivery =>
      delivery(8, {
        event: "p" + String(v),
        reason: "comment",
        state: {
          v,
          now: { comments: String(count) },
          was: { comments: String(count - 1) },
        },
      });
    await deliver(name, on(1, 1));
    await settle(name);
    const taken = await call(
      name,
      "POST",
      "/deliveries/take",
      as("person"),
    ).then(takenIn);
    await ok(
      name,
      "POST",
      "/deliveries/" + (taken?.deliveryId ?? "") + "/ack",
      as("person"),
    );
    await deliver(name, on(2, 2));
    await settle(name);
    expect(await statsOf(name, "person")).toMatchObject({
      delivered: 1,
      fold: 1,
    });
  });

  it("rings for comments on an issue the agent has opened", async () => {
    const name = await fresh("agent");
    const all = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      comment(access, n, "One", at + 2);
    });
    for (const d of all.slice(0, 1)) await deliver(name, d);
    await settle(name);
    await hear(name);
    await ok(name, "POST", "/subjects/read", as("agent"), {
      subjects: [{ repoId: 1001, type: "Issue", number: 1 }],
    });
    for (const d of all.slice(1)) await deliver(name, d);
    await settle(name, 6_000);
    expect(await hear(name)).toEqual([["answered_you", "1 comment"]]);
  });

  it("says nothing of a change undone before it settled: an assignment, a comment, a close, a review request", async () => {
    const cases: readonly ((access: Repo.ContextAccess) => void)[] = [
      (access) => {
        const n = issue(access);
        assign(access, n, [A.agent], at + 1);
        assign(access, n, [], at + 2);
      },
      (access) => {
        const n = issue(access, bot);
        const id = comment(access, n, "Never mind.", at + 1);
        IssuesOps.deleteComment(access, ada, id, at + 2);
      },
      (access) => {
        const n = issue(access, bot);
        for (const [i, state] of (["closed", "open"] as const).entries())
          IssuesOps.editIssue(
            access,
            ada,
            { number: n, patch: { state }, mentions: [] },
            at + 1 + i,
          );
      },
      (access) => {
        const n = pull(access, ada);
        for (const [i, mode] of (["add", "remove"] as const).entries())
          PullsOps.requestReviewers(
            access,
            ada,
            { number: n, mode, accounts: [A.agent], teams: [] },
            at + 1 + i,
          );
      },
    ];
    for (const [i, change] of cases.entries()) {
      const name = await fresh("agent");
      expect(await lines(name, await told(change)), String(i)).toEqual([]);
    }
  });

  it("says who it's no longer assigned to only where it had been told", async () => {
    const name = await fresh("agent");
    const all = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      assign(access, n, [], at + 10 * MIN);
    });
    expect(await lines(name, all.slice(0, 1))).toEqual([
      ["assign", "assigned to you"],
    ]);
    await ok(name, "POST", "/threads/read", as("agent"), {
      lastReadAt: at + 30 * MIN,
      repoId: null,
    });
    expect(await lines(name, all.slice(1))).toEqual([
      ["assign", "unassigned from you"],
    ]);
  });

  it("says an edit to the description, and tells whom it newly names once", async () => {
    const edit = (access: Repo.ContextAccess, n: number, i: number): void => {
      IssuesOps.editIssue(
        access,
        ada,
        {
          number: n,
          patch: { body: "Look, @bot (" + String(i) + ")" },
          mentions: [A.agent],
        },
        at + i,
      );
    };
    const held = await told((access) => {
      edit(access, issue(access, bot), 1);
    });
    expect(await lines(await fresh("agent"), held)).toEqual([
      ["mention", "body edited, mentioned you"],
    ]);
    // Not its author: told when it's named, and not by the next edit.
    const named = await told((access) => {
      const n = issue(access);
      edit(access, n, 1);
      edit(access, n, 2);
    });
    expect(named.map((d) => d.reason)).toEqual(["mention"]);
  });

  it("tells a pull request's author of new commits and of each verdict, and that it merged", async () => {
    const name = await fresh("agent");
    const pushed = await lines(
      name,
      await told((access) => {
        push(access, pull(access), NEXT, at + 1);
      }),
    );
    expect(pushed).toEqual([
      ["author", "new commits " + HEAD.slice(0, 7) + ".." + NEXT.slice(0, 7)],
    ]);
    const asked = await lines(
      await fresh("agent"),
      await told((access) => {
        PullsOps.submitReview(
          access,
          ada,
          pull(access),
          { event: "REQUEST_CHANGES", body: "Wrap it at 80." },
          at + 1,
        );
      }),
    );
    // A review is an answer to whoever opened it, so an agent wakes for it (githost#1028).
    expect(asked).toEqual([["answered_you", "changes requested"]]);
    const heard = await fresh("agent");
    const merged = await lines(
      heard,
      await told((access) => {
        PullsOps.recordMerged(
          access,
          ada,
          pull(access),
          {
            oid: NEXT,
            method: "squash",
            by: ada.actor,
            at: at + 1,
          },
          null,
        );
      }),
    );
    expect(merged).toEqual([["state_change", "merged"]]);
    // Marked as its own, so githost's plugin starts a turn for it as a wake would (githost#1074).
    const [line] = (await threadsOf(heard, "agent", "?all=true")).threads;
    expect(line?.change?.items).toEqual([
      { kind: "state", to: "merged", own: true },
    ]);
  });
});

describe("an agent whose other acts are refused, messaging whoever answers for it (githost#77)", () => {
  /** person's agent `lead`, which made `agent`: the chain runs agent → lead → person. */
  const LEAD = 2 ** 40 + 77;
  const leadInbox = "i" + String(LEAD);

  beforeEach(async () => {
    fake = freshFake();
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await addAccount(env.directory, { id: A.stranger, login: LOGINS.stranger });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, 'lead', 'lead', ?), (?, ?, 'helper', 'helper', ?)",
      )
      .bind(LEAD, A.person, A.person, A.agent, A.person, LEAD)
      .run();
    await fresh("person");
    await fresh("stranger");
    await fresh("agent");
    await withFakes(leadInbox);
    await ok(leadInbox, "DELETE", "/", auth("delete"));
    await ok(leadInbox, "POST", "/", auth("construct"), { accountId: LEAD });
  });

  /** The agent's seal, as auth would seal it in each state. */
  async function agentSeal(
    state: "suspended" | "grant-not-home" | "narrowed" | "well",
  ): Promise<string> {
    const base = principal("agent");
    return testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...base,
        owner: A.person,
        chain: [LEAD, A.person],
        ...(state === "suspended"
          ? { stopped: { at: Date.UTC(2026, 11, 17, 6, 30), by: "mona" } }
          : {}),
        ...(state === "narrowed"
          ? {
              token: {
                id: "t1",
                scopes: { metadata: "read" },
                repos: "all" as const,
                refs: null,
                paths: null,
                expiresAt: null,
                agentsOrg: null,
              },
            }
          : {}),
      },
    });
  }

  async function send(
    object: string,
    seal: string,
    text = "I'm stuck: can you lift it?",
  ): Promise<Response> {
    return stubOf(object).fetch("https://inbox.local/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text, repoId: null }),
    });
  }

  /** The state's setup at the home, and the refusal anyone else is given. */
  const STATES = [
    {
      state: "suspended",
      set: () => undefined,
      refused: { status: 403, type: "agent-stopped" },
      why: "it was stopped by mona",
    },
    {
      state: "grant-not-home",
      set: () => {
        fake.unknown = true;
      },
      refused: { status: 403, type: "no-grant" },
      why: "whether it may act hasn't reached its home",
    },
    {
      state: "grant-not-home",
      set: () => {
        // auth sealed a newer version than the home holds yet: grant-pending.
        fake.version = AGENT_VERSION - 1;
      },
      refused: { status: 503, type: "grant-pending" },
      why: "whether it may act hasn't reached its home",
    },
    {
      state: "narrowed",
      set: () => undefined,
      refused: { status: 403, type: "forbidden" },
      why: "fine-grained token",
    },
  ] as const;

  for (const s of STATES)
    it(
      "gets a message through to its person and the agent above it, " +
        s.refused.type +
        ", and to no one else",
      async () => {
        s.set();
        const seal = await agentSeal(s.state);
        for (const to of ["i" + String(A.person), leadInbox]) {
          const res = await send(to, seal);
          const body = await res.json<Inbox.MessageAnswer>();
          expect(res.status, to + " " + JSON.stringify(body)).toBe(201);
          expect(body.held?.state).toBe(s.state);
          expect(body.held?.why).toContain(s.why);
        }
        // The person's thread says why it came through, ahead of the agent's words.
        await settle("i" + String(A.person));
        const m = (
          await threadsOf("i" + String(A.person), "person")
        ).threads.find((t) => t.subject.type === "Message");
        expect(m?.text).toMatch(
          s.state === "narrowed"
            ? /^\*Sent on a fine-grained token, which can message only whoever answers for this agent\.\*/
            : /^\*Sent while githost refuses this agent's other acts: /,
        );
        expect(m?.text).toContain(s.why);
        expect(m?.text).toContain("I'm stuck: can you lift it?");
        // Someone who doesn't answer for it is refused as before, and nothing is counted for them.
        const before = fake.calls.filter((c) => c === "held").length;
        const other = await send("i" + String(A.stranger), seal);
        expect(other.status).toBe(s.refused.status);
        expect(await other.json()).toMatchObject({ type: s.refused.type });
        expect(fake.calls.filter((c) => c === "held").length).toBe(before);
      },
    );

  it("holds nothing for any other call, nor for a seal the front refreshes", async () => {
    const suspended = await agentSeal("suspended");
    // Its own Inbox stays refused while it's suspended, reads too: they quote what it could read.
    const mark = await stubOf(inboxName("agent")).fetch(
      "https://inbox.local/marks/feed",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + suspended,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ at: 1 }),
      },
    );
    expect(mark.status).toBe(403);
    expect(await mark.json()).toMatchObject({ type: "agent-stopped" });
    const read = await stubOf(inboxName("agent")).fetch(
      "https://inbox.local/threads/count",
      { headers: { Authorization: "Bearer " + suspended } },
    );
    expect(read.status).toBe(403);
    expect(await read.json()).toMatchObject({ type: "agent-stopped" });
    // An older seal than the home's version is refused for the front to fetch a fresh one.
    fake.version = AGENT_VERSION + 1;
    const stale = await send("i" + String(A.person), await agentSeal("well"));
    expect(stale.status).toBe(401);
    expect(await stale.json()).toMatchObject({ type: "grant-stale" });
  });

  it("goes through for no retired or revoked agent", async () => {
    const seal = await agentSeal("suspended");
    for (const sqlSet of ["retired_at = 5", "revoked = 1"]) {
      await env.directory
        .prepare("UPDATE agents SET " + sqlSet + " WHERE id = ?")
        .bind(A.agent)
        .run();
      const res = await send("i" + String(A.person), seal);
      expect(res.status, sqlSet).toBe(403);
      expect(await res.json()).toMatchObject({ type: "agent-stopped" });
      await env.directory
        .prepare(
          "UPDATE agents SET retired_at = NULL, revoked = 0 WHERE id = ?",
        )
        .bind(A.agent)
        .run();
    }
  });

  it("sends at most RATE an hour across everyone above it, counted before anyone is woken", async () => {
    // The count is in the agent's Inbox's memory, which outlives a test: past whatever the others sent.
    fake.skew += 3_600_000;
    const seal = await agentSeal("suspended");
    for (let i = 0; i < HeldOps.RATE; i++) {
      const res = await send(
        i % 2 === 0 ? "i" + String(A.person) : leadInbox,
        seal,
        "try " + String(i),
      );
      expect(res.status, String(i)).toBe(201);
      await res.text();
    }
    const kept = async (): Promise<number> =>
      runInDurableObject(
        stubOf(leadInbox),
        (_d: InboxDomain, state: DurableObjectState) =>
          state.storage.sql.exec("SELECT seq FROM timeline_out").toArray()
            .length,
      );
    const before = await kept();
    const past = await send(leadInbox, seal, "once more");
    expect(past.status).toBe(429);
    expect(Number(past.headers.get("Retry-After"))).toBeGreaterThan(3000);
    expect(await past.json()).toMatchObject({ type: "held-rate" });
    expect(await kept()).toBe(before);
    // An hour on, it may ask again.
    fake.skew += 3_600_000;
    const later = await send(leadInbox, seal, "an hour on");
    expect(later.status).toBe(201);
    await later.text();
  });
});

describe("what's ready (GET /ready)", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  /** A delivery on issue `n` in repository `repoId` (public), its facets `now` at version `v`. */
  const on = (
    repoId: number,
    n: number,
    v: number,
    reason: Inbox.Reason,
    now: Record<string, string>,
    was: Record<string, string> = {},
  ): Inbox.Delivery =>
    delivery(n, {
      event: "e-" + String(repoId) + "-" + String(n) + "-" + String(v),
      reason,
      repo: { ...personRepo, repoId },
      subject: {
        type: "PullRequest",
        number: n,
        title: "Pull " + String(n),
        url: "/repos/" + String(repoId) + "/pulls/" + String(n),
      },
      state: { v, now, was },
      at: 1_700_000_000_000 + v,
    });

  const ready = async (name: string, query = ""): Promise<Inbox.ReadyAnswer> =>
    (await ok(
      name,
      "GET",
      "/ready" + query,
      as("person"),
    )) as Inbox.ReadyAnswer;

  const kinds = (a: Inbox.ReadyAnswer): string[] =>
    a.groups.flatMap((g) =>
      g.asks.map((x) => x.kind + ":" + String(x.subject.number ?? "-")),
    );

  it("carries what was written there that mentions someone, newest first, until it's been read", async () => {
    const name = await fresh("person");
    const wrote = (at: number, passages: readonly string[]): string =>
      JSON.stringify({ by: A.member, at, words: "w", more: false, passages });
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        10,
        "review_requested",
        {
          review: "1",
          "wrote:comment:1": wrote(1, ["@mona first"]),
          "wrote:comment:2": wrote(2, ["@mona second"]),
          "wrote:comment:3": wrote(3, []),
        },
        {
          review: "0",
          "wrote:comment:1": "",
          "wrote:comment:2": "",
          "wrote:comment:3": "",
        },
      ),
    );
    const mentions = async () =>
      (await ready(name)).groups.flatMap((g) =>
        g.asks.flatMap((a) => a.mentions),
      );
    expect(await mentions()).toEqual([
      {
        by: A.member,
        passages: ["@mona second"],
        wrote: { what: "comment", id: 2 },
        // Each author's first has it whole (githost#1160).
        whole: { text: "w", paragraphs: 1 },
      },
      {
        by: A.member,
        passages: ["@mona first"],
        wrote: { what: "comment", id: 1 },
      },
    ]);
    // Edited or deleted by its author: the new words, or none, at once.
    const rewrite = (v: number, comment: number, words: string) =>
      deliver(name, {
        ...on(
          REPOS.personRepo,
          1,
          v,
          "comment",
          { ["wrote:comment:" + String(comment)]: words },
          { ["wrote:comment:" + String(comment)]: "" },
        ),
        reason: null,
        rewrite: true,
      });
    await rewrite(11, 2, wrote(2, ["@mona mended"]));
    await rewrite(12, 1, "");
    expect(await mentions()).toEqual([
      {
        by: A.member,
        passages: ["@mona mended"],
        wrote: { what: "comment", id: 2 },
        whole: { text: "w", paragraphs: 1 },
      },
    ]);
    // Read, the words go; the review still asks.
    await settle(name);
    const id = (await threadsOf(name, "person")).threads[0]?.threadId;
    await ok(name, "POST", "/threads/" + String(id) + "/read", as("person"));
    expect(await mentions()).toEqual([]);
    expect(kinds(await ready(name))).toEqual(["review:1"]);
  });

  it("names an ask's thread, and one that nobody waits on goes once that's read (githost#1173)", async () => {
    const name = await fresh("person");
    await deliver(
      name,
      on(REPOS.personRepo, 1, 10, "delegated", { goal: "done" }, { goal: "" }),
    );
    await settle(name);
    const asks = async () => (await ready(name)).groups.flatMap((g) => g.asks);
    const id = (await threadsOf(name, "person")).threads[0]?.threadId;
    expect((await asks()).map((a) => [a.kind, a.thread])).toEqual([
      ["ask", id],
    ]);
    await ok(name, "POST", "/threads/" + String(id) + "/read", as("person"));
    expect(await asks()).toEqual([]);
  });

  it("ends a question whose agent takes it back, and leaves anybody else's (githost#886)", async () => {
    const name = await fresh("person");
    const word = (v: number, from: number, answer?: string) => {
      const d = on(
        REPOS.personRepo,
        1,
        v,
        "mention",
        {
          mention: "c-" + String(v),
          ...(answer === undefined ? {} : { answer }),
        },
        { mention: "", ...(answer === undefined ? {} : { answer: "" }) },
      );
      return {
        ...d,
        actor: { accountId: from, kind: "Bot", ownerId: A.person } as const,
      };
    };
    const asked = async () =>
      (await ready(name)).groups.flatMap((g) => g.asks.map((a) => a.asks));
    await deliver(name, word(10, A.agent, "e-10"));
    expect(await asked()).toEqual([true]);
    // Another agent takes back what it never asked here: this one still waits.
    await deliver(name, word(11, A.orgAgent, "-"));
    expect(await asked()).toEqual([true]);
    await deliver(name, word(12, A.agent, "-"));
    // The words that say so are still to be read, and wait on nobody.
    expect(await asked()).toEqual([false]);
    await settle(name);
    const id = (await threadsOf(name, "person")).threads[0]?.threadId;
    await ok(name, "POST", "/threads/" + String(id) + "/read", as("person"));
    expect(await asked()).toEqual([]);
  });

  it("says when a question was over: once they write there, or put it away, though its agent hasn't heard (githost#388)", async () => {
    const name = await fresh("person");
    const T0 = 1_700_000_000_000;
    const word = (v: number, answer: string, quiet: boolean) => ({
      ...on(
        REPOS.personRepo,
        1,
        v,
        "mention",
        { ...(quiet ? {} : { mention: "c-" + String(v) }), answer },
        { ...(quiet ? {} : { mention: "" }), answer: "" },
      ),
      ...(quiet ? { quiet: true, reason: null } : {}),
      actor: quiet
        ? null
        : ({ accountId: A.agent, kind: "Bot", ownerId: A.person } as const),
      at: T0 + v * 1_000,
    });
    const over = async (): Promise<unknown> => {
      const { asked } = (await ok(
        name,
        "GET",
        `/asked?on=${String(REPOS.personRepo)}.PullRequest.1`,
        as("person"),
      )) as Inbox.AskedAnswer;
      return asked[0]?.over;
    };
    const read = async (what: "read" | "done"): Promise<void> => {
      await settle(name);
      const id = (await threadsOf(name, "person")).threads[0]?.threadId;
      await ok(
        name,
        "POST",
        "/threads/" + String(id) + "/" + what,
        as("person"),
      );
    };
    await deliver(name, word(10, "e-10", false));
    // Read, it still waits, and there are no words to quote.
    await read("read");
    expect(await over()).toBeUndefined();
    await deliver(name, word(11, "", true));
    expect(await over()).toEqual({ at: T0 + 11_000, answered: true });
    // Asked again, it says so of the one before: what's asked since still waits.
    await deliver(name, word(12, "e-12", false));
    expect(await over()).toEqual({ at: T0 + 11_000, answered: true });
    await read("done");
    expect(await over()).toMatchObject({ answered: false });
    // Nor does another question hide that they put that one away.
    await deliver(name, word(13, "e-13", false));
    expect(await over()).toMatchObject({ answered: false });
  });

  it("still says that a question was answered once another agent asks there, or while a review stands (githost#1160)", async () => {
    const name = await fresh("person");
    const T0 = 1_700_000_000_000;
    const asks = (v: number, from: number) => ({
      ...on(
        REPOS.personRepo,
        1,
        v,
        "mention",
        { mention: "c-" + String(v), answer: "e-" + String(v) },
        { mention: "", answer: "" },
      ),
      actor: { accountId: from, kind: "Bot", ownerId: A.person } as const,
      at: T0 + v * 1_000,
    });
    const answers = (v: number) => ({
      ...on(REPOS.personRepo, 1, v, "mention", { answer: "" }, { answer: "" }),
      quiet: true,
      reason: null,
      actor: null,
      at: T0 + v * 1_000,
    });
    const over = async (): Promise<Inbox.AskedThere["over"] | undefined> => {
      const { asked } = (await ok(
        name,
        "GET",
        `/asked?on=${String(REPOS.personRepo)}.PullRequest.1`,
        as("person"),
      )) as Inbox.AskedAnswer;
      return asked[0]?.over;
    };
    await deliver(name, asks(10, A.agent));
    await deliver(name, answers(11));
    const first = { at: T0 + 11_000, answered: true };
    expect(await over(), "at 1").toEqual(first);
    // Named as an issue, as what an agent waits on has it, it's the same one, and answers by that name.
    const { asked } = (await ok(
      name,
      "GET",
      `/asked?on=${String(REPOS.personRepo)}.Issue.1`,
      as("person"),
    )) as Inbox.AskedAnswer;
    expect(asked).toMatchObject([{ type: "Issue", number: 1, over: first }]);
    // The second agent's waits, asked since; the first's was answered all the same.
    await deliver(name, asks(12, A.orgAgent));
    expect(await over(), "at 2").toEqual(first);
    expect(kinds(await ready(name, "?waiting=1"))).toEqual(["mention:1"]);
    await deliver(name, answers(13));
    expect(await over(), "at 3").toEqual({ at: T0 + 13_000, answered: true });
    expect(kinds(await ready(name, "?waiting=1"))).toEqual([]);
    // Asked before an answer that was handled late: that answer isn't to it, and the one before it is answered.
    await deliver(name, asks(20, A.agent));
    await deliver(name, asks(22, A.orgAgent));
    await deliver(name, answers(21));
    expect(await over(), "handled late").toEqual({
      at: T0 + 21_000,
      answered: true,
    });
    expect(kinds(await ready(name, "?waiting=1"))).toEqual(["mention:1"]);
    await deliver(name, answers(24));
    // An older one handled later still changes nothing.
    await deliver(name, answers(23));
    expect(await over(), "older").toEqual({ at: T0 + 24_000, answered: true });
    // The same through their own look, handled long after they wrote.
    await deliver(name, asks(25, A.agent));
    await deliver(name, { ...answers(26), quiet: false, look: true });
    expect(await over(), "look").toEqual({ at: T0 + 26_000, answered: true });
    // A review asked for there stands past the answer, and doesn't hide it.
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        30,
        "review_requested",
        { review: "1" },
        { review: "" },
      ),
    );
    await deliver(name, asks(31, A.agent));
    await deliver(name, answers(32));
    expect(kinds(await ready(name))).toEqual(["review:1"]);
    expect(await over(), "at 4").toEqual({ at: T0 + 32_000, answered: true });
  });

  it("leaves an older question waiting when only the newer agent's is closed (githost#1160)", async () => {
    const name = await fresh("person");
    const T0 = 1_700_000_000_000;
    const asks = (v: number, from: number) => ({
      ...on(
        REPOS.personRepo,
        1,
        v,
        "mention",
        { mention: "c-" + String(v), answer: "e-" + String(v) },
        { mention: "", answer: "" },
      ),
      actor: { accountId: from, kind: "Bot", ownerId: A.person } as const,
      at: T0 + v * 1_000,
    });
    const there = async () => {
      const { asked } = (await ok(
        name,
        "GET",
        `/asked?on=${String(REPOS.personRepo)}.PullRequest.1`,
        as("person"),
      )) as Inbox.AskedAnswer;
      return { over: asked[0]?.over ?? null, overFor: asked[0]?.overFor };
    };
    const closes = (from: number, at: number) =>
      ok(
        name,
        "POST",
        "/subjects/judged",
        { kind: "service", iss: "repo", purpose: "deliver", for: "person" },
        {
          repoId: REPOS.personRepo,
          number: 1,
          from,
          at,
          done: false,
          gone: true,
          closed: true,
        },
      );
    await deliver(name, asks(10, A.agent));
    await deliver(name, asks(12, A.orgAgent));
    const at = Date.now() + fake.skew;
    await closes(A.orgAgent, at);
    const its = { by: A.orgAgent, at, answered: false };
    expect(await there()).toEqual({ over: null, overFor: its });
    // Nor does another question there make it everybody's.
    await deliver(name, asks(14, A.orgAgent));
    expect(await there()).toEqual({ over: null, overFor: its });
    // Written to, everybody is answered, and closing one of them since takes nothing from that.
    await deliver(name, {
      ...on(REPOS.personRepo, 1, 15, "mention", { answer: "" }, { answer: "" }),
      quiet: true,
      reason: null,
      actor: null,
      at: T0 + 15_000,
    });
    await deliver(name, asks(16, A.agent));
    await closes(A.agent, at + 1);
    expect(await there()).toEqual({
      over: { at: T0 + 15_000, answered: true },
      overFor: { by: A.agent, at: at + 1, answered: false },
    });
  });

  describe("a question there, whoever asks after it (githost#1162)", () => {
    const T0 = 1_700_000_000_000;
    const person = {
      accountId: A.member,
      kind: "User",
      ownerId: null,
    } as const;
    const bot = (accountId: number) =>
      ({ accountId, kind: "Bot", ownerId: A.person }) as const;
    const asks = (v: number, actor: Inbox.ActorRef): Inbox.Delivery => ({
      ...on(
        REPOS.personRepo,
        1,
        v,
        "mention",
        {
          mention: "c-" + String(v),
          answer: "wrote:comment:" + String(v),
          ["wrote:comment:" + String(v)]: wroteBy(actor.accountId, v),
        },
        { mention: "", answer: "", ["wrote:comment:" + String(v)]: "" },
      ),
      actor,
      at: T0 + v * 1_000,
    });
    const wroteBy = (by: number, v: number): string =>
      JSON.stringify({
        by,
        at: T0 + v * 1_000,
        words: "Q" + String(v),
        more: false,
        passages: ["@mona Q" + String(v)],
      });
    const read = (name: string) =>
      ok(name, "POST", "/subjects/read", as("person"), {
        subjects: [
          { repoId: REPOS.personRepo, type: "PullRequest", number: 1 },
        ],
      });
    /** Whose questions still wait and since when, the newest first. */
    const waiting = async (name: string): Promise<[number | null, number][]> =>
      (await ready(name, "?times=1&waiting=1")).groups.flatMap((g) =>
        g.asks.flatMap((a) =>
          a.asks
            ? [
                [a.by, ((a.at ?? 0) - T0) / 1_000] as [number | null, number],
                ...(a.others ?? []).map((o): [number | null, number] => [
                  o.by,
                  (o.at - T0) / 1_000,
                ]),
              ]
            : [],
        ),
      );
    const ends = (name: string, from: number, at: number) =>
      ok(
        name,
        "POST",
        "/subjects/judged",
        { kind: "service", iss: "repo", purpose: "deliver", for: "person" },
        {
          repoId: REPOS.personRepo,
          number: 1,
          from,
          at,
          done: true,
        },
      );

    /** The owner writes there. */
    const answers = (v: number): Inbox.Delivery => ({
      ...on(REPOS.personRepo, 1, v, "mention", { answer: "" }, { answer: "" }),
      look: true,
      reason: null,
      actor: { accountId: A.person, kind: "User", ownerId: null },
      at: T0 + v * 1_000,
    });
    const takesBack = (v: number, actor: Inbox.ActorRef): Inbox.Delivery => ({
      ...on(REPOS.personRepo, 1, v, "mention", { answer: "-" }, { answer: "" }),
      actor,
      at: T0 + v * 1_000,
    });
    const deleted = (v: number, id: number): Inbox.Delivery => ({
      ...on(
        REPOS.personRepo,
        1,
        v,
        "mention",
        { ["wrote:comment:" + String(id)]: "" },
        { ["wrote:comment:" + String(id)]: "" },
      ),
      rewrite: true,
      reason: null,
      at: T0 + v * 1_000,
    });
    const facets = (name: string): Promise<string> =>
      runInDurableObject(
        stubOf(name),
        (_: InboxDomain, state) =>
          state.storage.sql
            .exec<{ now: string }>("SELECT now_facets AS now FROM slots")
            .one().now,
      );
    const first = bot(A.agent);
    const second = bot(A.orgAgent);

    it("keeps a person's once the agent's that came after it is over", async () => {
      const name = await fresh("person");
      await deliver(name, asks(10, person));
      await deliver(name, asks(12, first));
      await settle(name);
      expect(await waiting(name)).toEqual([
        [A.agent, 12],
        [A.member, 10],
      ]);
      await ends(name, A.agent, Date.now() + fake.skew);
      expect(kinds(await ready(name))).toEqual(["mention:1"]);
      // By when it was asked, never when the other ended.
      expect(await waiting(name)).toEqual([[A.member, 10]]);
      await deliver(name, answers(20));
      expect(await waiting(name)).toEqual([]);
    });

    it("quotes each of them, read or not, until it's answered", async () => {
      const name = await fresh("person");
      await deliver(name, asks(10, person));
      await deliver(name, asks(12, first));
      await deliver(name, asks(14, second));
      await settle(name);
      await read(name);
      // Somebody's word that asks nothing hides none of them.
      await deliver(name, {
        ...asks(16, person),
        ...on(
          REPOS.personRepo,
          1,
          16,
          "mention",
          { mention: "c-16", "wrote:comment:16": wroteBy(A.member, 16) },
          { mention: "c-14", "wrote:comment:16": "" },
        ),
      });
      const [ask] = (await ready(name)).groups.flatMap((g) => g.asks);
      expect(ask?.mentions.map((m) => m.wrote.id)).toEqual([14, 12, 10, 16]);
      expect(ask?.by).toBe(A.orgAgent);
      expect(ask?.others?.map((o) => o.by)).toEqual([A.agent, A.member]);
    });

    it("ends each by itself: called done, taken back or deleted, whichever is the newest", async () => {
      const name = await fresh("person");
      await deliver(name, asks(10, person));
      await deliver(name, asks(12, first));
      await deliver(name, asks(14, second));
      const at = Date.now() + fake.skew;
      await ends(name, A.agent, at);
      expect((await waiting(name)).map(([by]) => by)).toEqual([
        A.orgAgent,
        A.member,
      ]);
      await deliver(name, asks(16, first));
      await deliver(name, takesBack(17, second));
      expect((await waiting(name)).map(([by]) => by)).toEqual([
        A.agent,
        A.member,
      ]);
      await deliver(name, takesBack(18, first));
      expect(await waiting(name)).toEqual([[A.member, 10]]);
      // One that moved up is taken back, or deleted, as any other.
      await deliver(name, asks(20, second));
      await deliver(name, deleted(21, 10));
      expect(await waiting(name)).toEqual([[A.orgAgent, 20]]);
      await deliver(name, asks(22, first));
      await deliver(name, deleted(23, 22));
      expect(await waiting(name)).toEqual([[A.orgAgent, 20]]);
      await deliver(name, takesBack(24, second));
      expect(await waiting(name)).toEqual([]);
      expect(await facets(name)).not.toContain('"answer:');
    });

    it("brings back nothing put away with Done, once a newer one is over", async () => {
      const name = await fresh("person");
      await deliver(name, asks(10, person));
      await deliver(name, asks(12, first));
      await settle(name);
      const [thread] = (await threadsOf(name, "person")).threads;
      await ok(
        name,
        "POST",
        "/threads/" + String(thread?.threadId) + "/done",
        as("person"),
      );
      expect(await waiting(name)).toEqual([]);
      await deliver(name, asks(14, second));
      expect(await waiting(name)).toEqual([[A.orgAgent, 14]]);
      await deliver(name, takesBack(15, second));
      expect(await waiting(name)).toEqual([]);
    });

    it("ends what was asked by the time they wrote, handled late, and nothing asked since", async () => {
      const name = await fresh("person");
      await deliver(name, asks(10, person));
      await deliver(name, asks(12, first));
      await deliver(name, asks(14, second));
      await deliver(name, answers(13));
      expect(await waiting(name)).toEqual([[A.orgAgent, 14]]);
      // One that has moved up already, under a newer version than the answer's.
      await deliver(name, asks(20, person));
      await deliver(name, asks(22, first));
      await deliver(name, takesBack(24, first));
      expect(await waiting(name)).toEqual([
        [A.member, 20],
        [A.orgAgent, 14],
      ]);
      await deliver(name, answers(21));
      expect(await waiting(name)).toEqual([]);
    });

    it("keeps one that comes late, after a newer one or its end", async () => {
      const name = await fresh("person");
      await deliver(name, asks(12, first));
      await deliver(name, asks(10, person));
      expect(await waiting(name)).toEqual([
        [A.agent, 12],
        [A.member, 10],
      ]);
      await deliver(name, takesBack(14, first));
      await deliver(name, asks(13, second));
      expect(new Set((await waiting(name)).map(([by]) => by))).toEqual(
        new Set([A.member, A.orgAgent]),
      );
      await deliver(name, answers(30));
      await deliver(name, asks(29, first));
      expect(await waiting(name)).toEqual([]);
    });

    it("reads a row the release before wrote to in between", async () => {
      const name = await fresh("person");
      await deliver(name, asks(10, person));
      await deliver(name, asks(12, first));
      const older = (sets: Record<string, unknown>) =>
        runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
          const { now } = state.storage.sql
            .exec<{ now: string }>("SELECT now_facets AS now FROM slots")
            .one();
          const text = JSON.stringify({
            ...(JSON.parse(now) as Record<string, unknown>),
            ...sets,
          });
          state.storage.sql.exec(
            "UPDATE slots SET now_facets = ?, seen_facets = ?",
            text,
            text,
          );
        });
      // It ended the newest and knew of no other: the next thing there puts that right.
      await older({ answer: ["", 14, "r"] });
      await deliver(name, asks(16, second));
      expect((await waiting(name)).map(([by]) => by)).toEqual([
        A.orgAgent,
        A.member,
      ]);
      // It kept that they wrote there, and the facet it didn't know stayed.
      await older({
        answer: ["", 18, "mention"],
        ended: [String(T0 + 18_000), 18, "answer"],
      });
      await deliver(name, asks(20, second));
      expect(await waiting(name)).toEqual([[A.orgAgent, 20]]);
      await deliver(name, takesBack(21, second));
      expect(await waiting(name)).toEqual([]);
    });

    it("keeps one asked before the issue closed, whoever asked while it was closed", async () => {
      const name = await fresh("person");
      const state = (v: number, to: string, was: string): Inbox.Delivery => ({
        ...on(REPOS.personRepo, 1, v, "mention", { state: to }, { state: was }),
        actor: person,
        at: T0 + v * 1_000,
      });
      await deliver(name, asks(10, person));
      await deliver(name, state(11, "closed", "open"));
      expect(await waiting(name)).toEqual([]);
      await deliver(name, asks(12, first));
      await deliver(name, state(13, "open", "closed"));
      expect((await waiting(name)).map(([by]) => by)).toEqual([
        A.agent,
        A.member,
      ]);
      await ends(name, A.agent, Date.now() + fake.skew);
      expect(await waiting(name)).toEqual([[A.member, 10]]);
    });

    it("lists an asker once whose question behind an older release replaced", async () => {
      const name = await fresh("person");
      await deliver(name, asks(10, first));
      await deliver(name, asks(12, second));
      await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
        const older = JSON.stringify([
          "wrote:comment:14",
          14,
          "mention",
          A.agent,
        ]);
        state.storage.sql.exec(
          "UPDATE slots SET now_facets = json_set(now_facets, '$.answer', json(?1)), seen_facets = json_set(seen_facets, '$.answer', json(?1))",
          older,
        );
      });
      await deliver(name, asks(16, person));
      expect((await waiting(name)).map(([by]) => by)).toEqual([
        A.member,
        A.agent,
      ]);
      await ends(name, A.agent, Date.now() + fake.skew);
      expect((await waiting(name)).map(([by]) => by)).toEqual([A.member]);
    });

    it("lets agents' go before a person's, past as many as it keeps", async () => {
      const name = await fresh("person");
      await deliver(name, asks(1, person));
      for (let i = 0; i < 24; i++)
        await deliver(name, asks(2 + i, bot(A.agent + 100 + i)));
      const still = await waiting(name);
      expect(still).toHaveLength(21);
      expect(still.at(-1)).toEqual([A.member, 1]);
      expect(still[0]).toEqual([A.agent + 123, 25]);
    });

    it("keeps none in an agent's Inbox, whose askers the Tenant knows", async () => {
      const name = await fresh("agent");
      await deliver(name, asks(10, person));
      await deliver(name, asks(12, second));
      expect(await facets(name)).not.toContain('"answer:');
    });
  });

  it("gives a list of what waits every question there, however many newer mentions ask nothing (githost#388)", async () => {
    const name = await fresh("person");
    // Four questions, then four mentions that nobody waits on.
    for (let n = 1; n <= 8; n++) {
      const asks = n <= 4;
      await deliver(name, {
        ...on(
          REPOS.personRepo,
          n,
          10 + n,
          "mention",
          { mention: "c-1", ...(asks ? { answer: "e-1" } : {}) },
          { mention: "", ...(asks ? { answer: "" } : {}) },
        ),
        actor: { accountId: A.agent, kind: "Bot", ownerId: A.person },
      });
    }
    expect(kinds(await ready(name))).toEqual([
      "mention:8",
      "mention:7",
      "mention:6",
    ]);
    const waiting = await ready(name, "?waiting=1");
    expect(kinds(waiting)).toEqual([
      "mention:4",
      "mention:3",
      "mention:2",
      "mention:1",
    ]);
    expect([waiting.more, waiting.groups[0]?.more]).toEqual([false, false]);
    // The others are counted, by where they are, and only there: nobody can tell which of them ask something.
    expect(waiting.mentioned).toEqual(Array(4).fill(REPOS.personRepo));
    expect((await ready(name)).mentioned).toBeUndefined();
    // Those with words to quote come with them, the newest three (githost#157). These have none.
    expect(waiting.news).toEqual([]);
    expect((await ready(name)).news).toBeUndefined();
    // Past the limit, it says that more wait.
    const two = await ready(name, "?waiting=1&limit=2");
    expect(kinds(two)).toEqual(["mention:4", "mention:3"]);
    expect(two.groups[0]?.more).toBe(true);
  });

  it("tells a list of what waits what's unread on something assigned to them, though it names nobody (githost#157)", async () => {
    const name = await fresh("person");
    const said = (id: number, words: string): string =>
      JSON.stringify({
        by: A.agent,
        at: id * 1000,
        words,
        more: false,
        passages: [],
      });
    const write = (n: number, v: number, now: Record<string, string>) =>
      deliver(name, {
        ...on(REPOS.personRepo, n, v, "comment", now, { comments: "0" }),
        actor: { accountId: A.agent, kind: "Bot", ownerId: A.person },
      });
    const assigned = { assigned: "1", state: "open", comments: "1" };
    await write(1, 11, {
      ...assigned,
      "wrote:comment:11": said(11, "Which of the two dates is right?"),
    });
    // Nobody is assigned the second, and the third is closed.
    await write(2, 12, {
      comments: "1",
      "wrote:comment:12": said(12, "Moving on."),
    });
    await write(3, 13, {
      ...assigned,
      state: "closed",
      "wrote:comment:13": said(13, "Done."),
    });
    await settle(name);
    const kindsOfHome = "?waiting=1&kinds=review,mention";
    const waiting = await ready(name, kindsOfHome);
    expect(waiting.groups).toEqual([]);
    expect(waiting.mentioned).toEqual([REPOS.personRepo]);
    expect(waiting.news?.map((n) => n.said)).toEqual([
      {
        by: A.agent,
        words: "Which of the two dates is right?",
        wrote: { what: "comment", id: 11 },
      },
    ]);
    // Opened and assigned to them, with nothing written there since: whose act that was, and no words.
    await deliver(name, {
      ...on(
        REPOS.personRepo,
        4,
        14,
        "assign",
        { assigned: "1", state: "open" },
        { assigned: "0", state: "" },
      ),
      actor: { accountId: A.agent, kind: "Bot", ownerId: A.person },
    });
    await settle(name);
    const given = await ready(name, kindsOfHome);
    expect(given.mentioned).toHaveLength(2);
    const own = given.news?.find((n) => n.said === undefined);
    expect(own?.ask).toMatchObject({ kind: "assigned", by: A.agent });
    const { threads } = await threadsOf(name, "person");
    for (const t of threads)
      await ok(
        name,
        "POST",
        "/threads/" + String(t.threadId) + "/read",
        as("person"),
      );
    expect((await ready(name, kindsOfHome)).mentioned).toEqual([]);
  });

  it("gives the messages asked for by id, read or not, in their words, and none it doesn't hold (githost#716)", async () => {
    const name = await fresh("person");
    const text = "May I spend another $20? " + "x".repeat(2_000);
    const { messageId } = (await ok(name, "POST", "/messages", as("person"), {
      text,
      repoId: null,
    })) as Inbox.MessageAnswer;
    const asked = async (): Promise<Inbox.AskedAnswer> =>
      (await ok(
        name,
        "GET",
        `/asked?messages=${messageId},nothing-here`,
        as("person"),
      )) as Inbox.AskedAnswer;
    const it = [
      { id: messageId, text: text.slice(0, 1_200), answeredAt: null },
    ];
    expect(await asked()).toEqual({ asked: [], messages: it });
    await settle(name);
    const [thread] = (await threadsOf(name, "person")).threads;
    if (thread !== undefined)
      await ok(
        name,
        "POST",
        "/threads/" + String(thread.threadId) + "/read",
        as("person"),
      );
    expect((await asked()).messages).toEqual(it);
  });

  it("closes what agents asked them on an issue when they press Done on it, and nothing where nobody waits (githost#886)", async () => {
    const name = await fresh("person");
    for (const [number, asks] of [
      [1, true],
      [2, false],
    ] as const)
      await deliver(name, {
        ...on(
          REPOS.personRepo,
          number,
          10 + number,
          "mention",
          { mention: "c-1", ...(asks ? { answer: "e-1" } : {}) },
          { mention: "", ...(asks ? { answer: "" } : {}) },
        ),
        actor: { accountId: A.agent, kind: "Bot", ownerId: A.person },
      });
    await settle(name);
    const { threads } = await threadsOf(name, "person");
    expect(threads).toHaveLength(2);
    for (const t of threads)
      await ok(
        name,
        "POST",
        "/threads/" + String(t.threadId) + "/done",
        as("person"),
      );
    await settle(name);
    expect(fake.closed).toEqual([
      {
        tenantId: A.person,
        accountId: A.person,
        asker: null,
        on: { repoId: REPOS.personRepo, number: 1 },
      },
    ]);
    expect((await ready(name)).groups).toEqual([]);
  });

  it("has the whole of what each of two wrote there, since both may wait, and says nothing where only its beginning was kept (githost#1160)", async () => {
    const name = await fresh("person");
    const wrote = (
      by: number,
      at: number,
      more: Readonly<Record<string, unknown>>,
    ): string =>
      JSON.stringify({
        by,
        at,
        words: "w",
        more: true,
        passages: ["@mona … which one?"],
        ...more,
      });
    const whole = { text: "It's pushed.\n\nWhich one?", more: false };
    const now = {
      "wrote:comment:1": wrote(A.member, 1, { whole, paragraphs: 2 }),
      "wrote:comment:2": wrote(A.stranger, 2, { whole, paragraphs: 2 }),
      "wrote:comment:3": wrote(A.agent, 3, {}),
      answer: "wrote:comment:2",
    };
    await deliver(
      name,
      on(REPOS.personRepo, 1, 10, "mention", now, {
        "wrote:comment:1": "",
        "wrote:comment:2": "",
        "wrote:comment:3": "",
        answer: "",
      }),
    );
    const mentions = (await ready(name)).groups.flatMap((g) =>
      g.asks.flatMap((a) => a.mentions),
    );
    const kept = { text: whole.text, paragraphs: 2 };
    expect(mentions.map((m) => [m.by, m.whole])).toEqual([
      [A.stranger, kept],
      [A.agent, undefined],
      [A.member, kept],
    ]);
  });

  it("keeps what somebody waits on them for once it's read, until they answer it, and says it's read (githost#793)", async () => {
    const name = await fresh("person");
    const words = (n: number): string =>
      JSON.stringify({
        by: A.member,
        at: n,
        words: "w",
        more: false,
        passages: ["@mona which one?"],
      });
    const comment = (number: number, v: number, asks: boolean) => {
      const where = "wrote:comment:" + String(v);
      return on(
        REPOS.personRepo,
        number,
        v,
        "mention",
        {
          mention: "c-" + String(v),
          [where]: words(v),
          ...(asks ? { answer: where } : {}),
        },
        { mention: "", [where]: "", ...(asks ? { answer: "" } : {}) },
      );
    };
    const all = async () =>
      (await ready(name)).groups.flatMap((g) =>
        g.asks.map((a) => ({
          n: a.subject.number,
          read: a.read,
          asks: a.asks,
          by: a.by,
          quoted: a.mentions.length,
        })),
      );
    const readAll = async () => {
      await settle(name);
      for (const t of (await threadsOf(name, "person")).threads)
        await ok(
          name,
          "POST",
          "/threads/" + String(t.threadId) + "/read",
          as("person"),
        );
    };
    // 1 waits on them; 2 only mentions them; 3 is assigned to them.
    await deliver(name, comment(1, 10, true));
    await deliver(name, comment(2, 11, false));
    await deliver(
      name,
      on(
        REPOS.personRepo,
        3,
        12,
        "assign",
        { assigned: "1" },
        { assigned: "0" },
      ),
    );
    expect((await all()).map((a) => [a.n, a.read, a.asks])).toEqual([
      [3, false, false],
      [2, false, false],
      [1, false, true],
    ]);
    // The list says which of the mentions waits on an answer.
    await settle(name);
    expect(
      (await threadsOf(name, "person")).threads.map((t) => [
        t.subject.number,
        t.asks,
        t.answerAwaited === true,
      ]),
    ).toEqual([
      [3, "assigned", false],
      [2, "mention", false],
      [1, "mention", true],
    ]);
    await readAll();
    const one = { n: 1, read: true, asks: true, by: A.member, quoted: 1 };
    expect(await all()).toEqual([one]);
    // The Notifications page lists the same, and nothing counts as unread.
    const listed = (await threadsOf(name, "person", "?ready=true")).threads;
    expect(listed).toMatchObject([
      {
        subject: { number: 1 },
        unread: false,
        asks: "mention",
        answerAwaited: true,
      },
    ]);
    expect((await threadsOf(name, "person")).threads).toEqual([]);
    // What others write there later, read too, leaves the question and its words as they were.
    await deliver(name, {
      ...on(
        REPOS.personRepo,
        1,
        20,
        "comment",
        { comments: "2" },
        { comments: "1" },
      ),
      actor: { accountId: A.member, kind: "User", ownerId: null },
    });
    await readAll();
    // The line names whoever wrote last, who isn't the one waiting.
    const [later] = (await threadsOf(name, "person", "?ready=true")).threads;
    expect([
      later?.actor?.accountId,
      later?.asks,
      later?.answerAwaited,
    ]).toEqual([A.member, "mention", undefined]);
    expect(await all()).toEqual([one]);
    // An act of theirs that isn't writing there answers nobody; what they write there does.
    const act = (v: number, now: Record<string, string>) =>
      deliver(name, {
        ...on(REPOS.personRepo, 1, v, "comment", now),
        reason: null,
        look: true,
      });
    await act(21, { labels: "x" });
    expect(await all()).toEqual([one]);
    await act(22, { comments: "3", answer: "" });
    expect(await all()).toEqual([]);
    // Answered elsewhere (they called its goal done), read or not: only what that agent asked, and by then.
    const calledDone = (from: number, at: number, done = true) =>
      ok(
        name,
        "POST",
        "/subjects/judged",
        { kind: "service", iss: "auth", purpose: "deliver", for: "person" },
        { repoId: REPOS.personRepo, number: 1, from, at, done },
      );
    const byMember = {
      accountId: A.member,
      kind: "User",
      ownerId: null,
    } as const;
    await deliver(name, { ...comment(1, 24, true), actor: byMember });
    await settle(name);
    const asked = (await all())[0];
    expect(asked).toEqual({ ...one, read: false });
    await calledDone(A.stranger, Date.now() + fake.skew);
    await calledDone(A.member, 1);
    expect(await all()).toEqual([asked]);
    // Not yet: they've read it, and it still waits on them.
    await calledDone(A.member, Date.now() + fake.skew, false);
    expect(await all()).toEqual([one]);
    expect((await threadsOf(name, "person")).threads).toEqual([]);
    await calledDone(A.member, Date.now() + fake.skew);
    expect(await all()).toEqual([]);
    // Words for them that ask nothing are read by either, and only that agent's.
    await deliver(name, { ...comment(1, 25, false), actor: byMember });
    await settle(name);
    expect(await all()).toMatchObject([{ n: 1, read: false, asks: false }]);
    await calledDone(A.stranger, Date.now() + fake.skew, false);
    expect(await all()).toMatchObject([{ n: 1, read: false, asks: false }]);
    await calledDone(A.member, Date.now() + fake.skew, false);
    expect(await all()).toEqual([]);
    expect((await threadsOf(name, "person")).threads).toEqual([]);
    // Assigned by the same event, that still stands.
    const both = comment(1, 26, true);
    await deliver(name, {
      ...both,
      actor: byMember,
      state: {
        v: 26,
        now: { ...both.state?.now, assigned: "1" },
        was: { ...both.state?.was, assigned: "0" },
      },
    });
    // The question comes first, on Home and on Notifications, though the assignment is unread too.
    expect((await ready(name)).groups[0]?.asks).toMatchObject([
      { kind: "mention", asks: true, by: A.member },
    ]);
    await settle(name);
    expect((await threadsOf(name, "person")).threads).toMatchObject([
      { subject: { number: 1 }, asks: "mention", answerAwaited: true },
    ]);
    await calledDone(A.member, Date.now() + fake.skew);
    expect((await ready(name)).groups[0]?.asks).toMatchObject([
      { kind: "assigned", asks: false },
    ]);
    // The agent that asked has ended (githost#886): nothing waits on them, and what it wrote is still to be read. Asked by
    // somebody else since, it stands.
    const gone = (from: number) =>
      ok(
        name,
        "POST",
        "/subjects/judged",
        { kind: "service", iss: "repo", purpose: "deliver", for: "person" },
        {
          repoId: REPOS.personRepo,
          number: 1,
          from,
          at: Date.now() + fake.skew,
          done: false,
          gone: true,
        },
      );
    await deliver(name, { ...comment(1, 28, true), actor: byMember });
    await settle(name);
    await gone(A.stranger);
    expect(await all()).toMatchObject([{ asks: true }]);
    await gone(A.member);
    expect(await all()).toMatchObject([{ read: false, asks: false }]);
    // Asked again it stands again, until its author deletes it.
    await deliver(name, comment(1, 30, true));
    await readAll();
    expect(await all()).toEqual([one]);
    await deliver(name, {
      ...on(REPOS.personRepo, 1, 31, "comment", { "wrote:comment:30": "" }),
      reason: null,
      rewrite: true,
    });
    expect(await all()).toEqual([]);
    // Done puts it away, and closing it ends it.
    await deliver(name, comment(1, 40, true));
    await settle(name);
    const [t] = (await threadsOf(name, "person")).threads;
    await ok(
      name,
      "POST",
      "/threads/" + String(t?.threadId) + "/done",
      as("person"),
    );
    expect(await all()).toEqual([]);
    await deliver(name, comment(1, 50, true));
    await readAll();
    expect(await all()).toEqual([one]);
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        51,
        "state_change",
        { state: "closed" },
        { state: "open" },
      ),
    );
    await readAll();
    expect(await all()).toEqual([]);
  });

  it("leaves each assignment held from before as the rule says it is now (slots/0014)", async () => {
    const name = await fresh("person");
    const facets = {
      read: { seen: { assigned: ["1", 10, "r"] }, done: 0, ask: null },
      unread: { seen: { assigned: ["0", 9, "w"] }, done: 0, ask: "assigned" },
      mentioned: {
        seen: { assigned: ["1", 10, "r"], mention: ["", 11, "w"] },
        mention: ["c-1", 12, "mention"],
        done: 0,
        ask: "mention",
      },
      putAway: {
        seen: { assigned: ["1", 10, "r"] },
        mention: ["c-1", 12, "mention"],
        done: 12,
        ask: null,
      },
    };
    const rows = Object.values(facets);
    for (const n of rows.keys())
      await deliver(
        name,
        on(
          REPOS.personRepo,
          n + 1,
          10,
          "assign",
          { assigned: "1" },
          { assigned: "0" },
        ),
      );
    await settle(name);
    const held = await runInDurableObject(
      stubOf(name),
      (_d: InboxDomain, state) => {
        const { sql } = state.storage;
        const at = (n: number): string =>
          String(REPOS.personRepo) + "|PullRequest|" + String(n + 1);
        for (const [n, r] of rows.entries())
          sql.exec(
            "UPDATE slots SET seen_facets = ?, now_facets = ?, ask_done = ?, ask = 'assigned', ask_at = 5 WHERE key = ?",
            JSON.stringify(r.seen),
            JSON.stringify({
              assigned: ["1", 10, "assign"],
              ...("mention" in r ? { mention: r.mention } : {}),
            }),
            r.done,
            at(n),
          );
        sql.exec(assignedRead);
        return rows.map((_, n) => {
          const row = sql
            .exec<{
              seen: string;
              now: string;
              ask: string | null;
              ask_at: number | null;
              ask_done: number;
            }>(
              "SELECT seen_facets AS seen, now_facets AS now, ask, ask_at, ask_done FROM slots WHERE key = ?",
              at(n),
            )
            .one();
          return {
            ask: row.ask,
            at: row.ask_at,
            rule: Asks.askOf({
              reason: "assign",
              subjectType: "PullRequest",
              seen: SlotsSql.heldOf(row.seen),
              now: SlotsSql.heldOf(row.now),
              done: row.ask_done,
            }),
          };
        });
      },
    );
    expect(held).toEqual(
      rows.map(({ ask }) => ({ ask, at: ask === null ? null : 5, rule: ask })),
    );
  });

  it("still answers what was asked on an issue once it's been read, though it's no longer ready (githost#666)", async () => {
    const name = await fresh("person");
    const words = (at: number, passage: string): string =>
      JSON.stringify({
        by: A.member,
        at,
        words: "w",
        more: false,
        passages: [passage],
      });
    const at = (n: number): string =>
      `/asked?on=${String(REPOS.personRepo)}.PullRequest.${String(n)}`;
    const asked = async (path: string): Promise<unknown> =>
      ok(name, "GET", path, as("person"));
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        10,
        "mention",
        {
          mention: "1",
          "wrote:comment:1": words(1, "@mona which one?"),
        },
        { mention: "0", "wrote:comment:1": "" },
      ),
    );
    const there = {
      messages: [],
      asked: [
        {
          repoId: REPOS.personRepo,
          type: "PullRequest",
          number: 1,
          mentions: [
            {
              by: A.member,
              passages: ["@mona which one?"],
              wrote: { what: "comment", id: 1 },
              whole: { text: "w", paragraphs: 1 },
            },
          ],
          over: null,
        },
      ],
    };
    expect(kinds(await ready(name))).toEqual(["mention:1"]);
    expect(await asked(at(1))).toEqual(there);
    await settle(name);
    const id = (await threadsOf(name, "person")).threads[0]?.threadId;
    await ok(name, "POST", "/threads/" + String(id) + "/read", as("person"));
    expect(kinds(await ready(name))).toEqual([]);
    expect(await asked(at(1))).toEqual(there);
    // Asked there, then written to again by the same one: the question comes first (githost#886).
    const more = (v: number, passage: string, answer: Record<string, string>) =>
      deliver(name, {
        ...on(
          REPOS.personRepo,
          1,
          v,
          "mention",
          {
            mention: String(v),
            ["wrote:comment:" + String(v)]: words(v, passage),
            ...answer,
          },
          { mention: "0", ["wrote:comment:" + String(v)]: "" },
        ),
        actor: { accountId: A.member, kind: "User", ownerId: null },
      });
    await more(20, "@mona feet or meters?", { answer: "wrote:comment:20" });
    await more(21, "@mona both fit.", {});
    const first = async () => {
      const a = (await ok(
        name,
        "GET",
        at(1),
        as("person"),
      )) as Inbox.AskedAnswer;
      return {
        words: a.asked[0]?.mentions[0]?.passages[0],
        over: a.asked[0]?.over ?? null,
        overFor: a.asked[0]?.overFor,
      };
    };
    expect(await first()).toEqual({
      words: "@mona feet or meters?",
      over: null,
      overFor: undefined,
    });
    // Closed without an answer, never opened: nobody waits on them from then on.
    const closedAt = Date.now() + fake.skew;
    await ok(
      name,
      "POST",
      "/subjects/judged",
      { kind: "service", iss: "repo", purpose: "deliver", for: "person" },
      {
        repoId: REPOS.personRepo,
        number: 1,
        from: A.member,
        at: closedAt,
        done: false,
        gone: true,
        closed: true,
      },
    );
    // That one's alone, and they wrote nothing there, so nothing says that they did.
    const { over, overFor } = await first();
    expect(over).toBeNull();
    expect(overFor).toEqual({ by: A.member, at: closedAt, answered: false });
    expect(kinds(await ready(name))).toEqual([]);
    // Nothing for a subject it has no row for. Only the owner reads it: to anyone else there's no Inbox here.
    expect(await asked(at(2))).toEqual({ messages: [], asked: [] });
    expect((await call(name, "GET", at(1), as("stranger"))).status).toBe(404);
    expect(
      (await call(name, "GET", "/asked?on=1.Commit.2", as("person"))).status,
    ).toBe(400);
  });

  it("asks an organization's invitation by name, not as something gone wrong", async () => {
    const name = await fresh("person");
    const own = (
      event: string,
      reason: Inbox.Delivery["reason"],
      type: Inbox.Delivery["subject"]["type"],
      at: number,
    ) =>
      deliver(name, {
        ...delivery(0, { event }),
        reason,
        repo: null,
        subject: { type, title: event, url: "https://githost.test/x" },
        at,
      });
    await own("notice", "budget", "AccountNotice", 1_700_000_000_000);
    await own(
      "invited",
      "invitation",
      "OrganizationInvitation",
      1_700_000_000_001,
    );
    await settle(name);
    const said = async (query = "") =>
      (await ready(name, query)).groups.map((g) => [
        g.kind,
        g.asks.map((x) => x.subject.title),
        g.more,
      ]);
    expect(await said()).toEqual([
      ["invitation", ["invited"], false],
      ["failed", ["notice"], false],
    ]);
    expect(await said("?kinds=invitation")).toEqual([
      ["invitation", ["invited"], false],
    ]);
    expect(await said("?limit=1")).toEqual([
      ["invitation", ["invited"], false],
    ]);
    expect((await ready(name, "?limit=1")).more).toBe(true);
  });

  it("marks an invitation read once it's answered or runs out, looked at or not, and leaves one made again since (githost#388)", async () => {
    const name = await fresh("person");
    const invited = (v: number, ask: "0" | "1"): Inbox.Delivery => ({
      ...delivery(0, { event: "invitation-1-" + ask + ":" + String(v) }),
      repo: null,
      subject: {
        type: "OrganizationInvitation",
        title: ask === "1" ? "Invitation to join harbor" : "",
        url: "https://githost.test/api/v3/user/memberships/orgs/harbor",
      },
      reason: ask === "1" ? "invitation" : null,
      actor: null,
      state: { v, now: { ask }, was: ask === "1" ? { ask: "0" } : {} },
      ...(ask === "1" ? {} : { quiet: true }),
    });
    await deliver(name, invited(10, "1"));
    await settle(name);
    expect(await unread(name, "person")).toBe(1);
    await deliver(name, invited(20, "0"));
    expect(kinds(await ready(name))).toEqual([]);
    expect(await unread(name, "person")).toBe(0);
    // Invited again, it's told again, and the first one's end arriving late takes nothing from it.
    await deliver(name, invited(30, "1"));
    await settle(name);
    await deliver(name, invited(25, "0"));
    expect(kinds(await ready(name))).toEqual(["invitation:-"]);
    expect(await unread(name, "person")).toBe(1);
  });

  it("holds a computer's question about its transcripts until it's answered, read or not (githost#481)", async () => {
    const name = await fresh("person");
    const asked = (v: number, ask: string, quiet: boolean): Inbox.Delivery => ({
      ...delivery(0, {
        event:
          "machine/laptop-1/" + (quiet ? "answered:" + String(v) : "asked"),
      }),
      repo: null,
      subject: {
        type: "TranscriptAsk",
        id: "laptop-1",
        title: "Transcripts from Mona's laptop",
        url: "https://githost.test/settings/runners/computers/laptop-1",
      },
      reason: "transcript_ask",
      actor: null,
      state: { v, now: { ask }, was: {} },
      ...(quiet ? { quiet: true } : {}),
    });
    await deliver(name, asked(10, "1", false));
    await settle(name);
    const answer = await ready(name);
    expect(answer.groups.map((g) => [g.kind, g.repoId])).toEqual([
      ["transcripts", null],
    ]);
    expect(answer.groups[0]?.asks[0]?.subject).toMatchObject({
      type: "TranscriptAsk",
      id: "laptop-1",
      title: "Transcripts from Mona's laptop",
    });
    // Read, it still asks: only an answer settles it.
    const id = (await threadsOf(name, "person")).threads[0]?.threadId;
    await ok(name, "POST", "/threads/" + String(id) + "/read", as("person"));
    expect(kinds(await ready(name))).toEqual(["transcripts:-"]);
    // Answered: a quiet delivery takes the ask back, and nothing new is told.
    await deliver(name, asked(20, "0", true));
    expect(kinds(await ready(name))).toEqual([]);
    expect(await unread(name, "person")).toBe(0);
  });

  it("holds an agent's step until it's answered, and tells its person once the agent has stopped (githost#918)", async () => {
    const name = await fresh("person");
    const said = (
      v: number,
      ask: string,
      over: { waits?: "1" | "held"; wants?: string; step?: string } = {},
    ): Inbox.Delivery => ({
      ...delivery(0, { event: "step/" + String(v) }),
      repo: null,
      subject: {
        type: "PermissionAsk",
        id: "9",
        title: "scout asks to " + (over.wants ?? "run a command"),
        url: "https://githost.test/agents/mona/scout#question",
      },
      reason: "permission_ask",
      actor: { accountId: A.agent, kind: "Bot", ownerId: A.person },
      state: {
        v,
        now: {
          ask,
          wants: over.wants ?? "run a command",
          step: over.step ?? "make deploy",
          ...(over.step === undefined ? { why: "Puts it live" } : { why: "" }),
          waits: over.waits ?? "0",
        },
        was: {},
      },
      at: v,
      ...(over.waits === undefined ? { quiet: true } : {}),
    });
    const steps = async () =>
      (await ready(name)).groups.flatMap((g) => g.asks.map((a) => a.step));
    /** The tables of this Inbox with `words` anywhere in a row. */
    const holds = async (inbox: string, words: string): Promise<string[]> =>
      await runInDurableObject(
        env.InboxDomain.getByName(inbox),
        (_i, state) => {
          const { sql } = state.storage;
          return sql
            .exec<{ name: string }>(
              "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'",
            )
            .toArray()
            .map((t) => t.name)
            .filter((table) =>
              JSON.stringify(
                sql.exec('SELECT * FROM "' + table + '"').toArray(),
              ).includes(words),
            );
        },
      );
    // Asked while the agent goes on: it's on the list, and nobody is told.
    await deliver(name, said(10, "1"));
    await settle(name);
    expect(kinds(await ready(name))).toEqual(["permission:-"]);
    expect((await ready(name)).groups[0]?.asks[0]?.by).toBe(A.agent);
    expect(await steps()).toEqual([
      {
        wants: "run a command",
        what: "make deploy",
        why: "Puts it live",
        waits: false,
        held: false,
      },
    ]);
    expect(await unread(name, "person")).toBe(0);
    // Its next one, in the same place.
    await deliver(
      name,
      said(20, "1", { wants: "change a file", step: "notes.md" }),
    );
    const [next] = (await ready(name)).groups[0]?.asks ?? [];
    expect(next?.subject.title).toBe("scout asks to change a file");
    expect(next?.step?.what).toBe("notes.md");
    // The agent has stopped with it open: now its person hears, and reading that ends nothing.
    await deliver(
      name,
      said(30, "1", { wants: "change a file", step: "notes.md", waits: "1" }),
    );
    await settle(name);
    expect(await unread(name, "person")).toBe(1);
    const id = (await threadsOf(name, "person")).threads[0]?.threadId;
    await ok(name, "POST", "/threads/" + String(id) + "/read", as("person"));
    expect(await steps()).toEqual([
      {
        wants: "change a file",
        what: "notes.md",
        why: "",
        waits: true,
        held: false,
      },
    ]);
    // Claude Code stands still for one (githost#841).
    await deliver(name, said(33, "1", { waits: "held" }));
    expect(await steps()).toEqual([
      {
        wants: "run a command",
        what: "make deploy",
        why: "Puts it live",
        waits: true,
        held: true,
      },
    ]);
    // Answered, and the asking that comes late opens nothing again. The step's words are nowhere here any more.
    expect(await holds(name, "notes.md")).not.toEqual([]);
    await deliver(name, said(40, "0", { wants: "", step: "" }));
    expect(await holds(name, "notes.md")).toEqual([]);
    expect(await holds(name, "make deploy")).toEqual([]);
    await deliver(name, said(35, "1"));
    expect(kinds(await ready(name))).toEqual([]);
    expect(await unread(name, "person")).toBe(0);
    // Over before the asking arrives.
    const other = await fresh("person");
    await deliver(other, said(20, "0"));
    await deliver(other, said(10, "1"));
    expect(kinds(await ready(other))).toEqual([]);
  });

  it("holds an invitation until it's answered, taken back or runs out, read or not (githost#388)", async () => {
    const name = await fresh("person");
    const said = (org: boolean, v: number, ask: string): Inbox.Delivery => ({
      ...delivery(0, { event: "i" + String(org) + String(v) }),
      repo: org
        ? null
        : { repoId: 7431, tenantId: A.stranger, visibility: "private" },
      subject: org
        ? {
            type: "OrganizationInvitation",
            title: "Invitation to join octo-org",
            url: "https://githost.test/api/v3/user/memberships/orgs/octo-org",
          }
        : {
            type: "RepositoryInvitation",
            title: "Invitation to join mona/den",
            url: "https://githost.test/api/v3/user/repository_invitations/1",
          },
      reason: ask === "1" ? "invitation" : null,
      actor: null,
      state: { v, now: { ask }, was: { ask: "0" } },
      ...(ask === "1" ? {} : { quiet: true }),
    });
    for (const org of [true, false]) {
      await deliver(name, said(org, 10, "1"));
      await settle(name);
      const there = kinds(await ready(name));
      expect(there).toHaveLength(1);
      expect(there[0]).toMatch(/^invitation:/);
      expect(await unread(name, "person")).toBe(1);
      const id = (await threadsOf(name, "person")).threads[0]?.threadId;
      await ok(name, "POST", "/threads/" + String(id) + "/read", as("person"));
      expect(kinds(await ready(name))).toEqual(there);
      await deliver(name, said(org, 20, "0"));
      expect(kinds(await ready(name))).toEqual([]);
      expect(await unread(name, "person")).toBe(0);
      // Asked again after it ended, they hear of it again.
      await deliver(name, said(org, 30, "1"));
      await settle(name);
      expect(kinds(await ready(name))).toEqual(there);
      expect(await unread(name, "person")).toBe(1);
      // Over before they looked: nothing is left to read.
      await deliver(name, said(org, 40, "0"));
      expect(await unread(name, "person")).toBe(0);
    }
  });

  it("holds a person's own pull request while the move is theirs, and rings for none of it (githost#388)", async () => {
    const name = await fresh("person");
    const yours = (v: number, move: string): Inbox.Delivery => ({
      ...on(REPOS.personRepo, 1, v, "author", { yours: move }),
      reason: null,
      actor: null,
      quiet: true,
    });
    await deliver(
      name,
      on(REPOS.personRepo, 1, 10, "author", { changes: "r-1" }),
    );
    await deliver(name, yours(10, "changes"));
    await settle(name);
    const id = (await threadsOf(name, "person")).threads[0]?.threadId;
    await ok(name, "POST", "/threads/" + String(id) + "/read", as("person"));
    // Read, it's still theirs to do; answered, it isn't.
    expect(kinds(await ready(name))).toEqual(["changes:1"]);
    await deliver(name, yours(11, ""));
    expect(kinds(await ready(name))).toEqual([]);
    await deliver(name, yours(12, "approved"));
    expect(kinds(await ready(name))).toEqual(["approved:1"]);
    await settle(name);
    expect(await unread(name, "person")).toBe(0);
    // Merged, there's nothing left to do.
    await deliver(
      name,
      on(REPOS.personRepo, 1, 13, "state_change", { state: "merged" }),
    );
    expect(kinds(await ready(name))).toEqual([]);
  });

  it("says who asked, whoever moved it since (githost#388)", async () => {
    const name = await fresh("person");
    const by = async (): Promise<unknown[]> =>
      (await ready(name)).groups.flatMap((g) =>
        g.asks.map((x) => [x.kind, x.by]),
      );
    const said = (
      v: number,
      reason: Inbox.Reason,
      now: Record<string, string>,
      who: number | null,
      quiet = false,
    ): Inbox.Delivery => ({
      ...on(REPOS.personRepo, 1, v, reason, now),
      actor:
        who === null ? null : { accountId: who, kind: "User", ownerId: null },
      ...(quiet ? { reason: null, quiet: true } : {}),
    });
    await deliver(
      name,
      said(10, "review_requested", { review: "1" }, A.stranger),
    );
    expect(await by()).toEqual([["review", A.stranger]]);
    // Someone else's words, and its turn passing to its author and back, change nothing of who asked.
    await deliver(name, said(11, "comment", { comments: "c-1" }, A.member));
    await deliver(name, said(12, "comment", { turn: "0" }, null, true));
    expect(await by()).toEqual([]);
    await deliver(name, said(13, "comment", { turn: "1" }, null, true));
    expect(await by()).toEqual([["review", A.stranger]]);
    // Asked again by someone else, it's theirs.
    await deliver(
      name,
      said(14, "review_requested", { review: "1" }, A.member),
    );
    expect(await by()).toEqual([["review", A.member]]);
    // Their own pull request: whose review stands, told quietly, as a second one takes over from the first.
    await deliver(name, said(15, "review_requested", { review: "0" }, null));
    for (const [v, who] of [
      [16, A.stranger],
      [17, A.member],
    ] as const) {
      await deliver(name, said(v, "author", { yours: "changes" }, who, true));
      expect(await by()).toEqual([["changes", who]]);
    }
  });

  it("lists what asks them, whatever its kind, the newest first, and nothing they're only in", async () => {
    const name = await fresh("person");
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        10,
        "review_requested",
        { review: "1" },
        { review: "0" },
      ),
    );
    await deliver(
      name,
      on(REPOS.personRepo, 2, 11, "mention", { mention: "c-1" }),
    );
    await deliver(
      name,
      on(
        REPOS.personRepo,
        3,
        12,
        "subscribed",
        { comments: "1" },
        { comments: "0" },
      ),
    );
    await deliver(
      name,
      on(REPOS.personRepo, 4, 13, "approval_requested", {
        "approval:.github/workflows/ci.yml": "waiting",
      }),
    );
    await deliver(
      name,
      delivery(9, {
        event: "notice-9",
        reason: "account",
        repo: null,
        actor: null,
        subject: {
          type: "AccountNotice",
          title: "An agent stopped",
          url: "/agents/a",
        },
      }),
    );
    await settle(name);
    const got = await ready(name);
    expect(kinds(got)).toEqual([
      "approval:4",
      "mention:2",
      "review:1",
      "failed:-",
    ]);
    expect(got.more).toBe(false);
    // Only what was asked of them by name, as Home asks.
    expect(kinds(await ready(name, "?kinds=review,mention"))).toEqual([
      "mention:2",
      "review:1",
    ]);
    // No age unless asked for.
    expect(got.groups[1]?.asks[0]?.at).toBeUndefined();
    expect((await ready(name, "?times=1")).groups[1]?.asks[0]?.at).toBeTypeOf(
      "number",
    );
  });

  it("keeps a review request read, drops a mention read, and brings back only what's asked after Done", async () => {
    const name = await fresh("person");
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        10,
        "review_requested",
        { review: "1" },
        { review: "0" },
      ),
    );
    await deliver(
      name,
      on(REPOS.personRepo, 2, 11, "mention", { mention: "c-1" }),
    );
    await settle(name);
    const threads = (await threadsOf(name, "person", "?all=true")).threads;
    const of = (n: number) =>
      threads.find((t) => t.subject.number === n)?.threadId ?? 0;
    for (const n of [1, 2])
      await ok(
        name,
        "POST",
        "/threads/" + String(of(n)) + "/read",
        as("person"),
      );
    expect(kinds(await ready(name))).toEqual(["review:1"]);
    await ok(name, "POST", "/threads/" + String(of(1)) + "/done", as("person"));
    expect(kinds(await ready(name))).toEqual([]);
    // A comment isn't asking again; a new request is.
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        20,
        "subscribed",
        { comments: "2" },
        { comments: "1" },
      ),
    );
    await settle(name);
    expect(kinds(await ready(name))).toEqual([]);
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        30,
        "review_requested",
        { review: "1" },
        { review: "0" },
      ),
    );
    await settle(name);
    expect(kinds(await ready(name))).toEqual(["review:1"]);
    // Their own review answers it: the look a review gives them says so (notify-record's stateOf).
    await deliver(name, {
      ...on(
        REPOS.personRepo,
        1,
        35,
        "review_requested",
        { review: "0" },
        { review: "1" },
      ),
      look: true,
    });
    expect(kinds(await ready(name))).toEqual([]);
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        36,
        "review_requested",
        { review: "1" },
        { review: "0" },
      ),
    );
    await settle(name);
    expect(kinds(await ready(name))).toEqual(["review:1"]);
    // Closing it ends the ask; nobody has to read it.
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        40,
        "subscribed",
        { state: "closed" },
        { state: "open" },
      ),
    );
    await settle(name);
    expect(kinds(await ready(name))).toEqual([]);
  });

  it("brings back a review put away with Done when it's withdrawn and asked again at once, and stays silent where it wasn't put away", async () => {
    const asked = (v: number, review: "0" | "1") =>
      on(
        REPOS.personRepo,
        1,
        v,
        "review_requested",
        { review },
        { review: review === "1" ? "0" : "1" },
      );
    for (const done of [true, false]) {
      const name = await fresh("person");
      await deliver(name, asked(10, "1"));
      await settle(name);
      const [thread] = (await threadsOf(name, "person")).threads;
      await ok(
        name,
        "POST",
        "/threads/" + String(thread?.threadId) + (done ? "/done" : "/read"),
        as("person"),
      );
      await deliver(name, asked(11, "0"));
      expect(kinds(await ready(name))).toEqual([]);
      await deliver(name, asked(12, "1"));
      expect(kinds(await ready(name))).toEqual(["review:1"]);
      await settle(name);
      expect(kinds(await ready(name))).toEqual(["review:1"]);
      expect(
        (await threadsOf(name, "person")).threads.map((t) => [
          t.subject.number,
          t.reason,
        ]),
      ).toEqual(done ? [[1, "review_requested"]] : []);
    }
  });

  it("offers a review only while it's their move, and tells them nothing when that changes", async () => {
    const name = await fresh("person");
    const ask = (v: number) =>
      on(
        REPOS.personRepo,
        1,
        v,
        "review_requested",
        { review: "1" },
        { review: "0" },
      );
    const turn = (v: number, value: string, n = 1): Inbox.Delivery => ({
      ...on(REPOS.personRepo, n, v, "subscribed", { turn: value }),
      reason: null,
      actor: null,
      quiet: true,
    });
    await deliver(name, ask(10));
    await settle(name);
    const before = await threadsOf(name, "person", "?all=true");
    await deliver(name, turn(11, "0"));
    expect(kinds(await ready(name))).toEqual([]);
    await deliver(name, turn(12, "1"));
    expect(kinds(await ready(name))).toEqual(["review:1"]);
    // One that arrives late changes nothing; two with no event between them, the later holds.
    await deliver(name, turn(11, "0"));
    expect(kinds(await ready(name))).toEqual(["review:1"]);
    await deliver(name, turn(12, "0"));
    expect(kinds(await ready(name))).toEqual([]);
    await settle(name);
    // Its thread changes only in saying so, and isn't listed as ready.
    expect(await threadsOf(name, "person", "?all=true")).toEqual({
      ...before,
      threads: before.threads.map((t) => ({
        ...t,
        waits: true,
        asks: undefined,
        askedAt: undefined,
      })),
    });
    expect((await threadsOf(name, "person", "?ready=true")).threads).toEqual(
      [],
    );
    // Asked again, whose move it was for the last request says nothing of this one.
    await deliver(name, ask(20));
    expect(kinds(await ready(name))).toEqual(["review:1"]);
    await deliver(name, turn(20, "0"));
    expect(kinds(await ready(name))).toEqual([]);
    // Asked on a draft: they hear of it, and it isn't theirs to do until it's ready.
    await settle(name);
    expect(
      (await threadsOf(name, "person", "")).threads.map((t) => [
        t.reason,
        t.unread,
        t.waits,
      ]),
    ).toEqual([["review_requested", true, true]]);
    // Put away, the author's answer doesn't bring it back: only asking again does.
    await deliver(name, turn(21, "1"));
    expect(kinds(await ready(name))).toEqual(["review:1"]);
    expect(
      (await threadsOf(name, "person", "?ready=true")).threads.map(
        (t) => t.waits,
      ),
    ).toEqual([undefined]);
    const id = (await threadsOf(name, "person", "?all=true")).threads[0]
      ?.threadId;
    await ok(name, "POST", "/threads/" + String(id) + "/done", as("person"));
    await deliver(name, turn(22, "0"));
    await deliver(name, turn(23, "1"));
    expect(kinds(await ready(name))).toEqual([]);
    await deliver(name, ask(24));
    await settle(name);
    expect(kinds(await ready(name))).toEqual(["review:1"]);
    // Nothing is kept of a pull request they hold nothing about.
    await deliver(name, turn(30, "1", 2));
    expect(kinds(await ready(name))).toEqual(["review:1"]);
    expect(
      (await threadsOf(name, "person", "?all=true")).threads.filter(
        (t) => t.subject.number === 2,
      ),
    ).toEqual([]);
  });

  it("lists an assignment as ready only while it asks something, and an agent hears of it as soon as ever", async () => {
    const name = await fresh("person");
    const threads = async () =>
      (await threadsOf(name, "person", "")).threads.map((t) => [
        t.subject.number,
        t.reason,
        t.unread,
        t.waits,
        t.asks,
      ]);
    for (const n of [1, 2])
      await deliver(
        name,
        on(
          REPOS.personRepo,
          n,
          10 + n,
          "assign",
          { assigned: "1" },
          { assigned: "0" },
        ),
      );
    await settle(name);
    expect(kinds(await ready(name)).toSorted()).toEqual([
      "assigned:1",
      "assigned:2",
    ]);
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        20,
        "state_change",
        { state: "closed" },
        { state: "open" },
      ),
    );
    await settle(name);
    expect(kinds(await ready(name))).toEqual(["assigned:2"]);
    // Somebody writes on one they assigned themselves, which asked nothing of them.
    await deliver(
      name,
      on(
        REPOS.personRepo,
        3,
        30,
        "assign",
        { comments: "1" },
        { comments: "0" },
      ),
    );
    await settle(name);
    // Each is still unread and none waits for later: how soon an agent hears it is its reason's.
    expect(
      (await threads()).toSorted(([a], [b]) => Number(a) - Number(b)),
    ).toEqual([
      [1, "assign", true, undefined, undefined],
      [2, "assign", true, undefined, "assigned"],
      [3, "assign", true, undefined, undefined],
    ]);
    expect(
      (await threadsOf(name, "person", "?ready=true")).threads.map(
        (t) => t.subject.number,
      ),
    ).toEqual([2]);
  });

  it("asks for a review again when the author answers the one they gave, quietly, until they're asked by name", async () => {
    const turn = (v: number, value: string): Inbox.Delivery => ({
      ...on(REPOS.personRepo, 1, v, "subscribed", { turn: value }),
      reason: null,
      actor: null,
      quiet: true,
    });
    const ask = (v: number) =>
      on(
        REPOS.personRepo,
        1,
        v,
        "review_requested",
        { review: "1" },
        { review: "0" },
      );
    /** Their own review: a look, which answers the request. */
    const gave = (v: number): Inbox.Delivery => ({
      ...on(
        REPOS.personRepo,
        1,
        v,
        "comment",
        { review: "0", changes: "r" + String(v) },
        { review: "1", changes: "" },
      ),
      reason: null,
      look: true,
    });
    for (const done of [false, true]) {
      const name = await fresh("person");
      const putAway = async () => {
        const id = (await threadsOf(name, "person", "?all=true")).threads[0]
          ?.threadId;
        await ok(
          name,
          "POST",
          "/threads/" + String(id) + "/done",
          as("person"),
        );
      };
      await deliver(name, ask(10));
      await settle(name);
      await deliver(name, gave(11));
      await deliver(name, turn(11, "0"));
      expect(kinds(await ready(name))).toEqual([]);
      if (done) await putAway();
      await deliver(name, turn(12, "1"));
      expect(kinds(await ready(name))).toEqual(["review:1"]);
      // It says why it's back, and not that somebody asks for a first one (githost#157).
      const replied = async () =>
        (await ready(name)).groups[0]?.asks[0]?.replied;
      expect(await replied()).toBe(true);
      // It's only what's ready that changes: nothing rings.
      await settle(name);
      expect((await threadsOf(name, "person")).threads).toEqual([]);
      // It follows whose move it is like any other.
      await deliver(name, turn(13, "0"));
      expect(kinds(await ready(name))).toEqual([]);
      await deliver(name, turn(14, "1"));
      expect(kinds(await ready(name))).toEqual(["review:1"]);
      // Asked by name, it rings.
      await deliver(name, ask(20));
      await settle(name);
      expect(kinds(await ready(name))).toEqual(["review:1"]);
      expect(await replied()).toBeUndefined();
      expect(
        (await threadsOf(name, "person")).threads.map((t) => t.reason),
      ).toEqual(["review_requested"]);
      // Given again, it ends again.
      await deliver(name, gave(21));
      expect(kinds(await ready(name))).toEqual([]);
    }
  });

  it("asks nothing of someone who reviewed unasked when the author answers", async () => {
    const name = await fresh("person");
    const turn = (n: number, v: number): Inbox.Delivery => ({
      ...on(REPOS.personRepo, n, v, "subscribed", { turn: "1" }),
      reason: null,
      actor: null,
      quiet: true,
    });
    await deliver(name, on(REPOS.personRepo, 1, 10, "comment", { title: "a" }));
    await settle(name);
    await deliver(name, {
      ...on(
        REPOS.personRepo,
        1,
        11,
        "comment",
        { review: "0" },
        { review: "1" },
      ),
      reason: null,
      look: true,
    });
    await deliver(name, turn(1, 12));
    expect(kinds(await ready(name))).toEqual([]);
  });

  /** `n` review requests in one repository, each asked after the one before, from version `v`. */
  const reviews = async (
    name: string,
    repoId: number,
    n: number,
    v: number,
  ): Promise<void> => {
    for (let i = 1; i <= n; i++)
      await deliver(
        name,
        on(
          repoId,
          i,
          v + i,
          "review_requested",
          { review: "1" },
          { review: "0" },
        ),
      );
  };

  it("holds 3 of a kind in one repository and 20 in all, the newest asked first, reading whole only what it shows", async () => {
    const name = await fresh("person");
    // 30 review requests in one repository, and one mention in each of 30 others, asked since.
    await reviews(name, REPOS.personRepo, 30, 100);
    for (let r = 1; r <= 30; r++)
      await deliver(
        name,
        on(9000 + r, 1, 200 + r, "mention", { mention: "c-" + String(r) }),
      );
    await settle(name);
    const got = await ready(name);
    expect(got.groups.map((g) => g.repoId)).toEqual(
      Array.from({ length: 20 }, (_, i) => 9030 - i),
    );
    expect(got.more).toBe(true);
    // An index entry for each that waits, and two rows for each shown.
    const used = await rowsOf(stubOf(name), () => ready(name));
    expect(used.read).toBeLessThanOrEqual(130);
    expect(used.written).toBe(0);
    // One kind alone: its newest three, and a word that there are more there and nowhere else.
    const only = await ready(name, "?kinds=review");
    expect(kinds(only)).toEqual(["review:30", "review:29", "review:28"]);
    expect([only.groups[0]?.more, only.more]).toEqual([true, false]);
    // A group is shown where its newest comes.
    await deliver(
      name,
      on(9001, 2, 300, "review_requested", { review: "1" }, { review: "0" }),
    );
    expect(kinds(await ready(name, "?limit=2"))).toEqual([
      "review:2",
      "mention:1",
    ]);
  });

  it("shows another kind past a hundred newer asks in one repository, and says when an older one may be left out", async () => {
    const name = await fresh("person");
    await deliver(name, on(9001, 1, 10, "mention", { mention: "c-1" }));
    await reviews(name, 9002, 1, 20);
    await reviews(name, REPOS.personRepo, 99, 100);
    await settle(name);
    const all = await ready(name);
    expect(kinds(all)).toEqual([
      "review:99",
      "review:98",
      "review:97",
      "review:1",
      "mention:1",
    ]);
    expect([all.groups[0]?.more, all.more]).toEqual([true, false]);
    // One more, and the older review elsewhere is past what a read looks at: it says it isn't everything.
    await deliver(
      name,
      on(
        REPOS.personRepo,
        100,
        300,
        "review_requested",
        { review: "1" },
        { review: "0" },
      ),
    );
    const got = await ready(name);
    expect(kinds(got)).toEqual([
      "review:100",
      "review:99",
      "review:98",
      "mention:1",
    ]);
    expect(got.more).toBe(true);
    const used = await rowsOf(stubOf(name), () => ready(name));
    expect(used.read).toBeLessThanOrEqual(130);
  });

  it("moves an ask up when it's asked again, and leaves it where it is for what others say since", async () => {
    const name = await fresh("person");
    const review = (n: number, v: number) =>
      deliver(
        name,
        on(
          REPOS.personRepo,
          n,
          v,
          "review_requested",
          { review: "1" },
          { review: "0" },
        ),
      );
    await review(1, 10);
    await review(2, 20);
    const since = async () =>
      (await ready(name, "?times=1")).groups.flatMap((g) =>
        g.asks.map((a) => [a.subject.number, a.at]),
      );
    const at = (v: number): number => 1_700_000_000_000 + v;
    expect(await since()).toEqual([
      [2, at(20)],
      [1, at(10)],
    ]);
    await deliver(
      name,
      on(
        REPOS.personRepo,
        1,
        30,
        "comment",
        { comments: "2" },
        { comments: "1" },
      ),
    );
    expect(await since()).toEqual([
      [2, at(20)],
      [1, at(10)],
    ]);
    await review(1, 40);
    expect(await since()).toEqual([
      [1, at(40)],
      [2, at(20)],
    ]);
    // Its thread says the same.
    await settle(name);
    expect(
      (await threadsOf(name, "person", "?ready=true")).threads
        .map((t) => [t.subject.number, t.asks, t.askedAt])
        .toSorted((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [1, "review", at(40)],
      [2, "review", at(20)],
    ]);
    // A mention, too: somebody mentions them again.
    const mention = (n: number, v: number) =>
      deliver(
        name,
        on(REPOS.personRepo, n, v, "mention", { mention: "c-" + String(v) }),
      );
    await mention(3, 50);
    await mention(4, 60);
    await mention(3, 70);
    expect((await since()).slice(0, 2)).toEqual([
      [3, at(70)],
      [4, at(60)],
    ]);
    // Somebody mentions them where a review is asked already: it's still the review, and it moves up.
    await mention(2, 80);
    expect((await since())[0]).toEqual([2, at(80)]);
    expect(kinds(await ready(name))[0]).toBe("review:2");
  });

  it("moves their own pull request up when a second reviewer asks for changes, which arrives quietly", async () => {
    const name = await fresh("person");
    const yours = (n: number, v: number, by: number): Inbox.Delivery => ({
      ...on(REPOS.personRepo, n, v, "subscribed", { yours: "changes" }),
      reason: null,
      actor: { accountId: by, kind: "User", ownerId: null },
      quiet: true,
    });
    for (const n of [1, 2])
      await deliver(
        name,
        on(REPOS.personRepo, n, 10 + n, "comment", { comments: "1" }),
      );
    await deliver(name, yours(1, 20, A.member));
    await deliver(name, yours(2, 21, A.member));
    const asks = async () =>
      (await ready(name)).groups.flatMap((g) =>
        g.asks.map((a) => [a.kind, a.subject.number, a.by]),
      );
    expect(await asks()).toEqual([
      ["changes", 2, A.member],
      ["changes", 1, A.member],
    ]);
    await deliver(name, yours(1, 30, A.stranger));
    expect(await asks()).toEqual([
      ["changes", 1, A.stranger],
      ["changes", 2, A.member],
    ]);
  });

  it("shows a token what it lets its holder read, at the same cost however many repositories it names", async () => {
    const name = await fresh("agent");
    const asked = (
      repoId: number,
      visibility: "private" | "public",
    ): Inbox.Delivery => ({
      ...on(
        repoId,
        1,
        10,
        "review_requested",
        { review: "1" },
        { review: "0" },
      ),
      repo: { ...personRepo, repoId, visibility },
    });
    await deliver(name, asked(778, "private"));
    await deliver(name, asked(779, "public"));
    await settle(name);
    const shown = async (
      repos: readonly number[],
      scopes: Readonly<Record<string, "read" | "write">> = {
        pull_requests: "read",
      },
    ): Promise<readonly (number | null)[]> => {
      const res = await stubOf(name).fetch("https://inbox.local/ready", {
        headers: {
          Authorization: "Bearer " + (await tokenSeal(repos, scopes, "agent")),
        },
      });
      return (await res.json<Inbox.ReadyAnswer>()).groups.map((g) => g.repoId);
    };
    expect(await shown([778])).toEqual([778]);
    expect(await shown([1])).toEqual([]);
    // A public repository it names shows whatever the permissions; a private one's takes them too.
    expect(await shown([778, 779], { contents: "write" })).toEqual([779]);
    expect(await shown([778, 779])).toEqual([779, 778]);
    const two = await rowsOf(stubOf(name), () => shown([778, 779]));
    const many = Array.from({ length: 100 }, (_, i) => 700 + i);
    expect(await shown(many)).toEqual([779, 778]);
    const hundred = await rowsOf(stubOf(name), () => shown(many));
    expect(hundred).toEqual(two);
    // Many that its permissions hold back: it opens a fixed number of them, and says it isn't everything.
    for (let r = 1; r <= 70; r++)
      await deliver(name, {
        ...asked(1000 + r, "private"),
        state: { v: 100 + r, now: { review: "1" }, was: { review: "0" } },
        at: 1_700_000_000_000 + 100 + r,
      });
    const held = Array.from({ length: 70 }, (_, i) => 1001 + i);
    const less = async (): Promise<Inbox.ReadyAnswer> => {
      const res = await stubOf(name).fetch("https://inbox.local/ready", {
        headers: {
          Authorization:
            "Bearer " +
            (await tokenSeal([779, ...held], { contents: "write" }, "agent")),
        },
      });
      return res.json<Inbox.ReadyAnswer>();
    };
    expect(await less()).toEqual({ groups: [], more: true });
    const opened = await rowsOf(stubOf(name), less);
    expect(opened.read).toBeLessThanOrEqual(120 + 72);
  });

  it("reads the live asks by their index, with no sort or scan", async () => {
    const name = await fresh("person");
    await deliver(
      name,
      on(REPOS.personRepo, 2, 11, "mention", { mention: "c-1" }),
    );
    await settle(name);
    const plans = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) =>
        [
          "SELECT key, repo_id, ask_at FROM slots INDEXED BY slots_ask WHERE ask = 'mention' ORDER BY ask_at DESC LIMIT 101",
          "SELECT key, repo_id, ask_at FROM slots INDEXED BY slots_ask WHERE ask = 'mention' AND ask_at > 5 ORDER BY ask_at DESC LIMIT 101",
        ].map((q) =>
          state.storage.sql
            .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + q)
            .toArray()
            .map((r) => r.detail),
        ),
    );
    for (const plan of plans) {
      expect(plan.join(" ")).toContain("COVERING INDEX slots_ask");
      expect(plan.join(" ")).not.toContain("TEMP B-TREE");
    }
  });
});

describe("what each of the Inbox's uses costs", () => {
  type Rows = Awaited<ReturnType<typeof rowsOf>>;
  /** A stranger's Inbox holding `n` threads, half unread, each with its slot; its name and an unread thread's id. */
  const filled = async (
    n: number,
  ): Promise<{ readonly name: string; readonly threadId: number }> => {
    const name = await fresh("stranger");
    const threadId = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state) => {
        const { sql } = state.storage;
        sql.exec(
          "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) " +
            "INSERT INTO threads (key, subject, reason, unread, updated_at) " +
            "SELECT '0|Issue|f' || n, json_object('type', 'Issue', 'title', 'f' || n, 'url', '/'), 'mention', n % 2, n FROM i",
          n,
        );
        sql.exec(
          "INSERT INTO slots (key, subject, reason, seen_facets, now_facets, at, updated_at) " +
            "SELECT key, '{}', 'mention', '{}', '{}', updated_at, updated_at FROM threads WHERE key LIKE '0|Issue|f%'",
        );
        return sql
          .exec<{ id: number }>(
            "SELECT thread_id AS id FROM threads WHERE unread = 1 ORDER BY thread_id DESC LIMIT 1",
          )
          .one().id;
      },
    );
    return { name, threadId };
  };

  /** Each use, on an Inbox: what it asks. Run once to set up what it needs, then measured. */
  type Use = {
    readonly key: string;
    readonly before?: (name: string, threadId: number) => Promise<unknown>;
    readonly run: (name: string, threadId: number) => Promise<unknown>;
  };
  const device = (name: string, id: string) =>
    ok(name, "PUT", "/devices/" + id, as("stranger"), {
      subscription: subscription("https://push.example.test/" + id),
      name: "Phone",
      quiet: null,
      renews: null,
    });
  // The message GET /messages/:messageId reads, sent in its `before`.
  let messageId = "";
  // When POST /threads/unread's `before` marked everything read, which names it.
  let readAt = 0;
  const USES: readonly Use[] = [
    { key: "GET /", run: (n) => ok(n, "GET", "/", as("stranger")) },
    {
      key: "DELETE /",
      run: (n) => ok(n, "DELETE", "/", auth("delete")),
    },
    {
      key: "POST /",
      before: (n) => ok(n, "DELETE", "/", auth("delete")),
      run: (n) =>
        ok(n, "POST", "/", auth("construct"), { accountId: A.stranger }),
    },
    {
      key: "POST /held",
      run: (n) => ok(n, "POST", "/held", repoSvc("forward")),
    },
    {
      key: "POST /answered",
      run: (n) =>
        ok(n, "POST", "/answered", repoSvc("forward"), {
          from: A.stranger,
          at: now(),
        }),
    },
    {
      key: "GET /messages/:messageId",
      before: async (n) => {
        const sent = await ok(n, "POST", "/messages", as("person"), {
          text: "A word.",
          repoId: null,
        });
        messageId =
          isObject(sent) && typeof sent.messageId === "string"
            ? sent.messageId
            : "";
      },
      run: (n) => ok(n, "GET", "/messages/" + messageId, as("person")),
    },
    { key: "GET /stats", run: (n) => ok(n, "GET", "/stats", as("stranger")) },
    {
      key: "GET /subscriptions",
      run: (n) => ok(n, "GET", "/subscriptions", as("stranger")),
    },
    {
      key: "GET /involved",
      run: (n) => ok(n, "GET", "/involved?q=report", as("stranger")),
    },
    {
      key: "GET /mutes/:kind/:key",
      before: (n) =>
        ok(
          n,
          "PUT",
          "/mutes/repo/" + String(REPOS.personRepo),
          as("stranger"),
          { label: "muted", until: null },
        ),
      run: (n) =>
        ok(n, "GET", "/mutes/repo/" + String(REPOS.personRepo), as("stranger")),
    },
    {
      key: "POST /threads/:threadId/read",
      run: (n, id) =>
        ok(n, "POST", "/threads/" + String(id) + "/read", as("stranger")),
    },
    {
      key: "POST /threads/:threadId/unread",
      before: (n, id) =>
        ok(n, "POST", "/threads/" + String(id) + "/read", as("stranger")),
      run: (n, id) =>
        ok(n, "POST", "/threads/" + String(id) + "/unread", as("stranger")),
    },
    {
      key: "POST /threads/:threadId/done",
      run: (n, id) =>
        ok(n, "POST", "/threads/" + String(id) + "/done", as("stranger")),
    },
    {
      key: "POST /subjects/read",
      run: (n) =>
        ok(n, "POST", "/subjects/read", as("stranger"), {
          subjects: [{ repoId: REPOS.personRepo, type: "Issue", number: 1 }],
          asOf: now() + 86_400_000,
          viewingUntil: now() + 60_000,
        }),
    },
    {
      key: "POST /threads/read",
      run: (n) =>
        ok(n, "POST", "/threads/read", as("stranger"), {
          lastReadAt: 1_000_000,
          repoId: null,
        }),
    },
    {
      key: "POST /threads/unread",
      // All of it read, so the page undone is a full one.
      before: async (n) => {
        const read = await ok(n, "POST", "/threads/read", as("stranger"), {
          lastReadAt: 1_000_000,
          repoId: null,
        });
        readAt = (read as Inbox.ReadAnswer).at;
        await settle(n);
      },
      run: (n) =>
        ok(n, "POST", "/threads/unread", as("stranger"), { at: readAt }),
    },
    { key: "PUT /devices/:deviceId", run: (n) => device(n, "d1") },
    {
      key: "PATCH /devices/:deviceId",
      before: (n) => device(n, "d1"),
      run: (n) =>
        ok(n, "PATCH", "/devices/d1", as("stranger"), { name: "Tablet" }),
    },
    {
      key: "POST /devices/:deviceId/test",
      before: (n) => device(n, "d1"),
      run: (n) => ok(n, "POST", "/devices/d1/test", as("stranger")),
    },
    {
      key: "DELETE /devices/:deviceId",
      before: (n) => device(n, "d1"),
      run: (n) => ok(n, "DELETE", "/devices/d1", as("stranger")),
    },
    {
      key: "POST /question-answered",
      run: (n) =>
        ok(n, "POST", "/question-answered", auth("question-answered"), {
          sessionId: "s-1",
          live: 7,
          until: now() + 30_000,
        }),
    },
    {
      key: "POST /person-said",
      run: (n) =>
        ok(n, "POST", "/person-said", auth("person-said"), {
          id: "5c8d15a04e8d25ff3c7aa",
          by: { id: A.person, login: LOGINS.person },
          text: "Allowed, once, until tomorrow: `make deploy`.",
        }),
    },
    {
      key: "POST /let-in",
      run: (n) => ok(n, "POST", "/let-in", auth("let-in")),
    },
    {
      key: "POST /let-in/messages",
      run: (n) =>
        ok(n, "POST", "/let-in/messages", auth("let-in"), {
          messages: [{ by: A.stranger, at: now() }],
        }),
    },
    {
      key: "POST /forwarded/deliveries",
      run: (n) =>
        ok(n, "POST", "/forwarded/deliveries", repoSvc("forward"), {
          deliveries: [delivery(9_001, { event: "fw1" })],
        }),
    },
  ];

  it("delivers at the same cost however many events it saw over a week ago, and forgets them a few at a time", async () => {
    const cost = async (old: number) => {
      const name = await fresh("stranger");
      await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
        state.storage.sql.exec(
          "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) " +
            "INSERT INTO seen (event, at) SELECT 'old' || n, 1 FROM i",
          old,
        );
      });
      const rows = await rowsOf(stubOf(name), () =>
        deliver(name, delivery(7, { event: "new-one" })),
      );
      const left = await runInDurableObject(
        stubOf(name),
        (_: InboxDomain, state) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM seen WHERE event LIKE 'old%'",
            )
            .one().n,
      );
      return { rows, left };
    };
    const few = await cost(100);
    const many = await cost(2_000);
    expect(many.rows).toEqual(few.rows);
    expect(few.left).toBe(98);
    // An old event delivered again counts as new: it was seen more than a week ago.
    const name = await fresh("stranger");
    await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
      state.storage.sql.exec(
        "INSERT INTO seen (event, at) VALUES ('again', 1), ('a', 1), ('b', 1)",
      );
    });
    await deliver(name, delivery(8, { event: "again" }));
    await settle(name);
    expect((await threadsOf(name, "stranger")).threads.length).toBe(1);
  });

  it("costs each use as much on a full Inbox as on a nearly empty one, within what it declares", async () => {
    fake.pushOutcome = { kind: "sent" };
    const measured: Record<string, { few: Rows; many: Rows }> = {};
    for (const use of USES) {
      const cost = async (n: number): Promise<Rows> => {
        const { name, threadId } = await filled(n);
        await use.before?.(name, threadId);
        return rowsOf(stubOf(name), () => use.run(name, threadId));
      };
      measured[use.key] = { few: await cost(100), many: await cost(2_000) };
    }
    console.log("inbox uses", JSON.stringify(measured));
    const grew = Object.entries(measured).filter(
      ([, m]) => m.many.read !== m.few.read || m.many.written !== m.few.written,
    );
    expect(grew.map(([k]) => k)).toEqual([]);
    const over = Object.entries(measured).filter(([key, m]) => {
      const rows = INBOX_ROUTES.find(
        (r) => r.method + " " + r.path === key,
      )?.rows;
      // Each use here carries one item at most (a delivery forwarded).
      return (
        rows === undefined ||
        m.many.read > rows.read + (rows.each?.read ?? 0) ||
        m.many.written > rows.written + (rows.each?.written ?? 0)
      );
    });
    expect(over.map(([k]) => k)).toEqual([]);
  });
});

describe("an issue deleted, and brought back (githost#551)", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  /** When issue 6 is deleted: a minute before the tests' clock. */
  const T = CLOCK - 60_000;
  const SECRET = "zanzibar";
  const wrote = (words: string): string =>
    JSON.stringify({
      by: A.stranger,
      at: 11_000,
      words,
      more: false,
      passages: [],
    });
  const quote = (words: string): string =>
    JSON.stringify({ from: "here", number: 2, title: "Billing", words });
  /** News of issue 6, whose title and words have SECRET in them. */
  const news = (
    over: Partial<Inbox.Delivery> & { readonly event: string },
  ): Inbox.Delivery => {
    const d = delivery(6, { at: T - 1_000, ...over });
    return {
      ...d,
      subject: { ...d.subject, title: "The " + SECRET + " leak" },
    };
  };
  /** What the repository says became of issue 6. */
  const stands = (
    how: Inbox.Stands,
    at: number,
    over: Partial<Inbox.Delivery> = {},
  ): Inbox.Delivery => {
    const d = delivery(6, {
      event: "gone." + String(at),
      reason: null,
      actor: null,
      ...over,
    });
    return { ...d, subject: { ...d.subject, title: "" }, stands: how, at };
  };

  const parsed = (v: unknown): unknown =>
    typeof v === "string" ? JSON.parse(v) : v;

  /** Every row the Inbox stores, by table, but its queue, its marks and what the gone aspect keeps. */
  const stored = (
    name: string,
    skip = /^(sqlite_|_|actor_queue|gone_|wake$|\w+_state$|streams?$)/,
  ): Promise<Record<string, unknown[]>> =>
    runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
      const { sql } = state.storage;
      const tables = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .toArray()
        .map((r) => r.name)
        .filter((t) => !skip.test(t) && !/^involved_fts_/.test(t));
      return Object.fromEntries(
        tables.flatMap((t) => {
          const rows = sql.exec("SELECT * FROM " + t).toArray();
          return rows.length === 0 ? [] : [[t, rows]];
        }),
      );
    });

  /** The agent's calls as session `id`. */
  async function session(name: string, id: string) {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: id },
    });
    const post = async (path: string): Promise<unknown> => {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + seal },
      });
      expect(res.status, path).toBeLessThan(300);
      const text = await res.text();
      return text === "" ? null : JSON.parse(text);
    };
    return {
      async take() {
        const got = (await post("/deliveries/take")) as {
          delivery: { deliveryId: string; threads: Inbox.Thread[] } | null;
        };
        return got.delivery;
      },
      ack: (id: string) => post("/deliveries/" + id + "/ack"),
    };
  }

  /** An agent's Inbox that heard one comment on issue 6, and has another and a watch's answer waiting. */
  async function heard(): Promise<string> {
    const name = await fresh("agent");
    const said = (
      v: number,
      words: string,
      more: Record<string, string> = {},
    ) =>
      news({
        event: "r" + String(REPOS.personRepo) + "." + String(v),
        involved: {
          kind: "issue",
          key: "6",
          title: "The " + SECRET + " leak",
          authorId: A.stranger,
          updatedAt: v,
        },
        state: {
          v,
          now: {
            mention: "m" + String(v),
            ["wrote:comment:" + String(v)]: wrote(words),
            ...more,
          },
          was: { mention: "", ["wrote:comment:" + String(v)]: "" },
        },
      });
    await deliver(name, said(11, "First " + SECRET));
    await settle(name, 2 * 60_000);
    const s = await session(name, "s-1");
    const taken = await s.take();
    await s.ack(taken?.deliveryId ?? "");
    await deliver(name, said(12, "Second " + SECRET));
    await deliver(
      name,
      news({
        event: "o1",
        reason: "watch_done",
        state: {
          v: 13,
          now: {
            done: JSON.stringify({
              what: "closed",
              how: "",
              askedAt: 0,
              why: SECRET + " is safe",
            }),
          },
          was: { done: "" },
        },
      }),
    );
    await deliver(name, delivery(7, { event: "other", at: T - 1_000 }));
    await settle(name, 2 * 60_000);
    const { threads } = await threadsOf(name, "agent");
    const own = threads.find(
      (t) => t.reason === "mention" && t.subject.number === 6,
    );
    await ok(
      name,
      "PUT",
      "/mutes/thread/" + String(own?.threadId),
      as("agent"),
      { label: "The " + SECRET + " leak", until: null },
    );
    return name;
  }

  it("leaves none of its words where anybody reads, and gives back exactly what was there", async () => {
    const name = await heard();
    // One more still settling, which the mute lets go of: news after it's lifted.
    const before = await stored(name);
    expect(Object.keys(before)).toEqual(
      expect.arrayContaining([
        "involved",
        "involved_fts",
        "mutes",
        "session_acks",
        "slots",
        "threads",
      ]),
    );
    expect(JSON.stringify(before)).toContain(SECRET);
    const rows = await rowsOf(stubOf(name), () =>
      ok(name, "POST", "/forwarded/deliveries", repoSvc("forward"), {
        deliveries: [stands("deleted", T)],
      }),
    );
    console.log("an issue set aside", JSON.stringify(rows));
    const gone = await stored(name);
    expect(JSON.stringify(gone)).not.toContain(SECRET);
    expect((await threadsOf(name, "agent")).threads).toMatchObject([
      { subject: { number: 7 } },
    ]);
    expect(await (await session(name, "s-2")).take()).toMatchObject({
      threads: [{ subject: { number: 7 } }],
    });
    expect(gone.mutes).toMatchObject([{ label: "#6" }]);
    // Told again, as by way of a retired agent, it's the same.
    await deliver(name, stands("deleted", T));
    await deliver(name, stands("restored", T + 5));
    expect(await stored(name)).toEqual(before);
    await settle(name, 2 * 60_000);
    expect(await stored(name)).toEqual(before);
    expect(
      await ok(name, "GET", "/involved?q=" + SECRET, as("agent")),
    ).toMatchObject({ items: [{ key: "6" }] });
    // Once back, news of it is news.
    await ok(
      name,
      "DELETE",
      "/mutes/thread/" + String(Reflect.get(Object(before.mutes?.[0]), "key")),
      as("agent"),
    );
  });

  it("hands an agent the lines it hadn't heard once the issue is back, and wakes it for them", async () => {
    const name = await fresh("agent");
    const s = await session(name, "s-1");
    await s.take();
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: now(),
    });
    await deliver(name, news({ event: "a1", at: T - 1 }));
    await deliver(name, stands("deleted", T));
    await settle(name, 2 * 60_000);
    expect(said()).toEqual([]);
    await deliver(name, stands("restored", T + 5));
    await settle(name, 2 * 60_000);
    expect(said()).toHaveLength(1);
    expect(await (await session(name, "s-2")).take()).toMatchObject({
      threads: [{ subject: { number: 6 } }],
    });
  });

  it.each(["deleted", "purged"] as const)(
    "lets go of news from before it was %s that comes after, and takes what's newer",
    async (how) => {
      const name = await fresh("stranger");
      await deliver(name, stands(how, T));
      for (const late of [
        news({ event: "late", at: T }),
        news({
          event: "late.involved",
          at: T - 1,
          reason: null,
          involved: {
            kind: "issue",
            key: "6",
            title: "The " + SECRET + " leak",
            authorId: 1,
            updatedAt: 1,
          },
        }),
      ])
        await deliver(name, late);
      await settle(name);
      expect(JSON.stringify(await stored(name))).not.toContain(SECRET);
      expect((await threadsOf(name, "stranger")).threads).toEqual([]);
      // Its repository was brought back to an earlier time, and the issue with it.
      await deliver(name, news({ event: "newer", at: T + 1 }));
      await settle(name);
      expect((await threadsOf(name, "stranger")).threads).toHaveLength(1);
      // And an older word of what became of it changes nothing.
      await deliver(name, stands("deleted", T - 5));
      expect((await threadsOf(name, "stranger")).threads).toHaveLength(1);
    },
  );

  it("changes nothing for an acknowledgment that comes after the issue is gone, or after it's back", async () => {
    const name = await fresh("agent");
    await deliver(name, news({ event: "a1" }));
    await settle(name, 2 * 60_000);
    const s = await session(name, "s-1");
    const taken = await s.take();
    expect(taken?.threads).toHaveLength(1);
    const before = await stored(name);
    await deliver(name, stands("deleted", T));
    await s.ack(taken?.deliveryId ?? "");
    expect(JSON.stringify(await stored(name))).not.toContain(SECRET);
    await deliver(name, stands("restored", T + 5));
    expect(await stored(name)).toEqual(before);
  });

  it("keeps nothing of one deleted for good, in its rows or its search's index", async () => {
    const name = await heard();
    await deliver(name, stands("deleted", T));
    await deliver(name, stands("purged", T + 5));
    await settle(name);
    const words = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state) => {
        const { sql } = state.storage;
        return {
          kept: sql.exec("SELECT * FROM gone_rows").toArray(),
          index: sql
            .exec<{ hex: string }>(
              "SELECT hex(block) AS hex FROM involved_fts_data",
            )
            .toArray()
            .map((r) => r.hex)
            .join("\n"),
        };
      },
    );
    expect(words.kept).toEqual([]);
    expect(words.index).not.toContain(
      [...new TextEncoder().encode(SECRET)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase(),
    );
    await deliver(name, stands("restored", T + 6));
    expect(JSON.stringify(await stored(name, /^(sqlite_|_cf_)/))).not.toContain(
      SECRET,
    );
  });

  it("doesn't bring back what another issue's words said on its line", async () => {
    const name = await fresh("stranger");
    const REF = "referenced:7.2.11";
    await deliver(
      name,
      news({
        event: "x1",
        reason: "subscribed",
        state: {
          v: 1,
          now: { [REF]: quote("#6 is about the marmalade"), title: "t" },
          was: { [REF]: "", title: "" },
        },
      }),
    );
    await settle(name);
    expect(JSON.stringify(await stored(name))).toContain("marmalade");
    await deliver(name, stands("deleted", T));
    expect(JSON.stringify(await stored(name, /^(sqlite_|_cf_)/))).not.toContain(
      "marmalade",
    );
    await deliver(name, stands("restored", T + 5));
    await settle(name);
    expect((await threadsOf(name, "stranger")).threads).toMatchObject([
      { change: { items: [{ kind: "edited", field: "title" }] } },
    ]);
  });

  it("puts a line back with its repository as it is now, private since it was told", async () => {
    const name = await fresh("stranger");
    await deliver(name, news({ event: "m1" }));
    await settle(name);
    const repos = async () => {
      const rows = await stored(name);
      return [...(rows["threads"] ?? []), ...(rows["slots"] ?? [])].map((r) =>
        isObject(r) ? parsed(r["repo"]) : null,
      );
    };
    const open = { ...personRepo, visibility: "public" };
    expect(await repos()).toEqual([open, open]);
    await deliver(name, stands("deleted", T));
    const repo = { ...personRepo, visibility: "private" as const };
    await deliver(name, stands("restored", T + 5, { repo }));
    expect(await repos()).toEqual([repo, repo]);
  });

  it("takes words back from what its sessions had acknowledged seeing, however long ago", async () => {
    const name = await fresh("agent");
    const s = await session(name, "s-1");
    const REF = "referenced:7.2.11";
    const say = (v: number, now: Record<string, string>, rewrite: boolean) =>
      deliver(
        name,
        delivery(7, {
          event: "q" + String(v),
          state: {
            v,
            now,
            was: Object.fromEntries(Object.keys(now).map((k) => [k, ""])),
          },
          ...(rewrite ? { reason: null, rewrite } : {}),
        }),
      );
    await say(1, { [REF]: quote("All about the marmalade") }, false);
    for (const v of [2, 3, 4]) {
      await settle(name, 2 * 60_000);
      await s.ack((await s.take())?.deliveryId ?? "");
      await say(v, { mention: "m" + String(v) }, false);
    }
    const acks = async () => (await stored(name))["session_acks"];
    const had = (await acks())?.[0];
    expect(isObject(had) ? had["before"] : "").toContain("marmalade");
    expect(isObject(had) ? had["earlier"] : "").toContain("marmalade");
    await say(5, { [REF]: "" }, true);
    expect(await acks()).toHaveLength(1);
    expect(JSON.stringify(await stored(name, /^(sqlite_|_cf_)/))).not.toContain(
      "marmalade",
    );
  });

  it("takes the title of what blocked an issue out of the lines stored with it (migrations/gone)", async () => {
    const name = await heard();
    const was = JSON.stringify({ number: 3, title: SECRET, how: "closed" });
    const held = JSON.stringify({ unblocked: [was, 1, "assign"] });
    const before = { seen: held, delivered: null };
    const item = { kind: "unblocked", number: 3, title: SECRET, how: "closed" };
    const kept = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state) => {
        const { sql } = state.storage;
        sql.exec("DELETE FROM threads");
        sql.exec("DELETE FROM involved");
        sql.exec(
          "DELETE FROM slots WHERE json_extract(subject, '$.number') = 6",
        );
        sql.exec(
          "UPDATE slots SET subject = '{}', now_facets = ?1, seen_facets = ?1, said_facets = ?1, change = ?2",
          held,
          JSON.stringify({
            by: [],
            items: [{ kind: "mentioned" }, item],
            text: 'mentioned you, #3 "' + SECRET + '" closed',
          }),
        );
        sql.exec(
          "UPDATE session_acks SET before = ?, earlier = ?",
          JSON.stringify(before),
          JSON.stringify([
            { at: 1, fired: "a", before },
            { at: 2, fired: "b", before: { ...before, seen: "{}" } },
          ]),
        );
        sql.exec("DROP TABLE gone_issues");
        sql.exec("DROP TABLE gone_rows");
        sql.exec(goneMigration);
        return {
          slots: sql
            .exec<Record<string, string>>("SELECT * FROM slots")
            .toArray(),
          acks: sql
            .exec<Record<string, string>>("SELECT * FROM session_acks")
            .toArray(),
        };
      },
    );
    expect(JSON.stringify(kept)).not.toContain(SECRET);
    const less = JSON.stringify({
      unblocked: [JSON.stringify({ number: 3, how: "closed" }), 1, "assign"],
    });
    const { title: _title, ...left } = item;
    expect(kept.slots).toMatchObject([
      { now_facets: less, seen_facets: less, said_facets: less },
    ]);
    expect(JSON.parse(kept.slots[0]?.["change"] ?? "")).toEqual({
      by: [],
      items: [{ kind: "mentioned" }, left],
      text: "mentioned you, #3 closed",
    });
    expect(kept.acks).toHaveLength(1);
    expect(JSON.parse(kept.acks[0]?.["before"] ?? "")).toEqual({
      ...before,
      seen: less,
    });
    expect(JSON.parse(kept.acks[0]?.["earlier"] ?? "")).toEqual([
      { at: 1, fired: "a", before: { ...before, seen: less } },
      { at: 2, fired: "b", before: { ...before, seen: "{}" } },
    ]);
  });

  it("lets go of what it kept a week past the last day the issue could come back", async () => {
    const name = await heard();
    const at = now();
    await deliver(name, stands("deleted", at));
    const kept = (): Promise<number> =>
      runInDurableObject(
        stubOf(name),
        (_: InboxDomain, state) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT (SELECT COUNT(*) FROM gone_rows) + (SELECT COUNT(*) FROM gone_issues) AS n",
            )
            .one().n,
      );
    await settle(name, 91 * 86_400_000);
    expect(await kept()).toBeGreaterThan(1);
    await settle(name, 7 * 86_400_000);
    expect(await kept()).toBe(0);
  });

  it("goes from a retired agent's Inbox to the one above it, retired since too, and up to its person's", async () => {
    const person = await fresh("person");
    const above = await fresh("orgAgent");
    const agent = await fresh("agent");
    const chain = { owner: A.person, version: 1 };
    await chainOf(agent, { ...chain, chain: [A.orgAgent] });
    await chainOf(above, { ...chain, chain: [] }, "orgAgent");
    for (const [name, n] of [
      [person, 1],
      [above, 2],
      [agent, 3],
    ] as const)
      await deliver(name, news({ event: "n" + String(n) }));
    for (const name of [person, above, agent]) await settle(name);
    for (const name of [agent, above])
      await ok(name, "PUT", "/retired", auth("retire"), { at: 5 });
    fake.heirs.set(A.agent, A.person);
    fake.heirs.set(A.orgAgent, A.person);
    await deliver(agent, stands("deleted", T));
    for (const name of [person, above, agent])
      expect(JSON.stringify(await stored(name)), name).not.toContain(SECRET);
    // One that never said who's above it: whoever stands in for it hears.
    await deliver(agent, stands("restored", T + 5));
    expect((await threadsOf(person, "person")).threads).toHaveLength(1);
  });
});

describe("somebody its owner blocks (githost/githost#1176)", () => {
  /** An agent of stranger's, whose owner a sender may not know. */
  const THEIRS = 2 ** 40 + 9_176;
  const SECRET = "come to the cellar";
  const db = env.directory;
  const block = (owner: Account, who: number) =>
    db
      .prepare(
        "INSERT OR IGNORE INTO blocks (owner_id, blocked_id) VALUES (?, ?)",
      )
      .bind(A[owner], who)
      .run();

  beforeEach(async () => {
    for (const who of ["person", "stranger", "member"] as const)
      await addAccount(db, { id: A[who], login: LOGINS[who] });
    const agent = db.prepare(
      "INSERT OR REPLACE INTO agents (id, owner_id, maker_id, name, name_lc) VALUES (?, ?, ?, ?, ?)",
    );
    await db.batch([
      db.prepare("DELETE FROM blocks"),
      agent.bind(THEIRS, A.stranger, A.stranger, "crow-bot", "crow-bot"),
      agent.bind(A.agent, A.person, A.person, "mona-bot", "mona-bot"),
      // stranger made it for the organization, and has left since.
      agent.bind(A.orgAgent, A.org, A.stranger, "octo-bot", "octo-bot"),
    ]);
  });

  /** Everything this Inbox has of its lines and messages. */
  const stored = (name: string): Promise<string> =>
    runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) =>
        JSON.stringify(
          ["slots", "threads", "asks", "mention_pending", "unheard"].map((t) =>
            state.storage.sql.exec("SELECT * FROM " + t).toArray(),
          ),
        ),
    );
  const bot = { accountId: THEIRS, kind: "Bot", ownerId: null } as const;
  const member = { accountId: A.member, kind: "User", ownerId: null } as const;
  const notice = (
    event: string,
  ): Partial<Inbox.Delivery> & { event: string } => ({
    event,
    repo: null,
    subject: { type: "AccountNotice", title: SECRET, url: "/x" },
    reason: "access",
  });
  const titles = async (name: string, who: Account): Promise<string[]> =>
    (await threadsOf(name, who)).threads.map((t) => t.subject.title);

  it("tells them nothing that one or an agent of theirs does, by any door, and everything else", async () => {
    const name = await fresh("person");
    await block("person", A.stranger);
    await deliver(name, delivery(1, { event: "b1" }));
    await deliver(name, delivery(2, { event: "b2", actor: bot }));
    await deliver(name, delivery(3, notice("b3")));
    await deliver(name, delivery(4, { ...notice("b4"), quiet: true }));
    await deliver(
      name,
      delivery(5, {
        event: "b5",
        repo: null,
        subject: {
          type: "OrganizationInvitation",
          id: "5",
          title: SECRET,
          url: "/x",
        },
        reason: "invitation",
      }),
    );
    await ok(name, "POST", "/replication/deliver", repoSvc("replication"), {
      stream: { kind: "repo", id: REPOS.personRepo, epoch: 0 },
      events: [
        delivery(6, { event: "s6" }),
        delivery(7, { event: "s7", actor: member }),
        delivery(8, { event: "s8", actor: bot }),
      ].map((d, i) => ({
        type: "inbox/delivery",
        seq: i + 1,
        at: d.at,
        delivery: d,
      })),
    });
    // Passed on by the Inbox of a retired agent they stand in for.
    await ok(name, "POST", "/forwarded/deliveries", repoSvc("forward"), {
      deliveries: [
        delivery(10, { event: "f10" }),
        delivery(11, { event: "f11", actor: member }),
        delivery(12, { event: "f12", actor: bot }),
      ],
    });
    await settle(name);
    expect((await titles(name, "person")).toSorted()).toEqual([
      "Issue 11",
      "Issue 7",
    ]);
    expect(await stored(name)).not.toContain(SECRET);
    // Unblocked, what they do from then on arrives.
    await db.prepare("DELETE FROM blocks").run();
    await deliver(name, delivery(9, { event: "b9" }));
    await settle(name);
    expect((await titles(name, "person")).toSorted()).toEqual([
      "Issue 11",
      "Issue 7",
      "Issue 9",
    ]);
  });

  it("still tells them what they may do where they are, whoever changed it", async () => {
    const name = await fresh("person");
    await block("person", A.stranger);
    await deliver(name, delivery(1, { ...notice("y1"), yours: true }));
    expect(await titles(name, "person")).toEqual([SECRET]);
  });

  it("wakes an agent with a watch's answer, whoever did what it waited for, and leaves the answer in place", async () => {
    const name = await fresh("agent");
    // It takes what's its own, then sleeps: only then is an agent woken.
    await (await call(name, "POST", "/deliveries/take", as("agent"))).text();
    await block("person", A.stranger);
    fake.wakes.length = 0;
    const answer = delivery(1, { event: "done1", reason: "watch_done" });
    await deliver(name, answer);
    await deliver(name, delivery(2, { event: "other" }));
    await settle(name, 10_000);
    await settle(name, 2 * 60_000);
    expect(await titles(name, "agent")).toEqual(["Issue 1"]);
    expect(said()).toMatchObject([
      { kind: "wake", agentId: A.agent, reasons: ["watch_done"] },
    ]);
    // A person's own, from before the block.
    const own = await fresh("person");
    await db.prepare("DELETE FROM blocks").run();
    await deliver(own, answer);
    await settle(own);
    await block("person", A.stranger);
    await ok(own, "POST", "/blocked", repoSvc("deliver"));
    await settle(own);
    expect(await titles(own, "person")).toEqual(["Issue 1"]);
  });

  it("leaves a line that lists as many as it keeps, since somebody else may have written there too", async () => {
    const crows = Array.from({ length: 4 }, (_, i) => THEIRS + 1 + i);
    await db.batch(
      crows.map((id) =>
        db
          .prepare(
            "INSERT OR REPLACE INTO agents (id, owner_id, maker_id, name, name_lc) VALUES (?1, ?2, ?2, 'crow-' || ?1, 'crow-' || ?1)",
          )
          .bind(id, A.stranger),
      ),
    );
    const stranger = { ...member, accountId: A.stranger };
    const comments = async (
      name: string,
      n: number,
      by: readonly Inbox.ActorRef[],
    ): Promise<void> => {
      for (const [i, actor] of by.entries())
        await deliver(
          name,
          delivery(n, {
            event: `full-${String(n)}-${String(i)}`,
            actor,
            reason: "subscribed",
            state: {
              v: 10 * (i + 1),
              now: { comments: String(i + 1) },
              was: { comments: String(i) },
            },
          }),
        );
    };
    const agents = crows.map((accountId) => ({ ...bot, accountId }));
    const name = await fresh("person");
    // Theirs alone, and one where bee comes after five of theirs, and they write once more.
    await comments(name, 1, [stranger, ...agents.slice(0, 3)]);
    await comments(name, 2, [stranger, ...agents, member, stranger]);
    await settle(name);
    await block("person", A.stranger);
    await ok(name, "POST", "/blocked", repoSvc("deliver"));
    await settle(name);
    expect(await titles(name, "person")).toEqual(["Issue 2"]);
  });

  it("goes by the organization's list for its agent, and asks of whoever made it, who may have left", async () => {
    const name = await fresh("orgAgent");
    await chainOf(
      name,
      { owner: A.org, chain: [A.stranger], version: 1 },
      "orgAgent",
    );
    await deliver(name, delivery(1, { event: "o1" }));
    await settle(name);
    expect(await titles(name, "orgAgent")).toEqual(["Issue 1"]);
    await block("org", A.stranger);
    await deliver(name, delivery(2, { event: "o2" }));
    await call(name, "POST", "/messages", as("stranger"), {
      text: SECRET,
      repoId: null,
    }).then((r) => r.text());
    await settle(name);
    expect(await titles(name, "orgAgent")).toEqual(["Issue 1"]);
    expect(await stored(name)).not.toContain(SECRET);
  });

  it("keeps up with how a subject stands, and leaves another's news to be told", async () => {
    const name = await fresh("person");
    const said = (id: number, by: number, words: string) =>
      JSON.stringify({ by, at: 5, words, more: false, passages: [] });
    const comment = (
      n: number,
      actor: Inbox.ActorRef,
      words: string,
    ): Inbox.Delivery =>
      delivery(1, {
        event: "c" + String(n),
        actor,
        reason: "subscribed",
        state: {
          v: 10 * n,
          now: {
            comments: String(n),
            ["wrote:comment:" + String(n)]: said(n, actor.accountId, words),
          },
          was: {
            comments: String(n - 1),
            ["wrote:comment:" + String(n)]: "",
          },
        },
      });
    await block("person", A.stranger);
    const stranger = { ...member, accountId: A.stranger };
    await deliver(name, comment(1, member, "first"));
    await deliver(name, comment(2, stranger, SECRET));
    await deliver(name, comment(3, member, "third"));
    // They close it, which nobody is told, and the line that's still to come is right.
    await deliver(
      name,
      delivery(1, {
        event: "closed",
        reason: "subscribed",
        state: { v: 40, now: { state: "closed" }, was: { state: "open" } },
      }),
    );
    const slot = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) => {
        const row = state.storage.sql
          .exec<{ seen: string; now: string }>(
            "SELECT seen_facets AS seen, now_facets AS now FROM slots",
          )
          .one();
        return {
          seen: SlotsSql.heldOf(row.seen),
          now: SlotsSql.heldOf(row.now),
        };
      },
    );
    // Two comments to tell of, not three.
    expect([slot.seen["comments"]?.[0], slot.now["comments"]?.[0]]).toEqual([
      "1",
      "3",
    ]);
    expect([slot.seen["state"]?.[0], slot.now["state"]?.[0]]).toEqual([
      "closed",
      "closed",
    ]);
    expect(Object.keys(slot.now)).not.toContain("wrote:comment:2");
    await settle(name);
    expect(await unread(name, "person")).toBe(1);
    const all = await stored(name);
    expect(all).not.toContain(SECRET);
    // Their edit of words heard before the block takes the old ones back, and shows no new ones.
    await deliver(
      name,
      delivery(1, {
        event: "edit",
        reason: null,
        rewrite: true,
        state: {
          v: 50,
          now: { "wrote:comment:3": said(3, A.member, SECRET) },
          was: { "wrote:comment:3": "" },
        },
      }),
    );
    await settle(name);
    expect(await stored(name)).not.toContain(SECRET);
  });

  it("leaves what a blocked agent wrote in that agent's own record, and in nobody else's", async () => {
    const name = await fresh("orgAgent");
    await block("org", A.person);
    fake.recorded = [];
    await ok(name, "POST", "/messages", as("agent"), {
      text: SECRET,
      repoId: null,
    });
    await settle(name);
    expect(
      fake.recorded.flatMap(({ homeId, body }) =>
        body.messages.map((m) => [homeId, m.accountId, m.direction, m.text]),
      ),
    ).toEqual([[A.person, A.agent, "sent", SECRET]]);
  });

  it("puts away what already waits from them when its person blocks them, and tells nobody", async () => {
    const name = await fresh("person");
    const asks = (n: number, actor: Inbox.ActorRef): Inbox.Delivery =>
      delivery(n, {
        event: "ask" + String(n),
        actor,
        reason: "review_requested",
        state: { v: 10, now: { review: "1" }, was: { review: "0" } },
      });
    const stranger = { ...member, accountId: A.stranger };
    await deliver(name, asks(1, stranger));
    await deliver(name, asks(2, bot));
    await deliver(name, asks(3, member));
    // Somebody else has written on this one since.
    await deliver(name, asks(4, stranger));
    await deliver(
      name,
      delivery(4, {
        event: "since",
        actor: member,
        reason: "subscribed",
        state: { v: 20, now: { comments: "1" }, was: { comments: "0" } },
      }),
    );
    const sent = await ok(name, "POST", "/messages", as("stranger"), {
      text: SECRET,
      repoId: null,
    });
    const state = (): Promise<unknown> =>
      ok(
        name,
        "GET",
        "/messages/" + String(Reflect.get(Object(sent), "messageId")),
        as("stranger"),
      );
    await settle(name);
    const ready = async (): Promise<number[]> =>
      (
        (await ok(name, "GET", "/ready", as("person"))) as Inbox.ReadyAnswer
      ).groups
        .flatMap((g) => g.asks.map((a) => a.subject.number ?? 0))
        .toSorted((a, b) => a - b);
    // The three asked last, of the four.
    expect(await ready()).toEqual([2, 3, 4]);
    expect((await titles(name, "person")).length).toBe(5);
    const before = await state();
    await block("person", A.stranger);
    await ok(name, "POST", "/blocked", repoSvc("deliver"));
    await settle(name);
    expect(await ready()).toEqual([3, 4]);
    expect((await titles(name, "person")).toSorted()).toEqual([
      "Issue 3",
      "Issue 4",
    ]);
    expect(await state()).toEqual(before);
  });

  it("ends what the blocked one asked and leaves what others ask there, whoever asked last (githost#1162)", async () => {
    const asks = (n: number, v: number, actor: Inbox.ActorRef) =>
      delivery(n, {
        event: `q${String(n)}-${String(v)}`,
        actor,
        reason: "mention",
        state: {
          v,
          now: { mention: "c-" + String(v), answer: "c-" + String(v) },
          was: { mention: "", answer: "" },
        },
      });
    const name = await fresh("person");
    await deliver(name, asks(1, 10, member));
    await deliver(name, asks(1, 12, bot));
    await deliver(name, asks(2, 10, bot));
    await deliver(name, asks(2, 12, member));
    await deliver(name, asks(3, 10, bot));
    await settle(name);
    await block("person", A.stranger);
    await ok(name, "POST", "/blocked", repoSvc("deliver"));
    await settle(name);
    const { groups } = (await ok(
      name,
      "GET",
      "/ready",
      as("person"),
    )) as Inbox.ReadyAnswer;
    expect(
      groups
        .flatMap((g) => g.asks)
        .map((x) => [x.subject.number, x.by, x.others])
        .toSorted((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [1, A.member, undefined],
      [2, A.member, undefined],
    ]);
  });

  it("asks the primary whom its person blocks, when it puts away what waits", async () => {
    const name = await fresh("person");
    await deliver(name, delivery(1, { event: "p1" }));
    await settle(name);
    await block("person", A.stranger);
    // Its replicas haven't got the block yet.
    const lagging: D1Like = {
      withSession: (from) => {
        if (from !== "first-primary") throw new Error("asked a replica");
        return env.directory.withSession(from);
      },
    };
    await runInDurableObject(stubOf(name), async (d: InboxDomain) => {
      const context = d.initContext(reads(lagging));
      if (context === undefined) throw new Error("not constructed");
      await PutAwayOps.putAway(
        { context: { ...context, directory: reads(lagging) } },
        { type: "blocked/put-away", after: "" },
      );
    });
    expect(await titles(name, "person")).toEqual([]);
  });

  it("keeps a message's id and time alone, and answers its sender as one nobody has read", async () => {
    const sent = { text: SECRET, repoId: null, sentId: "s-1" };
    const answers: unknown[] = [];
    for (const blocked of [false, true]) {
      const name = await fresh("person");
      const agent = await fresh("agent");
      if (blocked) await block("person", A.stranger);
      for (const to of [name, agent]) {
        const first = await ok(to, "POST", "/messages", as("stranger"), sent);
        const again = await ok(to, "POST", "/messages", as("stranger"), sent);
        const other = await ok(to, "POST", "/messages", as("stranger"), {
          ...sent,
          text: "other words",
        });
        const id: unknown = Reflect.get(Object(first), "messageId");
        const state = await ok(
          to,
          "GET",
          "/messages/" + String(id),
          as("stranger"),
        );
        answers.push([first, again, other, { ...Object(state), sentAt: 0 }]);
        if (!blocked) continue;
        expect(await stored(to)).not.toContain(SECRET);
        const asked = await call(
          to,
          "GET",
          "/messages/" + String(id),
          as("member"),
        );
        expect(asked.status).toBe(404);
        await asked.text();
      }
      if (blocked) {
        await settle(name);
        expect(await titles(name, "person")).toEqual([]);
      }
    }
    expect(answers.slice(2)).toEqual(answers.slice(0, 2));
  });

  it("takes nothing in while it can't find out", async () => {
    const name = await fresh("person");
    const d = delivery(1, { event: "x1" });
    await runInDurableObject(stubOf(name), async (domain: InboxDomain) => {
      const { context } = domain;
      if (context === undefined) throw new Error("no context");
      const down = {
        ...context,
        directory: reads({
          withSession: () => {
            throw new Error("down");
          },
        }),
      };
      await expect(BlockedOps.among(down, [d])).rejects.toThrow();
      // Its own account's needs no asking.
      expect(
        await BlockedOps.among(down, [
          { ...d, actor: { ...member, accountId: A.person } },
        ]),
      ).toEqual(new Set());
    });
  });
});
