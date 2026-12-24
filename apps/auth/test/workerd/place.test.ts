// Where an agent runs: who chooses, what a start does with the choice, and that an agent started by an
// agent runs only where its starter may.
import { CANNOT_START, type CannotStart } from "@githost/lib/cannot-start";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import saidGithost from "../../migrations/session-place/0001-githost.sql";
import type * as Place from "../../src/place/place.ts";
import * as PlaceSql from "../../src/place/place-sql.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import * as Codespace from "../../src/codespace/codespace.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  storeRunner,
  stubOf,
} from "./replay.ts";

/** An agent the agent made. */
const CHILD = ACCOUNTS.agent + 7;

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  const made = await construct("stranger");
  if (made.status !== 201) throw new Error(await made.text());
  await storeRunner("person", false);
  await runInDurableObject(stubOf("person"), (_i, state) => {
    AgentsSql.insertOwned(state.storage.sql, {
      accountId: CHILD,
      name: "child",
      displayName: "child",
      creatorId: ACCOUNTS.agent,
      createdAt: 1,
      placeholder: false,
    });
    AgentsSql.markMade(state.storage.sql, CHILD);
  });
}

async function call(
  account: Named,
  bearer: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

const choose = async (
  choice: Place.Choice | null,
  agent: number = ACCOUNTS.agent,
  as: Named = "person",
) =>
  await call(
    "person",
    await principalSeal(as, "session"),
    "PUT",
    "/places/" + String(agent),
    choice,
  );

/** Whether the owner keeps a Claude credential for its agents, so githost can run them. */
const keep = async (kept: boolean): Promise<void> => {
  await runInDurableObject(
    env.KeysDomain.getByName("a" + String(ACCOUNTS.person)),
    async (_i, state) => {
      await state.storage.put("kept", { kept });
    },
  );
};

/** What r1's own queue says of it. */
const computer = async (
  online: boolean,
  room: number,
  cannotStart: CannotStart | null = null,
): Promise<void> => {
  await runInDurableObject(
    env.RunnerQueueDomain.getByName("rr1"),
    async (_i, state) => {
      await state.storage.put("placement", { online, room, cannotStart });
    },
  );
};

/** `id` is on now, and last said `cannotStart` stops every agent from starting there. */
const said = async (
  id: string,
  cannotStart: CannotStart | null,
): Promise<void> => {
  await runInDurableObject(stubOf("person"), (_i, state) => {
    state.storage.sql.exec(
      "UPDATE Runner SET lastUsedAt = ?, cannotStart = ? WHERE id = ?",
      Date.now(),
      cannotStart,
      id,
    );
  });
};

async function pick(
  over: Readonly<Record<string, unknown>> = {},
  agentId: number = ACCOUNTS.agent,
): Promise<unknown> {
  const answer = await call(
    "person",
    await serviceSeal("auth", "session", { for: agentId }),
    "POST",
    "/runners/pick",
    { agentId, by: ACCOUNTS.person, runner: null, ...over },
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
}

const start = async (runner: string | null = null) =>
  await call(
    "agent",
    await principalSeal("person", "session"),
    "POST",
    "/session",
    {
      goal: null,
      message: null,
      runner,
      fresh: false,
      resume: true,
    },
  );

const on = (place: Place.Place, runner: string | null = null) => ({
  place,
  runner,
});

describe("choosing where an agent runs", () => {
  it("is its owner's to say, kept, and taken back", async () => {
    await world();
    const codespaces = { state: "none", back: false, left: null };
    const none = {
      chosen: null,
      holds: null,
      next: on("computer"),
      codespaces,
    };
    expect((await choose(null)).body).toEqual(none);
    const chosen = on("computer", "r1");
    expect((await choose(chosen)).body).toMatchObject({
      chosen,
      holds: chosen,
      next: chosen,
      codespaces,
    });
    const read = await call(
      "person",
      await principalSeal("person", "session"),
      "GET",
      "/places/" + String(CHILD),
    );
    expect(read.body).toEqual({
      chosen: null,
      holds: chosen,
      next: chosen,
      codespaces,
    });
    expect((await choose(null)).body).toEqual(none);
  });

  it("is nobody else's, and only for a computer and an agent of theirs", async () => {
    await world();
    expect((await choose(on("githost"), ACCOUNTS.agent, "agent")).status).toBe(
      403,
    );
    expect(
      (await choose(on("githost"), ACCOUNTS.agent, "stranger")).status,
    ).toBe(403);
    expect((await choose(on("computer", "r9"))).status).toBe(404);
    expect((await choose(on("githost", "r1"))).status).toBe(422);
    expect((await choose(on("githost"), ACCOUNTS.stranger)).status).toBe(404);
    expect((await choose(on("githost"), ACCOUNTS.agent)).status).toBe(200);
  });

  it("takes a codespace of the one choosing, and answers another's as none (program#474)", async () => {
    await world();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      for (const [id, createdBy] of [
        ["rharbor", ACCOUNTS.person],
        ["rsomeone", ACCOUNTS.stranger],
      ] as const)
        RunnerSql.insert(state.storage.sql, {
          accountId: ACCOUNTS.person,
          id,
          name: id,
          kind: "codespace",
          capacity: 2,
          hash: null,
          agentId: null,
          createdBy,
          createdAt: Date.now(),
        });
    });
    expect((await choose(on("computer", "rharbor"))).body).toMatchObject({
      holds: on("computer", "rharbor"),
    });
    expect((await choose(on("computer", "rsomeone"))).status).toBe(404);
  });

  it("goes to a chosen codespace of theirs that isn't standing by, with no computer joined (program#474)", async () => {
    await world();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      const { sql } = state.storage;
      RunnerSql.revoke(
        sql,
        { accountId: ACCOUNTS.person, id: "r1" },
        1,
        "owner",
      );
      RunnerSql.insert(sql, {
        accountId: ACCOUNTS.person,
        id: "rharbor",
        name: "harbor",
        kind: "codespace",
        capacity: 2,
        hash: null,
        agentId: null,
        createdBy: ACCOUNTS.person,
        createdAt: Date.now(),
      });
      CodespaceSql.insert(
        sql,
        {
          id: "rharbor",
          number: Codespace.newNumber(),
          name: Codespace.nameOf("harbor"),
          displayName: "harbor",
          on: null,
          size: "standard-1",
          idleMinutes: 30,
          retentionMinutes: 60,
          standingBy: false,
          key: null,
          madeWith: "signed-in",
          madeWithId: null,
        },
        Date.now(),
      );
    });
    const chosen = on("computer", "rharbor");
    expect((await choose(chosen)).body).toMatchObject({
      chosen,
      holds: chosen,
      next: chosen,
    });
    // Chosen nowhere in particular, a computer is none of theirs: it isn't offered.
    expect((await choose(on("computer"))).body).toMatchObject({
      next: "no-computer",
    });
    // Once their access to its repository has ended it doesn't come up, so nothing goes there.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Codespace SET accessEndedAt = 5 WHERE id = 'rharbor'",
      );
    });
    expect((await choose(chosen)).body).toMatchObject({ next: "no-computer" });
  });
});

