// What a session's subagents did (githost/githost#612): taken from its own runner alone, under the call that
// started each, stored as the conversation itself is, read by its readers alone, and gone with it.
import { reads } from "@githost/directory/d1";
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Session from "../../src/session/session.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as TranscriptOps from "../../src/transcript/transcript-ops.ts";
import * as SubagentsSql from "../../src/transcript/transcript-subagents-sql.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { makeWorld, principalSeal, runnerSeal, storeRunner } from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const REF = { accountId: AGENT, session: "s1" };

const stub = () =>
  env.AccountDomain.getByName(Account.objectName({ accountId: AGENT }));

function inAgent<R>(run: (context: Account.Context) => R): Promise<R> {
  return runInDurableObject(stub(), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    return run(context);
  });
}

/** The rows written while `run` does its work, each an index's entry or a row, and an alarm set. */
async function written(run: () => Promise<unknown>): Promise<number> {
  const cursors: { readonly rowsWritten: number }[] = [];
  let alarms = 0;
  await inAgent((c) => {
    const exec = c.sql.exec.bind(c.sql);
    const setAlarm = c.storage.setAlarm.bind(c.storage);
    Object.defineProperty(c.sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]) => {
        const cursor = exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      },
    });
    Object.defineProperty(c.storage, "setAlarm", {
      configurable: true,
      value: (at: number) => {
        alarms++;
        return setAlarm(at);
      },
    });
  });
  await run();
  return cursors.reduce((n, c) => n + c.rowsWritten, alarms);
}

/** A line of a conversation, as Claude Code's file has it. */
const line = (text: string): string =>
  JSON.stringify({
    type: "assistant",
    isSidechain: true,
    message: { content: [{ type: "text", text }] },
  }) + "\n";

/** The same as it's stored. */
const keptLine = (text: string): string =>
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text }] },
  }) + "\n";

async function put(
  call: string,
  body: string,
  state = "finished",
  runner = "r1",
): Promise<{ status: number; body: unknown }> {
  const response = await stub().fetch(
    "https://auth/transcripts/s1/subagents/" + call + "?state=" + state,
    {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + (await runnerSeal(runner, "person")),
      },
      body,
    },
  );
  return { status: response.status, body: await response.json() };
}

async function get(
  call: string,
  as: "person" | "agent" | "stranger" | "admin" = "person",
): Promise<{ status: number; state: string | null; text: string }> {
  const response = await stub().fetch(
    "https://auth/transcripts/s1/subagents/" + call,
    {
      headers: {
        Authorization: "Bearer " + (await principalSeal(as, "session")),
      },
    },
  );
  return {
    status: response.status,
    state: response.headers.get(Session.SUBAGENT_STATE),
    text: await response.text(),
  };
}

/** `n` more of the session's own. */
const others = (n: number): Promise<void> =>
  inAgent((c) => {
    for (let i = 0; i < n; i++)
      SubagentsSql.put(
        c.sql,
        REF,
        "other_" + String(i),
        { objectKey: "k" + String(i), state: "finished", bytes: 1 },
        Date.now(),
      );
  });

const deleteAs = async (as: "person"): Promise<number> =>
  (
    await stub().fetch("https://auth/transcripts/s1", {
      method: "DELETE",
      headers: {
        Authorization: "Bearer " + (await principalSeal(as, "session")),
      },
    })
  ).status;

const stored = async (): Promise<number> =>
  (await env.transcripts.list({ prefix: "transcripts/" })).objects.length;

/** The retention pass, once what it lets go is past its grace. */
const clearUp = async (graces = 2): Promise<void> =>
  await inAgent(async (c) => {
    const mark = TranscriptSql.selectRetention(c.sql, AGENT);
    if (mark === undefined) throw new Error("nothing due");
    await TranscriptOps.retain(
      c,
      mark.generation,
      Date.now() + graces * Transcript.GONE_GRACE_MS,
    );
  });

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  const { objects } = await env.transcripts.list({ prefix: "transcripts/" });
  if (objects.length > 0)
    await env.transcripts.delete(objects.map((o) => o.key));
  await inAgent((c) => {
    const ref = { accountId: AGENT, id: "s1" };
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
      },
      Date.now(),
    );
    SessionSql.move(c.sql, ref, "running", Date.now(), {});
  });
});

