// Stopping an agent with everyone under it, and starting exactly those again (githost#428), in
// workerd: what the walk reaches, who may ask it, what it leaves alone, and that a step's calls don't
// grow with the tree.
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as PlaceSql from "../../src/place/place-sql.ts";
import * as LetIn from "../../src/runner/let-in.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as Session from "../../src/session/session.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as StopOps from "../../src/stop/stop-ops.ts";
import * as StopSql from "../../src/stop/stop-sql.ts";
import * as StopWalkOps from "../../src/stop/stop-walk-ops.ts";
import * as WalkSql from "../../src/stop/stop-walk-sql.ts";
import type * as Walk from "../../src/stop/stop-walk.ts";
import * as TreeSql from "../../src/tree/tree-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  setMembers,
  storeRunner,
} from "./replay.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";
import { expectWithin } from "./rows-spent.ts";

const stub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path) at = Reflect.get(Object(at), key);
  return at;
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function send(
  id: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Answer> {
  const response = await stub(id).fetch("https://auth" + path, {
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

const as = (
  who: FixtureAccount,
  id: number,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Answer> =>
  principalSeal(who, "session").then((s) => send(id, s, method, path, body));

function within<R>(
  id: number,
  run: (context: Account.Context) => R,
): Promise<R> {
  return runInDurableObject(stub(id), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    return run(context);
  });
}

const chainOf = (id: number): Promise<readonly number[]> =>
  within(id, (c) => AgentsSql.selectTree(c.sql, id)?.chain ?? []);

/** An agent of `owner`'s, made by them. */
async function make(name: string, owner: "person" | "org" = "person") {
  const made = await as("person", ACCOUNTS[owner], "POST", "/agents", {
    name,
    displayName: null,
    budget: null,
    given: null,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id = field(made.body, "agent", "accountId");
  if (typeof id !== "number") throw new Error("no agent");
  return id;
}

/** Put `child` under `parent`, on both their rows, as a making or a finished move leaves them. */
async function put(child: number, parent: number): Promise<void> {
  const chain = [parent, ...(await chainOf(parent))];
  const [from] = await chainOf(child);
  if (from !== undefined)
    await within(from, (c) => TreeSql.deleteChild(c.sql, child));
  await within(parent, (c) => TreeSql.insertChild(c.sql, child, 1));
  await within(child, (c) => {
    c.sql
      .exec(
        "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? RETURNING accountId",
        parent,
        JSON.stringify(chain),
        child,
      )
      .one();
  });
}

const world = async (): Promise<void> => {
  await makeWorld(AGENTS_FIXTURES.create);
};

/** Run what's due at each of `ids` until the walk at `top` waits on none, or `rounds` pass. */
async function settle(
  top: number,
  ids: readonly number[],
  rounds = 40,
): Promise<number> {
  for (let round = 0; round < rounds; round++) {
    let ran = false;
    for (const id of [top, ...ids])
      ran = (await runDurableObjectAlarm(stub(id))) || ran;
    const due = await within(top, (c) => WalkSql.nextDue(c.sql, top));
    if (due === undefined && round > 1) return round;
    if (!ran) return round;
  }
  return rounds;
}

const isStopped = (id: number): Promise<boolean> =>
  within(id, (c) => StopOps.markOf(c) !== undefined);

const stoppedOf = async (ids: readonly number[]): Promise<boolean[]> => {
  const all: boolean[] = [];
  for (const id of ids) all.push(await isStopped(id));
  return all;
};

/** How a stopped one stands, with nothing else to say. */
const STANDS: Walk.Stands = {
  login: "mona/scout",
  state: "stopped",
  ending: null,
  working: false,
  outside: false,
  own: null,
  refused: null,
};

/** lead over two, one of them over a third; and one beside them. */
async function team() {
  await world();
  const lead = await make("lead");
  const scout = await make("scouting");
  const relay = await make("relay");
  const deep = await make("deep");
  const beside = await make("beside");
  await put(scout, lead);
  await put(relay, lead);
  await put(deep, scout);
  return { lead, scout, relay, deep, beside };
}

describe("stopping an agent with everyone under it", () => {
  it("stops them all and nobody else, says so, and starts exactly those again", async () => {
    const { lead, scout, relay, deep, beside } = await team();
    const under = [scout, relay, deep];
    const stop = await as("person", lead, "PUT", "/stop/tree", {
      why: "a pause",
    });
    expect(stop.status).toBe(202);
    // The top at once; the rest from its queue.
    expect(await isStopped(lead)).toBe(true);
    expect(stop.body).toMatchObject({
      going: "stop",
      started: null,
      by: "mona",
      why: "a pause",
      done: false,
      counts: { agents: 3, waiting: 2, stopped: 1 },
    });
    await settle(lead, under);
    expect(await stoppedOf([lead, ...under, beside])).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    const all = await as("person", lead, "GET", "/stop/tree?which=all");
    expect(all.body).toMatchObject({
      done: true,
      counts: { agents: 4, waiting: 0, stopped: 4 },
      agents: [
        { stands: { login: "mona/lead" } },
        { stands: { login: "mona/scouting" } },
        { stands: { login: "mona/relay" } },
        { stands: { login: "mona/deep" } },
      ],
    });
    // Nothing starts one of them by itself, or lets it make another.
    const start = await as("person", deep, "POST", "/session", {
      runner: null,
      goal: null,
      message: null,
      fresh: false,
      resume: false,
    });
    expect([start.status, field(start.body, "type")]).toEqual([
      409,
      "suspended",
    ]);

    expect((await as("person", lead, "DELETE", "/stop/tree")).status).toBe(202);
    await settle(lead, under);
    expect(await stoppedOf([lead, ...under])).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      going: "start",
      started: { by: "mona" },
      done: true,
      counts: { started: 4 },
    });
  });

  it("leaves one somebody stopped by itself stopped, before it or after", async () => {
    const { lead, scout, relay, deep } = await team();
    expect((await as("person", relay, "PUT", "/stop")).status).toBe(200);
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, [scout, relay, deep]);
    expect((await as("person", deep, "PUT", "/stop")).status).toBe(200);
    await settle(lead, [scout, relay, deep]);
    // Both are said beside the stop.
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      counts: { own: 2 },
      agents: [
        { memberId: relay, stands: { own: { by: "mona" } } },
        { memberId: deep, stands: { own: { by: "mona" } } },
      ],
    });
    await as("person", lead, "DELETE", "/stop/tree");
    await settle(lead, [scout, relay, deep]);
    expect(await stoppedOf([lead, scout, relay, deep])).toEqual([
      false,
      false,
      true,
      true,
    ]);
    // Said as they are: still stopped, by their own stops, not started.
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      done: true,
      counts: { started: 2, stopped: 2, own: 2 },
    });
  });

  it("keeps one stopped by itself stopped when the stop is pressed twice, and what each was doing as the first found it", async () => {
    const { lead, scout, relay, deep } = await team();
    const under = [scout, relay, deep];
    expect((await as("person", relay, "PUT", "/stop")).status).toBe(200);
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, under);
    const first = await as("person", lead, "GET", "/stop/tree?which=all");
    // Pressed again on a stopped tree: everyone is asked again, and nobody's state is read anew.
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, under);
    const again = await as("person", lead, "GET", "/stop/tree?which=all");
    expect(field(again.body, "counts")).toEqual(field(first.body, "counts"));
    expect(again.body).toMatchObject({
      done: true,
      counts: { agents: 4, stopped: 4, own: 1, working: 0 },
    });
    await as("person", lead, "DELETE", "/stop/tree");
    await settle(lead, under);
    expect(await stoppedOf([lead, scout, relay, deep])).toEqual([
      false,
      false,
      true,
      false,
    ]);
  });

  it("brings the top back too when it was stopped alone first", async () => {
    const { lead, scout, relay, deep } = await team();
    await as("person", lead, "PUT", "/stop");
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, [scout, relay, deep]);
    await as("person", lead, "DELETE", "/stop/tree");
    await settle(lead, [scout, relay, deep]);
    expect(await isStopped(lead)).toBe(false);
  });

  it("says there's nothing to start again when nobody stopped them all, one stopped alone included", async () => {
    const { lead } = await team();
    await as("person", lead, "PUT", "/stop");
    expect(await as("person", lead, "DELETE", "/stop/tree")).toMatchObject({
      status: 404,
      body: { type: "not-stopped" },
    });
    expect((await as("person", lead, "GET", "/stop/tree")).status).toBe(404);
    expect(await isStopped(lead)).toBe(true);
  });

  it("starts one of them by itself, the others left stopped", async () => {
    const { lead, scout, relay, deep } = await team();
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, [scout, relay, deep]);
    expect((await as("person", scout, "DELETE", "/stop")).status).toBe(204);
    await settle(lead, [scout, relay, deep]);
    expect(await stoppedOf([lead, scout, relay, deep])).toEqual([
      true,
      false,
      true,
      true,
    ]);
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      counts: { started: 1, stopped: 3 },
    });
  });

  it("keeps two overlapping stops apart, and the lower agent lifts neither of the higher's", async () => {
    const { lead, scout, relay, deep } = await team();
    const mark = (id: number, login: string) => ({
      at: 1,
      by: { id, login, rank: "agent" as const },
      why: "",
      resume: null,
      outside: false,
    });
    // deep is under scout's stop, made by lead, and lead's, made by a person.
    await as("person", scout, "PUT", "/stop/tree");
    await settle(scout, [deep]);
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, [scout, relay, deep]);
    await as("person", lead, "DELETE", "/stop/tree");
    await settle(lead, [scout, relay, deep]);
    expect(await stoppedOf([lead, scout, relay, deep])).toEqual([
      false,
      true,
      false,
      true,
    ]);
    await as("person", scout, "DELETE", "/stop/tree");
    await settle(scout, [deep]);
    expect(await isStopped(deep)).toBe(false);

    // Of two agents' stops, the lower agent may lift its own and not the higher's: so not both.
    await within(deep, (c) => {
      StopSql.putTree(c.sql, deep, {
        ...mark(scout, "mona/scouting"),
        root: { id: scout, login: "mona/scouting" },
      });
      StopSql.putTree(c.sql, deep, {
        ...mark(lead, "mona/lead"),
        root: { id: lead, login: "mona/lead" },
      });
      const lower = {
        id: scout,
        login: "mona/scouting",
        rank: "agent" as const,
      };
      const may = StopSql.selectTrees(c.sql, deep).map(
        (m) => StopOps.compare(c, lower, m.by) >= 0,
      );
      expect(may).toHaveLength(2);
      expect(may.filter((ok) => ok)).toHaveLength(1);
    });
  });

  it("refuses to start one by itself when a stop above it came that whoever asks hadn't seen", async () => {
    const { lead, scout, deep } = await team();
    await as("person", scout, "PUT", "/stop/tree");
    await settle(scout, [deep]);
    await within(deep, (c) => {
      const before = StopOps.marksOf(c);
      const [mark] = StopSql.selectTrees(c.sql, deep);
      if (mark === undefined) throw new Error("not under the stop");
      StopOps.requireSameStops(c, before);
      // The same person's, at the same rank, from the agent above: the most senior mark is as it was.
      StopSql.putTree(c.sql, deep, {
        ...mark,
        at: mark.at - 1,
        root: { id: lead, login: "mona/lead" },
      });
      expect(StopOps.markOf(c)).toMatchObject({ at: mark.at });
      expect(() => {
        StopOps.requireSameStops(c, before);
      }).toThrow(/stopped it while it was starting/);
    });
  });

  it("asks at most a step's page at once, however many wait", async () => {
    await world();
    const wide = await make("wide");
    await within(wide, (c) => {
      for (let i = 1; i <= 20; i++)
        TreeSql.insertChild(c.sql, 2 ** 40 + 900_000 + i, 1);
    });
    await as("person", wide, "PUT", "/stop/tree");
    const waiting = () =>
      within(wide, (c) => WalkSql.counts(c.sql, wide).waiting);
    const before = await waiting();
    expect(before).toBeGreaterThan(8);
    await runInDurableObject(stub(wide), async (instance) => {
      if (!(instance instanceof AccountDomain)) throw new Error("no Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      await StopWalkOps.step(context);
    });
    expect(before - (await waiting())).toBe(8);
  });

  it("reads and writes no more than its routes and messages declare, at a hundred agents", async () => {
    await world();
    expect((await construct("agent")).status).toBe(201);
    const { person, agent } = ACCOUNTS;
    const wide = 100;
    await within(person, (c) => {
      for (let i = 1; i <= wide; i++)
        TreeSql.insertChild(c.sql, 2 ** 40 + 900_000 + i, 1);
    });
    // The one that's really there names a full page of its own.
    await within(agent, (c) => {
      for (let i = 1; i <= 50; i++)
        TreeSql.insertChild(c.sql, 2 ** 40 + 800_000 + i, 1);
    });
    const top = await countRowsAt("person");
    const under = await countRowsAt("agent");
    await as("person", person, "PUT", "/stop/tree");
    expectWithinRoute("PUT /stop/tree", top(), wide);
    await as("person", person, "PUT", "/stop/tree");
    expectWithinRoute("PUT /stop/tree", top(), wide);
    under();
    await as("person", person, "GET", "/stop/tree?which=all");
    expectWithinRoute("GET /stop/tree", top(), wide);

    // A step of agents that each name a full page, as the walk writes it.
    await within(person, (c) => {
      const due = WalkSql.due(c.sql, person, Date.now(), 8);
      for (const [n, m] of due.entries()) {
        WalkSql.answered(c.sql, person, m.memberId, STANDS, {
          after: 1,
          at: Date.now(),
        });
        WalkSql.add(
          c.sql,
          person,
          Array.from({ length: 50 }, (_, i) => 2 ** 41 + n * 50 + i),
          Date.now(),
        );
      }
      WalkSql.nextDue(c.sql, person);
    });
    const step = top();
    expectWithin("stop/step", step);

    // The one that's there, asked, and started again.
    const call = async (path: string, extra: object) => {
      const answer = await send(
        agent,
        await serviceSeal("auth", "stop-tree", { for: person }),
        "POST",
        path,
        {
          root: { id: person, login: "mona", ownerId: person },
          asked: { id: person, login: "mona", rank: "person" },
          cause: null,
          ...extra,
        },
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    };
    await call("/stop/tree", {
      mark: {
        at: 1,
        by: { id: person, login: "mona", rank: "person" },
        why: "",
      },
      after: 0,
    });
    expectWithinRoute("POST /stop/tree", under());
    await call("/stop/tree/lift", {});
    expectWithinRoute("POST /stop/tree/lift", under());
    top();
    const told = await send(
      person,
      await serviceSeal("auth", "stop-tree", { for: agent }),
      "POST",
      "/stop/told",
      { kind: "stands", stands: STANDS },
    );
    expect(told.status).toBe(204);
    expectWithinRoute("POST /stop/told", top());
    await as("person", person, "DELETE", "/stop/tree");
    expectWithinRoute("DELETE /stop/tree", top(), 500);
  });

  it("ends a session at work, says it's stopping until its computer answers, and it carries on after", async () => {
    const { lead, scout, relay, deep } = await team();
    await storeRunner("person", false);
    const started = await as("person", scout, "POST", "/session", {
      runner: null,
      goal: null,
      message: "work",
      fresh: false,
      resume: false,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const session = String(field(started.body, "id"));
    await runDurableObjectAlarm(stub(scout));
    const move = async (seq: number, state: string, why: string | null) => {
      const moved = await send(
        scout,
        await serviceSeal("auth", "runner-queue/moved", { for: scout }),
        "POST",
        "/session/moved",
        {
          kind: "session/moved",
          agentId: scout,
          session,
          runner: "r1",
          seq,
          state,
          why,
          nativeId: "n1",
          workdir: "/w",
          kept: null,
          until: null,
          remoteControlUrl: null,
          remoteControlLink: null,
          asking: null,
          ran: null,
        },
      );
      expect(moved.status, JSON.stringify(moved.body)).toBe(204);
    };
    await move(1, "running", null);

    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, [scout, relay, deep], 6);
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      done: false,
      counts: { stopping: 1, stopped: 3, working: 1 },
      agents: [
        {
          stands: {
            login: "mona/scouting",
            state: "stopping",
            ending: { place: "computer" },
            working: true,
          },
        },
      ],
    });
    await move(2, "ended", "stopped");
    await settle(lead, [scout, relay, deep], 6);
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      done: true,
      counts: { stopping: 0, stopped: 4 },
    });

    await as("person", lead, "DELETE", "/stop/tree");
    await settle(lead, [scout, relay, deep], 6);
    const again = await within(scout, (c) =>
      SessionSql.selectOpen(c.sql, scout),
    );
    expect(again).toMatchObject({ state: "starting", resumes: session });
    // Still counted as one that was working, once its stop is off it.
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      counts: { started: 4, working: 1, refused: 0 },
    });
    // Nobody else had been working.
    expect(
      await within(relay, (c) => SessionSql.selectOpen(c.sql, relay)),
    ).toBeUndefined();
  });

  it("carries on a session an agent above it started, once they're started again", async () => {
    const { lead, scout, relay, deep } = await team();
    // An agent starts its reports only with its switch on, as one that starts them has it.
    const may = await as("person", lead, "PUT", "/starts", {
      mayStart: true,
    });
    expect(may.status, JSON.stringify(may.body)).toBeLessThan(300);
    await storeRunner("person", false);
    // And the computer it starts them on has it on its list.
    await within(ACCOUNTS.person, (c) => {
      c.sql
        .exec(
          "INSERT INTO RunnerAllowed (accountId, runnerId, allowedId, addedBy, addedAt) VALUES (?, 'r1', ?, ?, ?) RETURNING runnerId",
          ACCOUNTS.person,
          lead,
          ACCOUNTS.person,
          Date.now(),
        )
        .toArray();
    });
    const started = await as("person", scout, "POST", "/session", {
      runner: null,
      goal: null,
      message: "work",
      fresh: false,
      resume: false,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const session = String(field(started.body, "id"));
    // Its maker started it, as an agent that starts its reports does.
    await within(scout, (c) => {
      c.sql
        .exec(
          "UPDATE Session SET startedBy = ? WHERE id = ? RETURNING id",
          lead,
          session,
        )
        .toArray();
    });
    await runDurableObjectAlarm(stub(scout));
    const move = async (seq: number, state: string, why: string | null) => {
      const moved = await send(
        scout,
        await serviceSeal("auth", "runner-queue/moved", { for: scout }),
        "POST",
        "/session/moved",
        {
          kind: "session/moved",
          agentId: scout,
          session,
          runner: "r1",
          seq,
          state,
          why,
          nativeId: "n1",
          workdir: "/w",
          kept: null,
          until: null,
          remoteControlUrl: null,
          remoteControlLink: null,
          asking: null,
          ran: null,
        },
      );
      expect(moved.status, JSON.stringify(moved.body)).toBe(204);
    };
    await move(1, "running", null);
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, [scout, relay, deep], 6);
    await move(2, "ended", "stopped");
    await settle(lead, [scout, relay, deep], 6);
    await as("person", lead, "DELETE", "/stop/tree");
    await settle(lead, [scout, relay, deep], 6);
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      counts: { working: 1, refused: 0 },
    });
    expect(
      await within(scout, (c) => SessionSql.selectOpen(c.sql, scout)),
    ).toMatchObject({ state: "starting", resumes: session, startedBy: lead });
  });

  it("goes on after a cancel with a session an agent above it started, asked by its chain (#279)", async () => {
    const { lead, scout } = await team();
    // An agent starts its reports only with its switch on, as one that starts them has it.
    const may = await as("person", lead, "PUT", "/starts", {
      mayStart: true,
    });
    expect(may.status, JSON.stringify(may.body)).toBeLessThan(300);
    await storeRunner("person", false);
    // And the computer it starts them on has it on its list.
    await within(ACCOUNTS.person, (c) => {
      c.sql
        .exec(
          "INSERT INTO RunnerAllowed (accountId, runnerId, allowedId, addedBy, addedAt) VALUES (?, 'r1', ?, ?, ?) RETURNING runnerId",
          ACCOUNTS.person,
          lead,
          ACCOUNTS.person,
          Date.now(),
        )
        .toArray();
    });
    const started = await as("person", scout, "POST", "/session", {
      runner: null,
      goal: null,
      message: "work",
      fresh: false,
      resume: false,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const session = String(field(started.body, "id"));
    await within(scout, (c) => {
      c.sql
        .exec(
          "UPDATE Session SET startedBy = ? WHERE id = ? RETURNING id",
          lead,
          session,
        )
        .toArray();
    });
    await runDurableObjectAlarm(stub(scout));
    const move = async (seq: number, state: string, why: string | null) => {
      const moved = await send(
        scout,
        await serviceSeal("auth", "runner-queue/moved", { for: scout }),
        "POST",
        "/session/moved",
        {
          kind: "session/moved",
          agentId: scout,
          session,
          runner: "r1",
          seq,
          state,
          why,
          nativeId: "n1",
          workdir: "/w",
          kept: null,
          until: null,
          remoteControlUrl: null,
          remoteControlLink: null,
          asking: null,
          ran: null,
        },
      );
      expect(moved.status, JSON.stringify(moved.body)).toBe(204);
    };
    await move(1, "running", null);
    const canceled = await as("person", scout, "DELETE", "/session");
    expect(canceled.status, JSON.stringify(canceled.body)).toBe(204);
    await move(2, "ended", "stopped");
    // Its lead writes to it: the cancel is gone on from, as its lead, who may start it.
    const asked = await send(
      scout,
      await serviceSeal("auth", "inbox/wake", { for: scout }),
      "POST",
      "/session/wake-check",
      {
        authors: [lead],
        at: Date.now(),
        asked: { by: lead, at: Date.now() + 1000 },
      },
    );
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body).toEqual({ wake: false, why: "started" });
    await runDurableObjectAlarm(stub(scout));
    expect(
      await within(scout, (c) => SessionSql.selectOpen(c.sql, scout)),
    ).toMatchObject({ state: "starting", resumes: session, startedBy: lead });
  });

  it("taken over once its person left, starts nothing by itself, then begins afresh for the one it answers to now (#835)", async () => {
    await world();
    expect((await construct("org")).status).toBe(201);
    await construct("stranger");
    await setMembers("org", ["person", "stranger"], []);
    const id = await make("tidy", "org");
    await storeRunner("org", false);
    // The organization's computer takes agents the other owner starts, too.
    await within(ACCOUNTS.org, (c) => {
      c.sql
        .exec(
          "INSERT INTO RunnerAllowed (accountId, runnerId, allowedId, addedBy, addedAt) VALUES (?, 'r1', ?, ?, ?) RETURNING runnerId",
          ACCOUNTS.org,
          ACCOUNTS.stranger,
          ACCOUNTS.person,
          Date.now(),
        )
        .toArray();
    });
    const started = await as("person", id, "POST", "/session", {
      runner: null,
      goal: null,
      message: "between us: the tide tables are wrong",
      fresh: false,
      resume: false,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const session = String(field(started.body, "id"));
    await runDurableObjectAlarm(stub(id));
    const move = async (seq: number, state: string, why: string | null) => {
      const moved = await send(
        id,
        await serviceSeal("auth", "runner-queue/moved", { for: id }),
        "POST",
        "/session/moved",
        {
          kind: "session/moved",
          agentId: id,
          session,
          runner: "r1",
          seq,
          state,
          why,
          nativeId: "n1",
          workdir: "/w",
          kept: null,
          until: null,
          remoteControlUrl: null,
          remoteControlLink: null,
          asking: null,
          ran: null,
        },
      );
      expect(moved.status, JSON.stringify(moved.body)).toBe(204);
    };
    await move(1, "running", null);
    // Its person leaves, and the organization stops it.
    await setMembers("org", ["stranger"], ["stranger"]);
    const left = await send(
      id,
      await serviceSeal("auth", "member-left", { for: ACCOUNTS.person }),
      "POST",
      "/tokens/made-by",
      { memberId: ACCOUNTS.person, at: Date.now() },
    );
    expect(left.status, JSON.stringify(left.body)).toBeLessThan(300);
    await move(2, "ended", "stopped");
    expect(await isStopped(id)).toBe(true);
    const may = async (who: FixtureAccount) =>
      field((await as(who, id, "GET", "/page")).body, "may", "adopt");
    expect(await may("person")).toBe(false);
    expect(await may("stranger")).toBe(true);
    const wrote = Date.now();
    await new Promise((r) => setTimeout(r, 5));
    const taken = await as("stranger", id, "PUT", "/creator", {
      creatorId: ACCOUNTS.stranger,
    });
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    expect(await isStopped(id)).toBe(false);
    // Its Inbox hears whom it answers to, or what they write would start nothing.
    for (let i = 0; i < 8; i++)
      if (!(await runDurableObjectAlarm(stub(id)))) break;
    const chain = (await sentTo(env.InboxDomain, "i" + String(id))).findLast(
      (s) => s.path === "/chain",
    );
    expect(chain?.body).toMatchObject({
      owner: ACCOUNTS.org,
      chain: [ACCOUNTS.stranger],
    });
    const asked = async (by: number, at: number) =>
      (
        await send(
          id,
          await serviceSeal("auth", "inbox/wake", { for: id }),
          "POST",
          "/session/wake-check",
          { authors: [by], at: Date.now(), asked: { by, at } },
        )
      ).body;
    const open = () => within(id, (c) => SessionSql.selectOpen(c.sql, id));
    // What they wrote while it was stopped, and what its first person writes now, start nothing.
    expect(await asked(ACCOUNTS.stranger, wrote)).toMatchObject({
      wake: false,
    });
    expect(await asked(ACCOUNTS.person, Date.now() + 1000)).toMatchObject({
      wake: false,
    });
    expect(await open()).toBeUndefined();
    expect(
      field((await as("stranger", id, "GET", "/session/list")).body, "afresh"),
    ).toBe(true);
    // Written to since, it starts as them, in a conversation of its own that says nothing of the last.
    expect(await asked(ACCOUNTS.stranger, Date.now() + 1000)).toEqual({
      wake: false,
      why: "started",
    });
    expect(await open()).toMatchObject({
      state: "starting",
      resumes: null,
      startedBy: ACCOUNTS.stranger,
      message: null,
    });
    expect(
      field((await as("stranger", id, "GET", "/session/list")).body, "afresh"),
    ).toBe(false);
  });

  /**
   * An organization's agent its person started, at work on the organization's computer: another owner, who may start
   * agents there too, takes it over with `take`. Its person stays a member throughout.
   */
  const heldByAnother = async () => {
    await world();
    expect((await construct("org")).status).toBe(201);
    await construct("stranger");
    await setMembers("org", ["person", "stranger"], ["person", "stranger"]);
    const id = await make("tidy", "org");
    await storeRunner("org", false);
    await within(ACCOUNTS.org, (c) => {
      c.sql
        .exec(
          "INSERT INTO RunnerAllowed (accountId, runnerId, allowedId, addedBy, addedAt) VALUES (?, 'r1', ?, ?, ?) RETURNING runnerId",
          ACCOUNTS.org,
          ACCOUNTS.stranger,
          ACCOUNTS.person,
          Date.now(),
        )
        .toArray();
    });
    const started = await as("person", id, "POST", "/session", {
      runner: null,
      goal: null,
      message: "between us: the tide tables are wrong",
      fresh: false,
      resume: false,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const session = String(field(started.body, "id"));
    await runDurableObjectAlarm(stub(id));
    const move = async (
      seq: number,
      state: string,
      why: string | null = null,
    ) => {
      const moved = await send(
        id,
        await serviceSeal("auth", "runner-queue/moved", { for: id }),
        "POST",
        "/session/moved",
        {
          kind: "session/moved",
          agentId: id,
          session,
          runner: "r1",
          seq,
          state,
          why,
          nativeId: "n1",
          workdir: "/w",
          kept: null,
          until: null,
          remoteControlUrl: null,
          remoteControlLink: null,
          asking: null,
          ran: null,
        },
      );
      expect(moved.status, JSON.stringify(moved.body)).toBe(204);
    };
    const wake = async (by: number, asked = false) =>
      (
        await send(
          id,
          await serviceSeal("auth", "inbox/wake", { for: id }),
          "POST",
          "/session/wake-check",
          {
            authors: [by],
            at: Date.now(),
            ...(asked ? { asked: { by, at: Date.now() + 1000 } } : {}),
          },
        )
      ).body;
    const open = () => within(id, (c) => SessionSql.selectOpen(c.sql, id));
    await move(1, "running");
    const take = async () => {
      await new Promise((r) => setTimeout(r, 5));
      const taken = await as("stranger", id, "PUT", "/creator", {
        creatorId: ACCOUNTS.stranger,
      });
      expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    };
    return { id, session, move, wake, open, take };
  };

  it("taken over while it sleeps, or in the middle of a turn, begins afresh at its next wake, told whom it answers to (#835)", async () => {
    const { id, session, move, wake, open, take } = await heldByAnother();
    await take();
    // The turn it was in goes on.
    expect(await wake(ACCOUNTS.org)).toEqual({ wake: false, why: "running" });
    expect(await open()).toMatchObject({ id: session, state: "running" });
    await move(2, "asleep");
    // Whatever wakes it next, it's as whoever it answers to now.
    expect(await wake(ACCOUNTS.org)).toEqual({ wake: false, why: "started" });
    const next = await open();
    expect(next).toMatchObject({
      state: "starting",
      renews: session,
      resumes: null,
      startedBy: ACCOUNTS.stranger,
      message: null,
    });
    const prepared = await within(id, (c) =>
      next === undefined ? undefined : SessionSql.selectPrepare(c.sql, next),
    );
    const { spec } = JSON.parse(prepared?.job ?? "{}") as {
      spec: Record<string, unknown>;
    };
    expect(spec).toMatchObject({
      kind: "fresh",
      ends: session,
      taken_over: { by: "hubot" },
    });
    expect(spec).not.toHaveProperty("message");
    expect(spec).not.toHaveProperty("stopped_on");
  });

  it.each([
    ["asleep", null],
    [
      "asleep on a turn Claude refused",
      "failed: its last turn failed: API Error: 400 refused",
    ],
  ])(
    "taken over while it's %s, is started afresh by a press of Start, with what that says (#835, #821)",
    async (_how, why) => {
      const { id, session, move, open, take } = await heldByAnother();
      await move(2, "asleep", why);
      await take();
      const started = await as("stranger", id, "POST", "/session", {
        runner: null,
        goal: null,
        message: "start with the harbor's table",
        fresh: false,
        resume: true,
      });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      expect(await open()).toMatchObject({
        state: "starting",
        renews: session,
        resumes: null,
        startedBy: ACCOUNTS.stranger,
        message: "start with the harbor's table",
      });
    },
  );

  /** On whose right the organization is told `id` is on its computer, once `id` has told it all it has to. */
  const toldFor = async (id: number) => {
    await runDurableObjectAlarm(stub(id));
    return await within(ACCOUNTS.org, (c) =>
      LetIn.on(c.sql, { accountId: ACCOUNTS.org, id: "r1" }),
    );
  };

  it("taken over while it sleeps, its computer's owner is told whose it is there now, before it wakes (githost#1037)", async () => {
    const { id, move, take } = await heldByAnother();
    await move(2, "asleep");
    expect(await toldFor(id)).toEqual([
      { agentId: id, letIn: ACCOUNTS.person },
    ]);
    await take();
    const theirs = [{ agentId: id, letIn: ACCOUNTS.stranger }];
    expect(await toldFor(id)).toEqual(theirs);
    // Begun afresh by whoever had it before, it's theirs again.
    const again = await as("person", id, "POST", "/session", {
      runner: null,
      goal: null,
      message: "once more, from the start",
      fresh: true,
      resume: false,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(await toldFor(id)).toEqual([
      { agentId: id, letIn: ACCOUNTS.person },
    ]);
  });

  it("started afresh by somebody else on the same computer, its owner is told whose it is there now (githost#1037)", async () => {
    const { id, session, move, open } = await heldByAnother();
    await move(2, "asleep");
    expect(await toldFor(id)).toEqual([
      { agentId: id, letIn: ACCOUNTS.person },
    ]);
    const renewed = await as("stranger", id, "POST", "/session", {
      runner: null,
      goal: null,
      message: "start with the harbor's table",
      fresh: true,
      resume: false,
    });
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(202);
    expect(await open()).toMatchObject({ renews: session, runner: "r1" });
    expect(await toldFor(id)).toEqual([
      { agentId: id, letIn: ACCOUNTS.stranger },
    ]);
  });

  it("at work there since before its owner was told for whom, tells it at its next change (githost#1037)", async () => {
    const { id, move } = await heldByAnother();
    await toldFor(id);
    await within(ACCOUNTS.org, (c) => {
      c.sql
        .exec(
          "UPDATE RunnerPlacement SET startedBy = NULL, letIn = NULL RETURNING agentId",
        )
        .toArray();
    });
    await within(id, (c) => {
      c.sql
        .exec("UPDATE SessionState SET toldStarter = NULL RETURNING accountId")
        .toArray();
    });
    expect(await toldFor(id)).toEqual([{ agentId: id, letIn: null }]);
    await move(2, "asleep");
    expect(await toldFor(id)).toEqual([
      { agentId: id, letIn: ACCOUNTS.person },
    ]);
  });

  it("taken over by someone who can't start agents on its machine, stays asleep saying so, tells them, and goes on once they can (#835)", async () => {
    const { id, session, move, wake, open, take } = await heldByAnother();
    await move(2, "asleep");
    const allowed = await within(ACCOUNTS.org, (c) =>
      c.sql
        .exec<{ addedBy: number; addedAt: number }>(
          "DELETE FROM RunnerAllowed WHERE accountId = ? AND allowedId = ? RETURNING addedBy, addedAt",
          ACCOUNTS.org,
          ACCOUNTS.stranger,
        )
        .toArray(),
    );
    expect(allowed).toHaveLength(1);
    await take();
    expect(await wake(ACCOUNTS.org)).toEqual({
      wake: false,
      why: "no-session",
    });
    expect(await open()).toMatchObject({
      id: session,
      state: "asleep",
      stopCause: "not-theirs",
    });
    const told = await within(id, (c) =>
      Session.owedOf(SessionSql.selectState(c.sql, id)?.owed ?? null),
    );
    expect(told).toMatchObject([
      { to: ACCOUNTS.stranger, as: "person", kind: "wake-refused" },
    ]);
    expect(told[0]?.title).toContain(
      "you can't start agents on the machine it was on",
    );
    await within(ACCOUNTS.org, (c) => {
      c.sql
        .exec(
          "INSERT INTO RunnerAllowed (accountId, runnerId, allowedId, addedBy, addedAt) VALUES (?, 'r1', ?, ?, ?) RETURNING runnerId",
          ACCOUNTS.org,
          ACCOUNTS.stranger,
          ACCOUNTS.person,
          Date.now(),
        )
        .toArray();
    });
    expect(await wake(ACCOUNTS.org)).toEqual({ wake: false, why: "started" });
    expect(await open()).toMatchObject({
      state: "starting",
      renews: session,
      startedBy: ACCOUNTS.stranger,
    });
  });

  it("taken over while it sleeps, and started with another place named or chosen, says to stop its session first; a message still brings it back (#835)", async () => {
    const { id, session, move, wake, open, take } = await heldByAnother();
    await move(2, "asleep");
    await take();
    await within(ACCOUNTS.org, (c) => {
      RunnerSql.insert(c.sql, {
        accountId: ACCOUNTS.org,
        id: "r3",
        name: "desk",
        kind: "local",
        capacity: 4,
        hash: "hash-r3",
        agentId: null,
        createdBy: ACCOUNTS.stranger,
      });
      RunnerSql.touch(c.sql, { accountId: ACCOUNTS.org, id: "r3" }, Date.now());
    });
    const start = (runner: string | null) =>
      as("stranger", id, "POST", "/session", {
        runner,
        goal: null,
        message: null,
        fresh: false,
        resume: true,
      });
    const named = await start("r3");
    expect(named.status, JSON.stringify(named.body)).toBe(409);
    expect(JSON.stringify(named.body)).toContain("stop its session first");
    await within(ACCOUNTS.org, (c) => {
      PlaceSql.set(
        c.sql,
        id,
        { place: "computer", runner: "r3" },
        { id: ACCOUNTS.stranger, at: Date.now() },
      );
    });
    const chosen = await start(null);
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(409);
    expect(JSON.stringify(chosen.body)).toContain("stop its session first");
    expect(await open()).toMatchObject({ id: session, state: "asleep" });
    await wake(ACCOUNTS.stranger, true);
    expect(await open()).toMatchObject({ renews: session, runner: "r1" });
  });

  it("taken over after a cancel, starts as whoever it answers to now, though whoever started it is still there (#835)", async () => {
    const { id, move, wake, open, take } = await heldByAnother();
    const canceled = await as("person", id, "DELETE", "/session");
    expect(canceled.status, JSON.stringify(canceled.body)).toBeLessThan(300);
    await move(2, "ended", "stopped");
    await take();
    expect(await wake(ACCOUNTS.stranger, true)).toEqual({
      wake: false,
      why: "started",
    });
    expect(await open()).toMatchObject({
      state: "starting",
      resumes: null,
      startedBy: ACCOUNTS.stranger,
    });
  });

  it("taken over after its computer was removed, starts when whoever it answers to now writes to it (#835)", async () => {
    const { move, wake, open, take } = await heldByAnother();
    await move(2, "ended", "its computer was removed");
    // It isn't started by a message while it answers to the person whose session ended by itself.
    expect(await wake(ACCOUNTS.person, true)).toMatchObject({ wake: false });
    expect(await open()).toBeUndefined();
    await take();
    // Nor by anything but their word.
    expect(await wake(ACCOUNTS.org)).toMatchObject({ wake: false });
    expect(await open()).toBeUndefined();
    expect(await wake(ACCOUNTS.stranger, true)).toEqual({
      wake: false,
      why: "started",
    });
    expect(await open()).toMatchObject({
      state: "starting",
      resumes: null,
      startedBy: ACCOUNTS.stranger,
    });
  });

  it("taken over and written to at once, starts though its Inbox still names the person before (#835)", async () => {
    const { id, move, open, take } = await heldByAnother();
    await as("person", id, "DELETE", "/session");
    await move(2, "ended", "stopped");
    const before = Date.now();
    await take();
    // Still a member, and no owner: an owner's message would start it (githost#902).
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const at = Date.now() + 1000;
    const judged = async (
      wrote: readonly object[],
      asked?: object,
    ): Promise<unknown> =>
      (
        await send(
          id,
          await serviceSeal("auth", "inbox/wake", { for: id }),
          "POST",
          "/session/wake-check",
          {
            authors: [ACCOUNTS.stranger],
            at,
            wrote,
            ...(asked === undefined ? {} : { asked }),
          },
        )
      ).body;
    // Only a message to it, and only from someone it answers to now.
    expect(
      await judged([
        { by: ACCOUNTS.stranger, at, on: { repoId: 7, number: 3 } },
        { by: ACCOUNTS.person, at, on: null },
      ]),
    ).toMatchObject({ wake: false });
    // Nor what the new one wrote before it answered to them.
    expect(
      await judged([{ by: ACCOUNTS.stranger, at: before, on: null }]),
    ).toMatchObject({ wake: false });
    expect(await open()).toBeUndefined();
    // Its old person's word, which its Inbox still counts, doesn't hide the new one's.
    expect(
      await judged([{ by: ACCOUNTS.stranger, at, on: null }], {
        by: ACCOUNTS.person,
        at,
      }),
    ).toEqual({ wake: false, why: "started" });
    expect(await open()).toMatchObject({
      state: "starting",
      resumes: null,
      startedBy: ACCOUNTS.stranger,
    });
  });

  it("taken over while its computer is gone, starts on another as whoever it answers to now (#835)", async () => {
    const { id, session, move, wake, open, take } = await heldByAnother();
    await move(2, "asleep", "machine-lost: laptop went offline");
    await take();
    await within(id, (c) => {
      SessionSql.setRepos(c.sql, { accountId: id, id: session }, [
        "acme/ledger",
      ]);
      c.sql
        .exec(
          "UPDATE Session SET since = since - 15 * 60000 WHERE id = ? RETURNING id",
          session,
        )
        .toArray();
    });
    await within(ACCOUNTS.org, (c) => {
      RunnerSql.touch(
        c.sql,
        { accountId: ACCOUNTS.org, id: "r1" },
        Date.now() - 24 * 3600_000,
      );
      RunnerSql.insert(c.sql, {
        accountId: ACCOUNTS.org,
        id: "r3",
        name: "desk",
        kind: "local",
        capacity: 4,
        hash: "hash-r3",
        agentId: null,
        createdBy: ACCOUNTS.stranger,
      });
      RunnerSql.touch(c.sql, { accountId: ACCOUNTS.org, id: "r3" }, Date.now());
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
    expect(await wake(ACCOUNTS.org)).toEqual({ wake: false, why: "started" });
    const next = await open();
    expect(next).toMatchObject({
      runner: "r3",
      startedBy: ACCOUNTS.stranger,
      message: null,
    });
    // It's told where its unpushed work is, and nothing that was said there.
    const prepared = await within(id, (c) =>
      next === undefined ? undefined : SessionSql.selectPrepare(c.sql, next),
    );
    const { spec } = JSON.parse(prepared?.job ?? "{}") as {
      spec: Record<string, unknown>;
    };
    expect(spec).toMatchObject({
      kind: "start",
      moved_from: { session, computer: "laptop" },
      taken_over: { by: "hubot" },
    });
    // Nor which repositories that session was started with (githost#237).
    expect(JSON.stringify(spec)).not.toContain("acme/ledger");
    expect(spec["moved_from"]).not.toHaveProperty("message");
    expect(spec["moved_from"]).not.toHaveProperty("transcript");
  });

  it("hears its own session end when it's the top, so the stop is done", async () => {
    const { lead, scout, relay, deep } = await team();
    await storeRunner("person", false);
    const started = await as("person", lead, "POST", "/session", {
      runner: null,
      goal: null,
      message: "work",
      fresh: false,
      resume: false,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const session = String(field(started.body, "id"));
    await runDurableObjectAlarm(stub(lead));
    const move = async (seq: number, state: string, why: string | null) => {
      const moved = await send(
        lead,
        await serviceSeal("auth", "runner-queue/moved", { for: lead }),
        "POST",
        "/session/moved",
        {
          kind: "session/moved",
          agentId: lead,
          session,
          runner: "r1",
          seq,
          state,
          why,
          nativeId: "n1",
          workdir: "/w",
          kept: null,
          until: null,
          remoteControlUrl: null,
          remoteControlLink: null,
          asking: null,
          ran: null,
        },
      );
      expect(moved.status, JSON.stringify(moved.body)).toBe(204);
    };
    await move(1, "running", null);
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, [scout, relay, deep], 6);
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      done: false,
      counts: { stopping: 1, stopped: 3 },
    });
    await move(2, "ended", "stopped");
    await settle(lead, [scout, relay, deep], 6);
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      done: true,
      counts: { stopping: 0, stopped: 4, working: 1 },
    });
  });

  it("asks one that doesn't answer again, and holds up nobody else meanwhile", async () => {
    const { lead, scout, relay, deep } = await team();
    // Its stops can't be read, so it answers nothing it's asked.
    await within(scout, (c) => {
      c.sql.exec("ALTER TABLE StopTree RENAME TO StopTreeAway").toArray();
    });
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, [relay], 3);
    expect(await isStopped(relay)).toBe(true);
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      done: false,
      counts: { waiting: 1, stopped: 2 },
      agents: [{ memberId: scout, waiting: true, stands: null }],
    });
    await within(scout, (c) => {
      c.sql.exec("ALTER TABLE StopTreeAway RENAME TO StopTree").toArray();
    });
    // Its next try is due.
    await within(lead, (c) => {
      c.sql
        .exec(
          "UPDATE StopWalkMember SET dueAt = 0 WHERE waiting = 1 RETURNING memberId",
        )
        .toArray();
      c.sql
        .exec("UPDATE actor_queue SET scheduled = 0 RETURNING messageId")
        .toArray();
    });
    await settle(lead, [scout, relay, deep]);
    expect(await stoppedOf([scout, deep])).toEqual([true, true]);
    expect((await as("person", lead, "GET", "/stop/tree")).body).toMatchObject({
      done: true,
      counts: { waiting: 0, stopped: 4 },
    });
  });

  it("has one that was asleep judge what came while it was stopped, once it's started", async () => {
    const { lead, scout, relay, deep } = await team();
    await storeRunner("person", false);
    const started = await as("person", scout, "POST", "/session", {
      runner: null,
      goal: null,
      message: "work",
      fresh: false,
      resume: false,
    });
    const session = String(field(started.body, "id"));
    await runDurableObjectAlarm(stub(scout));
    await within(scout, (c) =>
      SessionSql.move(
        c.sql,
        { accountId: scout, id: session },
        "asleep",
        Date.now(),
        {},
      ),
    );
    const judged = async (id: number) =>
      (await sentTo(env.InboxDomain, "i" + String(id))).filter(
        (sent) => field(sent.body, "again") === true,
      );
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, [scout, relay, deep], 6);
    expect(await judged(scout)).toHaveLength(0);
    await as("person", lead, "DELETE", "/stop/tree");
    await settle(lead, [scout, relay, deep], 6);
    expect(await judged(scout)).toMatchObject([
      { path: "/asleep", body: { sessionId: session, again: true } },
    ]);
    // One that never had a session has nothing to wake.
    expect(await judged(relay)).toHaveLength(0);
  });

  it("stops everyone a person has, and is theirs alone to ask", async () => {
    const { lead, scout, relay, deep, beside } = await team();
    const all = [lead, scout, relay, deep, beside];
    const me = ACCOUNTS.person;
    expect((await as("stranger", me, "PUT", "/stop/tree")).status).toBe(404);
    const stop = await as("person", me, "PUT", "/stop/tree");
    expect(stop.status).toBe(202);
    await settle(me, all);
    expect(await stoppedOf(all)).toEqual([true, true, true, true, true]);
    await as("person", me, "DELETE", "/stop/tree");
    await settle(me, all);
    expect(await stoppedOf(all)).toEqual([false, false, false, false, false]);
  });

  it("is refused to a stranger and to the agent itself, for stopping, starting and reading", async () => {
    const { lead, scout } = await team();
    for (const method of ["PUT", "DELETE", "GET"])
      expect((await as("stranger", lead, method, "/stop/tree")).status).toBe(
        404,
      );
    // Only the top's own claim reaches an agent under it.
    const body = {
      root: { id: lead, login: "mona/lead", ownerId: ACCOUNTS.person },
      mark: { at: 1, by: { id: 1, login: "x", rank: "person" }, why: "" },
      asked: { id: 1, login: "x", rank: "person" },
      after: 0,
      cause: null,
    };
    const claim = await serviceSeal("auth", "stop-tree", {
      for: relayId(lead),
    });
    expect((await send(scout, claim, "POST", "/stop/tree", body)).status).toBe(
      404,
    );
    expect(await isStopped(scout)).toBe(false);
  });

  it("asks one that joined while it was going, and not one that comes after", async () => {
    const { lead, scout, relay, deep, beside } = await team();
    await as("person", lead, "PUT", "/stop/tree");
    await put(beside, scout);
    // scout is reached first, so beside is found by the walk or told of: either way it's stopped.
    await settle(lead, [scout, relay, deep, beside]);
    expect(await isStopped(beside)).toBe(true);
    const late = await make("late");
    await put(late, scout);
    await send(
      scout,
      await serviceSeal("auth", "tree", { for: scout }),
      "POST",
      "/tree/children",
      { childId: late, tokenId: null, arrived: true },
    );
    await settle(lead, [scout, relay, deep, late]);
    expect(await isStopped(late)).toBe(false);
  });

  it("starts one that has moved away since", async () => {
    const { lead, scout, relay, deep, beside } = await team();
    await as("person", lead, "PUT", "/stop/tree");
    await settle(lead, [scout, relay, deep]);
    await put(relay, beside);
    await as("person", lead, "DELETE", "/stop/tree");
    await settle(lead, [scout, relay, deep]);
    expect(await isStopped(relay)).toBe(false);
  });
});

