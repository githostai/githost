// An agent run on a person's own machine, connected through githost's plugin with no runner
// (requirements §7): the agent itself begins its run there, idempotent on Claude Code's session id;
// nothing of its transcript is taken until the person has said its machine's transcripts go to
// githost; then the agent appends to its own run, which its owner reads and a stranger can't find.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as MachineSql from "../../src/machine/machine-sql.ts";
import * as Machine from "../../src/machine/machine.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  runnerSeal,
  sentTo,
  stubOf,
  storeRunner,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const PERSON = ACCOUNTS.person;
const MACHINE = {
  id: "0b5e2a4c-6f1d-4e8a-9c3b-7d2e1f0a9b8c",
  name: "Ada's laptop",
};
const NATIVE = "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f";

async function call(
  accountId: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId }),
  ).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === null
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : (JSON.parse(text) as unknown),
  };
}

const agent = (): Promise<string> => principalSeal("agent", "full");
const person = (): Promise<string> => principalSeal("person", "session");
const stranger = (): Promise<string> => principalSeal("stranger", "session");

async function begin(nativeId = NATIVE): Promise<{
  session: string;
  transcripts: string;
  again: boolean;
}> {
  const r = await call(AGENT, await agent(), "POST", "/session/machine", {
    nativeId,
    machine: MACHINE,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { session: string; transcripts: string; again: boolean };
}

async function append(
  session: string,
  start: number,
  text: string,
): Promise<unknown> {
  return (
    await call(
      AGENT,
      await agent(),
      "POST",
      "/transcripts/" + session + "?start=" + String(start),
      text,
    )
  ).body;
}

async function sessionOf(
  id: string,
  bearer: string,
): Promise<{ status: number; body: unknown }> {
  return await call(AGENT, bearer, "GET", "/session/" + id, null);
}

describe("an agent's session on a person's own machine", () => {
  it("asks its person in their Inbox while it waits, and takes the question back when they answer (githost#481)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const asks = async () => {
      await runDurableObjectAlarm(stubOf("person"));
      return (await sentTo(env.InboxDomain, "i" + String(PERSON)))
        .filter((s) => s.path === "/deliver")
        .map((s) => s.body);
    };
    const subject = {
      type: "TranscriptAsk",
      id: MACHINE.id,
      title: "Transcripts from " + MACHINE.name,
      url:
        env.PUBLIC_ORIGIN +
        "/settings/runners/computers/" +
        encodeURIComponent(MACHINE.id),
    };
    await begin();
    expect(await asks()).toMatchObject([
      {
        event: "machine/" + MACHINE.id + "/asked",
        repo: null,
        reason: "transcript_ask",
        actor: null,
        subject,
        state: { now: { ask: "1" }, was: {} },
      },
    ]);
    // Another conversation from the same computer asks the same question again, one the Inbox keeps
    // once by its event: a computer kept before the Inbox had its question is asked when next used.
    await begin("6a1d8b63-2f3c-4d4e-9fa0-1b2c3d4e5f60");
    const again = await asks();
    expect(again).toHaveLength(2);
    expect(again[1]).toEqual(again[0]);
    const answer = async (to: string): Promise<void> => {
      const r = await call(
        PERSON,
        await person(),
        "PUT",
        "/machines/" + MACHINE.id,
        {
          answer: to,
        },
      );
      expect(r.status).toBe(200);
    };
    await answer("githost");
    const after = await asks();
    expect(after).toHaveLength(3);
    expect(after[2]).toMatchObject({
      event: expect.stringMatching(
        new RegExp("^machine/" + MACHINE.id + "/answered:\\d+$"),
      ) as unknown,
      subject,
      reason: "transcript_ask",
      quiet: true,
      state: { now: { ask: "0" }, was: {} },
    });
    // Changing their mind isn't a question: nothing more, nor a conversation from it now it's answered.
    await answer("machine");
    await begin("7b2e9c74-3a4d-4e5f-8ab1-2c3d4e5f6071");
    expect(await asks()).toHaveLength(3);
  });

  it("counts an ended conversation resumed there as from when it began", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await begin();
    const from = (session: string) =>
      runInDurableObject(
        env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
        (_i, state) =>
          SessionSql.selectFrom(state.storage.sql, {
            accountId: AGENT,
            id: session,
          }),
      );
    const began = await from(first.session);
    await new Promise((r) => setTimeout(r, 5));
    const ended = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      { session: first.session, how: "ended" },
    );
    expect(ended.status).toBeLessThan(300);
    const again = await begin();
    expect(again.session).not.toBe(first.session);
    expect(await from(again.session)).toBe(began);
  });

  it("keeps its transcript on the machine until the person says githost, then takes it for its chain alone", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await begin();
    expect(first).toMatchObject({ transcripts: "unasked", again: false });

    // Nothing is taken before the person answers.
    expect(await append(first.session, 0, '{"a":1}\n')).toEqual({
      refused: "not-chosen",
    });

    // Ready for the person, and for nobody else.
    const listed = await call(PERSON, await person(), "GET", "/machines", null);
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      machines: [
        { machineId: MACHINE.id, name: MACHINE.name, answer: "unasked" },
      ],
    });
    expect(
      (await call(PERSON, await stranger(), "GET", "/machines", null)).status,
    ).toBe(404);
    expect(
      (
        await call(PERSON, await stranger(), "PUT", "/machines/" + MACHINE.id, {
          answer: "githost",
        })
      ).status,
    ).toBe(404);

    const answered = await call(
      PERSON,
      await person(),
      "PUT",
      "/machines/" + MACHINE.id,
      {
        answer: "githost",
      },
    );
    expect(answered.body).toMatchObject({ answer: "githost" });

    // The plugin asks again: the same conversation is the same run, and now it may go up.
    const again = await begin();
    expect(again).toEqual({
      session: first.session,
      transcripts: "githost",
      again: true,
    });
    expect(await append(first.session, 0, '{"a":1}\n')).toEqual({
      bytes: 8,
      final: false,
    });
    // By offset, as the runner's: a repeat says what githost has.
    expect(await append(first.session, 0, '{"a":1}\n')).toEqual({ have: 8 });

    // Its owner reads it; a stranger finds no such session, and no transcript.
    const read = await call(
      AGENT,
      await person(),
      "GET",
      "/transcripts/" + first.session,
      null,
    );
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ text: '{"a":1}\n' });
    expect(
      (
        await call(
          AGENT,
          await stranger(),
          "GET",
          "/transcripts/" + first.session,
          null,
        )
      ).status,
    ).toBe(404);

    // The run says where it ran.
    const s = await sessionOf(first.session, await person());
    expect(s.body).toMatchObject({
      id: first.session,
      runner: "machine:" + MACHINE.id,
      state: "running",
      nativeId: NATIVE,
      startedBy: PERSON,
    });

    // Turned off, the next piece is refused, with nothing said to the plugin in between; what's
    // already up is still its owner's to read. Turned on again, it goes on from where it was.
    const answer = async (say: string): Promise<void> => {
      const r = await call(
        PERSON,
        await person(),
        "PUT",
        "/machines/" + MACHINE.id,
        { answer: say },
      );
      expect(r.status).toBe(200);
    };
    await answer("machine");
    expect(await append(first.session, 8, '{"b":2}\n')).toEqual({
      refused: "not-chosen",
    });
    const check = await call(
      AGENT,
      await agent(),
      "PUT",
      "/transcripts/" + first.session,
      {
        start: 8,
        length: 8,
      },
    );
    expect(check.body).toEqual({ refused: "not-chosen" });
    await answer("githost");
    expect(await append(first.session, 8, '{"b":2}\n')).toEqual({
      bytes: 16,
      final: false,
    });

    // No runner's seal appends to it.
    await storeRunner("person", false);
    const byRunner = await call(
      AGENT,
      await runnerSeal("r1", "person"),
      "POST",
      "/transcripts/" + first.session + "?start=16",
      "x\n",
    );
    expect(byRunner.body).toEqual({ refused: "no-session" });
  });

  it("sleeps when the plugin goes away, wakes on the same conversation, and a new conversation renews it", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await begin();
    const away = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      {
        session: first.session,
        how: "away",
      },
    );
    expect(away.status).toBe(204);
    expect((await sessionOf(first.session, await person())).body).toMatchObject(
      { state: "asleep" },
    );

    expect(await begin()).toMatchObject({
      session: first.session,
      again: true,
    });
    expect((await sessionOf(first.session, await person())).body).toMatchObject(
      { state: "running" },
    );

    const next = await begin("9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d");
    expect(next.session).not.toBe(first.session);
    expect(next.again).toBe(false);
    expect((await sessionOf(first.session, await person())).body).toMatchObject(
      {
        state: "ended",
        endedWhy: "renewed",
      },
    );
    expect((await sessionOf(next.session, await person())).body).toMatchObject({
      renews: first.session,
    });

    // The first conversation waited on the machine, unasked: the person's yes opens it too, ended
    // as it is.
    expect(await append(first.session, 0, '{"a":1}\n')).toEqual({
      refused: "not-chosen",
    });
    await call(PERSON, await person(), "PUT", "/machines/" + MACHINE.id, {
      answer: "githost",
    });
    expect(await append(first.session, 0, '{"a":1}\n')).toEqual({
      bytes: 8,
      final: false,
    });
    expect(await begin("9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d")).toMatchObject({
      session: next.session,
      transcripts: "githost",
    });

    const ended = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      {
        session: next.session,
        how: "ended",
      },
    );
    expect(ended.status).toBe(204);
    expect((await sessionOf(next.session, await person())).body).toMatchObject({
      state: "ended",
    });
  });

  it("closed by its person, isn't counted among the agents something stopped", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const { session } = await begin();
    const ended = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      { session, how: "ended" },
    );
    expect(ended.status).toBe(204);
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    );
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        state.storage.sql
          .exec("SELECT stopped FROM SessionState WHERE accountId = ?", AGENT)
          .toArray(),
      ).toEqual([{ stopped: null }]);
    });
  });

  it("is only the agent's own to begin", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const byPerson = await call(
      AGENT,
      await person(),
      "POST",
      "/session/machine",
      {
        nativeId: NATIVE,
        machine: MACHINE,
      },
    );
    expect(byPerson.status).toBe(403);
  });
});

