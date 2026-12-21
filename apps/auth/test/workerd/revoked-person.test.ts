// What becomes of an agent's running session when the person it answers to loses their standing.
//
// An administrator revokes the person (docs/using/access.md, "Revoke this account"): their agents are
// revoked with them, down the tree, those they made for an organization included, so each agent's
// session ends as a revoked agent's does (docs/using/agents.md, "Revoke, restore, retire"). Every token
// of the agent's is refused from its next request; a session on a runner is stopping and its runner is
// sent the stop, whether that runner is a computer or githost's container; in the container its next
// call to Claude is refused; and a session the agent's plugin began on the person's own machine,
// where githost has no runner to tell, ends in its record. Each through the whole cascade from the
// person's own revoke.
//
// The person leaves an organization (docs/api/accounts.md, "When an org agent's creator leaves the
// org"): the organization's agents they head are stopped by it, as an owner's suspension stops one,
// from the member-left walk, until an owner adopts them.
//
// An owner of the organization is made a member (docs/api/accounts.md, "When an owner becomes a
// member"): the tokens they made for agents they don't head end, and every agent goes on running.
//
// A computer the person added to an organization ends there once they may no longer add one: they
// left it, were made a member, or an administrator revoked them (docs/using/agents.md, "Take a
// computer off githost"). It's removed as an owner removes one, so its queue is revoked, which closes its socket
// and ends the sessions on it. Another owner's computers there go on.
//
// The person's own credentials end, one token or all of them at once: their agents work on, by design,
// since an agent holds tokens of its own (docs/using/access.md, "If a token leaks").
import { reads } from "@githost/directory/d1";
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import { policies } from "../../src/agents/agents-actor.ts";
import * as AgentsLeftOps from "../../src/agents/agents-left-ops.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  joinComputer,
  keeps,
  makeWorld,
  principalSeal,
  rawToken,
  runnerSeal,
  sentTo,
  serviceSeal,
  setMembers,
  storeRunner,
} from "./replay.ts";

const having = (some: object): unknown => expect.objectContaining(some);

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

const stubAt = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

/** `method path` at account `id`'s object with `bearer`, answered as status and JSON. */
async function call(
  id: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stubAt(id).fetch("https://auth" + path, {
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

const seal = (as: FixtureAccount): Promise<string> =>
  principalSeal(as, "session");

/** The world: the person, an administrator, a stranger and an organization; no computer yet. */
async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  for (const other of ["org", "stranger"] as const)
    expect((await construct(other)).status).toBe(201);
  await runInDurableObject(
    env.RunnerQueueDomain.getByName("rr1"),
    async (_instance, state) => {
      await state.storage.deleteAll();
    },
  );
}

/** The person makes an agent at `owner` (themself, or an organization they're in): its id. */
async function makeAgent(
  owner: "person" | "org",
  name: string,
): Promise<number> {
  return (await made(owner, name)).id;
}

/** The person, or someone else there, makes an agent at `owner`: its id and its first token. */
async function made(
  owner: "person" | "org",
  name: string,
  by: FixtureAccount = "person",
): Promise<{ id: number; token: string }> {
  const answer = await call(
    ACCOUNTS[owner],
    await seal(by),
    "POST",
    "/agents",
    {
      name,
      displayName: null,
      budget: null,
      grant: null,
    },
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  const id = field(answer.body, "agent", "accountId");
  const token = field(answer.body, "token", "token");
  if (typeof id !== "number" || typeof token !== "string")
    throw new Error("no agent");
  return { id, token };
}

/** The seal auth gives the agent for its own token, as a front's verify gets it. */
async function ownSeal(id: number, token: string): Promise<string> {
  const verified = await call(id, token, "POST", "/verify", {
    aud: ["auth"],
    rid: "test",
    meter: null,
  });
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  return String(field(verified.body, "seal"));
}

/** The person makes agent `id` another token: its secret. */
async function mintedBy(id: number): Promise<string> {
  const minted = await call(id, await seal("person"), "POST", "/tokens", {
    name: "ci",
    full: false,
    permissions: {},
    repositories: "all",
    refs: null,
    paths: null,
    agentsOrg: null,
    expires: { kind: "default" },
  });
  expect(minted.status, JSON.stringify(minted.body)).toBe(201);
  return String(field(minted.body, "token"));
}

/** The organization's Account hears that the person left it, or owns it no longer, as of `at`. */
async function hear(lost: "left" | "demoted", at: number): Promise<void> {
  const heard = await call(
    ACCOUNTS.org,
    await serviceSeal("auth", "member-left", { for: ACCOUNTS.person }),
    "POST",
    lost === "left" ? "/agents/member-left" : "/agents/owner-demoted",
    { memberId: ACCOUNTS.person, at },
  );
  expect(heard.status, JSON.stringify(heard.body)).toBe(204);
}

/** The rows account `id`'s object reads and writes from now until the answer is called, as they're billed. */
async function countRows(
  id: number,
): Promise<() => { read: number; written: number }> {
  const cursors: ReturnType<SqlStorage["exec"]>[] = [];
  let counting = true;
  await runInDurableObject(stubAt(id), (instance, state) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const sql = instance.context?.sql ?? state.storage.sql;
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]) => {
        const cursor = exec(query, ...bindings);
        if (counting) cursors.push(cursor);
        return cursor;
      },
    });
  });
  return () => {
    counting = false;
    return {
      read: cursors.reduce((sum, { rowsRead }) => sum + rowsRead, 0),
      written: cursors.reduce((sum, { rowsWritten }) => sum + rowsWritten, 0),
    };
  };
}

/** The keys of the notices the organization's owners have of agents that stopped. */
async function stoppedNotices(): Promise<number> {
  return await runInDurableObject(
    stubAt(ACCOUNTS.org),
    (_i, state) =>
      state.storage.sql
        .exec("SELECT * FROM Notice")
        .toArray()
        .filter((row) => JSON.stringify(row).includes("creator-left:")).length,
  );
}

/** The person starts `agent`'s session where its owner's pick puts it: its id and runner. */
async function startSession(
  agent: number,
): Promise<{ id: string; runner: string }> {
  const started = await call(agent, await seal("person"), "POST", "/session", {
    runner: null,
    goal: null,
    message: null,
    fresh: false,
    resume: false,
  });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  // Its job goes to its runner from its own queue (session/prepare).
  await runDurableObjectAlarm(stubAt(agent));
  return {
    id: String(field(started.body, "id")),
    runner: String(field(started.body, "runner")),
  };
}

/** Its runner says the session runs. */
async function running(
  agent: number,
  session: { id: string; runner: string },
): Promise<void> {
  const moved = await call(
    agent,
    await serviceSeal("auth", "runner-queue/moved", { for: agent }),
    "POST",
    "/session/moved",
    {
      kind: "session/moved",
      agentId: agent,
      session: session.id,
      runner: session.runner,
      seq: 1,
      state: "running",
      why: null,
      nativeId: "n-" + session.id,
      workdir: "/work/agent",
      kept: null,
    },
  );
  expect(moved.status, JSON.stringify(moved.body)).toBe(204);
}

