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
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as MachineSql from "../../src/machine/machine-sql.ts";
import * as Machine from "../../src/machine/machine.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { reads } from "@githost/directory/d1";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as StreamOps from "../../src/stream/stream-ops.ts";
import {
  makeWorld,
  principalSeal,
  runnerSeal,
  sentTo,
  serviceSeal,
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

interface Begun {
  session: string;
  transcripts: string;
  earlier: boolean;
  pictures: boolean;
  subagents: boolean;
  yes?: string;
  again: boolean;
  live: number;
}

async function begin(nativeId = NATIVE, machine = MACHINE): Promise<Begun> {
  const r = await call(AGENT, await agent(), "POST", "/session/machine", {
    nativeId,
    machine,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as Begun;
}

/** The agent's sessions as its record keeps them: each one's state, and why it ended. */
async function sessions(): Promise<
  { id: string; state: string; endedWhy: string | null }[]
> {
  return await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    (_i, state) =>
      state.storage.sql
        .exec<{ id: string; state: string; endedWhy: string | null }>(
          "SELECT id, state, endedWhy FROM Session WHERE accountId = ? ORDER BY startedAt",
          AGENT,
        )
        .toArray(),
  );
}

/** The run its home was last told (account/run). */
async function lastRunTold(): Promise<unknown> {
  await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      await StreamOps.deliverNow(context, "test");
    },
  );
  const runs = (await sentTo(env.TenantDomain, "t" + String(PERSON))).flatMap(
    (s): unknown[] => {
      const body: unknown = s.body;
      const events =
        typeof body === "object" && body !== null && "events" in body
          ? body.events
          : [];
      const list: readonly unknown[] = Array.isArray(events) ? events : [];
      return list.filter(
        (e: unknown) =>
          typeof e === "object" &&
          e !== null &&
          "type" in e &&
          e.type === "account/run",
      );
    },
  );
  return runs.at(-1);
}

/** How many of the agent's sessions are live: never more than one. */
async function liveCount(): Promise<number> {
  return (await sessions()).filter((s) => s.state !== "ended").length;
}

/** The yes last heard: a closed transcript's ask says only that it's closed. */
let lastYes: string | undefined;

/** Which yes the person's answer is now, as the plugin asks: with no text, where githost's copy ends. */
async function yesNow(session: string): Promise<string | undefined> {
  let start = 0;
  for (;;) {
    const r = await call(
      AGENT,
      await agent(),
      "PUT",
      "/transcripts/" + session,
      { start, length: 0 },
    );
    const said = r.body as { yes?: string; have?: number; refused?: string };
    if (said.have === undefined) {
      if (said.refused !== "closed") lastYes = said.yes;
      return lastYes;
    }
    start = said.have;
  }
}

