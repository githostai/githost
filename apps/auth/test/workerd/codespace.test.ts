// An agent's machine as GitHub's codespace (program#394): a container start leaves it a machine of its size,
// its home Tenant hears each change of it once (account/machine), and who reads one is who may open it: its
// person, never a stranger or the agent.
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as StreamOps from "../../src/stream/stream-ops.ts";
import * as TunnelToken from "../../src/session/tunnel-token.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import {
  construct,
  keeps,
  makeWorld,
  principalSeal,
  rawToken,
  sentTo,
  serviceSeal,
  stubOf,
  TOKEN,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  const made = await construct("stranger");
  if (made.status !== 201) throw new Error(await made.text());
}

const seal = (as: Named): Promise<string> => principalSeal(as, "session");

async function call(
  account: Named,
  as: Named,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + (await seal(as)) },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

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

type Cursor = ReturnType<SqlStorage["exec"]>;

/**
 * Every cursor the agent's Account makes from now on; each call sums those since the last and starts again. Its alarm is
 * held until the test is over: what a route leaves to deliver could otherwise go inside that route's own count.
 *
 * The runtime may start the object again at any time, as it has on a busy machine, and what's put on one is gone with
 * it. So each call begins on whichever object is there.
 */
async function countAgentRows(): Promise<
  () => Promise<{
    readonly read: number;
    readonly written: number;
    readonly statements: readonly string[];
  }>
> {
  const cursors: { readonly query: string; readonly cursor: Cursor }[] = [];
  const counted = new WeakSet<DurableObjectState["storage"]>();
  const count = (): Promise<void> =>
    runInDurableObject(stubOf("agent"), async (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const storage = instance.context?.storage ?? state.storage;
      if (counted.has(storage)) return;
      counted.add(storage);
      Object.defineProperty(storage, "setAlarm", {
        configurable: true,
        value: async () => {},
      });
      await storage.deleteAlarm();
      const sql = instance.context?.sql ?? state.storage.sql;
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (query: string, ...bindings: unknown[]): Cursor => {
          const cursor = exec(query, ...bindings);
          cursors.push({ query, cursor });
          return cursor;
        },
      });
    });
  await count();
  onTestFinished(async () => {
    await runInDurableObject(stubOf("agent"), async (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const storage = instance.context?.storage ?? state.storage;
      // Its own again, where it was held.
      Reflect.deleteProperty(storage, "setAlarm");
      await storage.setAlarm(Date.now());
    });
  });
  return async () => {
    const sum = cursors.reduce(
      (n, { cursor }) => ({
        read: n.read + cursor.rowsRead,
        written: n.written + cursor.rowsWritten,
      }),
      { read: 0, written: 0 },
    );
    const statements = cursors.map(
      ({ query, cursor }) =>
        `${String(cursor.rowsRead)}/${String(cursor.rowsWritten)} ${query.replace(/\s+/g, " ").trim()}`,
    );
    cursors.length = 0;
    await count();
    return { ...sum, statements };
  };
}

/** Start the agent in githost's own container, at `size`. */
async function startInContainer(size: string): Promise<void> {
  await keeps(ACCOUNTS.person);
  const started = await call("agent", "person", "POST", "/session", {
    goal: null,
    message: null,
    runner: null,
    fresh: false,
    resume: false,
    size,
  });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  expect(started.body).toMatchObject({ place: "githost" });
  await runDurableObjectAlarm(stubOf("agent"));
}

/** What the agent has told its home of its machine (account/machine), in order, each delivered now. */
async function toldHome(): Promise<unknown[]> {
  await inAccount(AGENT, (c) => StreamOps.deliverNow(c, "test"));
  return (
    await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
  ).flatMap((s) => {
    const events = field(s.body, "events");
    const list: readonly unknown[] = Array.isArray(events) ? events : [];
    return list
      .filter((e) => field(e, "type") === "account/machine")
      .map((e) => field(e, "machine"));
  });
}

/** Its runner tells its machine's state, as of `at`. */
const told = (
  state: "Queued" | "Starting" | "Available" | "Failed",
  at: number,
  idleMinutes: number | null,
): Promise<void> =>
  inAccount(AGENT, (context) => {
    context.storage.transactionSync(() => {
      SessionOps.noteMachine(context, state, at, idleMinutes);
    });
  });