/** The agent's newest session, as the agent itself reads it. */
async function newest(agent: number): Promise<unknown> {
  return await runInDurableObject(
    stubAt(agent),
    (_i, state) =>
      state.storage.sql
        .exec<{ id: string; state: string; endedWhy: string | null }>(
          "SELECT id, state, endedWhy FROM Session WHERE accountId = ? ORDER BY startedAt DESC, rowid DESC LIMIT 1",
          agent,
        )
        .toArray()[0],
  );
}

/** The jobs runner `runner`'s queue was sent, in order. */
async function jobs(runner: string): Promise<unknown[]> {
  return (await sentTo(env.RunnerQueueDomain, "r" + runner))
    .filter((s) => s.method === "POST" && s.path === "/jobs")
    .map((s) => s.body);
}

/** Run `id`'s alarms until it owes nothing (or `max` runs). */
async function settle(id: number, max = 8): Promise<void> {
  for (let i = 0; i < max; i++)
    if (!(await runDurableObjectAlarm(stubAt(id)))) return;
}

/** An administrator revokes the person, and the cascade runs down to `agents`. */
async function revokePerson(agents: readonly number[]): Promise<void> {
  const revoked = await call(
    ACCOUNTS.person,
    await seal("admin"),
    "POST",
    "/revoke",
  );
  expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
  await settle(ACCOUNTS.person);
  for (const agent of agents) await settle(agent);
}

/** May the engine's claim for `agent`'s container call Claude, as `owner`'s object answers. */
async function spend(owner: number, agent: number): Promise<unknown> {
  const answer = await call(
    owner,
    await serviceSeal("engine", "container", { for: agent }),
    "POST",
    "/claude/spend",
    { call: "c1", model: "claude-opus-5-5", maxTokens: 1000 },
  );
  return answer.body;
}

/** The runner's ask for a session token, as `owner`'s computer r1 makes it. */
async function runnersToken(
  agent: number,
  owner: FixtureAccount,
  session: string,
): Promise<unknown> {
  return (
    await call(
      agent,
      await runnerSeal("r1", owner),
      "GET",
      "/session/token?session=" + session,
    )
  ).body;
}

/** Whether `token` still verifies at agent `id`'s Account. */
async function verifies(id: number, token: string): Promise<boolean> {
  const answer = await call(id, token, "POST", "/verify", {
    aud: ["repo"],
    rid: "test",
    meter: null,
  });
  return answer.status === 200;
}

/**
 * Have `during` answer the calls account `id`'s object makes to other Accounts, until it's woken
 * again: where a request stands waiting on one, another can run there.
 */
async function answering(
  id: number,
  during: (
    request: Request,
    send: () => Promise<Response>,
    instance: AccountDomain,
  ) => Promise<Response>,
): Promise<void> {
  await runInDurableObject(stubAt(id), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    const real = context.env.AccountDomain;
    const namespace = new Proxy(real, {
      get(target, key) {
        if (key !== "getByName") {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          const bound: unknown = value.bind(target);
          return bound;
        }
        return (name: string) => ({
          fetch: (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            return during(
              request,
              () => target.getByName(name).fetch(request),
              instance,
            );
          },
        });
      },
    });
    instance.context = {
      ...context,
      env: { ...context.env, AccountDomain: namespace },
    };
  });
}

/** The queued message that walks for each kind of standing lost. */
const STEP_OF = {
  left: "agents/member-left",
  demoted: "agents/owner-demoted",
} as const;

/** A grant that lets an agent make agents. */
const MAKES_AGENTS = {
  scopes: {},
  repos: [],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};

const stopJob = (session: string): unknown =>
  having({ spec: having({ kind: "stop", session }) });

describe("a person an administrator revokes", () => {
  it("has their agent's session on their computer stopped there, and the token it holds refused", async () => {
    await world();
    await storeRunner("person", false);
    const agent = await makeAgent("person", "scout-a");
    const session = await startSession(agent);
    expect(session.runner).toBe("r1");
    await running(agent, session);
    const held = field(
      await runnersToken(agent, "person", session.id),
      "token",
    );
    if (typeof held !== "string") throw new Error("no session token");
    expect(await verifies(agent, held)).toBe(true);

    await revokePerson([agent]);
    expect(await verifies(agent, held)).toBe(false);
    expect(await runnersToken(agent, "person", session.id)).toEqual({
      refused: "ended",
    });
    expect(await newest(agent)).toMatchObject({
      id: session.id,
      state: "stopping",
    });
    expect((await jobs("r1")).at(-1)).toEqual(stopJob(session.id));
  });

  it("has their agent's session in githost's container stopped, and its next call to Claude refused", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    const agent = await makeAgent("person", "scout-b");
    const session = await startSession(agent);
    expect(session.runner).not.toBe("r1");
    await running(agent, session);
    expect(await spend(ACCOUNTS.person, agent)).toMatchObject({ may: true });

    await revokePerson([agent]);
    expect(await spend(ACCOUNTS.person, agent)).toMatchObject({ may: false });
    expect(await newest(agent)).toMatchObject({
      id: session.id,
      state: "stopping",
    });
    expect((await jobs(session.runner)).at(-1)).toEqual(stopJob(session.id));
  });

  it("ends their agent's session on their own machine, which its plugin began, and refuses its token", async () => {
    await world();
    const { id: agent, token } = await made("person", "scout-c");
    // Its plugin begins it on the agent's own token. githost has no runner there to tell: the
    // session ends in its record, and the agent's tokens are refused.
    const begun = await call(
      agent,
      await ownSeal(agent, token),
      "POST",
      "/session/machine",
      {
        nativeId: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
        machine: { id: "0b5e2a4c-6f1d", name: "Studio" },
      },
    );
    expect(begun.status, JSON.stringify(begun.body)).toBe(200);
    const session = String(field(begun.body, "session"));

    await revokePerson([agent]);
    expect(await verifies(agent, token)).toBe(false);
    expect(await newest(agent)).toMatchObject({
      id: session,
      state: "ended",
      endedWhy: "revoked",
    });
  });

  it("takes the organization's agents they made, stopping their sessions there", async () => {
    await world();
    await setMembers("org", ["person"], []);
    await keeps(ACCOUNTS.org);
    const agent = await makeAgent("org", "org-scout");
    const session = await startSession(agent);
    await running(agent, session);
    expect(await spend(ACCOUNTS.org, agent)).toMatchObject({ may: true });

    await revokePerson([agent]);
    expect(await spend(ACCOUNTS.org, agent)).toMatchObject({
      may: false,
      why: "agent",
    });
    expect(await newest(agent)).toMatchObject({
      id: session.id,
      state: "stopping",
    });
    expect((await jobs(session.runner)).at(-1)).toEqual(stopJob(session.id));
  });

  it("takes an agent of theirs still being made, once it's made", async () => {
    await world();
    let revoked = 0;
    await answering(ACCOUNTS.person, async (request, send, instance) => {
      const response = await send();
      // The agent has its first token and isn't yet among the person's: the revoke and its whole
      // cascade run here.
      if (revoked === 0 && new URL(request.url).pathname === "/tokens") {
        revoked = (
          await call(ACCOUNTS.person, await seal("admin"), "POST", "/revoke")
        ).status;
        await instance.alarm();
      }
      return response;
    });
    const { id: agent, token } = await made("person", "scout-d");
    expect(revoked).toBe(200);
    await settle(ACCOUNTS.person);
    await settle(agent);
    expect(await verifies(agent, token)).toBe(false);
  });
});