/** An id that isn't `id`: another agent's claim. */
const relayId = (id: number): number => id + 1;

describe("a tree with two owners in it", () => {
  /** harbor's agent, over one of mona's own, over another of harbor's. */
  async function mixed() {
    await world();
    expect((await construct("org")).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    const top = await make("top", "org");
    const own = await make("own");
    const below = await make("below", "org");
    await put(own, top);
    await put(below, own);
    return { top, own, below, all: [own, below] };
  }

  it("spares another owner's agent, and still reaches those below it", async () => {
    const { top, own, below, all } = await mixed();
    // An owner of the organization who isn't in the chain.
    const stop = await as("stranger", top, "PUT", "/stop/tree");
    expect(stop.status, JSON.stringify(stop.body)).toBe(202);
    await settle(top, all);
    expect(await stoppedOf([top, own, below])).toEqual([true, false, true]);
    expect((await as("stranger", top, "GET", "/stop/tree")).body).toMatchObject(
      {
        counts: { spared: 1, stopped: 2 },
        agents: [
          {
            memberId: own,
            // That it was spared, and its name: nothing else of an agent they've no say over.
            stands: {
              login: "mona/own",
              state: "spared",
              ending: null,
              working: false,
              outside: false,
              own: null,
              refused: null,
            },
          },
        ],
      },
    );
  });

  it("says nothing of a spared agent's own stop", async () => {
    const { top, own, all } = await mixed();
    await as("person", own, "PUT", "/stop", { why: "a private reason" });
    await as("stranger", top, "PUT", "/stop/tree");
    await settle(top, all);
    const { body } = await as("stranger", top, "GET", "/stop/tree?which=all");
    expect(body).toMatchObject({ counts: { spared: 1, own: 0 } });
    expect(JSON.stringify(body)).not.toContain("private");
  });

  it("stops both owners' for a site administrator, who starts them again", async () => {
    const { top, own, below, all } = await mixed();
    const stop = await as("admin", top, "PUT", "/stop/tree");
    expect(stop.status, JSON.stringify(stop.body)).toBe(202);
    await settle(top, all);
    expect(await stoppedOf([top, own, below])).toEqual([true, true, true]);
    expect((await as("admin", top, "DELETE", "/stop/tree")).status).toBe(202);
    await settle(top, all);
    expect(await stoppedOf([top, own, below])).toEqual([false, false, false]);
  });

  it("stops both owners' for the person above them all, and not once they've left the organization", async () => {
    const { top, own, below, all } = await mixed();
    await as("person", ACCOUNTS.person, "PUT", "/stop/tree");
    await settle(ACCOUNTS.person, [top, ...all]);
    expect(await stoppedOf([top, own, below])).toEqual([true, true, true]);
    await as("person", ACCOUNTS.person, "DELETE", "/stop/tree");
    await settle(ACCOUNTS.person, [top, ...all]);
    expect(await stoppedOf([top, own, below])).toEqual([false, false, false]);
    await setMembers("org", ["stranger"], []);
    await as("person", ACCOUNTS.person, "PUT", "/stop/tree");
    await settle(ACCOUNTS.person, [top, ...all]);
    expect(await stoppedOf([top, own, below])).toEqual([false, true, false]);
  });
});