/** Codespaces of the person's, by display name: whether agents may work there, and Claude's sign-in. */
const codespaces = async (
  made: Readonly<
    Record<string, { readonly standingBy: boolean; readonly signedIn: boolean }>
  >,
): Promise<void> => {
  await runInDurableObject(stubOf("person"), (_i, state) => {
    const { sql } = state.storage;
    for (const [id, { standingBy, signedIn }] of Object.entries(made)) {
      RunnerSql.insert(sql, {
        accountId: ACCOUNTS.person,
        id,
        name: id,
        kind: "codespace",
        capacity: 2,
        hash: null,
        agentId: null,
        createdBy: ACCOUNTS.person,
        createdAt: Date.now(),
      });
      CodespaceSql.insert(
        sql,
        {
          id,
          number: Codespace.newNumber(),
          name: Codespace.nameOf(id),
          displayName: id,
          on: null,
          size: "standard-1",
          idleMinutes: 30,
          retentionMinutes: 60,
          standingBy,
          key: null,
          madeWith: "signed-in",
          madeWithId: null,
        },
        Date.now(),
      );
      CodespaceSql.setSignedIn(sql, id, signedIn);
    }
  });
};

describe("a start in its person's codespaces (program#474)", () => {
  const ready = { standingBy: true, signedIn: true };

  it("never goes to their computer or to githost, though both could take it, whoever starts it", async () => {
    await world();
    await keep(true);
    await codespaces({ harbor: ready });
    expect((await choose(on("codespaces"))).status).toBe(200);
    const child = await pick({ by: ACCOUNTS.agent }, CHILD);
    expect(child).toMatchObject({ picked: true, id: "harbor" });
    for (const over of [
      {},
      { asked: true },
      { by: ACCOUNTS.agent },
      { resumes: "r1", ran: { runner: "r1", place: "computer" } },
      { resumes: "r1", asked: true },
    ])
      expect(await pick(over), JSON.stringify(over)).toMatchObject({
        picked: true,
        id: "harbor",
        container: null,
      });
    // An agent can't name its way out of it either.
    for (const runner of ["r1", "githost"])
      expect(await pick({ by: ACCOUNTS.agent, runner })).toMatchObject({
        picked: false,
        why: "not-there",
        place: "codespaces",
      });
  });

  it("is kept from a chat they connected, which is them (githost#583)", async () => {
    await world();
    await codespaces({ harbor: ready });
    const chat = await principalSeal("person", "session", true);
    const kept = await call(
      "person",
      chat,
      "PUT",
      "/places/" + String(ACCOUNTS.agent),
      on("codespaces"),
    );
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(await pick()).toMatchObject({ picked: true, id: "harbor" });
  });

  it("tells an agent the same of a codespace's name as of one that isn't there, and never lands it on a computer of that name", async () => {
    await world();
    await codespaces({ harbor: ready });
    await choose(on("codespaces"));
    // The laptop takes its name, and the agent is at work on it: it could start others there.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE Runner SET name = 'harbor' WHERE id = 'r1'");
      sql.exec(
        "INSERT INTO RunnerPlacement (accountId, agentId, runnerId, since) VALUES (?, ?, 'r1', 1) " +
          "ON CONFLICT DO UPDATE SET runnerId = 'r1'",
        ACCOUNTS.person,
        ACCOUNTS.agent,
      );
    });
    const said = await pick({ by: ACCOUNTS.agent, runner: "harbor" }, CHILD);
    expect(said).toEqual({
      picked: false,
      why: "not-there",
      chosen: true,
      place: "codespaces",
      name: null,
    });
    expect(
      await pick({ by: ACCOUNTS.agent, runner: "no-such" }, CHILD),
    ).toEqual(said);
    // One codespace chosen is as unsaid.
    await choose(on("computer", "harbor"));
    for (const runner of ["r1", "harbor", "no-such"])
      expect(await pick({ by: ACCOUNTS.agent, runner }, CHILD)).toMatchObject({
        why: "not-there",
        name: null,
      });
  });

  it("goes nowhere else once the one codespace chosen can't be used", async () => {
    await world();
    await keep(true);
    await codespaces({ harbor: ready });
    await choose(on("computer", "harbor"));
    await choose(on("codespaces"), CHILD);
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Codespace SET accessEndedAt = 5 WHERE id = 'harbor'",
      );
    });
    for (const agent of [ACCOUNTS.agent, CHILD])
      expect(await pick({}, agent)).toEqual({
        picked: false,
        why: "no-computer",
        chosen: true,
      });
    // Nor by naming the laptop it's at work on, by its id or its name.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "INSERT INTO RunnerPlacement (accountId, agentId, runnerId, since) VALUES (?, ?, 'r1', 1) " +
          "ON CONFLICT DO UPDATE SET runnerId = 'r1'",
        ACCOUNTS.person,
        ACCOUNTS.agent,
      );
    });
    const { name } = await runInDurableObject(stubOf("person"), (_i, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM Runner WHERE id = 'r1'")
        .one(),
    );
    for (const runner of ["r1", name, "codespaces"])
      expect(await pick({ by: ACCOUNTS.agent, runner }, CHILD)).toMatchObject({
        picked: false,
        why: "not-there",
        name: null,
      });
  });

  it("goes to one its person hasn't stopped when somebody else starts it, and to either when they do", async () => {
    await world();
    await keep(true);
    await codespaces({ alder: ready, birch: ready });
    await choose(on("codespaces"));
    await runInDurableObject(stubOf("person"), (_i, state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE Codespace SET state = 'Shutdown', wantedAt = 5");
      sql.exec("UPDATE Codespace SET wantedAt = NULL WHERE id = 'alder'");
    });
    const passes = await pick({ asked: false });
    expect(passes).toMatchObject({ id: "birch" });
    expect(passes).not.toHaveProperty("waits");
    expect(await pick({ asked: true })).toMatchObject({ id: "alder" });
    // With its conversation there, or named, it waits for its person, and says so.
    const back = { resumes: "alder" };
    expect(await pick({ ...back, asked: false })).toMatchObject({
      id: "alder",
      waits: "stopped",
    });
    expect(await pick({ ...back, asked: true })).not.toHaveProperty("waits");
    await choose(on("computer", "alder"));
    expect(await pick({ asked: false })).toMatchObject({
      id: "alder",
      waits: "stopped",
    });
    expect(await pick({ asked: true })).not.toHaveProperty("waits");
  });

  it("isn't renewed on a computer it was on before, and is renewed in its codespace by whoever may", async () => {
    await world();
    await codespaces({ harbor: ready });
    await choose(on("codespaces"));
    expect(await pick({ runner: "r1", renews: true })).toEqual({
      picked: false,
      why: "renews-outside",
    });
    expect(
      await pick({ runner: "harbor", renews: true, by: CHILD }),
    ).toMatchObject({ picked: true, id: "harbor" });
  });

  it("goes on where it sleeps whoever starts it, a lead on another machine too, while what's chosen allows that (githost#821)", async () => {
    await world();
    await keep(true);
    await codespaces({ harbor: ready });
    const back = {
      runner: "harbor",
      resumes: "harbor",
      stays: true,
      by: CHILD,
    };
    const there = { picked: true, id: "harbor" };
    expect(await pick(back)).toMatchObject(there);
    await choose(on("codespaces"));
    expect(await pick(back)).toMatchObject(there);
    await choose(on("computer", "harbor"));
    expect(await pick(back)).toMatchObject(there);
    // Another place chosen since rules it out: a person may still name where it is for one start, and an agent may not.
    const live = { picked: false, why: "live" };
    for (const chosen of [on("githost"), on("computer", "r1")]) {
      await choose(chosen);
      expect(await pick(back)).toEqual(live);
      const named = { ...back, stays: false };
      expect(await pick(named)).toMatchObject({ why: "not-there" });
      expect(await pick({ ...named, by: ACCOUNTS.person })).toMatchObject(
        there,
      );
    }
    // Shut, it's nowhere to go on in.
    await choose(on("codespaces"));
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Codespace SET accessEndedAt = 5 WHERE id = 'harbor'",
      );
    });
    expect(await pick(back)).toEqual(live);
  });

  it("says why one that's shut takes no start, to its person alone (githost#851)", async () => {
    await world();
    await keep(true);
    await codespaces({ harbor: ready });
    const shutBy = (set: string) =>
      runInDurableObject(stubOf("person"), (_i, state) => {
        state.storage.sql.exec(
          `UPDATE Codespace SET ${set} WHERE id = 'harbor'`,
        );
      });
    await shutBy("accessEndedAt = 5");
    const shut = {
      picked: false,
      why: "shut",
      name: "harbor",
      shut: "access-ended",
    };
    expect(await pick({ runner: "harbor", asked: true })).toEqual(shut);
    expect(await pick({ runner: "harbor", by: CHILD })).toMatchObject({
      why: "unknown",
    });
    // Chosen for the agent before it was shut.
    await shutBy("accessEndedAt = NULL");
    await choose(on("computer", "harbor"));
    await shutBy("accessEndedAt = 5");
    expect(await pick({ asked: true })).toEqual(shut);
    expect(await pick({ by: CHILD })).toMatchObject({ why: "no-computer" });
    // Started in their name by githost or a mod, whose answer others may read: nothing of it.
    expect(await pick()).toMatchObject({ why: "no-computer" });
    expect(await pick({ runner: "harbor" })).toMatchObject({ why: "unknown" });
    // That one, or githost: it goes to githost.
    await shutBy("accessEndedAt = NULL");
    await choose(on("computer-or-githost", "harbor"));
    await shutBy("accessEndedAt = 5");
    expect(await pick({ asked: true })).toMatchObject({
      picked: true,
      kind: "container",
    });
    await keep(false);
    expect(await pick({ asked: true })).toEqual(shut);
  });

  it("is refused with none where agents may work, naming one to its person alone, and brings none up", async () => {
    await world();
    await keep(true);
    await choose(on("codespaces"));
    expect(await pick()).toEqual({
      picked: false,
      why: "no-codespace",
      name: null,
    });
    await codespaces({ harbor: { standingBy: false, signedIn: true } });
    expect(await pick({ asked: true })).toEqual({
      picked: false,
      why: "no-codespace",
      name: "harbor",
    });
    expect(await pick({ by: ACCOUNTS.agent })).toEqual({
      picked: false,
      why: "no-codespace",
      name: null,
    });
    // Its person's own start waits until agents may work there (githost#870).
    expect(await start()).toMatchObject({
      status: 202,
      body: { id: null, type: "no-codespace" },
    });
    await runInDurableObject(stubOf("person"), (_i, state) => {
      expect(
        CodespaceSql.selectById(state.storage.sql, "harbor"),
      ).toMatchObject({ standingBy: false });
    });
  });

  it("waits for a sign-in, saying so on the start and beforehand", async () => {
    await world();
    await codespaces({ harbor: { standingBy: true, signedIn: false } });
    expect((await choose(on("codespaces"))).body).toMatchObject({
      codespaces: { state: "sign-in", at: { id: "harbor" }, back: false },
    });
    const { status, body } = await start();
    expect(status, JSON.stringify(body)).toBe(202);
    // Said as what it is, a codespace of theirs, never as a computer (program#494).
    expect(body).toMatchObject({
      runner: "harbor",
      place: "codespace",
      waits: "sign-in",
    });
  });

  it("waits for a limit on their cloud machines first, where that keeps it asleep, and not in one that's up (githost#163)", async () => {
    for (const [state, waits] of [
      ["Shutdown", "limit"],
      ["Available", "sign-in"],
    ] as const) {
      await world();
      await codespaces({ harbor: { standingBy: true, signedIn: false } });
      await runInDurableObject(stubOf("person"), (_i, { storage }) => {
        CodespaceSql.setState(storage.sql, "harbor", {
          state,
          at: Date.now(),
          why: null,
          stoppedBy: null,
          limited: false,
        });
      });
      await choose(on("codespaces"));
      await runInDurableObject(
        env.TenantDomain.getByName("t" + String(ACCOUNTS.person)),
        async (_i, { storage }) => {
          await storage.put("refused", {
            message: "no more this month",
            limit: { code: "machine_time_limit" },
          });
        },
      );
      const { status, body } = await start();
      expect(status, JSON.stringify(body)).toBe(202);
      expect(body).toMatchObject({ runner: "harbor", waits });
    }
  });

  it("is one person's word for one start too, and not an agent's where nobody chose", async () => {
    await world();
    await codespaces({ harbor: ready });
    expect(await pick({ runner: "codespaces" })).toMatchObject({
      picked: true,
      id: "harbor",
    });
    expect(
      await pick({ runner: "codespaces", by: ACCOUNTS.agent }),
    ).toMatchObject({ picked: false, why: "not-there", chosen: false });
  });

  it("is where a lead nobody chose a place for begins, and every agent it starts, with no key and no computer (githost#870)", async () => {
    await world();
    await keep(false);
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("DELETE FROM Runner WHERE id = 'r1'");
    });
    expect(await pick()).toMatchObject({ picked: false, why: "none" });
    await codespaces({ harbor: ready });
    const lead = await start();
    expect(lead.status, JSON.stringify(lead.body)).toBe(202);
    // Where it runs is written at its owner by its own queue.
    await runDurableObjectAlarm(stubOf("agent"));
    const child = await pick({ by: ACCOUNTS.agent }, CHILD);
    expect(child).toMatchObject({ picked: true, id: "harbor" });
    // Full, it's still the only place: one more waits there, never for a key.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Runner SET capacity = 1 WHERE id = 'harbor'",
      );
    });
    expect(await pick({ by: ACCOUNTS.agent }, CHILD)).toMatchObject({
      picked: true,
      id: "harbor",
    });
  });

  it("names no one codespace: that's a computer's id", async () => {
    await world();
    await codespaces({ harbor: ready });
    expect((await choose(on("codespaces", "harbor"))).status).toBe(422);
  });
});