/** A piece, under the yes that stands unless `yes` names another. */
async function append(
  session: string,
  start: number,
  text: string,
  final = false,
  /** Null: a plugin that names none. */
  yes?: string | null,
): Promise<unknown> {
  const under = yes === null ? null : (yes ?? (await yesNow(session)) ?? "");
  return (
    await call(
      AGENT,
      await agent(),
      "POST",
      "/transcripts/" +
        session +
        "?start=" +
        String(start) +
        (final ? "&final=true" : "") +
        (under === null ? "" : "&yes=" + under),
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

/** A line of the conversation, which is all that's stored of a transcript. */
const LINE = '{"type":"user","message":{"content":"hi"}}\n';

describe("an agent's session on a person's own machine", () => {
  it("asks about a second computer by a name they know as another one (githost#916)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const titles = async () => {
      await runDurableObjectAlarm(stubOf("person"));
      return (await sentTo(env.InboxDomain, "i" + String(PERSON)))
        .filter((s) => s.path === "/deliver")
        .map(
          (s) =>
            (s.body as { readonly subject: { readonly title: string } }).subject
              .title,
        );
    };
    await begin();
    expect(await titles()).toEqual(["Is " + MACHINE.name + " yours?"]);
    await begin("6a1d8b63-2f3c-4d4e-9fa0-1b2c3d4e5f60", {
      id: "0a1b2c3d-1111-4222-8333-444455556666",
      name: MACHINE.name.toLowerCase(),
    });
    expect((await titles()).at(-1)).toBe(
      "Another computer says it's " +
        MACHINE.name.toLowerCase() +
        ". Is it yours?",
    );
  });

  it("knows a second computer by either name of one they've named, whose question then says the new one (githost#928)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const told = async () => {
      await runDurableObjectAlarm(stubOf("person"));
      return (await sentTo(env.InboxDomain, "i" + String(PERSON)))
        .filter((s) => s.path === "/deliver")
        .map((s) => {
          const b = s.body as {
            readonly subject: { readonly title: string };
            readonly quiet?: boolean;
            readonly state: { readonly now: unknown };
            readonly actor: unknown;
          };
          return {
            title: b.subject.title,
            quiet: b.quiet === true,
            now: b.state.now,
            by: b.actor !== null,
          };
        });
    };
    await begin();
    await told();
    const named = await call(
      PERSON,
      await person(),
      "PATCH",
      "/machines/" + MACHINE.id,
      { name: "Boat shed" },
    );
    expect(named.status).toBe(200);
    // Not answered yet: it's the same question, by its new name, and nobody's phone rings.
    expect((await told()).at(-1)).toEqual({
      title: "Is Boat shed yours?",
      quiet: true,
      now: { ask: "1" },
      by: true,
    });
    const ask = async (id: string, native: string, name: string) => {
      await begin(native, { id, name });
      return (await told()).at(-1);
    };
    expect(
      await ask(
        "0a1b2c3d-1111-4222-8333-444455556666",
        "6a1d8b63-2f3c-4d4e-9fa0-1b2c3d4e5f60",
        MACHINE.name,
      ),
    ).toMatchObject({
      title: `Another computer says it's ${MACHINE.name}, as Boat shed does. Is it yours?`,
      quiet: false,
    });
    expect(
      await ask(
        "0a1b2c3d-2222-4222-8333-444455556666",
        "6a1d8b63-2f3c-4d4e-9fa0-1b2c3d4e5f61",
        "boat shed",
      ),
    ).toMatchObject({
      title: "Another computer says it's boat shed. Is it yours?",
      quiet: false,
    });
  });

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
      title: "Is " + MACHINE.name + " yours?",
      url:
        env.PUBLIC_ORIGIN +
        "/settings/runners/computers/" +
        encodeURIComponent(MACHINE.id),
    };
    await begin();
    expect(await asks()).toMatchObject([
      {
        event: expect.stringMatching(
          new RegExp("^machine/" + MACHINE.id + "/asked:\\d+$"),
        ) as unknown,
        repo: null,
        reason: "transcript_ask",
        actor: { accountId: AGENT, kind: "Bot" },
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

  it("a computer taken off its person's list takes its answer with it, and is asked about again if it comes back (githost#830)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const asks = async () => {
      await runDurableObjectAlarm(stubOf("person"));
      return (await sentTo(env.InboxDomain, "i" + String(PERSON)))
        .filter((s) => s.path === "/deliver")
        .map((s) => s.body as { event: string; state: { now: object } });
    };
    const path = "/machines/" + MACHINE.id;
    const list = async () =>
      (
        (await call(PERSON, await person(), "GET", "/machines", null)).body as {
          machines: { machineId: string; answer: string }[];
        }
      ).machines.map((m) => [m.machineId, m.answer]);
    const remove = async (as: string) =>
      (await call(PERSON, as, "DELETE", path, null)).status;

    // Unanswered, its question goes with it.
    const { session } = await begin();
    await asks();
    expect(await remove(await stranger())).toBe(404);
    expect(await remove(await agent())).toBe(404);
    expect(await list()).toEqual([[MACHINE.id, "unasked"]]);
    expect(await remove(await person())).toBe(204);
    expect(await list()).toEqual([]);
    expect((await asks()).at(-1)?.state.now).toEqual({ ask: "0" });
    expect(await remove(await person())).toBe(404);
    // Once in its person's log, by the name they knew it by: the refused ones took nothing off.
    expect(
      await runInDurableObject(stubOf("person"), (_i, state) =>
        state.storage.sql
          .exec<{ entry: string }>(
            "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'computer'",
          )
          .toArray()
          .map((row): unknown => JSON.parse(row.entry)),
      ),
    ).toMatchObject([
      {
        by: { kind: "user", id: PERSON },
        on: { kind: "computer", id: MACHINE.id },
        before: { name: MACHINE.name, kind: "used" },
        after: null,
      },
    ]);

    // It comes back: a new question, as another event, or the Inbox would leave it out.
    await new Promise((r) => setTimeout(r, 2));
    expect((await begin()).transcripts).toBe("unasked");
    const events = (await asks()).map((a) => a.event);
    expect(new Set(events).size).toBe(events.length);

    // Said yes to, sent, then removed: what went stays, nothing more goes, and the next yes is another one.
    const yes = { answer: "githost" };
    await call(PERSON, await person(), "PUT", path, yes);
    const before = await begin();
    expect(before.transcripts).toBe("githost");
    await append(session, 0, LINE);
    expect(await remove(await person())).toBe(204);
    expect(await append(session, LINE.length, LINE, false, before.yes)).toEqual(
      { refused: "not-chosen" },
    );
    expect(await list()).toEqual([[MACHINE.id, "unasked"]]);
    await call(PERSON, await person(), "PUT", path, yes);
    const after = await begin();
    expect(after.transcripts).toBe("githost");
    expect(after.yes).not.toBe(before.yes);

    // An answer for one agent alone ends with the computer too: nothing more goes, and the computer is asked about.
    const alone = async (answer: string | null) =>
      (
        await call(
          AGENT,
          await person(),
          "PUT",
          "/machine-choices/" + MACHINE.id,
          { answer },
        )
      ).status;
    const choices = async () =>
      (
        (await call(AGENT, await person(), "GET", "/machine-choices", null))
          .body as { machines: { choice: string | null }[] }
      ).machines.map((m) => m.choice);
    expect(await alone("githost")).toBe(200);
    const single = await begin();
    expect(single.transcripts).toBe("githost");
    expect(await remove(await person())).toBe(204);
    await new Promise((r) => setTimeout(r, 2));
    expect(await append(session, LINE.length, LINE, false, single.yes)).toEqual(
      { refused: "not-chosen" },
    );
    expect(await list()).toEqual([[MACHINE.id, "unasked"]]);
    expect(await choices()).toEqual([null]);
    // Given again, it stands beside the computer's own, which is still unasked, and is another yes.
    expect(await alone("githost")).toBe(200);
    const again = await begin();
    expect(again.transcripts).toBe("githost");
    expect(again.yes).not.toBe(single.yes);
    expect(await list()).toEqual([[MACHINE.id, "unasked"]]);
    // Given for a computer already removed, it's a new answer, and has the computer kept.
    expect(await remove(await person())).toBe(204);
    await new Promise((r) => setTimeout(r, 2));
    expect(await alone("githost")).toBe(200);
    expect(await list()).toEqual([[MACHINE.id, "unasked"]]);
    const third = await begin();
    expect(third.transcripts).toBe("githost");
    expect(third.yes).not.toBe(again.yes);
    // Taken back after the computer was removed, it leaves the computer off the list until an agent is there.
    expect(await remove(await person())).toBe(204);
    expect(await alone(null)).toBe(200);
    expect(await list()).toEqual([]);
    expect((await begin()).transcripts).toBe("unasked");
    expect(await list()).toEqual([[MACHINE.id, "unasked"]]);

    // A no for one agent alone stays: it doesn't come to follow a later yes for the computer.
    expect(await alone("machine")).toBe(200);
    expect(await remove(await person())).toBe(204);
    expect((await begin()).transcripts).toBe("machine");
    // The computer is on the list again all the same: it's in use (githost#916).
    expect(await list()).toEqual([[MACHINE.id, "unasked"]]);
    const asAnotherAgent = await serviceSeal("auth", "machine", { for: AGENT });
    await call(PERSON, asAnotherAgent, "POST", "/machines/ask", {
      machine: MACHINE,
    });
    await call(PERSON, await person(), "PUT", path, yes);
    expect(await list()).toEqual([[MACHINE.id, "githost"]]);
    expect((await begin()).transcripts).toBe("machine");
    expect(await choices()).toEqual(["machine"]);
    // Nor does a no given for a computer already removed put it back on the list.
    expect(await remove(await person())).toBe(204);
    expect(await alone("machine")).toBe(200);
    expect(await list()).toEqual([]);

    // An ask that only looks keeps nothing, and one that doesn't keeps the machine, unasked.
    const ask = async (body: object) =>
      (
        await call(
          PERSON,
          await serviceSeal("auth", "machine", { for: AGENT }),
          "POST",
          "/machines/ask",
          body,
        )
      ).status;
    expect(await ask({ machine: MACHINE, look: true })).toBe(200);
    expect(await list()).toEqual([]);
    expect(await ask({ machine: MACHINE })).toBe(200);
    expect(await list()).toEqual([[MACHINE.id, "unasked"]]);
  });

  it("goes by the name its person gives it, and keeps what it calls itself (githost#928)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    await begin();
    const path = "/machines/" + MACHINE.id;
    const rename = async (as: string, name: unknown) =>
      await call(PERSON, as, "PATCH", path, { name });
    const listed = async () =>
      (
        (await call(PERSON, await person(), "GET", "/machines", null)).body as {
          machines: { name: string; callsItself: string | null }[];
        }
      ).machines.map((m) => [m.name, m.callsItself]);
    for (const as of [await stranger(), await agent()])
      expect((await rename(as, "Mine")).status).toBe(404);
    for (const name of ["", " ", 7, "x".repeat(101)])
      expect((await rename(await person(), name)).status).toBe(422);
    expect(await rename(await person(), " Boat  shed ")).toMatchObject({
      status: 200,
      body: { name: "Boat shed", callsItself: MACHINE.name },
    });
    // An agent connecting there again says the computer's own name, which changes neither.
    await begin();
    expect(await listed()).toEqual([["Boat shed", MACHINE.name]]);
    // Given its own name again, it has only that.
    await rename(await person(), MACHINE.name);
    expect(await listed()).toEqual([[MACHINE.name, null]]);
    expect(
      await runInDurableObject(stubOf("person"), (_i, state) =>
        state.storage.sql
          .exec<{ entry: string }>(
            "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'computer-name' ORDER BY seq",
          )
          .toArray()
          .map((row): unknown => JSON.parse(row.entry)),
      ),
    ).toMatchObject([
      {
        by: { kind: "user", id: PERSON },
        on: { kind: "computer", id: MACHINE.id },
        before: { name: MACHINE.name },
        after: { name: "Boat shed" },
      },
      { before: { name: "Boat shed" }, after: { name: MACHINE.name } },
    ]);
  });

  it("says which agents were at work there, and when each last was, whatever its person chose for it (githost#916)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const kept = async (): Promise<Machine.Val> => {
      const r = await call(PERSON, await person(), "GET", "/machines", null);
      const [machine] = (r.body as Machine.List).machines;
      if (machine === undefined) throw new Error("no machine kept");
      return machine;
    };
    const past = Date.now() - 2 * Machine.USED_EVERY;
    const at = async () => (await kept()).used[0]?.at;
    const keep = (used: readonly Machine.Use[], all = true) =>
      runInDurableObject(stubOf("person"), (_i, state) => {
        state.storage.sql.exec(
          "UPDATE MachineAnswer SET used = ?, usedAll = ?",
          JSON.stringify(used),
          all ? 1 : 0,
        );
      });
    const setBack = (to: number) => keep([{ agentId: AGENT, at: to }]);
    await begin();
    const first = await kept();
    expect(first.used).toEqual([{ agentId: AGENT, at: first.askedAt }]);
    expect(first.usedAll).toBe(true);
    // Within USED_EVERY it isn't written again, however often the agent asks.
    const lately = Date.now() - 1_000;
    await setBack(lately);
    await begin("6a1d8b63-2f3c-4d4e-9fa0-1b2c3d4e5f60");
    expect(await at()).toBe(lately);
    await setBack(past);
    await begin("7b2e9c74-3a4d-4e5f-8ab1-2c3d4e5f6071");
    expect(await at()).toBeGreaterThan(past);
    // Nor does choosing on a page count as work there, but work does under a no for that agent alone.
    await setBack(past);
    for (const answer of ["githost", "machine"]) {
      const r = await call(
        AGENT,
        await person(),
        "PUT",
        "/machine-choices/" + MACHINE.id,
        { answer },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(await at()).toBe(past);
    }
    await begin("8c3fad85-4b5e-4f60-9bc2-3d4e5f607182");
    expect(await at()).toBeGreaterThan(past);
    // Every other agent there stays, even where one was there a moment ago; past the most kept, the one longest ago
    // goes, and it says so.
    const others = Array.from({ length: Machine.MAX_USED }, (_, i) => ({
      agentId: AGENT + 1 + i,
      at: lately - i,
    }));
    await keep(others.slice(1));
    await begin("9d40be96-5c6f-4071-8cd3-4e5f60718290");
    let now = await kept();
    expect(now.used[0]?.agentId).toBe(AGENT);
    expect(now.used.slice(1)).toEqual(others.slice(1));
    expect(now.usedAll).toBe(true);
    await keep(others);
    await begin("9d40be96-5c6f-4071-8cd3-4e5f60718291");
    now = await kept();
    expect(now.used[0]?.agentId).toBe(AGENT);
    expect(now.used.slice(1)).toEqual(others.slice(0, -1));
    expect(now.usedAll).toBe(false);
    // That no needs nobody else: where the person's object fails, it's still the answer.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("ALTER TABLE MachineAnswer RENAME TO Away");
    });
    const alone = await begin("9d40be96-5c6f-4071-8cd3-4e5f60718293");
    expect(alone.transcripts).toBe("machine");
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
    expect(await append(first.session, 0, LINE)).toEqual({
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
      earlier: false,
      pictures: false,
      subagents: false,
      yes: expect.any(String) as string,
      again: true,
      live: first.live,
    });
    expect(await append(first.session, 0, LINE)).toEqual({
      bytes: LINE.length,
      final: false,
    });
    // By offset, as the runner's: a repeat says what githost has.
    expect(await append(first.session, 0, LINE)).toEqual({ have: LINE.length });

    // Its owner reads it; a stranger finds no such session, and no transcript.
    const read = await call(
      AGENT,
      await person(),
      "GET",
      "/transcripts/" + first.session,
      null,
    );
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ text: LINE });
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
    expect(await append(first.session, LINE.length, LINE)).toEqual({
      refused: "not-chosen",
    });
    const check = await call(
      AGENT,
      await agent(),
      "PUT",
      "/transcripts/" + first.session,
      {
        start: LINE.length,
        length: LINE.length,
      },
    );
    expect(check.body).toEqual({ refused: "not-chosen" });
    await answer("githost");
    expect(await append(first.session, LINE.length, LINE)).toEqual({
      bytes: 2 * LINE.length,
      final: false,
    });
    // A yes says whether what was said before it may go too: off unless chosen with it, and
    // never kept with a no (githost/githost#479).
    const asked = async (): Promise<unknown> =>
      (
        await call(
          AGENT,
          await agent(),
          "PUT",
          "/transcripts/" + first.session,
          {
            start: 2 * LINE.length,
            length: 0,
          },
        )
      ).body;
    expect(await asked()).toEqual({
      ok: true,
      earlier: false,
      pictures: false,
      subagents: false,
      yes: expect.any(String) as string,
    });
    const withEarlier = await call(
      PERSON,
      await person(),
      "PUT",
      "/machines/" + MACHINE.id,
      { answer: "githost", earlier: true },
    );
    expect(withEarlier.body).toMatchObject({
      answer: "githost",
      earlier: true,
    });
    expect(await asked()).toEqual({
      ok: true,
      earlier: true,
      pictures: false,
      subagents: false,
      yes: expect.any(String) as string,
    });
    expect((await begin()).earlier).toBe(true);
    const no = await call(
      PERSON,
      await person(),
      "PUT",
      "/machines/" + MACHINE.id,
      {
        answer: "machine",
        earlier: true,
      },
    );
    expect(no.body).toMatchObject({ answer: "machine", earlier: false });
    expect(
      (
        await call(PERSON, await person(), "PUT", "/machines/" + MACHINE.id, {
          answer: "githost",
          earlier: "yes",
        })
      ).status,
    ).toBe(422);
    await answer("githost");

    // Closed by its last piece, it takes what was kept on the machine only while the person's
    // yes sends earlier conversations too, and stays closed (githost/githost#479).
    expect(await append(first.session, 2 * LINE.length, "", true)).toEqual({
      bytes: 2 * LINE.length,
      final: true,
    });
    expect(await append(first.session, 2 * LINE.length, LINE)).toEqual({
      refused: "closed",
    });
    await call(PERSON, await person(), "PUT", "/machines/" + MACHINE.id, {
      answer: "githost",
      earlier: true,
    });
    expect(await append(first.session, 2 * LINE.length, LINE)).toEqual({
      bytes: 3 * LINE.length,
      final: true,
    });
    const after = await call(
      AGENT,
      await person(),
      "GET",
      "/transcripts/" + first.session + `?from=${2 * LINE.length}`,
      null,
    );
    expect(after.body).toMatchObject({
      from: 2 * LINE.length,
      text: LINE,
      next: null,
      final: true,
    });
    await answer("githost");
    expect(await append(first.session, 3 * LINE.length, LINE)).toEqual({
      refused: "closed",
    });

    // No runner's seal appends to it.
    await storeRunner("person", false);
    const byRunner = await call(
      AGENT,
      await runnerSeal("r1", "person"),
      "POST",
      "/transcripts/" + first.session + `?start=${3 * LINE.length}`,
      "x\n",
    );
    expect(byRunner.body).toEqual({ refused: "no-session" });
  });

  it("tells its home which computer its window is on, only while it's asleep there (githost#981)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const { session } = await begin();
    expect(await lastRunTold()).toMatchObject({ state: "running" });
    expect(await lastRunTold()).not.toHaveProperty("window");
    const away = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      { session, how: "away" },
    );
    expect(away.status).toBe(204);
    expect(await lastRunTold()).toMatchObject({
      state: "asleep",
      window: { account: PERSON, computer: MACHINE.name },
    });
    await begin();
    expect(await lastRunTold()).toMatchObject({ state: "running", session });
    expect(await lastRunTold()).not.toHaveProperty("window");
    // Named by its person since, it's told by that name once the agent has been at work there again.
    const named = await call(
      PERSON,
      await person(),
      "PATCH",
      "/machines/" + MACHINE.id,
      { name: "Boat shed" },
    );
    expect(named.status).toBe(200);
    await begin();
    await call(AGENT, await agent(), "POST", "/session/machine/end", {
      session,
      how: "away",
    });
    expect(await lastRunTold()).toMatchObject({
      state: "asleep",
      window: { account: PERSON, computer: "Boat shed" },
    });
  });

  it("sleeps when the plugin goes away, wakes on the same conversation, and a new conversation moves it there", async () => {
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
        endedWhy: "moved to another window",
      },
    );
    expect((await sessionOf(next.session, await person())).body).toMatchObject({
      renews: first.session,
    });

    // The first conversation waited on the machine, unasked: the person's yes opens it too, ended
    // as it is.
    expect(await append(first.session, 0, LINE)).toEqual({
      refused: "not-chosen",
    });
    await call(PERSON, await person(), "PUT", "/machines/" + MACHINE.id, {
      answer: "githost",
    });
    expect(await append(first.session, 0, LINE)).toEqual({
      bytes: LINE.length,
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

  it("takes text only under the yes that stands: a no in between makes the next yes another (githost/githost#657)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const { session } = await begin();
    const say = async (path: string, body: object): Promise<void> => {
      const r = await call(
        path.startsWith("/machines") ? PERSON : AGENT,
        await person(),
        "PUT",
        path + MACHINE.id,
        body,
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    };
    const machine = (answer: string, earlier = false): Promise<void> =>
      say("/machines/", { answer, earlier });
    const alone = (answer: string | null, earlier = false): Promise<void> =>
      say("/machine-choices/", { answer, earlier });
    const now = async (): Promise<string> => {
      const yes = await yesNow(session);
      if (yes === undefined) throw new Error("no yes");
      return yes;
    };
    const changed = { refused: "changed" };

    await machine("githost");
    const first = await now();
    expect((await begin()).yes).toBe(first);
    let held = 0;
    const takes = async (yes: string): Promise<void> => {
      expect(await append(session, held, LINE, false, yes)).toEqual({
        bytes: held + LINE.length,
        final: false,
      });
      held += LINE.length;
    };
    await takes(first);
    // Text under no yes, or one never given.
    expect(await append(session, held, LINE, false, "")).toEqual(changed);
    expect(await append(session, held, LINE, false, "ab12")).toEqual(changed);

    // From a plugin too old to name one, and its readers hear so until a newer one sends (#752).
    const old = async (): Promise<unknown> =>
      (
        (
          await call(
            AGENT,
            await person(),
            "GET",
            "/transcripts/" + session,
            null,
          )
        ).body as { pluginOld: boolean }
      ).pluginOld;
    expect(await old()).toBe(false);
    expect(await append(session, held, LINE, false, null)).toEqual(changed);
    expect(await old()).toBe(true);
    await takes(first);
    expect(await old()).toBe(false);

    // Choosing earlier conversations, or not, is no no.
    await machine("githost", true);
    await machine("githost");
    expect(await now()).toBe(first);

    // A no and a yes the plugin never heard: nothing goes under the first yes.
    await machine("machine");
    await machine("githost");
    const second = await now();
    expect(second).not.toBe(first);
    expect(await append(session, held, LINE, false, first)).toEqual(changed);
    await takes(second);

    // An old plugin, then a no: what stays there now is their choice, so its readers aren't sent to update it.
    expect(await append(session, held, LINE, false, null)).toEqual(changed);
    expect(await old()).toBe(true);
    await machine("machine");
    expect(await append(session, held, LINE, false, null)).toEqual({
      refused: "not-chosen",
    });
    expect(await old()).toBe(false);
    await machine("githost");

    // A no for this agent alone, taken back: the computer's yes never changed, this agent's answer did.
    await alone("machine");
    await alone(null);
    const third = await now();
    expect(third).not.toBe(second);
    expect(await append(session, held, LINE, false, second)).toEqual(changed);
    await takes(third);
    // And the same again, as the row that says so is kept.
    await alone("machine");
    await alone(null);
    expect(await now()).not.toBe(third);

    // Its own yes stands whatever the computer's answer does.
    await alone("githost");
    const own = await now();
    await machine("machine");
    await alone("githost", true);
    expect(await now()).toBe(own);
    await takes(own);
    await alone("machine");
    await alone("githost");
    expect(await now()).not.toBe(own);
    expect(await append(session, held, LINE, false, own)).toEqual(changed);

    // A window that takes its run back hears which yes stands now.
    const back = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/back",
      { nativeId: NATIVE, machine: MACHINE },
    );
    expect(back.body).toMatchObject({ back: true, yes: await now() });
  });

  it("takes pictures only under a yes that covers them, and one taken back makes the next another (githost/githost#764)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const { session } = await begin();
    const say = async (path: string, body: object): Promise<unknown> => {
      const r = await call(
        path.startsWith("/machines") ? PERSON : AGENT,
        await person(),
        "PUT",
        path + MACHINE.id,
        body,
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body;
    };
    const machine = (body: object): Promise<unknown> => say("/machines/", body);
    const alone = (body: object): Promise<unknown> =>
      say("/machine-choices/", body);
    const now = async (): Promise<string> => {
      const yes = await yesNow(session);
      if (yes === undefined) throw new Error("no yes");
      return yes;
    };
    let n = 0;
    const put = async (yes: string | null): Promise<unknown> => {
      const bytes = new Uint8Array([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        0,
        0,
        0,
        0,
        ++n,
      ]);
      const sha256 = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        (b) => b.toString(16).padStart(2, "0"),
      ).join("");
      const response = await env.AccountDomain.getByName(
        Account.objectName({ accountId: AGENT }),
      ).fetch(
        `https://auth/transcripts/${session}/pictures/${sha256}${yes === null ? "" : "?yes=" + yes}`,
        {
          method: "PUT",
          headers: { Authorization: "Bearer " + (await agent()) },
          body: bytes,
        },
      );
      return await response.json();
    };
    const notChosen = { refused: "not-chosen" };
    const changed = { refused: "changed" };
    const kept = { kept: true };

    // Before any answer, and under a yes to the words alone, as every one given before this was.
    expect(await put(null)).toEqual(notChosen);
    expect(await machine({ answer: "githost" })).toMatchObject({
      pictures: false,
    });
    const words = await now();
    expect(await put(words)).toEqual(notChosen);

    // Pictures added to a yes that stands: the same yes, so no words are held back.
    expect(await machine({ answer: "githost", pictures: true })).toMatchObject({
      pictures: true,
    });
    expect(await now()).toBe(words);
    expect(await begin()).toMatchObject({ pictures: true, yes: words });
    expect(await put(words)).toEqual(kept);
    expect(await put(null)).toEqual(changed);
    expect(await put("ab12")).toEqual(changed);

    // Taken back and given again, unheard: a picture looked at in between was under no yes to it.
    await machine({ answer: "githost" });
    expect(await put(words)).toEqual(notChosen);
    await machine({ answer: "githost", pictures: true });
    expect(await put(words)).toEqual(changed);
    expect(await put(await now())).toEqual(kept);

    // The same for this agent alone, whatever the computer's answer is.
    expect(await alone({ answer: "githost" })).toMatchObject({
      choice: "githost",
      pictures: false,
    });
    const own = await now();
    expect(await put(own)).toEqual(notChosen);
    expect(await alone({ answer: "githost", pictures: true })).toMatchObject({
      pictures: true,
    });
    expect(await now()).toBe(own);
    expect(await put(own)).toEqual(kept);
    await alone({ answer: "githost" });
    await alone({ answer: "githost", pictures: true });
    expect(await put(own)).toEqual(changed);

    // A no keeps none, whatever it says of pictures.
    expect(await alone({ answer: "machine", pictures: true })).toMatchObject({
      pictures: false,
    });
    expect(await put(own)).toEqual(notChosen);
  });

  it("takes what a subagent did only under a yes that covers subagents, and one taken back makes the next another (githost/githost#612)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const { session } = await begin();
    const say = async (path: string, body: object): Promise<unknown> => {
      const r = await call(
        path.startsWith("/machines") ? PERSON : AGENT,
        await person(),
        "PUT",
        path + MACHINE.id,
        body,
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body;
    };
    const machine = (body: object): Promise<unknown> => say("/machines/", body);
    const alone = (body: object): Promise<unknown> =>
      say("/machine-choices/", body);
    const now = async (): Promise<string> => {
      const yes = await yesNow(session);
      if (yes === undefined) throw new Error("no yes");
      return yes;
    };
    const put = async (yes: string | null, by = agent): Promise<unknown> => {
      const response = await env.AccountDomain.getByName(
        Account.objectName({ accountId: AGENT }),
      ).fetch(
        `https://auth/transcripts/${session}/subagents/toolu_1?state=finished${yes === null ? "" : "&yes=" + yes}`,
        {
          method: "PUT",
          headers: { Authorization: "Bearer " + (await by()) },
          body:
            JSON.stringify({
              type: "assistant",
              message: { content: [{ type: "text", text: "Done" }] },
            }) + "\n",
        },
      );
      return await response.json();
    };
    const notChosen = { refused: "not-chosen" };
    const changed = { refused: "changed" };
    const kept = { kept: true };
    /** Why one that isn't there isn't, to its person or the agent. */
    const why = async (by = person): Promise<unknown> => {
      const r = await call(
        AGENT,
        await by(),
        "GET",
        `/transcripts/${session}/subagents/toolu_2`,
        undefined,
      );
      expect(r.status).toBe(404);
      return r.body;
    };

    // Before any answer, and under a yes that names only the words and pictures.
    expect(await put(null)).toEqual(notChosen);
    expect(await machine({ answer: "githost", pictures: true })).toMatchObject({
      pictures: true,
      subagents: false,
    });
    const before = await now();
    expect(await put(before)).toEqual(notChosen);
    // Its page says it stays there, and to whose yes it is, that they can change it.
    expect(await why()).toMatchObject({ type: "subagent-yours-to-choose" });
    expect(await why(agent)).toMatchObject({ type: "subagent-not-chosen" });

    // Added to a yes that stands: the same yes, so nothing else is held back.
    const both = { answer: "githost", pictures: true, subagents: true };
    expect(await machine(both)).toMatchObject({ subagents: true });
    expect(await begin()).toMatchObject({ subagents: true, yes: before });
    expect(await put(before)).toEqual(kept);
    expect(await why()).toMatchObject({ type: "subagent-not-yet" });
    expect(await put(null)).toEqual(changed);
    expect(await put("ab12")).toEqual(changed);
    // Its person answers for it, and doesn't send it.
    expect(await put(before, person)).toEqual({ refused: "no-session" });

    // Taken back and given again, unheard.
    await machine({ answer: "githost", pictures: true });
    expect(await put(before)).toEqual(notChosen);
    await machine(both);
    expect(await put(before)).toEqual(changed);
    expect(await put(await now())).toEqual(kept);

    // The same for this agent alone, whatever the computer's answer is.
    expect(await alone({ answer: "githost", pictures: true })).toMatchObject({
      choice: "githost",
      subagents: false,
    });
    const own = await now();
    expect(await put(own)).toEqual(notChosen);
    expect(await alone(both)).toMatchObject({ subagents: true });
    expect(await now()).toBe(own);
    expect(await put(own)).toEqual(kept);
    await alone({ answer: "githost", pictures: true });
    await alone(both);
    expect(await put(own)).toEqual(changed);

    // A no keeps none, whatever it says of subagents.
    expect(await alone({ answer: "machine", subagents: true })).toMatchObject({
      subagents: false,
    });
    expect(await put(own)).toEqual(notChosen);
  });

  it("is live in the window its person last typed in: from A to B and back, one session each, one live at every step (githost#315)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const OTHER = "9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d";
    const a = await begin();
    expect(await liveCount()).toBe(1);
    // A repeat with nothing moved is the same run, at the same generation.
    expect(await begin()).toMatchObject({ session: a.session, live: a.live });

    const b = await begin(OTHER);
    expect(b.session).not.toBe(a.session);
    expect(b.live).toBeGreaterThan(a.live);
    expect(await liveCount()).toBe(1);
    expect((await sessionOf(a.session, await person())).body).toMatchObject({
      state: "ended",
      endedWhy: "moved to another window",
    });

    // Its person types in A: the same session runs again, and B is the one left.
    const back = await begin();
    expect(back).toMatchObject({ session: a.session, again: true });
    expect(back.live).toBeGreaterThan(b.live);
    expect(await liveCount()).toBe(1);
    expect((await sessionOf(a.session, await person())).body).toMatchObject({
      state: "running",
      endedWhy: null,
    });
    expect((await sessionOf(b.session, await person())).body).toMatchObject({
      state: "ended",
      endedWhy: "moved to another window",
    });
    // Its list leads with A, live again though B began after it, and pages on without showing it twice.
    const list = async (query: string) =>
      (await call(AGENT, await person(), "GET", "/session/list" + query, null))
        .body as { sessions: { id: string }[]; next: number | null };
    const ids = (l: { sessions: { id: string }[] }) =>
      l.sessions.map((s) => s.id);
    expect(ids(await list(""))).toEqual([a.session, b.session]);
    const one = await list("?limit=1");
    expect(ids(one)).toEqual([a.session]);
    const two = await list(`?limit=1&before=${String(one.next)}`);
    expect(ids(two)).toEqual([b.session]);
    expect(two.next).toBeNull();

    // And in B again: still one session for each conversation.
    const again = await begin(OTHER);
    expect(again).toMatchObject({ session: b.session, again: true });
    expect(again.live).toBeGreaterThan(back.live);
    expect((await sessions()).map((s) => s.id)).toEqual([a.session, b.session]);
    expect(await liveCount()).toBe(1);
  });

  it("a left window begins again by itself only where nothing else holds the agent (githost#725)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const OTHER = "9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d";
    const back = async (nativeId = NATIVE) => {
      const r = await call(
        AGENT,
        await agent(),
        "POST",
        "/session/machine/back",
        {
          nativeId,
          machine: MACHINE,
        },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body as { back: boolean } & Partial<Begun>;
    };
    const a = await begin();
    const b = await begin(OTHER);
    const before = await sessions();

    // B is live and heard: A stays left, and nothing changes.
    expect(await back()).toMatchObject({
      back: false,
      held: { place: "computer" },
    });
    expect(await sessions()).toEqual(before);

    // B's plugin went away (asleep on its machine): A takes its own run back, as a start would.
    const away = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      {
        session: b.session,
        how: "away",
      },
    );
    expect(away.status).toBe(204);
    const again = await back();
    expect(again).toMatchObject({
      back: true,
      session: a.session,
      again: true,
    });
    expect(again.live).toBeGreaterThan(b.live);
    expect(await liveCount()).toBe(1);
    expect((await sessionOf(b.session, await person())).body).toMatchObject({
      state: "ended",
      endedWhy: "moved to another window",
    });

    // A window that holds the run asking again is the same run, and moves nothing.
    expect(await back()).toMatchObject({ back: true, session: a.session });
    expect(await liveCount()).toBe(1);

    // B's person typed there, then B's conversation was closed: nothing holds the agent, and A begins
    // again, though it was left.
    await begin(OTHER);
    const closed = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      {
        session: b.session,
        how: "ended",
      },
    );
    expect(closed.status).toBe(204);
    expect(await back()).toMatchObject({ back: true, session: a.session });
    expect(await liveCount()).toBe(1);
  });

  it("a window whose own session somebody ended on githost stays left until its person types there; after a stop is lifted, it comes back (githost#818)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const a = await begin();
    const back = async (typedAgo?: number) =>
      (
        await call(AGENT, await agent(), "POST", "/session/machine/back", {
          nativeId: NATIVE,
          machine: MACHINE,
          ...(typedAgo === undefined ? {} : { typedAgo }),
        })
      ).body;
    const ended = await call(AGENT, await person(), "DELETE", "/session", null);
    expect(ended.status, JSON.stringify(ended.body)).toBeLessThan(300);
    // Stored words a rule reads (ENDED_BY_HAND): reworded, a session already ended would begin again.
    expect((await sessionOf(a.session, await person())).body).toMatchObject({
      state: "ended",
      endedWhy: "stopped; its session was ended on githost",
    });
    for (let turn = 0; turn < 2; turn++)
      expect(await back()).toMatchObject({ back: false, endedBy: PERSON });
    // Typed before it was ended, it's still ended.
    expect(await back(60_000)).toMatchObject({
      back: false,
      endedBy: PERSON,
    });
    expect(await liveCount()).toBe(0);
    // Its person types there: a start, which nothing holds.
    const again = await begin();
    expect(await liveCount()).toBe(1);
    expect(await back()).toMatchObject({ back: true, session: again.session });

    // Ended again, and typed in since, before the window had heard: that turn's end brings it back.
    const twice = await call(AGENT, await person(), "DELETE", "/session", null);
    expect(twice.status, JSON.stringify(twice.body)).toBeLessThan(300);
    await new Promise((r) => setTimeout(r, 20));
    expect(await back(0)).toMatchObject({ back: true });
    expect(await liveCount()).toBe(1);

    // Stopped, it's refused; started again, that's the word that it may go on.
    const stopped = await call(AGENT, await person(), "PUT", "/stop", null);
    expect(stopped.status, JSON.stringify(stopped.body)).toBeLessThan(300);
    expect(await back()).not.toMatchObject({ back: true });
    expect(await liveCount()).toBe(0);
    const lifted = await call(AGENT, await person(), "DELETE", "/stop", null);
    expect(lifted.status, JSON.stringify(lifted.body)).toBeLessThan(300);
    // A stop and its lift each move the agent's version on, and this file's seals are of version 0.
    await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
      (_i, state) => AgentsSql.setVersion(state.storage.sql, AGENT, 0),
    );
    expect(await back()).toMatchObject({ back: true });
    expect(await liveCount()).toBe(1);
  });

  it("a left window stays left while a runner's session holds the agent, asleep too, and a stop refuses it (githost#725)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const a = await begin();
    const back = async () =>
      await call(AGENT, await agent(), "POST", "/session/machine/back", {
        nativeId: NATIVE,
        machine: MACHINE,
      });
    // A start on githost ended A's run, as moved, and went to sleep there.
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    );
    await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "UPDATE Session SET state = 'ended', endedAt = ?, endedWhy = 'moved to another window' WHERE id = ?",
        Date.now(),
        a.session,
      );
      const ref = { accountId: AGENT, id: "c0dec0dec0dec0dec0de" };
      SessionSql.insert(
        sql,
        {
          ...ref,
          runner: "r1",
          runnerOwnerId: PERSON,
          startedBy: PERSON,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          place: "githost",
          metered: true,
        },
        Date.now(),
      );
      SessionSql.move(sql, ref, "asleep", Date.now(), {});
    });
    const held = await back();
    expect(held.status).toBe(200);
    expect(held.body).toMatchObject({
      back: false,
      held: { place: "githost", state: "asleep" },
    });
    expect((await sessions()).filter((s) => s.state !== "ended")).toEqual([
      { id: "c0dec0dec0dec0dec0de", state: "asleep", endedWhy: null },
    ]);

    // Someone ends that session: nothing holds the agent, and A begins again.
    await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec(
        "UPDATE Session SET state = 'ended', endedAt = ? WHERE id = 'c0dec0dec0dec0dec0de'",
        Date.now(),
      ),
    );
    // Stopped, though, it's refused, as a begin is.
    const stop = await call(AGENT, await person(), "PUT", "/stop", null);
    expect(stop.status).toBe(200);
    expect((await back()).status).toBeGreaterThanOrEqual(400);
    expect(await liveCount()).toBe(0);
  });

  it("taken back where no window was live, tells its home it runs again (githost#315)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const a = await begin();
    const b = await begin("9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d");
    // B's window closes by itself: nothing is live, and its home hears none.
    const closed = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      {
        session: b.session,
        how: "ended",
      },
    );
    expect(closed.status).toBe(204);
    expect(await liveCount()).toBe(0);
    expect(await lastRunTold()).toMatchObject({ state: "none" });
    // Its person types in A: A's own run again, and its home hears it running.
    expect(await begin()).toMatchObject({ session: a.session, again: true });
    expect(await lastRunTold()).toMatchObject({
      state: "running",
      session: a.session,
    });
  });

  it("isn't brought back by typing once it was stopped, and a stop's end is final (githost#315)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const a = await begin();
    const b = await begin("9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d");
    const stop = await call(AGENT, await person(), "PUT", "/stop", null);
    expect(stop.status).toBe(200);
    const refused = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine",
      {
        nativeId: NATIVE,
        machine: MACHINE,
      },
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect((await sessionOf(a.session, await person())).body).toMatchObject({
      state: "ended",
    });
    expect((await sessionOf(b.session, await person())).body).not.toMatchObject(
      { state: "running" },
    );
  });

  it("begins anew where the conversation's transcript was deleted since it moved (githost#315)", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const a = await begin();
    await begin("9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d");
    const deleted = await call(
      AGENT,
      await person(),
      "DELETE",
      "/transcripts/" + a.session,
      null,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBeLessThan(300);
    const back = await begin();
    expect(back.session).not.toBe(a.session);
    expect(back.again).toBe(false);
    expect(await liveCount()).toBe(1);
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
        MachineSql.setAnswer(
          sql,
          PERSON,
          "m0",
          "githost",
          false,
          false,
          false,
          5_000,
        );
        MachineSql.setAnswer(
          sql,
          PERSON,
          "m1",
          "machine",
          false,
          false,
          false,
          5_000,
        );
        const listed = ids();
        MachineSql.ensureMachine(sql, PERSON, { id: "new", name: "m" }, 9_000);
        const afterOne = ids();
        for (let i = 2; i < Machine.MAX_MACHINES; i++)
          MachineSql.setAnswer(
            sql,
            PERSON,
            "m" + String(i),
            "githost",
            false,
            false,
            false,
            5_000,
          );
        MachineSql.setAnswer(
          sql,
          PERSON,
          "new",
          "githost",
          false,
          false,
          false,
          5_000,
        );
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
