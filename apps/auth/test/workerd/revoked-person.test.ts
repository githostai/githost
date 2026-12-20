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
// The person's own credentials end, one token or all of them at once: their agents work on, by design,
// since an agent holds tokens of its own (docs/using/access.md, "If a token leaks").
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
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

/** The person makes an agent at `owner`: its id and its first token. */
async function made(
  owner: "person" | "org",
  name: string,
): Promise<{ id: number; token: string }> {
  const answer = await call(
    ACCOUNTS[owner],
    await seal("person"),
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

/** The person starts `agent`'s session where its owner's pick puts it: its id and runner. */
async function startSession(
  agent: number,
): Promise<{ id: string; runner: string }> {
  const started = await call(agent, await seal("person"), "POST", "/session", {
    runner: null,
    goal: null,
    message: null,
    role: null,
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
    const left = await call(
      ACCOUNTS.org,
      await serviceSeal("auth", "member-left", { for: ACCOUNTS.person }),
      "POST",
      "/agents/member-left",
      { memberId: ACCOUNTS.person, at: Date.now() },
    );
    expect(left.status, JSON.stringify(left.body)).toBe(204);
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