describe("a start's pick, once it's chosen", () => {
  it("goes to the computer though githost could run it, and to githost though there's a computer", async () => {
    await world();
    await keep(true);
    await choose(on("computer"));
    expect(await pick()).toMatchObject({ id: "r1", container: null });
    await choose(on("githost"));
    expect(field(await pick(), "container")).not.toBeNull();
    await keep(false);
    expect(await pick()).toMatchObject({
      picked: false,
      why: "no-container",
      because: "no-key",
    });
  });

  it("says a computer overflows only while githost could run it", async () => {
    await world();
    await choose(on("computer-or-githost"));
    expect(field(await pick(), "overflows")).toBeUndefined();
    await keep(true);
    expect(await pick()).toMatchObject({ id: "r1", overflows: true });
  });

  it("leaves a conversation's machine when its agent runs elsewhere since", async () => {
    await world();
    await keep(true);
    const there = String(field(await pick({ runner: "githost" }), "id"));
    expect(await pick({ resumes: "r1" })).toMatchObject({ id: "r1" });
    await choose(on("computer"));
    expect(await pick({ resumes: there })).toMatchObject({ id: "r1" });
    // A renewed session stays where it is.
    expect(await pick({ runner: there, renews: true })).toMatchObject({
      id: there,
    });
  });

  it("holds for the agents below it, and an agent can't name another place", async () => {
    await world();
    await keep(true);
    await choose(on("computer"));
    expect(await pick({}, CHILD)).toMatchObject({ id: "r1" });
    // Its own choice can't take it further.
    await choose(on("githost"), CHILD);
    expect(await pick({}, CHILD)).toMatchObject({ id: "r1" });
    const named = { runner: "githost", by: ACCOUNTS.agent };
    expect(await pick(named, CHILD)).toEqual({
      picked: false,
      why: "not-there",
      chosen: true,
      place: "computer",
      name: null,
    });
    // A person may, for one start.
    expect(
      field(await pick({ runner: "githost" }, CHILD), "container"),
    ).not.toBeNull();
  });
});