describe("a person whose own credentials end, their account staying live", () => {
  /** The person's own full token: its id and text. */
  async function ownToken(): Promise<{ id: string; token: string }> {
    const token = await rawToken("person", "personal", "person");
    const list = await call(
      ACCOUNTS.person,
      await seal("person"),
      "GET",
      "/tokens",
    );
    const id = field(list.body, "tokens", "0", "tokenId");
    if (typeof id !== "string")
      throw new Error("no token: " + JSON.stringify(list.body));
    return { id, token };
  }

  for (const [what, end] of [
    ["one token", (id: string) => "/tokens/" + id],
    ["every credential", () => "/credentials"],
  ] as const)
    it(`keeps their agents' sessions running, on their computer and in githost's container: ${what}`, async () => {
      await world();
      const own = await ownToken();
      const mine = await ownSeal(ACCOUNTS.person, own.token);
      // On their computer, with the session token it holds.
      await storeRunner("person", false);
      const there = await call(ACCOUNTS.person, mine, "POST", "/agents", {
        name: "scout-there",
        displayName: null,
        budget: null,
        grant: null,
      });
      expect(there.status, JSON.stringify(there.body)).toBe(201);
      const onComputer = Number(field(there.body, "agent", "accountId"));
      const first = String(field(there.body, "token", "token"));
      const computer = await startSession(onComputer);
      expect(computer.runner).toBe("r1");
      await running(onComputer, computer);
      const held = field(
        await runnersToken(onComputer, "person", computer.id),
        "token",
      );
      if (typeof held !== "string") throw new Error("no session token");
      // In the organization's container.
      await setMembers("org", ["person"], []);
      await keeps(ACCOUNTS.org);
      const inCloud = await makeAgent("org", "scout-cloud");
      const cloud = await startSession(inCloud);
      expect(cloud.runner).not.toBe("r1");
      await running(inCloud, cloud);

      const ended = await call(
        ACCOUNTS.person,
        await seal("person"),
        "DELETE",
        end(own.id),
      );
      expect(ended.status, JSON.stringify(ended.body)).toBeLessThan(300);
      for (const id of [ACCOUNTS.person, ACCOUNTS.org, onComputer, inCloud])
        await settle(id);

      expect(await verifies(ACCOUNTS.person, own.token)).toBe(false);
      // The agent's own token works on, though the token that made it ended, and so does its session's.
      expect(await verifies(onComputer, first)).toBe(true);
      expect(await verifies(onComputer, held)).toBe(true);
      expect(await spend(ACCOUNTS.org, inCloud)).toMatchObject({ may: true });
      for (const [agent, session] of [
        [onComputer, computer],
        [inCloud, cloud],
      ] as const) {
        expect(await newest(agent)).toMatchObject({
          id: session.id,
          state: "running",
        });
        expect(await jobs(session.runner)).not.toContainEqual(
          stopJob(session.id),
        );
      }
    });
});

describe("an organization's agent whose creator leaves the organization", () => {
  /** The member-left walk at the organization, for the person, run to its end. */
  async function leave(agents: readonly number[]): Promise<void> {
    await setMembers("org", ["stranger"], []);
    await hear("left", Date.now());
    await settle(ACCOUNTS.org);
    for (const agent of agents) await settle(agent);
  }

  it("is stopped by the organization, with its session in githost's container and its next call to Claude", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    await keeps(ACCOUNTS.org);
    const agent = await makeAgent("org", "org-lead");
    const session = await startSession(agent);
    await running(agent, session);
    expect(await spend(ACCOUNTS.org, agent)).toMatchObject({ may: true });

    await leave([agent]);
    expect(await spend(ACCOUNTS.org, agent)).toMatchObject({
      may: false,
      why: "ended",
    });
    expect(await newest(agent)).toMatchObject({
      id: session.id,
      state: "stopping",
    });
    expect((await jobs(session.runner)).at(-1)).toEqual(stopJob(session.id));
    // Its page says why, as before.
    const tree = await call(agent, await seal("stranger"), "GET", "/tree");
    expect(field(tree.body, "stopped")).toMatchObject({
      reason: "creator_left",
      orgId: ACCOUNTS.org,
    });
    // The instance's backup reads the whole stop, to restore it with; who left, no longer a member,
    // reads only that it's unavailable.
    const readBy = async (seal: string): Promise<unknown> =>
      field((await call(agent, seal, "GET", "/tree")).body, "stopped");
    expect(
      await readBy(
        await serviceSeal("api", "instance-export", { for: ACCOUNTS.admin }),
      ),
    ).toEqual({
      reason: "creator_left",
      orgId: ACCOUNTS.org,
      stop: {
        at: expect.any(Number) as number,
        by: "octo-org",
        rank: "owner",
        why: "the person it worked for left the organization",
      },
    });
    expect(await readBy(await seal("person"))).toEqual({
      reason: "unavailable",
    });

    // An owner adopts it: the stop is lifted, and it may call Claude again.
    const adopted = await call(
      agent,
      await seal("stranger"),
      "PUT",
      "/creator",
      { creatorId: ACCOUNTS.stranger },
    );
    expect(adopted.status, JSON.stringify(adopted.body)).toBeLessThan(300);
    await settle(agent);
    expect(await spend(ACCOUNTS.org, agent)).toMatchObject({ may: true });
    expect(
      field(
        (await call(agent, await seal("stranger"), "GET", "/tree")).body,
        "stopped",
      ),
    ).toBeNull();
  });

  it("is restored from a backup stopped, its creator a member there or not, until an owner adopts it", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    const agent = await makeAgent("org", "org-lead");
    await leave([agent]);
    const stoppedAt = async (id: number): Promise<unknown> =>
      field(
        (await call(id, await seal("stranger"), "GET", "/tree")).body,
        "stopped",
      );
    const was = await stoppedAt(agent);

    // As a backup's line carries it, to an instance where the person is a member.
    await setMembers("org", ["person", "stranger"], []);
    const answer = await call(
      ACCOUNTS.org,
      await serviceSeal("api", "admin", { for: ACCOUNTS.admin }),
      "POST",
      "/agents/restore",
      {
        name: "restored",
        displayName: null,
        creator: "mona",
        grant: null,
        token: false,
        mayStart: true,
        stopped: field(was, "stop"),
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    const restored = Number(field(answer.body, "agent", "accountId"));
    expect(await stoppedAt(restored)).toEqual(was);
    expect(was).toMatchObject({
      reason: "creator_left",
      stop: { by: "octo-org", rank: "owner" },
    });

    const adopted = await call(
      restored,
      await seal("stranger"),
      "PUT",
      "/creator",
      { creatorId: ACCOUNTS.stranger },
    );
    expect(adopted.status, JSON.stringify(adopted.body)).toBeLessThan(300);
    expect(await stoppedAt(restored)).toBeNull();
  });

  it("is stopped on the organization's computer", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    await storeRunner("org", false);
    const agent = await makeAgent("org", "org-scout");
    const session = await startSession(agent);
    expect(session.runner).toBe("r1");
    await running(agent, session);

    await leave([agent]);
    expect(await newest(agent)).toMatchObject({
      id: session.id,
      state: "stopping",
    });
    expect((await jobs("r1")).at(-1)).toEqual(stopJob(session.id));
  });

  it("is left alone when someone else heads it", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    await keeps(ACCOUNTS.org);
    const agent = await makeAgent("org", "org-other");
    const session = await startSession(agent);
    await running(agent, session);
    // The stranger leaves, not the person who made it.
    await setMembers("org", ["person"], []);
    const left = await call(
      ACCOUNTS.org,
      await serviceSeal("auth", "member-left", { for: ACCOUNTS.stranger }),
      "POST",
      "/agents/member-left",
      { memberId: ACCOUNTS.stranger, at: Date.now() },
    );
    expect(left.status).toBe(204);
    await settle(ACCOUNTS.org);
    await settle(agent);
    expect(await newest(agent)).toMatchObject({
      id: session.id,
      state: "running",
    });
    expect(await spend(ACCOUNTS.org, agent)).toMatchObject({ may: true });
  });

  it("is stopped when the person leaves again while the walk for their last leaving runs", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    const first = await made("org", "org-first");
    const second = await made("org", "org-second");
    const [low, high] =
      first.id < second.id ? [first, second] : [second, first];
    const at = Date.now();
    let rejoinedToken = "";
    let calls = 0;
    await answering(ACCOUNTS.org, async (_request, send) => {
      calls += 1;
      if (calls !== 2) return await send();
      // The first agent has answered. They rejoin, make a token there, and leave again; and the
      // second agent doesn't answer this time.
      await setMembers("org", ["person", "stranger"], []);
      rejoinedToken = await mintedBy(low.id);
      expect(await verifies(low.id, rejoinedToken)).toBe(true);
      await setMembers("org", ["stranger"], []);
      await hear("left", at + 1);
      return new Response(null, { status: 503 });
    });
    await setMembers("org", ["stranger"], []);
    await hear("left", at);
    await settle(ACCOUNTS.org);
    expect(calls).toBeGreaterThan(2);
    expect(await verifies(low.id, rejoinedToken)).toBe(false);
    expect(await verifies(high.id, high.token)).toBe(false);
  });
});