describe("a person's machines", () => {
  it("are listed waiting first, then newest; past the cap, the oldest waiting one goes, else the oldest", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const order = await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: PERSON })),
      (_instance, state) => {
        const { sql } = state.storage;
        const ids = (): string[] =>
          MachineSql.listMachines(sql, PERSON).map((m) => m.machineId);
        for (let i = 0; i < Machine.MAX_MACHINES; i++)
          MachineSql.ensureMachine(
            sql,
            PERSON,
            { id: "m" + String(i), name: "m" },
            1_000 + i,
          );
        // m0 and m1, the oldest, are answered; m2 is the oldest still waiting.
        MachineSql.setAnswer(sql, PERSON, "m0", "githost", 5_000);
        MachineSql.setAnswer(sql, PERSON, "m1", "machine", 5_000);
        const listed = ids();
        MachineSql.ensureMachine(sql, PERSON, { id: "new", name: "m" }, 9_000);
        const afterOne = ids();
        for (let i = 2; i < Machine.MAX_MACHINES; i++)
          MachineSql.setAnswer(sql, PERSON, "m" + String(i), "githost", 5_000);
        MachineSql.setAnswer(sql, PERSON, "new", "githost", 5_000);
        MachineSql.ensureMachine(
          sql,
          PERSON,
          { id: "newer", name: "m" },
          9_001,
        );
        return { listed, afterOne, afterAll: ids() };
      },
    );
    const last = "m" + String(Machine.MAX_MACHINES - 1);
    expect(order.listed.slice(0, 2)).toEqual([
      last,
      "m" + String(Machine.MAX_MACHINES - 2),
    ]);
    expect(order.listed.slice(-3)).toEqual(["m2", "m1", "m0"]);
    expect(order.afterOne).toHaveLength(Machine.MAX_MACHINES);
    expect(order.afterOne[0]).toBe("new");
    expect(order.afterOne).not.toContain("m2");
    expect(order.afterOne.slice(-2)).toEqual(["m1", "m0"]);
    expect(order.afterAll[0]).toBe("newer");
    expect(order.afterAll).not.toContain("m0");
    expect(order.afterAll).toContain("m1");
  });
});