/** Its last session, as its own record has it once it's ended: where it ran, and whether a conversation began. */
const ranOn = async (
  runner: string,
  place: "computer" | "githost" | null,
): Promise<void> => {
  const { status, body } = await start();
  expect(status, JSON.stringify(body)).toBe(202);
  await runInDurableObject(stubOf("agent"), (_i, state) => {
    state.storage.sql
      .exec(
        "UPDATE Session SET state = 'ended', endedAt = 1, endedWhy = 'failed: x', nativeId = 'n-1', " +
          "runner = ?, place = ? WHERE id = ? RETURNING id",
        runner,
        place,
        String(field(body, "id")),
      )
      .one();
  });
};

describe("a start that names somewhere else, its agent asleep in a codespace (program#474)", () => {
  const ready = { standingBy: true, signedIn: true };
  /** It's asleep in alder, which its person has stopped (`stopped`), or which sleeps by itself. */
  const asleepIn = async (stopped: boolean): Promise<string> => {
    await world();
    await keep(true);
    await computer(true, 4);
    await said("r1", null);
    await codespaces({ alder: ready, birch: ready });
    const { status, body } = await start("r1");
    expect(status, JSON.stringify(body)).toBe(202);
    const id = String(field(body, "id"));
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Session SET state = 'asleep', nativeId = 'n-1', runner = 'alder', place = 'codespace', startKey = NULL WHERE id = ?",
        id,
      );
    });
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Codespace SET state = 'Shutdown', wantedAt = ? WHERE id = 'alder'",
        stopped ? null : 5,
      );
    });
    return id;
  };
  const old = async (id: string): Promise<unknown> =>
    await runInDurableObject(stubOf("agent"), (_i, state) =>
      state.storage.sql
        .exec("SELECT state, runner FROM Session WHERE id = ?", id)
        .one(),
    );
  /** Whether alder is still as its person left it: off. */
  const off = async (): Promise<boolean> =>
    await runInDurableObject(stubOf("person"), (_i, state) =>
      CodespaceSql.selectStopped(state.storage.sql).has("alder"),
    );

  for (const [to, place] of [
    ["r1", "computer"],
    ["githost", "githost"],
    ["birch", "codespace"],
  ] as const)
    it(`starts there at once when its person stopped that one, and says where its files are (${to})`, async () => {
      const id = await asleepIn(true);
      const { status, body } = await start(to);
      expect(status, JSON.stringify(body)).toBe(202);
      expect(body).toMatchObject({ place, filesIn: { name: "alder" } });
      expect(field(body, "id")).not.toBe(id);
      expect(await old(id)).toMatchObject({ state: "stopping" });
      expect(await off()).toBe(true);
    });

  it("is refused when that one only sleeps, and brings up nothing", async () => {
    const id = await asleepIn(false);
    for (const to of ["r1", "githost", "birch"])
      expect(await start(to)).toMatchObject({
        status: 409,
        body: { type: "busy" },
      });
    expect(await old(id)).toMatchObject({ state: "asleep", runner: "alder" });
  });

  it("is refused while that one is still shutting down with the agent at work", async () => {
    const id = await asleepIn(true);
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Session SET state = 'running' WHERE id = ?",
        id,
      );
    });
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Codespace SET state = 'ShuttingDown' WHERE id = 'alder'",
      );
    });
    expect(await start("r1")).toMatchObject({
      status: 409,
      body: { type: "busy" },
    });
    expect(await old(id)).toMatchObject({ state: "running", runner: "alder" });
  });

  it("goes on in that one when its person names it", async () => {
    const id = await asleepIn(true);
    const { status, body } = await start("alder");
    expect(status, JSON.stringify(body)).toBe(202);
    expect(body).toMatchObject({ id });
    expect(body).not.toHaveProperty("filesIn");
    // Its wake says it's their own act just now, which is what brings the codespace up.
    expect(
      (await sentTo(env.RunnerQueueDomain, "ralder"))
        .filter((x) => x.path === "/jobs")
        .map((x) => x.body),
    ).toMatchObject([
      {
        spec: { kind: "wake", session: id },
        asked: { by: ACCOUNTS.person },
      },
    ]);
  });

  it("on a computer, something stopped, is woken there by its person naming it, though their codespaces are chosen (githost#821)", async () => {
    const id = await asleepIn(false);
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Session SET runner = 'r1', place = 'computer', stopCause = 'turn-refused', wakeRefused = 'failed: x' WHERE id = ?",
        id,
      );
    });
    await choose(on("codespaces"));
    expect(await start()).toMatchObject({ status: 409 });
    const { status, body } = await start("r1");
    expect(status, JSON.stringify(body)).toBe(202);
    expect(body).toMatchObject({ id });
  });

  it("something stopped, is woken there by a start that names codespaces, or nowhere (githost#821)", async () => {
    for (const runner of ["codespaces", null]) {
      const id = await asleepIn(false);
      await runInDurableObject(stubOf("agent"), (_i, state) => {
        state.storage.sql.exec(
          "UPDATE Session SET stopCause = 'turn-refused', wakeRefused = 'failed: x' WHERE id = ?",
          id,
        );
      });
      const { status, body } = await start(runner);
      expect(status, JSON.stringify(body)).toBe(202);
      expect(body).toMatchObject({ id });
    }
  });

  it("stays when the start names nowhere", async () => {
    const id = await asleepIn(true);
    expect(await start()).toMatchObject({ status: 409 });
    expect(await old(id)).toMatchObject({ state: "asleep", runner: "alder" });
    expect(await off()).toBe(true);
  });
});