describe("an organization's agent still being made as someone it answers to loses their standing", () => {
  /** The whole change, walk and all, in the stretch where the agent has its token and isn't made yet. */
  async function meanwhile(lost: "left" | "demoted"): Promise<() => boolean> {
    let heard = false;
    await answering(ACCOUNTS.org, async (request, send, instance) => {
      const response = await send();
      if (!heard && new URL(request.url).pathname === "/tokens") {
        heard = true;
        await setMembers(
          "org",
          ["stranger"],
          lost === "demoted" ? ["person"] : [],
        );
        await hear(lost, Date.now());
        await instance.alarm();
      }
      return response;
    });
    return () => heard;
  }

  const stoppedOf = async (id: number): Promise<unknown> =>
    field(
      (await call(id, await seal("stranger"), "GET", "/tree")).body,
      "stopped",
    );

  /** The asks the organization has queued of agents a walk passed by. */
  const asks = async (): Promise<number> =>
    await runInDurableObject(
      stubAt(ACCOUNTS.org),
      (_i, state) =>
        state.storage.sql
          .exec("SELECT * FROM actor_queue")
          .toArray()
          .filter((row) => JSON.stringify(row).includes("agents/made")).length,
    );

  /** An agent the other owner heads that makes agents, with a full token `by` gave it. */
  async function maker(by: "person" | "admin") {
    const answer = await call(
      ACCOUNTS.org,
      await seal("stranger"),
      "POST",
      "/agents",
      {
        name: "org-maker",
        displayName: null,
        budget: null,
        grant: MAKES_AGENTS,
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    const id = Number(field(answer.body, "agent", "accountId"));
    // An owner of the organization's replaces its tokens; an administrator of the site's rotates its first.
    const given = await call(
      id,
      await seal(by),
      "POST",
      by === "person"
        ? "/tokens/replace"
        : "/tokens/" +
            String(field(answer.body, "token", "view", "tokenId")) +
            "/rotate",
    );
    expect(given.status, JSON.stringify(given.body)).toBe(201);
    return {
      id,
      token: String(
        field(given.body, ...(by === "person" ? ["token"] : []), "token"),
      ),
    };
  }

  /** The agent `as` names makes one below it: its id and first token. */
  async function below(
    as: { readonly id: number; readonly token: string },
    name: string,
  ): Promise<{ id: number; token: string }> {
    const child = await call(
      ACCOUNTS.org,
      await ownSeal(as.id, as.token),
      "POST",
      "/agents",
      { name, displayName: null, budget: null, grant: null },
    );
    expect(child.status, JSON.stringify(child.body)).toBe(201);
    return {
      id: Number(field(child.body, "agent", "accountId")),
      token: String(field(child.body, "token", "token")),
    };
  }

  it("is stopped once it's made when the person at its head left, its token refused and the owners told once", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    const left = await meanwhile("left");
    const { id, token } = await made("org", "org-late");
    expect(left()).toBe(true);
    await settle(ACCOUNTS.org);
    await settle(id);
    expect(await verifies(id, token)).toBe(false);
    expect(await stoppedOf(id)).toMatchObject({ reason: "creator_left" });
    expect(await stoppedNotices()).toBe(1);
  });

  it("is told of by itself when it's made while the walk asks the others", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    await made("org", "org-early");
    let late: { id: number; token: string } | undefined;
    let asked = false;
    await answering(ACCOUNTS.org, async (request, send) => {
      if (!asked && new URL(request.url).pathname === "/tokens/made-by") {
        asked = true;
        // The owners' notice has gone, naming org-early alone.
        expect(await stoppedNotices()).toBe(1);
        late = await made("org", "org-late");
      }
      return await send();
    });
    await hear("left", Date.now());
    await settle(ACCOUNTS.org);
    if (late === undefined) throw new Error("not made");
    await settle(late.id);
    expect(await verifies(late.id, late.token)).toBe(false);
    expect(await stoppedOf(late.id)).toMatchObject({ reason: "creator_left" });
    expect(await stoppedNotices()).toBe(2);
  });

  it("costs each step of its walk the same however many agents there are and walks finished before", async () => {
    const most: { read: number; written: number }[] = [];
    for (const [finished, agents] of [
      [20, 40],
      [200, 80],
    ] as const) {
      await world();
      await setMembers("org", ["person", "stranger"], []);
      const { id } = await made("org", "org-own");
      await runInDurableObject(stubAt(ACCOUNTS.org), (_i, { storage }) => {
        const row = storage.sql
          .exec("SELECT * FROM OwnedAgent WHERE accountId = ?", id)
          .one();
        for (let i = 0; i < agents; i++) {
          const copy = {
            ...row,
            accountId: id + 1000 + i,
            // Half made by the person, half one level down, by their agent.
            creatorId: i % 2 === 0 ? row.creatorId : id,
            name: `org-copy-${String(i)}`,
            nameLc: `org-copy-${String(i)}`,
            path: null,
          };
          const columns = Object.keys(copy);
          storage.sql.exec(
            `INSERT INTO OwnedAgent (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
            ...Object.values(copy),
          );
        }
      });
      // The copies have no account to ask: each answers that there was nothing to end.
      await answering(ACCOUNTS.org, async (request, send) =>
        new URL(request.url).pathname.startsWith("/tokens/")
          ? new Response(null, { status: 204 })
          : await send(),
      );
      for (const [lost, table] of [
        ["left", "MemberLeft"],
        ["demoted", "OwnerDemoted"],
      ] as const) {
        const count = async (where: string): Promise<number> =>
          await runInDurableObject(
            stubAt(ACCOUNTS.org),
            (_i, state) =>
              state.storage.sql
                .exec(`SELECT memberId FROM ${table} WHERE ${where}`)
                .toArray().length,
          );
        await runInDurableObject(stubAt(ACCOUNTS.org), (_i, state) => {
          for (let i = 0; i < finished; i++)
            state.storage.sql.exec(
              `INSERT INTO ${table} (memberId, at, doneAt) VALUES (?, 1, 1)`,
              900_000 + i,
            );
        });
        await hear(lost, Date.now());
        const steps: { read: number; written: number }[] = [];
        // The message's own steps, without an alarm's fixed cost, as its ceiling counts it.
        while ((await count("doneAt IS NULL")) > 0 && steps.length < 20) {
          const rows = await countRows(ACCOUNTS.org);
          await runInDurableObject(stubAt(ACCOUNTS.org), async (instance) => {
            const context =
              instance instanceof AccountDomain
                ? instance.initContext(reads(env.directory), reads(env.signin))
                : undefined;
            if (context === undefined) throw new Error("not an Account");
            await AgentsLeftOps.step(context, lost, ACCOUNTS.person);
          });
          steps.push(rows());
        }
        expect(steps.length).toBeGreaterThan(agents / 8);
        most.push({
          read: Math.max(...steps.map(({ read }) => read)),
          written: Math.max(...steps.map(({ written }) => written)),
        });
        // The finish dropped a few of the old ones.
        expect(await count("true")).toBe(finished + 1 - 5);
        const declared = policies[STEP_OF[lost]].rows;
        if (declared === undefined) throw new Error("no rows declared");
        expect(most.at(-1)?.read).toBeLessThanOrEqual(declared.read);
        expect(most.at(-1)?.written).toBeLessThanOrEqual(declared.written);
      }
      const titles = await runInDurableObject(
        stubAt(ACCOUNTS.org),
        (_i, state) =>
          state.storage.sql
            .exec<{ title: string }>("SELECT title FROM Notice")
            .toArray()
            .map(({ title }) => title),
      );
      expect(titles).toContainEqual(
        expect.stringContaining("at least 20 agents there stopped: "),
      );
      // None of those walked is live: no notice, however many there may be past them.
      await runInDurableObject(stubAt(ACCOUNTS.org), (_i, state) => {
        state.storage.sql.exec("DELETE FROM Notice");
        state.storage.sql.exec("UPDATE OwnedAgent SET revokedAt = 1");
      });
      await hear("left", Date.now() + 1);
      await settle(ACCOUNTS.org, 40);
      expect(
        await runInDurableObject(stubAt(ACCOUNTS.org), (_i, state) =>
          state.storage.sql.exec("SELECT title FROM Notice").toArray(),
        ),
      ).toEqual([]);
    }
    expect(most.slice(2)).toEqual(most.slice(0, 2));
  });

  it("goes on working when whoever its first token came from is made a member, and that token ends", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    const by = await maker("person");
    const demoted = await meanwhile("demoted");
    const { id, token } = await below(by, "org-late");
    expect(demoted()).toBe(true);
    await settle(ACCOUNTS.org);
    await settle(id);
    expect(await verifies(id, token)).toBe(false);
    expect(await stoppedOf(id)).toBeNull();
    expect(await stoppedNotices()).toBe(0);
  });

  it("keeps its token when nobody's standing changed, whoever that came from", async () => {
    await world();
    await setMembers("org", ["stranger"], ["person"]);
    const own = await made("org", "org-fine", "stranger");
    // A site administrator who isn't a member here may make an agent a token.
    const by = await maker("admin");
    const child = await below(by, "org-below");
    expect(await asks()).toBe(0);
    await settle(ACCOUNTS.org);
    for (const { id, token } of [own, by, child]) {
      expect(await verifies(id, token)).toBe(true);
      expect(await stoppedOf(id)).toBeNull();
    }
    expect(await stoppedNotices()).toBe(0);
  });

  for (const lost of ["left", "demoted"] as const)
    it(`isn't begun on a seal from before ${lost === "left" ? "the person at its maker's head left" : "its maker's token ended with a demotion"}, once the walk is done`, async () => {
      await world();
      await setMembers("org", ["person", "stranger"], []);
      let by: { readonly id: number; readonly token: string };
      if (lost === "demoted") by = await maker("person");
      else {
        const answer = await call(
          ACCOUNTS.org,
          await seal("person"),
          "POST",
          "/agents",
          {
            name: "org-own",
            displayName: null,
            budget: null,
            grant: MAKES_AGENTS,
          },
        );
        expect(answer.status, JSON.stringify(answer.body)).toBe(201);
        by = {
          id: Number(field(answer.body, "agent", "accountId")),
          token: String(field(answer.body, "token", "token")),
        };
      }
      const before = await ownSeal(by.id, by.token);
      const make = async (name: string) =>
        await call(ACCOUNTS.org, before, "POST", "/agents", {
          name,
          displayName: null,
          budget: null,
          grant: null,
        });
      // The seal makes agents while the standing it was signed on holds.
      expect((await make("org-first")).status).toBe(201);

      await setMembers(
        "org",
        ["stranger"],
        lost === "demoted" ? ["person"] : [],
      );
      await hear(lost, Date.now());
      await settle(ACCOUNTS.org);
      const refused = await make("org-second");
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(
        await runInDurableObject(stubAt(ACCOUNTS.org), (_i, state) =>
          state.storage.sql
            .exec("SELECT name FROM OwnedAgent WHERE name = 'org-second'")
            .toArray(),
        ),
      ).toEqual([]);
    });

  it("is finished hours later only by someone who may make it then, and works on once they may again", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    const make = async () =>
      await call(ACCOUNTS.org, await seal("person"), "POST", "/agents", {
        name: "org-slow",
        displayName: null,
        budget: null,
        grant: null,
      });
    // The first try stops partway: the agent has its account, and isn't made.
    let failed = false;
    await answering(ACCOUNTS.org, async (request, send) => {
      if (!failed && new URL(request.url).pathname === "/tokens") {
        failed = true;
        return new Response(null, { status: 503 });
      }
      return await send();
    });
    expect((await make()).status).toBeGreaterThanOrEqual(500);
    expect(failed).toBe(true);

    await setMembers("org", ["stranger"], []);
    await hear("left", Date.now());
    await settle(ACCOUNTS.org);
    await runInDurableObject(stubAt(ACCOUNTS.org), (_i, state) => {
      for (const set of [
        "UPDATE MemberLeft SET at = at - 7200000, doneAt = doneAt - 7200000",
        "UPDATE OwnedAgent SET createdAt = createdAt - 7200000 WHERE made = 0",
      ])
        state.storage.sql.exec(set);
    });
    expect((await make()).status).toBe(403);

    await setMembers("org", ["person", "stranger"], []);
    const again = await make();
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    const id = Number(field(again.body, "agent", "accountId"));
    expect(await asks()).toBe(0);
    await settle(ACCOUNTS.org);
    expect(
      await verifies(id, String(field(again.body, "token", "token"))),
    ).toBe(true);
    expect(await stoppedOf(id)).toBeNull();
  });

  it("is left alone below an agent the organization itself heads", async () => {
    await world();
    await setMembers("org", ["stranger"], []);
    // Restored where whoever made it is unknown: the organization heads it.
    const answer = await call(
      ACCOUNTS.org,
      await serviceSeal("api", "admin", { for: ACCOUNTS.admin }),
      "POST",
      "/agents/restore",
      {
        name: "restored",
        displayName: null,
        creator: null,
        grant: null,
        token: true,
        mayStart: true,
        stopped: null,
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    const root = {
      id: Number(field(answer.body, "agent", "accountId")),
      token: String(field(answer.body, "token", "token")),
    };
    const child = await below(root, "org-below");
    expect(await asks()).toBe(0);
    await settle(ACCOUNTS.org);
    for (const { id, token } of [root, child]) {
      expect(await verifies(id, token)).toBe(true);
      expect(await stoppedOf(id)).toBeNull();
    }
    expect(await stoppedNotices()).toBe(0);
  });
});

describe("an owner of an organization made a member of it", () => {
  /** Two owners, an agent the person heads and one the other heads, each running, with the person's tokens. */
  async function twoAgents() {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    await keeps(ACCOUNTS.org);
    const own = await made("org", "org-own");
    const other = await made("org", "org-other", "stranger");
    const ownSession = await startSession(own.id);
    const otherSession = await startSession(other.id);
    await running(own.id, ownSession);
    await running(other.id, otherSession);
    const token = await mintedBy(other.id);
    expect(await verifies(other.id, token)).toBe(true);
    return { own, other, token };
  }

  it("keeps the agents they head and their tokens, and loses the tokens they made for others", async () => {
    const { own, other, token } = await twoAgents();
    await setMembers("org", ["stranger"], ["person"]);
    await hear("demoted", Date.now());
    await settle(ACCOUNTS.org);
    await settle(own.id);
    await settle(other.id);

    expect(await verifies(other.id, token)).toBe(false);
    expect(await verifies(other.id, other.token)).toBe(true);
    expect(await verifies(own.id, own.token)).toBe(true);
    expect(await newest(own.id)).toMatchObject({ state: "running" });
    expect(await newest(other.id)).toMatchObject({ state: "running" });
    expect(await stoppedNotices()).toBe(0);
  });

  it("then leaves, while the walk for that runs: their agents stop and the owners are told", async () => {
    const { own, other, token } = await twoAgents();
    await setMembers("org", ["stranger"], ["person"]);
    const at = Date.now();
    let calls = 0;
    await answering(ACCOUNTS.org, async (_request, send) => {
      calls += 1;
      if (calls === 1) {
        await setMembers("org", ["stranger"], []);
        await hear("left", at + 1);
      }
      return await send();
    });
    await hear("demoted", at);
    await settle(ACCOUNTS.org);
    await settle(own.id);
    await settle(other.id);

    expect(await verifies(other.id, token)).toBe(false);
    expect(await verifies(own.id, own.token)).toBe(false);
    expect(await newest(own.id)).toMatchObject({ state: "stopping" });
    expect(await newest(other.id)).toMatchObject({ state: "running" });
    expect(await stoppedNotices()).toBe(1);
  });

  it("loses every token they made for an agent, however many", async () => {
    const { other, token } = await twoAgents();
    const tokens = [token];
    for (let i = 0; i < 11; i++) tokens.push(await mintedBy(other.id));
    await setMembers("org", ["stranger"], ["person"]);
    await hear("demoted", Date.now());
    await settle(ACCOUNTS.org);
    for (const each of tokens)
      expect(await verifies(other.id, each)).toBe(false);
    expect(await verifies(other.id, other.token)).toBe(true);
  });

  it("ends them within the rows its route declares, however many there are", async () => {
    const { other } = await twoAgents();
    for (let i = 0; i < 29; i++) await mintedBy(other.id);
    const asks: { status: number; read: number; written: number }[] = [];
    do {
      const rows = await countRows(other.id);
      const answer = await call(
        other.id,
        await serviceSeal("auth", "member-left", { for: other.id }),
        "POST",
        "/tokens/owner-demoted",
        { memberId: ACCOUNTS.person, at: Date.now() },
      );
      asks.push({ status: answer.status, ...rows() });
    } while (asks.at(-1)?.status === 200 && asks.length < 20);
    // Five an ask, and a last one that finds none.
    expect(asks.map(({ status }) => status)).toEqual([
      200, 200, 200, 200, 200, 200, 204,
    ]);
    const declared = ACCOUNT_ROUTES.find(
      ({ path, aspect }) =>
        path === "/tokens/owner-demoted" && aspect === "credential",
    )?.rows;
    if (declared === undefined) throw new Error("no rows declared");
    for (const { read, written } of asks) {
      expect(read).toBeLessThanOrEqual(declared.read);
      expect(written).toBeLessThanOrEqual(declared.written);
    }
  });

  it("keeps a token they made once they owned it again", async () => {
    const { other, token } = await twoAgents();
    // Made an owner again before the walk reached the agent: what they made since is theirs to make.
    await hear("demoted", Date.now() - 60_000);
    await settle(ACCOUNTS.org);
    expect(await verifies(other.id, token)).toBe(true);
  });
});

describe("the tokens an agent makes with a token someone else made for it", () => {
  /** A token's id and secret, from an answer that made it. */
  const tokenIn = (answer: unknown, ...path: string[]) => ({
    id: String(field(answer, ...path, "view", "tokenId")),
    token: String(field(answer, ...path, "token")),
  });

  /** As the agent, on `token`: the token with id `tokenId` in its place by a new one. */
  async function rotatedBy(agent: number, token: string, tokenId: string) {
    const rotated = await call(
      agent,
      await ownSeal(agent, token),
      "POST",
      "/tokens/" + tokenId + "/rotate",
    );
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(201);
    return tokenIn(rotated.body);
  }

  /** Two owners, an agent the other heads, and a full token the person made for it. */
  async function held() {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    const agent = await made("org", "org-other", "stranger");
    const replaced = await call(
      agent.id,
      await seal("person"),
      "POST",
      "/tokens/replace",
    );
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(201);
    return { agent: agent.id, full: tokenIn(replaced.body, "token") };
  }

  for (const lost of ["demoted", "left"] as const)
    it(`end with that person's standing: ${lost === "left" ? "they left" : "an owner made a member"}`, async () => {
      const { agent, full } = await held();
      const rotated = await rotatedBy(agent, full.token, full.id);
      const minted = await call(
        agent,
        await ownSeal(agent, rotated.token),
        "POST",
        "/tokens",
        {
          name: "ci",
          full: false,
          permissions: {},
          repositories: "all",
          refs: null,
          paths: null,
          agentsOrg: null,
          expires: { kind: "default" },
        },
      );
      expect(minted.status, JSON.stringify(minted.body)).toBe(201);
      const fine = tokenIn(minted.body);
      // One another owner made meanwhile is theirs.
      const others = await call(
        agent,
        await seal("stranger"),
        "POST",
        "/tokens",
        {
          name: "other",
          full: false,
          permissions: {},
          repositories: "all",
          refs: null,
          paths: null,
          agentsOrg: null,
          expires: { kind: "default" },
        },
      );
      const kept = tokenIn(others.body);
      for (const { token } of [rotated, fine, kept])
        expect(await verifies(agent, token)).toBe(true);

      await setMembers(
        "org",
        ["stranger"],
        lost === "demoted" ? ["person"] : [],
      );
      await hear(lost, Date.now());
      await settle(ACCOUNTS.org);
      expect(await verifies(agent, rotated.token)).toBe(false);
      expect(await verifies(agent, fine.token)).toBe(false);
      expect(await verifies(agent, kept.token)).toBe(true);
    });

  it("end though it made them after that, before the walk reached it", async () => {
    const { agent, full } = await held();
    // The person's token is from well before the change, and the rotation well after it.
    await runInDurableObject(stubAt(agent), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Token SET createdAt = createdAt - 120000 WHERE accountId = ? AND tokenId = ?",
        agent,
        full.id,
      );
    });
    const rotated = await rotatedBy(agent, full.token, full.id);
    await setMembers("org", ["stranger"], []);
    await hear("left", Date.now() - 60_000);
    await settle(ACCOUNTS.org);
    expect(await verifies(agent, rotated.token)).toBe(false);
  });

  it("end for an agent it made with one, and for one that agent made", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    const asOwner = await call(
      ACCOUNTS.org,
      await seal("stranger"),
      "POST",
      "/agents",
      {
        name: "org-maker",
        displayName: null,
        budget: null,
        grant: MAKES_AGENTS,
      },
    );
    expect(asOwner.status, JSON.stringify(asOwner.body)).toBe(201);
    const maker = Number(field(asOwner.body, "agent", "accountId"));
    const replaced = await call(
      maker,
      await seal("person"),
      "POST",
      "/tokens/replace",
    );
    const full = tokenIn(replaced.body, "token");
    const child = await call(
      ACCOUNTS.org,
      await ownSeal(maker, full.token),
      "POST",
      "/agents",
      { name: "org-made", displayName: null, budget: null, grant: null },
    );
    expect(child.status, JSON.stringify(child.body)).toBe(201);
    const id = Number(field(child.body, "agent", "accountId"));
    const first = tokenIn(child.body, "token").token;
    expect(await verifies(id, first)).toBe(true);
    const grandchild = await call(
      ACCOUNTS.org,
      await ownSeal(id, first),
      "POST",
      "/agents",
      { name: "org-below", displayName: null, budget: null, grant: null },
    );
    expect(grandchild.status, JSON.stringify(grandchild.body)).toBe(201);
    const below = Number(field(grandchild.body, "agent", "accountId"));
    const belows = tokenIn(grandchild.body, "token").token;
    expect(await verifies(below, belows)).toBe(true);

    await setMembers("org", ["stranger"], ["person"]);
    await hear("demoted", Date.now());
    await settle(ACCOUNTS.org);
    expect(await verifies(id, first)).toBe(false);
    expect(await verifies(below, belows)).toBe(false);
  });
});

describe("an organization", () => {
  it("can't be revoked: an administrator is told what to revoke instead, its owner is refused, and its agents work on", async () => {
    await world();
    await setMembers("org", ["person"], []);
    await storeRunner("org", false);
    const { id: agent, token } = await made("org", "org-scout");
    const session = await startSession(agent);
    await running(agent, session);

    const revoke = async (id: number, as: FixtureAccount) =>
      await call(id, await seal(as), "POST", "/revoke");
    expect(await revoke(ACCOUNTS.org, "admin")).toMatchObject({
      status: 422,
      body: {
        type: "organization",
        message:
          "An organization can't be revoked. Revoke its agents, or a person's account.",
      },
    });
    expect((await revoke(ACCOUNTS.org, "person")).status).toBe(403);
    await settle(ACCOUNTS.org);
    await settle(agent);
    expect(
      await runInDurableObject(stubAt(ACCOUNTS.org), (_i, state) =>
        state.storage.sql
          .exec<{ revokedAt: number | null }>("SELECT revokedAt FROM Account")
          .one(),
      ),
    ).toEqual({ revokedAt: null });
    expect(await verifies(agent, token)).toBe(true);
    expect(await newest(agent)).toMatchObject({
      id: session.id,
      state: "running",
    });

    // What it says to do works: the agent is revoked on its own.
    expect((await revoke(agent, "admin")).status).toBe(200);
    expect(await verifies(agent, token)).toBe(false);
  });
});

describe("a computer someone added to an organization", () => {
  /** The person and the stranger own the organization, and each adds it a computer. */
  async function twoComputers(): Promise<{
    theirs: { id: string; token: string };
    other: { id: string; token: string };
  }> {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    const theirs = await joinComputer("org", "person", "office");
    const other = await joinComputer("org", "stranger", "rack");
    return { theirs, other };
  }

  /** Whether a computer's credential still verifies at the organization. */
  const works = async (token: string): Promise<boolean> =>
    (await call(ACCOUNTS.org, token, "POST", "/runner/verify")).status === 200;

  /** The messages of `type` queued at account `id`, with when each is due. */
  const queued = (
    id: number,
    type: string,
  ): Promise<{ payload: unknown; scheduled: number }[]> =>
    runInDurableObject(stubAt(id), (_i, state) =>
      state.storage.sql
        .exec<{ payload: string; scheduled: number }>(
          "SELECT payload, scheduled FROM actor_queue WHERE type = ?",
          type,
        )
        .toArray()
        .map((r) => {
          const payload: unknown = JSON.parse(r.payload);
          return { payload, scheduled: r.scheduled };
        }),
    );

  /** The organization's removed computers, as its other owner lists them. */
  const removed = async (): Promise<unknown[]> => {
    const list = await call(
      ACCOUNTS.org,
      await seal("stranger"),
      "GET",
      "/runners",
    );
    const gone = field(list.body, "removed");
    if (!Array.isArray(gone)) throw new Error(JSON.stringify(list));
    return gone.map((r: unknown) => ({
      id: field(r, "id"),
      revokedBy: field(r, "revokedBy"),
    }));
  };

  /** What the organization sent computer `id`'s queue, as `method path`. */
  const sentToQueue = async (id: string): Promise<string[]> =>
    (await sentTo(env.RunnerQueueDomain, "r" + id)).map(
      (s) => s.method + " " + s.path,
    );

  for (const lost of ["left", "demoted"] as const)
    it(`ends, with the sessions on it, once the person who added it ${lost === "left" ? "leaves the organization" : "is made a member of it"}`, async () => {
      const { theirs, other } = await twoComputers();
      await hear(lost, Date.now());
      await settle(ACCOUNTS.org);
      expect(await works(theirs.token)).toBe(false);
      expect(await sentToQueue(theirs.id)).toEqual(["POST /", "POST /revoke"]);
      expect(await works(other.token)).toBe(true);
      expect(await sentToQueue(other.id)).toEqual(["POST /"]);
      expect(await removed()).toEqual([{ id: theirs.id, revokedBy: "adder" }]);
      // Heard again, nothing more changes.
      await hear(lost, Date.now());
      await settle(ACCOUNTS.org);
      expect(await sentToQueue(theirs.id)).toEqual(["POST /", "POST /revoke"]);
      expect(await works(other.token)).toBe(true);
    });

  it("ends, with the sessions on it, once an administrator revokes the person who added it, the directory catching up or not", async () => {
    const { theirs, other } = await twoComputers();
    // The directory's copy of who owns it, as the organization's Tenant writes it, isn't there yet.
    await revokePerson([]);
    await settle(ACCOUNTS.org);
    expect(await works(theirs.token)).toBe(true);
    // The walk goes round again an hour later, when the copy has caught up.
    const again = await queued(ACCOUNTS.person, "runner/adder-gone");
    expect(again).toHaveLength(1);
    expect(again[0]?.payload).toMatchObject({ after: 0, again: true });
    expect(again[0]?.scheduled ?? 0).toBeGreaterThan(Date.now() + 3_500_000);
    for (const owner of [ACCOUNTS.person, ACCOUNTS.stranger])
      await env.directory
        .prepare("INSERT INTO org_owners (account_id, org_id) VALUES (?, ?)")
        .bind(owner, ACCOUNTS.org)
        .run();
    await runInDurableObject(stubAt(ACCOUNTS.person), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'runner/adder-gone'",
      );
    });
    await settle(ACCOUNTS.person);
    await settle(ACCOUNTS.org);
    expect(await works(theirs.token)).toBe(false);
    expect(await sentToQueue(theirs.id)).toEqual(["POST /", "POST /revoke"]);
    expect(await works(other.token)).toBe(true);
    expect(await sentToQueue(other.id)).toEqual(["POST /"]);
    expect(await removed()).toEqual([{ id: theirs.id, revokedBy: "adder" }]);
    // Its second time round queues no third.
    expect(await queued(ACCOUNTS.person, "runner/adder-gone")).toEqual([]);
  });

  it("ends at each organization the person owns, past one that can't be told now, which is told again by itself", async () => {
    const { theirs } = await twoComputers();
    // The directory lists another account first, which refuses to be told: a person's isn't an organization's.
    for (const orgId of [ACCOUNTS.stranger, ACCOUNTS.org])
      await env.directory
        .prepare(
          "INSERT OR IGNORE INTO org_owners (account_id, org_id) VALUES (?, ?)",
        )
        .bind(ACCOUNTS.person, orgId)
        .run();
    await revokePerson([]);
    await settle(ACCOUNTS.org);
    expect(await works(theirs.token)).toBe(false);
    const retried = await queued(ACCOUNTS.person, "runner/adder-gone-org");
    expect(retried).toHaveLength(1);
    expect(retried[0]?.payload).toMatchObject({
      orgId: ACCOUNTS.stranger,
      attempt: 0,
    });
    expect(retried[0]?.scheduled ?? 0).toBeGreaterThan(Date.now() + 20_000);
    // Tried again and refused again, it backs off, and only that one is tried.
    await runInDurableObject(stubAt(ACCOUNTS.person), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'runner/adder-gone-org'",
      );
    });
    await settle(ACCOUNTS.person);
    expect(
      (await queued(ACCOUNTS.person, "runner/adder-gone-org")).map(
        (q) => q.payload,
      ),
    ).toMatchObject([{ orgId: ACCOUNTS.stranger, attempt: 1 }]);
  });

  it("leaves githost's own container for an organization's agent the person first started", async () => {
    await world();
    await setMembers("org", ["person", "stranger"], []);
    await keeps(ACCOUNTS.org);
    const agent = await makeAgent("org", "org-builder");
    const session = await startSession(agent);
    const container = await runInDurableObject(
      stubAt(ACCOUNTS.org),
      (_i, state) =>
        state.storage.sql
          .exec<{ kind: string; createdBy: number; revokedAt: number | null }>(
            "SELECT kind, createdBy, revokedAt FROM Runner WHERE id = ?",
            session.runner,
          )
          .toArray(),
    );
    expect(container).toEqual([
      { kind: "container", createdBy: ACCOUNTS.person, revokedAt: null },
    ]);
    await hear("demoted", Date.now());
    await settle(ACCOUNTS.org);
    const after = await runInDurableObject(stubAt(ACCOUNTS.org), (_i, state) =>
      state.storage.sql
        .exec<{ revokedAt: number | null }>(
          "SELECT revokedAt FROM Runner WHERE id = ?",
          session.runner,
        )
        .toArray(),
    );
    expect(after).toEqual([{ revokedAt: null }]);
    expect(await removed()).toEqual([]);
  });

  it("is ended only on auth's word for the person it acts for", async () => {
    const { theirs } = await twoComputers();
    for (const bearer of [
      await seal("person"),
      await serviceSeal("api", "runners-adder-gone", { for: ACCOUNTS.person }),
      await serviceSeal("auth", "member-left", { for: ACCOUNTS.person }),
    ]) {
      const answer = await call(
        ACCOUNTS.org,
        bearer,
        "POST",
        "/runners/adder-gone",
        { at: Date.now() },
      );
      expect(answer.status).toBe(403);
    }
    await settle(ACCOUNTS.org);
    expect(await works(theirs.token)).toBe(true);
  });
});