describe("what a session's subagents did", () => {
  it("is read by whoever may read the conversation and nobody else, with how each ended", async () => {
    expect(await put("toolu_1", line("Found it"))).toEqual({
      status: 200,
      body: { kept: true },
    });
    await put("toolu_2", line("Looking"), "cut-off");
    for (const as of ["person", "agent"] as const)
      expect(await get("toolu_1", as)).toEqual({
        status: 200,
        state: "finished",
        text: keptLine("Found it"),
      });
    expect((await get("toolu_2")).state).toBe("cut-off");
    for (const as of ["stranger", "admin"] as const)
      expect((await get("toolu_1", as)).status).toBe(404);
    // Its session runs, so one that isn't here is still working; once it sleeps, none will come.
    const none = await get("toolu_3");
    expect(none.status).toBe(404);
    expect(JSON.parse(none.text)).toMatchObject({
      type: Session.SUBAGENT_NOT_YET,
    });
    await inAgent((c) => {
      const ref = { accountId: AGENT, id: "s1" };
      SessionSql.move(c.sql, ref, "asleep", Date.now(), {});
    });
    expect(JSON.parse((await get("toolu_3")).text)).toMatchObject({
      type: "no-subagent",
    });
  });

  it("is only the conversation in it, with no key, and says how much was left out", async () => {
    const key = "cfat_" + "a1B2c3D4e5F6g7H8i9J0k1L2".repeat(2).slice(0, 46);
    const gap = '{"type":"githost","left_out":5000000}\n';
    await put(
      "toolu_1",
      '{"type":"mode","mode":"x"}\n' +
        line("It says " + key) +
        gap +
        line("Done"),
    );
    const { text } = await get("toolu_1");
    expect(text).toBe(
      keptLine("It says " + "cfat_" + "*".repeat(46)) + gap + keptLine("Done"),
    );
  });

  it("leaves out what was typed in the session that started it, which its file repeats", async () => {
    const typed = (attachment: object): string =>
      JSON.stringify({
        type: "attachment",
        attachment: { type: "queued_command", prompt: "Mind x", ...attachment },
      }) + "\n";
    await put(
      "toolu_1",
      typed({ forwardedIntent: { source: "typed" } }) +
        line('It has "forwardedIntent" in it') +
        typed({}),
    );
    expect((await get("toolu_1")).text).toBe(
      keptLine('It has "forwardedIntent" in it') + typed({}),
    );
  });

  it("is replaced when it's sent again, and the object it was in goes", async () => {
    await put("toolu_1", line("One"), "cut-off");
    await put("toolu_1", line("One, and more"));
    expect(await get("toolu_1")).toEqual({
      status: 200,
      state: "finished",
      text: keptLine("One, and more"),
    });
    await clearUp();
    expect(await stored()).toBe(1);
    expect((await get("toolu_1")).status).toBe(200);
  });

  it("is taken from the session's own runner alone, under a call's id, with how it ended", async () => {
    expect((await put("toolu_1", line("x"), "finished", "r2")).body).toEqual({
      refused: "no-session",
    });
    expect((await put("toolu_1", line("x"), "working")).status).toBe(422);
    expect((await put("a.b", line("x"))).status).toBe(404);
    expect((await put("a".repeat(129), line("x"))).status).toBe(404);
    expect(await stored()).toBe(0);
  });

  it("is refused past the session's most, but for one it has", async () => {
    await put("toolu_1", line("One"));
    await others(Transcript.MAX_SUBAGENTS - 1);
    expect((await put("toolu_2", line("Two"))).body).toEqual({
      refused: "full",
    });
    expect((await put("toolu_1", line("One again"))).body).toEqual({
      kept: true,
    });
  });

  it("goes when the conversation is deleted, and none is taken after", async () => {
    await put("toolu_1", line("One"));
    expect(await deleteAs("person")).toBe(204);
    expect((await get("toolu_1")).status).toBe(410);
    expect((await put("toolu_2", line("Two"))).body).toEqual({
      refused: "deleted",
    });
    // One pass lets it go, and the next, a grace later, deletes it.
    await clearUp();
    await clearUp(5);
    expect(await stored()).toBe(0);
  });

  it("goes when the days its program set for the conversation are over", async () => {
    await inAgent((c) => {
      TranscriptOps.begin(c, "s1", 7);
    });
    await put("toolu_1", line("One"));
    await inAgent((c) => {
      const ref = { accountId: AGENT, id: "s1" };
      const ended = Date.now() - 100 * Transcript.DAY_MS;
      c.storage.transactionSync(() => {
        SessionSql.move(c.sql, ref, "ended", ended, { why: "stopped" });
        TranscriptOps.sessionEnded(c, "s1", ended);
      });
    });
    await clearUp();
    expect((await get("toolu_1")).status).toBe(404);
    await clearUp(5);
    expect(await stored()).toBe(0);
  });

  it("writes at most the rows its route and the retention pass declare", async () => {
    await others(Transcript.MAX_SUBAGENTS - 1);
    await put("toolu_1", line("One"));
    // The dearest one replaces another, whose object then goes.
    const again = await written(async () => {
      expect((await put("toolu_1", line("Two"))).body).toEqual({ kept: true });
    });
    await deleteAs("person");
    const pass = await written(() => clearUp());
    // Measured: 6, of the 12 its route declares.
    expect(again).toBeLessThanOrEqual(12);
    // Measured: 607 for the 200 of them and the pass's own: three for each, under the actor's.
    expect(pass).toBeLessThanOrEqual(900);
  });
});