describe("a session kept before its place said githost (program#494)", () => {
  for (const [was, is] of [
    ["codespace", "githost"],
    ["computer", "computer"],
    [null, null],
  ] as const)
    it(`that had ${String(was)} has ${String(is)}`, async () => {
      await world();
      await keep(true);
      const { body } = await start();
      const id = String(field(body, "id"));
      const now = await runInDurableObject(stubOf("agent"), (_i, state) => {
        const { sql } = state.storage;
        sql.exec("UPDATE Session SET place = ? WHERE id = ?", was, id);
        sql.exec(saidGithost);
        return sql
          .exec<{ place: string | null }>(
            "SELECT place FROM Session WHERE id = ?",
            id,
          )
          .one().place;
      });
      expect(now).toBe(is);
    });
});

/** Take r1 off, as its owner does. */
const takeOff = async (): Promise<void> => {
  const { status } = await call(
    "person",
    await principalSeal("person", "session"),
    "DELETE",
    "/runners/r1",
  );
  expect(status).toBeLessThan(300);
};

const view = async (): Promise<unknown> =>
  (
    await call(
      "person",
      await principalSeal("person", "session"),
      "GET",
      "/places/" + String(ACCOUNTS.agent),
    )
  ).body;

describe("with nobody having chosen, the page and the start agree", () => {
  it("that one that never ran goes to the owner's computer, though githost could run it", async () => {
    await world();
    await keep(true);
    expect(await view()).toMatchObject({ next: on("computer") });
    expect((await start()).body).toMatchObject({ runner: "r1" });
  });

  it("that one an agent on githost starts goes beside it, though a computer was joined since, unless a person chose (githost#870)", async () => {
    await world();
    await keep(true);
    const lead = { by: ACCOUNTS.agent, asked: false };
    // Its lead isn't at work anywhere yet: the computer, which the lead isn't let start agents on.
    expect(await pick(lead, CHILD)).toMatchObject({ picked: false });
    const { body } = await start("githost");
    expect(body).toMatchObject({ place: "githost" });
    // The lead tells its owner where it runs, as its session begins (session/listed).
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await pick(lead, CHILD)).toMatchObject({
      picked: true,
      kind: "container",
    });
    // Named, it's the same place.
    expect(await pick({ ...lead, runner: "githost" }, CHILD)).toMatchObject({
      picked: true,
      kind: "container",
    });
    // Its person starts it themselves: on their computer, as before.
    expect(await pick({}, CHILD)).toMatchObject({ id: "r1" });
    // Chosen for the lead, a computer holds for those it starts.
    await choose(on("computer"));
    expect(await pick(lead, CHILD)).toMatchObject({ picked: false });
  });

  it("that one that never ran, with no computer, goes to githost", async () => {
    await world();
    await keep(true);
    await takeOff();
    expect(await view()).toMatchObject({ next: on("githost") });
    expect((await start()).body).toMatchObject({ place: "githost" });
  });

  for (const place of ["githost", null] as const)
    it(`that one that ran on githost stays there though there's a computer (place ${String(place)})`, async () => {
      await world();
      await keep(true);
      const own = String(field(await pick({ runner: "githost" }), "id"));
      await ranOn(own, place);
      expect(await view()).toMatchObject({ next: on("githost") });
      expect((await start()).body).toMatchObject({ place: "githost" });
    });

  it("that one that ran on githost isn't sent to a computer when its credential is gone", async () => {
    await world();
    await ranOn("c1", "githost");
    // It waits for one (githost#870).
    expect(await start()).toMatchObject({
      status: 202,
      body: { id: null, type: "no-container" },
    });
  });

  it("that one whose computer is off waits for it, and never goes to githost", async () => {
    await world();
    await keep(true);
    await ranOn("r1", "computer");
    expect(await view()).toMatchObject({ next: on("computer") });
    expect((await start()).body).toMatchObject({
      runner: "r1",
      waits: "offline",
    });
  });

  it("that one whose computer was removed, with none left, goes back to githost, where it could have started when it was made (githost#237)", async () => {
    await world();
    await keep(true);
    await ranOn("r1", "computer");
    await takeOff();
    expect(await view()).toMatchObject({ next: on("githost") });
    // Chosen to run on a computer, it's told so: the one it ran on isn't what's missing.
    expect((await choose(on("computer"))).body).toMatchObject({
      next: "no-computer",
    });
    const waits = await start();
    expect(waits).toMatchObject({ status: 202, body: { id: null } });
    expect(String(field(waits.body, "why"))).toContain(
      "runs on a computer that isn't there now. Choose where it runs",
    );
    expect((await choose(on("githost"))).body).toMatchObject({
      next: on("githost"),
    });
    // The choice is what it waited for (githost#870).
    await runInDurableObject(stubOf("person"), (_i, state) => {
      expect(
        state.storage.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'waiting-start/look'")
          .toArray(),
      ).toHaveLength(1);
    });
    expect((await start()).body).toMatchObject({ place: "githost" });
  });

  it("that one whose computer was removed says so on the session it starts on githost (githost#237)", async () => {
    await world();
    await keep(true);
    await ranOn("r1", "computer");
    await takeOff();
    expect((await start()).body).toMatchObject({
      place: "githost",
      overflowed: "removed",
    });
  });

  it("that one asleep on a computer gone offline, woken, goes to githost where it may, and its person hears so (githost#237)", async () => {
    await world();
    await keep(true);
    await choose(on("computer-or-githost"));
    await computer(true, 2);
    const { status, body } = await call(
      "agent",
      await principalSeal("person", "session"),
      "POST",
      "/session",
      {
        goal: null,
        message: "Read the logs.",
        runner: null,
        fresh: false,
        resume: true,
      },
    );
    expect(status, JSON.stringify(body)).toBe(202);
    const lost = String(field(body, "id"));
    const SAID_AT = Date.UTC(2026, 11, 21, 12);
    // Gone past the grace: its queue and its owner's list say so, and the session sleeps saying why.
    await computer(false, 2);
    await runInDurableObject(stubOf("person"), (_i, state) => {
      RunnerSql.touch(
        state.storage.sql,
        { accountId: ACCOUNTS.person, id: "r1" },
        Date.now() - 24 * 3600_000,
      );
    });
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Session SET state = 'asleep', since = since - 15 * 60000, wakeRefused = 'machine-lost: laptop went offline' WHERE id = ?",
        lost,
      );
      // What githost has of its conversation ends here.
      state.storage.sql.exec(
        "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts, lastSaidAt) VALUES (?, ?, 10, 0, 1, ?)",
        ACCOUNTS.agent,
        lost,
        SAID_AT,
      );
    });
    const woke = await call(
      "agent",
      await principalSeal("person", "session"),
      "POST",
      "/session/wake",
    );
    expect(woke.status, JSON.stringify(woke.body)).toBeLessThan(300);
    // It's told again what it was started with, and where it was: its new conversation knows neither.
    const job = await runInDurableObject(
      stubOf("agent"),
      (_i, state): unknown =>
        JSON.parse(
          state.storage.sql
            .exec<{ job: string }>(
              "SELECT job FROM SessionPrepare ORDER BY askedAt DESC LIMIT 1",
            )
            .one().job,
        ),
    );
    expect(field(job, "spec")).toMatchObject({
      moved_from: {
        session: lost,
        computer: "laptop",
        message: "Read the logs.",
      },
    });
    await runDurableObjectAlarm(stubOf("agent"));
    // Its Inbox gives it again what it took in after that, with room for the computer's clock (githost#742).
    expect(
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.agent)))
        .filter((x) => x.path === "/left")
        .map((x) => x.body),
    ).toMatchObject([
      { sessionId: lost, next: { since: SAID_AT - 2 * 60_000 } },
    ]);
    const told = (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .filter((x) => x.path === "/deliver")
      .map((x) => String(field(field(x.body, "subject"), "title")));
    expect(told.find((t) => t.includes("since laptop went offline"))).toMatch(
      /^\S+ runs on githost now, since laptop went offline, in a new conversation\./,
    );
    // r1's queue keeps what it said across tests: as it was.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName("rr1"),
      async (_i, state) => {
        await state.storage.delete("placement");
      },
    );
  });

  it("that one stopped on a computer and started on githost is told where it was, and gets again what that conversation alone had (githost#742)", async () => {
    await world();
    await keep(true);
    await ranOn("r1", "computer");
    const SAID_AT = Date.UTC(2026, 11, 21, 12);
    const stopped = await runInDurableObject(stubOf("agent"), (_i, state) => {
      const { id } = state.storage.sql
        .exec<{ id: string }>(
          "UPDATE Session SET endedWhy = 'stopped', stopCause = 'stopped', message = 'Read the logs.' WHERE state = 'ended' RETURNING id",
        )
        .one();
      state.storage.sql.exec(
        "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts, lastSaidAt) VALUES (?, ?, 10, 0, 1, ?)",
        ACCOUNTS.agent,
        id,
        SAID_AT,
      );
      return id;
    });
    await choose(on("githost"));
    expect((await start()).body).toMatchObject({ place: "githost" });
    const [job, left] = await runInDurableObject(
      stubOf("agent"),
      (_i, state): [unknown, unknown[]] => [
        JSON.parse(
          state.storage.sql
            .exec<{ job: string }>(
              "SELECT job FROM SessionPrepare ORDER BY askedAt DESC LIMIT 1",
            )
            .one().job,
        ),
        state.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'session/left'",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
      ],
    );
    const spec = field(job, "spec");
    expect(spec).toMatchObject({
      kind: "start",
      stopped_on: {
        session: stopped,
        transcript: true,
        message: "Read the logs.",
      },
    });
    expect(spec).not.toHaveProperty("moved_from");
    expect(left).toMatchObject([
      { session: stopped, next: { since: SAID_AT - 2 * 60_000 } },
    ]);
  });

  it("that a person chose a computer for, and it was removed, starts where nobody choosing would send it (githost#237)", async () => {
    await world();
    await keep(true);
    await ranOn("r1", "computer");
    await choose(on("computer", "r1"));
    await takeOff();
    expect(await view()).toMatchObject({ chosen: null, next: on("githost") });
    expect((await start()).body).toMatchObject({
      place: "githost",
      overflowed: "removed",
    });
  });

  it("that a person chose a computer for keeps the place when it's removed, on another computer or on githost (githost#237)", async () => {
    await world();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      RunnerSql.insert(state.storage.sql, {
        accountId: ACCOUNTS.person,
        id: "r2",
        name: "desktop",
        kind: "local",
        capacity: 4,
        hash: "h2",
        agentId: null,
        createdBy: ACCOUNTS.person,
        createdAt: Date.now(),
        revokedAt: null,
        revokedBy: null,
      });
    });
    await choose(on("computer", "r1"), CHILD);
    await choose(on("computer-or-githost", "r1"));
    await takeOff();
    expect(await view()).toMatchObject({
      chosen: on("computer-or-githost"),
      next: on("computer-or-githost"),
    });
    const child = await call(
      "person",
      await principalSeal("person", "session"),
      "GET",
      "/places/" + String(CHILD),
    );
    expect(child.body).toMatchObject({ chosen: null });
  });

  it("that a session in somebody's own Claude Code doesn't count as having run", async () => {
    await world();
    await keep(true);
    await ranOn("machine:abc", null);
    await takeOff();
    expect(await view()).toMatchObject({ next: on("githost") });
  });
});