/** The rows `run` reads and writes through the SQL it's given, and those of the agent's stream alone. */
function rowsOf(
  sql: SqlStorage,
  run: (sql: SqlStorage) => void,
): {
  readonly read: number;
  readonly written: number;
  readonly stream: { readonly read: number; readonly written: number };
} {
  const cursors: { rowsRead: number; rowsWritten: number }[] = [];
  const streamed: { rowsRead: number; rowsWritten: number }[] = [];
  run(
    new Proxy(sql, {
      get(target, key, receiver) {
        if (key !== "exec")
          return Reflect.get(target, key, receiver) as unknown;
        return (query: string, ...bindings: unknown[]) => {
          const cursor = target.exec(query, ...bindings);
          cursors.push(cursor);
          if (/Stream(Cursor|Event)|actor_queue/.test(query))
            streamed.push(cursor);
          return cursor;
        };
      },
    }),
  );
  return {
    read: cursors.reduce((n, c) => n + c.rowsRead, 0),
    written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
    stream: {
      read: streamed.reduce((n, c) => n + c.rowsRead, 0),
      written: streamed.reduce((n, c) => n + c.rowsWritten, 0),
    },
  };
}

describe("an agent's codespace (program#394)", () => {
  it("is its machine once it starts in a container, read only by whoever may open it", async () => {
    await world();
    await startInContainer("standard-3");
    expect(
      await inAccount(AGENT, (c) => SessionSql.selectMachine(c.sql, AGENT)),
    ).toMatchObject({
      size: "standard-3",
      state: "Starting",
      idleMinutes: null,
      repoId: null,
    });
    const own = await call("agent", "person", "GET", "/codespace");
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body).toMatchObject({
      agentId: AGENT,
      ownerId: ACCOUNTS.person,
      session: { state: "starting" },
      machine: {
        size: "standard-3",
        loginOf: null,
        repoId: null,
        state: "Starting",
      },
    });
    expect((await call("agent", "stranger", "GET", "/codespace")).status).toBe(
      404,
    );
    expect((await call("agent", "agent", "GET", "/codespace")).status).toBe(
      404,
    );
    // Its agent is starting in it: a stop never ends an agent's work.
    const stop = await call("agent", "person", "POST", "/codespace/stop");
    expect(stop.status).toBe(409);
    expect(field(stop.body, "type")).toBe("agent-working");
  });

  it("says its session waits for a place, until it has one", async () => {
    await world();
    await startInContainer("standard-2");
    const session = async (): Promise<unknown> =>
      (await call("agent", "person", "GET", "/session")).body;
    expect(await session()).not.toHaveProperty("queued");
    const at = Date.now() + 1_000;
    await told("Queued", at, null);
    expect(await session()).toMatchObject({ state: "starting", queued: true });
    // Asked for again while it waits: it still does.
    await inAccount(AGENT, ({ sql }) => {
      sql.exec(
        "UPDATE Session SET state = 'asleep' WHERE accountId = ?",
        AGENT,
      );
    });
    const woken = await call("agent", "person", "POST", "/codespace/start");
    expect(woken.status, JSON.stringify(woken.body)).toBeLessThan(300);
    expect(await session()).toMatchObject({ state: "asleep", queued: true });
    // Another session, on a computer, waits for no place, whatever its old machine still says.
    const onPlace = (place: string): Promise<void> =>
      inAccount(AGENT, ({ sql }) => {
        sql.exec(
          "UPDATE Session SET place = ? WHERE accountId = ?",
          place,
          AGENT,
        );
      });
    await onPlace("computer");
    expect(await session()).not.toHaveProperty("queued");
    await onPlace("codespace");
    await told("Starting", at + 2, null);
    expect(await session()).not.toHaveProperty("queued");
  });

  it("is told to its home once for each change", async () => {
    await world();
    await startInContainer("standard-2");
    const starting = {
      size: "standard-2",
      state: "Starting",
      idleMinutes: null,
      repoId: null,
      loginOf: null,
    };
    expect(await toldHome()).toMatchObject([starting]);
    const at = Date.now() + 1_000;
    await told("Available", at, 10);
    // The same again, and an older one arriving late: nothing is written, so nothing is told.
    await told("Available", at + 1, 10);
    await told("Starting", at - 500, null);
    const up = { ...starting, state: "Available", since: at, idleMinutes: 10 };
    expect(await toldHome()).toMatchObject([starting, up]);
    expect(
      (await call("agent", "person", "GET", "/codespace")).body,
    ).toMatchObject({ machine: up });
  });

  it("is opened only by the person whose Claude login it runs on, and its home hears whose", async () => {
    await world();
    await startInContainer("standard-2");
    await inAccount(AGENT, (c) => {
      c.storage.transactionSync(() => {
        SessionSql.setRemoteControl(c.sql, AGENT, {
          by: ACCOUNTS.stranger,
          at: Date.now(),
        });
        SessionOps.noteMachine(c, "Available", Date.now() + 1_000, 0);
      });
    });
    expect((await toldHome()).at(-1)).toMatchObject({
      state: "Available",
      loginOf: ACCOUNTS.stranger,
      idleMinutes: 0,
    });
    const one = await call("agent", "person", "GET", "/codespace");
    expect(one.status).toBe(403);
    expect(field(one.body, "type")).toBe("machine-login-person-only");
  });

  it("costs a transition 5 rows read and 2 written at the Account and its event, and the same state again 1 read", async () => {
    await world();
    await startInContainer("standard-2");
    await toldHome();
    const at = Date.now() + 1_000;
    const rows = await inAccount(AGENT, (context) => {
      const measure = (state: "Available", when: number) =>
        rowsOf(context.sql, (sql) => {
          context.storage.transactionSync(() => {
            SessionOps.noteMachine({ ...context, sql }, state, when, 10);
          });
        });
      return {
        moved: measure("Available", at),
        same: measure("Available", at + 1),
      };
    });
    console.info("codespace transition rows at the Account", rows);
    // docs/contributing/runners.md: a transition is at most 5 read and 2 written for the machine, and its event to its home
    // what §6 says one costs (its log row, and the one coalesced stream message: ≤ 10 R, ≤ 5 W while none is
    // pending). The same state again reads its row and writes nothing.
    const own = {
      read: rows.moved.read - rows.moved.stream.read,
      written: rows.moved.written - rows.moved.stream.written,
    };
    expect(own.read).toBeLessThanOrEqual(5);
    expect(own.written).toBeLessThanOrEqual(2);
    expect(rows.moved.stream.read).toBeLessThanOrEqual(10);
    expect(rows.moved.stream.written).toBeLessThanOrEqual(5);
    expect(rows.same).toMatchObject({ read: 1, written: 0 });
  });

  it("reads and writes the rows each of its routes declares", async () => {
    await world();
    await rawToken("person", "personal", "person");
    await startInContainer("standard-2");
    const live = await inAccount(AGENT, (c) =>
      SessionSql.selectLive(c.sql, AGENT),
    );
    if (live === undefined) throw new Error("no live session");
    for (const [seq, state] of [
      [1, "running"],
      [2, "asleep"],
    ] as const) {
      const moved = await stubOf("agent").fetch("https://auth/session/moved", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("auth", "runner-queue/moved", { for: AGENT })),
        },
        body: JSON.stringify({
          kind: "session/moved",
          agentId: AGENT,
          session: live.id,
          runner: live.runner,
          seq,
          state,
          why: null,
          nativeId: "n-1",
          workdir: "/work",
          kept: null,
          until: null,
          remoteControlUrl: null,
          remoteControlLink: null,
          asking: null,
          ran: null,
        }),
      });
      expect(moved.status, await moved.text()).toBe(204);
    }
    await toldHome();
    const rows = await countAgentRows();
    const measured: Record<string, unknown> = {};
    // Each route's statements, with the rows each read and wrote: a failure names them.
    const statements = new Map<string, readonly string[]>();
    const measure = async (
      name: string,
      run: () => Promise<Response>,
    ): Promise<Response> => {
      // What the call before left to deliver goes first, so that every count begins with nothing pending.
      await toldHome();
      await rows();
      const res = await run();
      const { statements: ran, ...counted } = await rows();
      statements.set(name, ran);
      measured[name] = {
        status: res.status,
        ...counted,
        said: res.status >= 300 ? (await res.text()).slice(0, 200) : undefined,
      };
      return res;
    };
    await measure("GET /codespace", async () =>
      stubOf("agent").fetch("https://auth/codespace", {
        headers: { Authorization: "Bearer " + (await seal("person")) },
      }),
    );
    const mint = async (purpose: "connect" | "ports") =>
      (
        await TunnelToken.mintTunnelToken(
          env.SERVICE_KEYS,
          {
            purpose,
            accountId: AGENT,
            codespace: undefined,
            by: ACCOUNTS.person,
            openedWith: TOKEN,
          },
          Date.now(),
        )
      ).token;
    await measure("POST /codespace/tunnel", async () =>
      stubOf("agent").fetch("https://auth/codespace/tunnel", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("api", "tunnel", { anonymous: true })),
        },
        body: JSON.stringify({ token: await mint("ports") }),
      }),
    );
    await measure("POST /codespace/tunnel ports", async () =>
      stubOf("agent").fetch("https://auth/codespace/tunnel", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("api", "tunnel", { anonymous: true })),
        },
        body: JSON.stringify({ token: await mint("ports"), ports: true }),
      }),
    );
    const relayed = await measure("GET /codespace/relay", async () =>
      stubOf("agent").fetch("https://auth/codespace/relay", {
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("web", "tunnel", { anonymous: true })),
          Upgrade: "websocket",
          "x-githost-tunnel": await mint("connect"),
        },
      }),
    );
    // Its end is recorded too, whenever it comes: closed here, so that it isn't counted as a later route's.
    if (relayed.webSocket === null) throw new Error("no tunnel opened");
    relayed.webSocket.accept();
    relayed.webSocket.close(1000, "done");
    await vi.waitFor(async () => {
      expect((await rows()).statements.join("\n")).toContain(
        "INSERT INTO audit_entry",
      );
    });
    await measure("POST /codespace/stop", async () =>
      stubOf("agent").fetch("https://auth/codespace/stop", {
        method: "POST",
        headers: { Authorization: "Bearer " + (await seal("person")) },
      }),
    );
    // Its machine going down: a start is a transition again.
    await measure("POST /codespace/start", async () =>
      stubOf("agent").fetch("https://auth/codespace/start", {
        method: "POST",
        headers: { Authorization: "Bearer " + (await seal("person")) },
      }),
    );
    console.info("codespace routes' rows", measured);
    for (const [name, m] of Object.entries(measured)) {
      const [method, path] = name.split(" ");
      const route = ACCOUNT_ROUTES.find(
        (r) => r.method === method && r.path === path,
      );
      const ran = [name, ...(statements.get(name) ?? [])].join("\n");
      expect(field(m, "status"), name).toBeLessThan(300);
      // Each reads something: none read is an object nobody was counting.
      expect(field(m, "read"), ran).toBeGreaterThan(0);
      expect(field(m, "read"), ran).toBeLessThanOrEqual(
        route?.rows?.read ?? -1,
      );
      expect(field(m, "written"), ran).toBeLessThanOrEqual(
        route?.rows?.written ?? -1,
      );
    }
  });

  it("has none before a container start", async () => {
    await world();
    expect((await call("agent", "person", "GET", "/codespace")).status).toBe(
      404,
    );
    expect(await toldHome()).toEqual([]);
  });

  it("answers a start and a stop 404 as a read does while it has none, though its agent works", async () => {
    await world();
    await startInContainer("standard-2");
    // Its agent at work on no machine: a start anywhere but githost's own container.
    await inAccount(AGENT, ({ sql }) => {
      sql.exec(
        "UPDATE SessionState SET machineSize = NULL, machineState = NULL WHERE accountId = ?",
        AGENT,
      );
    });
    for (const [method, path] of [
      ["GET", "/codespace"],
      ["POST", "/codespace/stop"],
      ["POST", "/codespace/start"],
    ] as const)
      expect(
        (await call("agent", "person", method, path)).status,
        method + " " + path,
      ).toBe(404);
  });

  it("has none once its session has ended, as it couldn't be started, and has it again when a session is live (githost#1012)", async () => {
    await world();
    await startInContainer("standard-2");
    const ended = (at: number | null) =>
      inAccount(AGENT, ({ sql }) => {
        sql.exec(
          "UPDATE Session SET state = ?, endedAt = ? WHERE accountId = ?",
          at === null ? "asleep" : "ended",
          at,
          AGENT,
        );
      });
    const answers = async (): Promise<number> =>
      (await call("agent", "person", "GET", "/codespace")).status;
    // While its session stops, its machine is saving its work, and the list still has it.
    await inAccount(AGENT, ({ sql }) => {
      sql.exec(
        "UPDATE Session SET state = 'stopping', stoppingAt = ? WHERE accountId = ?",
        Date.now(),
        AGENT,
      );
    });
    expect(await answers()).toBe(200);
    await ended(Date.now());
    for (const [method, path] of [
      ["GET", "/codespace"],
      ["POST", "/codespace/stop"],
      ["POST", "/codespace/start"],
    ] as const)
      expect(
        (await call("agent", "person", method, path)).status,
        method + " " + path,
      ).toBe(404);
    await ended(null);
    expect(await answers()).toBe(200);
  });
});