/** Their own codespace, harbor, beside r1: standing by or not, and `up`, heard from just now. */
const harbor = async (is: {
  readonly standingBy: boolean;
  readonly up: boolean;
}): Promise<void> => {
  await runInDurableObject(stubOf("person"), (_i, state) => {
    const { sql } = state.storage;
    RunnerSql.insert(sql, {
      accountId: ACCOUNTS.person,
      id: "rharbor",
      name: "harbor",
      kind: "codespace",
      capacity: 2,
      hash: null,
      agentId: null,
      createdBy: ACCOUNTS.person,
      createdAt: Date.now(),
    });
    CodespaceSql.insert(
      sql,
      {
        id: "rharbor",
        number: Codespace.newNumber(),
        name: Codespace.nameOf("harbor"),
        displayName: "harbor",
        on: null,
        size: "standard-1",
        idleMinutes: 30,
        retentionMinutes: 60,
        standingBy: is.standingBy,
        key: null,
        madeWith: "signed-in",
        madeWithId: null,
      },
      Date.now(),
    );
    if (is.up)
      sql.exec(
        "UPDATE Runner SET lastUsedAt = ? WHERE id = 'rharbor'",
        Date.now(),
      );
  });
};

describe("a start", () => {
  it("that runs on a computer or else on githost stays on one with room", async () => {
    await world();
    await keep(true);
    await choose(on("computer-or-githost"));
    const { status, body } = await start();
    expect(status).toBe(202);
    expect(body).toMatchObject({ runner: "r1", overflowed: null });
    expect(body).not.toHaveProperty("waits");
  });

  for (const [short, online, room] of [
    ["offline", false, 4],
    ["full", true, 0],
  ] as const)
    it(`goes to githost when the computer is ${short}, and says why`, async () => {
      await world();
      await keep(true);
      await choose(on("computer-or-githost"));
      await computer(online, room);
      const { status, body } = await start();
      expect(status).toBe(202);
      expect(field(body, "runner")).not.toBe("r1");
      expect(body).toMatchObject({ overflowed: short });
    });

  it("an agent whose conversation is on a full computer waits there, and goes to githost when that's named, with what the waiting start was given", async () => {
    await world();
    await choose(on("computer-or-githost"));
    await keep(true);
    await computer(true, 4);
    await ranOn("r1", "computer");
    const sql = async (query: string): Promise<void> => {
      await runInDurableObject(stubOf("agent"), (_i, state) => {
        state.storage.sql.exec(query);
      });
    };
    // Stopped rather than failed, so a start goes on with its conversation.
    await sql(
      "UPDATE Session SET endedWhy = 'stopped', stopCause = 'stopped' WHERE state = 'ended'",
    );
    await computer(true, 0);
    const waiting = (await start()).body;
    expect(waiting).toMatchObject({
      runner: "r1",
      overflowed: null,
      waits: "full",
      on: { others: [{ name: "githost", kind: "githost" }] },
    });
    await sql(
      "UPDATE Session SET message = 'Fix the build.', state = 'ended', endedAt = 2, endedWhy = 'stopped', stopCause = 'stopped' WHERE state = 'starting'",
    );
    const { body } = await start("githost");
    expect(body).toMatchObject({
      place: "githost",
      resumes: null,
      message: "Fix the build.",
    });
    expect(body).not.toHaveProperty("waits");
    await computer(true, 4);
  });

  for (const cannot of ["claude-missing", "not-trusted"] as const) {
    it(`a first start goes to githost where no agent can start on the computer (${cannot}), and says why (githost#639)`, async () => {
      await world();
      await keep(true);
      await choose(on("computer-or-githost"));
      await computer(true, 4, cannot);
      const { status, body } = await start();
      expect(status).toBe(202);
      expect(field(body, "runner")).not.toBe("r1");
      expect(body).toMatchObject({ overflowed: cannot, place: "githost" });
      expect(body).not.toHaveProperty("waits");
    });

    it(`an agent whose conversation is on that computer waits there (${cannot})`, async () => {
      await world();
      await choose(on("computer-or-githost"));
      await keep(true);
      // r1's queue keeps what it said across tests: it can take one again.
      await computer(true, 4);
      await ranOn("r1", "computer");
      // Stopped rather than failed, so a start goes on with its conversation.
      await runInDurableObject(stubOf("agent"), (_i, state) => {
        state.storage.sql.exec(
          "UPDATE Session SET endedWhy = 'stopped', stopCause = 'stopped' WHERE state = 'ended'",
        );
      });
      await computer(true, 4, cannot);
      expect((await start()).body).toMatchObject({
        runner: "r1",
        overflowed: null,
        waits: cannot,
      });
    });

    it(`with no Claude credential for githost, it waits there (${cannot})`, async () => {
      await world();
      await choose(on("computer-or-githost"));
      await said("r1", cannot);
      await computer(true, 4, cannot);
      expect((await start()).body).toMatchObject({
        runner: "r1",
        overflowed: null,
        waits: cannot,
      });
    });
  }

  it("never moves for a sign-in under way on its computer: it waits there", async () => {
    await world();
    await keep(true);
    await choose(on("computer-or-githost"));
    await computer(true, 4, "signing-in");
    expect((await start()).body).toMatchObject({
      runner: "r1",
      overflowed: null,
      waits: "signing-in",
    });
  });

  it("on any of its owner's computers, goes to one where agents can start before a roomier one where none can", async () => {
    await world();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      const { sql } = state.storage;
      RunnerSql.insert(sql, {
        accountId: ACCOUNTS.person,
        id: "r2",
        name: "small",
        kind: "local",
        capacity: 1,
        hash: "h2",
        agentId: null,
        createdBy: ACCOUNTS.person,
        createdAt: Date.now(),
      });
      sql.exec("UPDATE Runner SET lastUsedAt = ? WHERE id = 'r2'", Date.now());
    });
    await said("r1", null);
    expect(await pick()).toMatchObject({ id: "r1", cannotStart: null });
    for (const cannot of CANNOT_START) {
      await said("r1", cannot);
      expect(await pick()).toMatchObject({ id: "r2", cannotStart: null });
      // Named, or where its conversation is, it's still that one, and the other is offered.
      expect(await pick({ runner: "r1" })).toMatchObject({
        id: "r1",
        cannotStart: cannot,
        others: [{ id: "r2" }],
      });
      expect(await pick({ resumes: "r1" })).toMatchObject({ id: "r1" });
    }
  });

  it("waits for the computer when that's the only place, asking its queue nothing", async () => {
    await world();
    await keep(true);
    await choose(on("computer"));
    const asked = async (): Promise<number> =>
      (await sentTo(env.RunnerQueueDomain, "rr1")).filter(
        (s) => s.path === "/placement",
      ).length;
    const before = await asked();
    const { status, body } = await start();
    expect(status).toBe(202);
    expect(body).toMatchObject({
      runner: "r1",
      overflowed: null,
      waits: "offline",
    });
    expect(await asked()).toBe(before);
  });

  it("goes to a codespace standing by when the computer is off, and nobody chose", async () => {
    await world();
    await harbor({ standingBy: true, up: true });
    expect((await start()).body).toMatchObject({
      runner: "rharbor",
      on: { kind: "codespace", name: "harbor", others: [] },
    });
  });

  it("in a codespace its person names says if it's asleep, and if Claude is signed in there as it last said (program#492)", async () => {
    await world();
    await harbor({ standingBy: true, up: false });
    const { body } = await start("rharbor");
    expect(body).toMatchObject({
      runner: "rharbor",
      waits: "offline",
      on: {
        kind: "codespace",
        codespace: { asleep: true, signedIn: null },
      },
    });
    expect(
      String(field(field(field(body, "on"), "codespace"), "name")),
    ).toMatch(/^harbor-/);
  });

  it("in a codespace its person names that's up waits for room, or for nothing, and never as if it were off", async () => {
    await world();
    await harbor({ standingBy: true, up: false });
    const sql = async (query: string): Promise<void> => {
      await runInDurableObject(stubOf("person"), (_i, state) => {
        state.storage.sql.exec(query);
      });
    };
    await sql(
      "UPDATE Codespace SET state = 'Available', signedIn = 1, everSignedIn = 1",
    );
    await sql("UPDATE Runner SET capacity = 1 WHERE id = 'rharbor'");
    // The agent's own child works there now.
    await sql(
      `INSERT INTO RunnerPlacement (accountId, agentId, runnerId, since) VALUES (${String(ACCOUNTS.person)}, ${String(CHILD)}, 'rharbor', 1)`,
    );
    const codespace = { asleep: false, signedIn: true };
    expect((await start("rharbor")).body).toMatchObject({
      waits: "full",
      on: { codespace },
    });
  });

  it("in a codespace that's up, with room, waits for nothing", async () => {
    await world();
    await harbor({ standingBy: true, up: false });
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE Codespace SET state = 'Available'");
    });
    const { body } = await start("rharbor");
    expect(body).toMatchObject({ runner: "rharbor" });
    expect(body).not.toHaveProperty("waits");
  });

  it("that waits for a computer that's off names it, and where else its person could start it now (githost#583)", async () => {
    await world();
    await harbor({ standingBy: false, up: false });
    const { body } = await start();
    expect(body).toMatchObject({
      runner: "r1",
      waits: "offline",
      on: {
        kind: "computer",
        name: "laptop",
        others: [{ kind: "codespace", name: "harbor" }],
      },
    });
  });

  it("moves a start waiting for a computer that's off once it's canceled, and never starts a second beside it (githost#583)", async () => {
    await world();
    await harbor({ standingBy: true, up: false });
    await choose(on("computer", "r1"));
    const first = await start();
    expect(first.body).toMatchObject({ runner: "r1", waits: "offline" });
    // Not taken back, the waiting one is the agent's session: another is refused, not begun beside it.
    expect(await start("rharbor")).toMatchObject({
      status: 409,
      body: { type: "busy" },
    });
    const canceled = await call(
      "agent",
      await principalSeal("person", "session"),
      "DELETE",
      "/session",
    );
    expect(canceled.status).toBeLessThan(300);
    const moved = await start("rharbor");
    expect(moved.status, JSON.stringify(moved.body)).toBe(202);
    expect(moved.body).toMatchObject({ runner: "rharbor" });
    // The one live session is the new one: the first can't begin when its computer returns.
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      const live = state.storage.sql
        .exec<{ id: string }>(
          "SELECT id FROM Session WHERE endedAt IS NULL AND stoppingAt IS NULL",
        )
        .toArray();
      expect(live).toEqual([{ id: field(moved.body, "id") }]);
    });
  });

  it("names a person's own codespace to nobody else", async () => {
    await world();
    await harbor({ standingBy: false, up: false });
    expect(await pick({ by: ACCOUNTS.person })).toMatchObject({
      others: [{ id: "rharbor", name: "harbor", kind: "codespace" }],
    });
    expect(JSON.stringify(await pick({ by: CHILD }))).not.toContain("harbor");
    // Full, it would only be another wait.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      for (const agentId of [9_000_001, 9_000_002])
        RunnerSql.place(state.storage.sql, {
          accountId: ACCOUNTS.person,
          agentId,
          runnerId: "rharbor",
          since: Date.now(),
          startedBy: null,
          letIn: null,
        });
    });
    expect(await pick({ by: ACCOUNTS.person })).toMatchObject({ others: [] });
  });
});

describe("an agent made to be started next (POST /agents `start`, program#492)", () => {
  const make = async (
    runner: unknown,
    more: Readonly<Record<string, unknown>> = {},
    as: Named = "person",
  ) =>
    await call(
      "person",
      as === "person"
        ? await serviceSeal("mcp", "agents", {
            on: await principalSeal("person", "session"),
          })
        : await principalSeal(as, "session"),
      "POST",
      "/agents",
      {
        name: "scores",
        displayName: null,
        budget: null,
        given: null,
        firstToken: false,
        start: { runner },
        ...more,
      },
    );
  const madeOnes = () =>
    runInDurableObject(
      stubOf("person"),
      (_i, state) =>
        state.storage.sql
          .exec("SELECT accountId FROM OwnedAgent WHERE name = 'scores'")
          .toArray().length,
    );
  /** `rharbor` under the names a real codespace has: a whole one nobody types, and the one its page shows. */
  const named = (whole: string, shown: string) =>
    runInDurableObject(stubOf("person"), (_i, state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE Runner SET name = ? WHERE id = 'rharbor'", whole);
      sql.exec(
        "UPDATE Codespace SET name = ?, displayName = ? WHERE id = 'rharbor'",
        whole,
        shown,
      );
    });

  it("isn't made where the name is none of its person's, who hears the names they have", async () => {
    await world();
    await harbor({ standingBy: false, up: false });
    await named("round-46-x7k2p9", "round-46");
    const { status, body } = await make("round-47");
    expect(status).toBe(422);
    expect(body).toMatchObject({
      type: "no-runner",
      message:
        "There's no runner of this agent's owner by that id or name. Those mona may start agents on: laptop, round-46",
    });
    expect(await madeOnes()).toBe(0);
  });

  it("is made for a codespace by the name its page shows or its whole one, which isn't woken yet", async () => {
    for (const name of ["round-46", " Round-46 ", "round-46-x7k2p9"]) {
      await world();
      await harbor({ standingBy: false, up: false });
      await named("round-46-x7k2p9", "round-46");
      const { status, body } = await make(name);
      expect(status, JSON.stringify(body)).toBe(201);
      expect(await madeOnes()).toBe(1);
      expect(
        await runInDurableObject(stubOf("person"), (_i, state) =>
          CodespaceSql.selectAsk(state.storage.sql, "rharbor"),
        ),
      ).toBeUndefined();
      // The start that follows finds the same one.
      expect(await pick({ runner: name })).toMatchObject({
        id: "rharbor",
        name: "round-46",
      });
    }
  });

  it("gives the ids of two places by one name, a computer's and a codespace's", async () => {
    await world();
    await harbor({ standingBy: true, up: true });
    await named("laptop-x7k2p9", "laptop");
    const { status, body } = await make("laptop");
    expect(status).toBe(422);
    expect(body).toMatchObject({ type: "ambiguous-runner" });
    expect(field(body, "message")).toContain("r1, rharbor");
    expect(await madeOnes()).toBe(0);
    // Listed where another name is asked for, each is told apart by its id.
    expect(field((await make("studio")).body, "message")).toMatch(
      /: laptop \(r1\), laptop \(rharbor\)$/,
    );
  });

  it("isn't made for githost's container with no Claude credential, or one that's for other agents", async () => {
    await world();
    await keep(false);
    expect(await make("githost")).toMatchObject({
      status: 422,
      body: { type: "no-container" },
    });
    expect(await madeOnes()).toBe(0);
    await keep(true);
    expect((await make("githost")).status).toBe(201);
    // Its container is made at its start, not before.
    const containers = await runInDurableObject(
      stubOf("person"),
      (_i, state) =>
        state.storage.sql
          .exec("SELECT id FROM Runner WHERE kind = 'container'")
          .toArray().length,
    );
    expect(containers).toBe(0);
  });

  it("isn't made by an agent outside where its own person keeps that agent, nor told their codespaces", async () => {
    await world();
    await harbor({ standingBy: true, up: true });
    await choose(on("computer", "r1"));
    const { status, body } = await make("githost", {}, "agent");
    expect(status, JSON.stringify(body)).toBe(422);
    expect(body).toMatchObject({ type: "not-there" });
    expect(await madeOnes()).toBe(0);
    await choose(null);
    const unknown = await make("round-47", {}, "agent");
    expect(unknown.status).toBe(422);
    expect(JSON.stringify(unknown.body)).not.toContain("harbor");
  });

  it("isn't made for its maker's own container, named by its id: a new agent has none yet", async () => {
    await world();
    await keep(true);
    await runInDurableObject(stubOf("person"), (_i, state) => {
      RunnerSql.insert(state.storage.sql, {
        accountId: ACCOUNTS.person,
        id: "rmakers",
        name: "githost container",
        kind: "container",
        capacity: 1,
        hash: null,
        agentId: ACCOUNTS.agent,
        createdBy: ACCOUNTS.person,
        createdAt: Date.now(),
      });
    });
    expect(await make("rmakers", {}, "agent")).toMatchObject({
      status: 422,
      body: { type: "no-runner" },
    });
    expect(await madeOnes()).toBe(0);
  });

  it("refuses a `start` that isn't one", async () => {
    await world();
    for (const start of [{}, "laptop", { runner: "" }, { runner: 3 }])
      expect((await make(null, { start })).status).toBe(422);
    expect(await madeOnes()).toBe(0);
  });
});

describe("the choices that count for an agent", () => {
  it("are read nearest first", async () => {
    await world();
    await choose(on("computer"));
    await choose(on("githost"), CHILD);
    const up = await runInDurableObject(stubOf("person"), (_i, state) =>
      PlaceSql.selectUp(state.storage.sql, CHILD),
    );
    expect(up).toEqual([on("githost"), on("computer")]);
  });
});
