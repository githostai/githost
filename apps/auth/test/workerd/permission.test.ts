// What an agent on githost's own machine asked for and went on without, and the yes that waits for it
// (githost/githost#918): it runs that very step, once, within a day, and only while whoever gave it still could.
import * as Audit from "@githost/lib/audit";
import * as ChainSince from "@githost/lib/chain-since";
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AuditActs from "../../src/audit/audit-acts.ts";
import * as PermissionSql from "../../src/question/permission-sql.ts";
import * as QuestionOps from "../../src/question/question-ops.ts";
import * as QuestionSql from "../../src/question/question-sql.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as StopOps from "../../src/stop/stop-ops.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  makeWorld,
  principalSeal,
  sentTo,
  storeRunner,
  stubOf,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const HOUR = 3_600_000;

async function inObject<T>(
  as: "agent" | "person",
  run: (c: Account.Context) => T,
): Promise<T> {
  return await runInDurableObject(stubOf(as), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("no context");
    const context = instance.view(reads(env.directory), reads(env.signin));
    if (context === undefined) throw new Error("no context");
    return run(context);
  });
}
const inAgent = <T>(run: (c: Account.Context) => T) => inObject("agent", run);

interface Answered {
  readonly status: number;
  readonly body: unknown;
}

async function send(
  seal: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: object,
): Promise<Answered> {
  const response = await stubOf("agent").fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + seal },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : (JSON.parse(text) as unknown),
  };
}

async function digestOf(text: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const inputOf = (more: object = {}): string =>
  JSON.stringify({ command: "make deploy", description: "Deploy", ...more });
const plugin = async () =>
  principalSeal(
    "agent",
    "session",
    false,
    await inAgent((c) => SessionSql.selectLive(c.sql, AGENT)?.id ?? null),
  );
/** Its person, on a full-access token that stands at their own Account. */
const person = () => principalSeal("person", "full");

const asks = async (more: object = {}, seal?: string): Promise<Answered> => {
  const input = "input" in more ? String(more.input) : inputOf();
  return await send(seal ?? (await plugin()), "POST", "/questions", {
    step: "toolu_1",
    tool: "Bash",
    input,
    digest: await digestOf(input),
    reason: "Deploy",
    folder: "/srv/harbor",
    held: false,
    rule: "Bash(make deploy:*)",
    ...more,
  });
};
const asked = async (more: object = {}): Promise<string> => {
  const r = await asks(more);
  expect(r, JSON.stringify(r)).toMatchObject({
    status: 200,
    body: { moved: false, held: false },
  });
  return (r.body as { id: string }).id;
};
const press = async (
  id: string,
  answer: "yes" | "no" | "back",
  more: object = {},
  seal?: string,
): Promise<Answered> =>
  send(seal ?? (await person()), "POST", "/questions/" + id + "/answer", {
    digest: await digestOf(inputOf()),
    answer,
    ...more,
  });
/** Claude Code would ask about the step again, which Claude described anew. */
const use = async (more: object = {}, seal?: string): Promise<unknown> => {
  const r = await send(seal ?? (await plugin()), "POST", "/questions/use", {
    step: "toolu_2",
    tool: "Bash",
    input: inputOf({ description: "Deploy it now" }),
    folder: "/srv/harbor",
    ...more,
  });
  expect(r.status, JSON.stringify(r)).toBe(200);
  return (r.body as { yes: unknown }).yes;
};
const allowed = async (): Promise<string> => {
  const id = await asked();
  expect(await press(id, "yes")).toMatchObject({ status: 200 });
  return id;
};
const kept = (id: string) => inAgent((c) => PermissionSql.select(c.sql, id));
const list = async () =>
  (await send(await person(), "GET", "/questions")).body as {
    open: Record<string, unknown>[];
    ended: Record<string, unknown>[];
  };
/** What's on its way to the agent as its person's message, oldest first. */
const saying = () =>
  inAgent((c) =>
    c.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = 'question/said'",
      )
      .toArray()
      .map(
        (r) => (JSON.parse(r.payload) as { said: { text: string } }).said.text,
      ),
  );
const lookIn = (ms: number) =>
  inAgent((c) => {
    c.sql.exec("DELETE FROM actor_queue WHERE type = 'question/look'");
    QuestionOps.lookNow(c, Date.now() + ms);
  });
const notices = () => inAgent((c) => QuestionSql.selectNotices(c.sql));
const rest = (resting: boolean) =>
  inAgent((c) => {
    SessionSql.setResting(c.sql, AGENT, resting ? Date.now() : null);
  });
const looksIn = () =>
  inAgent((c) =>
    c.sql
      .exec<{ scheduled: number }>(
        "SELECT scheduled FROM actor_queue WHERE type = 'question/look'",
      )
      .toArray()
      .map((r) => Math.round((r.scheduled - Date.now()) / 1000)),
  );
const moveTo = (state: "running" | "asleep" | "ended") =>
  inAgent((c) => {
    const session = SessionSql.selectLive(c.sql, AGENT);
    if (session === undefined) throw new Error("no live session");
    SessionSql.move(c.sql, session, state, Date.now(), {});
    SessionOps.recompact(c);
  });

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  const answer = await stubOf("agent").fetch("https://auth/session", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
    },
    body: JSON.stringify({
      runner: null,
      goal: null,
      message: null,
      fresh: false,
      resume: true,
    }),
  });
  expect(answer.status).toBe(202);
  await runDurableObjectAlarm(stubOf("agent"));
  await moveTo("running");
  await inAgent((c) => c.sql.exec("UPDATE Session SET place = 'githost'"));
  // The token `person` names, as it's kept.
  await inObject("person", (c) =>
    c.sql.exec(
      "INSERT INTO Token (accountId, tokenId, kind, name, hash, full, permissions, repositories, expiresAt, createdAt) " +
        "VALUES (?, 't-full', 's', 'walk', 'h-full', 1, '{}', '\"all\"', ?, 0)",
      ACCOUNTS.person,
      Date.now() + 48 * HOUR,
    ),
  );
});

describe("a question nothing holds", () => {
  it("stands while the agent works on, sleeps and starts again, and never says that its session waits", async () => {
    const id = await asked();
    expect(await list()).toMatchObject({
      open: [
        {
          id,
          held: false,
          rule: "Bash(make deploy:*)",
          input: inputOf(),
          state: "open",
          can: ["yes", "no"],
          goodUntil: null,
          saidNo: null,
        },
      ],
      ended: [],
    });
    expect((await send(await person(), "GET", "/session")).body).toMatchObject({
      asking: null,
    });
    // The agent is at other work, so nobody's phone rings, and it isn't looked at again.
    expect(await looksIn()).toEqual([30]);
    await lookIn(31_000);
    expect(await looksIn()).toEqual([]);
    expect(await notices()).toEqual([]);
    // Its turn ends with the question still open: they're told, once, and that stands through the turns after.
    await rest(true);
    await lookIn(32_000);
    await rest(false);
    await lookIn(33_000);
    expect(await notices()).toMatchObject([
      {
        title:
          "It asks to run a command, and has done what it could without it",
        over: false,
      },
    ]);
    // One that Claude Code stands still for is news of its own.
    expect(await asks({ step: "toolu_7", held: true })).toMatchObject({
      status: 200,
      body: { held: true },
    });
    await lookIn(40_000);
    expect(await notices()).toMatchObject([
      { title: "It wants to run a command", sent: false, over: false },
    ]);
    await lookIn(24 * 30 * HOUR);
    await moveTo("asleep");
    await moveTo("ended");
    expect(await kept(id)).toMatchObject({ ended: null, input: inputOf() });
    expect(await list()).toMatchObject({ open: [{ id }] });
  });

  it("is one question however often the same step is asked for, and leaves room for those Claude Code waits on", async () => {
    const id = await asked();
    const again = {
      step: "toolu_9",
      input: inputOf({ description: "Ship it" }),
    };
    expect(await asked(again)).toBe(id);
    expect(await asked({ step: "toolu_3", folder: "/srv/dock" })).not.toBe(id);
    for (let i = 0; i < 18; i++)
      await asked({ step: "s" + String(i), folder: "/srv/" + String(i) });
    expect(await asks({ folder: "/srv/more" })).toMatchObject({
      status: 409,
      body: { type: "too-many" },
    });
    expect(await asks({ step: "toolu_4", held: true })).toMatchObject({
      status: 200,
      body: { held: true },
    });
  });

  it("is asked only on githost's own machine, and only for what can be allowed there whole", async () => {
    for (const more of [
      { hidden: "masked" },
      // No yes is taken to a tool whose question can't show all it does.
      { tool: "Skill" },
      { input: '{"command":7}' },
      { tool: "AskUserQuestion", input: '{"questions":[]}' },
    ])
      expect(await asks(more), JSON.stringify(more)).toMatchObject({
        status: 409,
        body: { type: "not-here" },
      });
    // Without a folder, a yes would be to the same step anywhere.
    expect((await asks({ folder: null })).status).toBe(422);
    await inAgent((c) => c.sql.exec("UPDATE Session SET place = 'codespace'"));
    expect(await asks({ noRule: true })).toMatchObject({
      status: 409,
      body: { type: "held-there" },
    });
  });

  it("can be about a connected server's tool, with what the server says it does (githost#918)", async () => {
    const input = '{"amount":7}';
    const reason = "Pays a bill.";
    await asked({ tool: "mcp__bank__pay", input, reason });
    expect(await list()).toMatchObject({
      open: [{ tool: "mcp__bank__pay", input, reason, held: false }],
    });
  });

  it("names a page by its address, and any other tool by its name and what it was given, to the agent", async () => {
    const page = '{"url":"https://harbor.example/tides","prompt":"When?"}';
    // A field called `command` is a server's own word, not what Claude Code would run.
    const pay = '{"command":"pay","amount":7}';
    for (const [tool, input] of [
      ["WebFetch", page],
      ["mcp__bank__pay", pay],
    ] as const) {
      const id = await asked({ step: "toolu_" + tool, tool, input });
      await press(id, "no", { digest: await digestOf(input) });
    }
    // Both may be said in the same millisecond, in either order.
    expect((await saying()).toSorted()).toEqual([
      "No to `https://harbor.example/tides`.",
      "No to `mcp__bank__pay " + pay + "`.",
    ]);
  });

  it("is closed by a no, which the agent hears with its words, and which is said when it asks again", async () => {
    const id = await asked();
    // Longer than a message may be, in bytes: refused while they can still shorten it.
    expect((await press(id, "no", { words: "あ".repeat(9_000) })).status).toBe(
      422,
    );
    expect(
      await press(id, "no", { words: "Not before Monday." }),
    ).toMatchObject({
      status: 200,
      body: { question: { state: "over", ended: "refused", input: null } },
    });
    expect(await saying()).toEqual([
      "No to `make deploy`.\n\nNot before Monday.",
    ]);
    expect(await use()).toBeNull();
    const again = await asked({ step: "toolu_5" });
    expect(again).not.toBe(id);
    expect(await list()).toMatchObject({
      open: [
        {
          id: again,
          saidNo: { by: ACCOUNTS.person, at: expect.any(Number) as unknown },
        },
      ],
    });
    // The hash that says so never leaves the object.
    expect(JSON.stringify(await list())).not.toContain(
      (await kept(id))?.same ?? "none",
    );
  });
});

describe("a yes that waits", () => {
  it("runs the very same step once, and the step that has it may ask again", async () => {
    const id = await allowed();
    expect(await saying()).toEqual([
      "Allowed, once, until tomorrow: `make deploy`. If you still need it, do exactly the same again, in `/srv/harbor`.",
    ]);
    expect(await list()).toMatchObject({
      open: [{ id, state: "allowed", can: ["back"], input: inputOf() }],
    });
    for (const other of [
      { tool: "Write" },
      { folder: "/srv/dock" },
      { folder: null },
      { input: inputOf({ command: "make deploy " }) },
      { input: inputOf({ timeout: 1 }) },
      { input: inputOf({ run_in_background: true }) },
      { input: "not JSON" },
    ])
      expect(await use(other), JSON.stringify(other)).toBeNull();
    expect(await use()).toEqual({ id });
    expect(await use()).toEqual({ id });
    expect(await use({ step: "toolu_3" })).toBeNull();
    expect(await press(id, "back")).toMatchObject({ status: 409 });
    expect(
      (
        await send(await plugin(), "POST", "/questions/" + id + "/over", {
          how: "allowed",
        })
      ).status,
    ).toBe(204);
    expect(await kept(id)).toMatchObject({
      ended: "allowed",
      input: null,
      reason: null,
      rule: null,
      folder: null,
      same: null,
      openedWith: null,
      answeredBy: ACCOUNTS.person,
    });
    // Asked for once more, it's a new question.
    expect(await use({ step: "toolu_4" })).toBeNull();
    expect(await asked({ step: "toolu_4" })).not.toBe(id);
  });

  it("is over in a day, and where the plugin never says how it went, nobody is told that it ran", async () => {
    const id = await allowed();
    expect(await looksIn()).toEqual([30]);
    await lookIn(0);
    expect(await looksIn()).toEqual([24 * 3600]);
    await lookIn(24 * HOUR);
    expect(await kept(id)).toMatchObject({ ended: "expired", input: null });
    const next = await asked();
    await press(next, "yes");
    await inAgent((c) =>
      c.sql.exec(
        "UPDATE Permission SET answeredAt = answeredAt - ?",
        24 * HOUR,
      ),
    );
    // Before anything has looked.
    expect(await use()).toBeNull();
    await inAgent((c) =>
      c.sql.exec("DELETE FROM Permission WHERE endedAt IS NULL"),
    );
    const quiet = await allowed();
    expect(await use()).toEqual({ id: quiet });
    await lookIn(6 * 60_000);
    expect(await kept(quiet)).toMatchObject({ ended: "unknown" });
  });

  it("can be taken back until it's used, and the agent hears that too", async () => {
    const id = await allowed();
    expect(await press(id, "yes")).toMatchObject({ status: 409 });
    expect(await press(id, "back")).toMatchObject({
      status: 200,
      body: { question: { state: "over", ended: "taken_back" } },
    });
    expect(await saying()).toContain(
      "The yes to `make deploy` was taken back. Don't do it.",
    );
    expect(await use()).toBeNull();
  });

  it("ends for good with the token it was given on, and with its person's way into the machine", async () => {
    const id = await allowed();
    await inObject("person", (c) =>
      c.sql.exec("DELETE FROM Token WHERE tokenId = 't-full'"),
    );
    expect(await use()).toBeNull();
    expect(await kept(id)).toMatchObject({ ended: "signed_out", input: null });
    const next = await allowed();
    await inAgent((c) => {
      SessionSql.setRemoteControl(c.sql, AGENT, {
        by: ACCOUNTS.stranger,
        at: Date.now(),
      });
      SessionOps.recompact(c);
      // And back: the yes is over all the same.
      SessionSql.setRemoteControl(c.sql, AGENT, undefined);
    });
    expect(await use()).toBeNull();
    expect(await kept(next)).toMatchObject({ ended: "no_access" });
  });

  it("ends for good as the agent is suspended, and lifting that doesn't bring it back", async () => {
    const id = await allowed();
    const stopped = await send(await person(), "PUT", "/stop", {
      why: "Wait",
    });
    expect(stopped.status, JSON.stringify(stopped)).toBeLessThan(300);
    expect(await kept(id)).toMatchObject({ ended: "suspended" });
    // It can still ask, and a yes waits until it's lifted.
    const next = await inAgent((c) => {
      c.sql.exec(
        "UPDATE Permission SET ended = NULL, endedAt = NULL, answer = NULL, answeredBy = NULL",
      );
      return PermissionSql.selectOpen(c.sql)[0]?.id ?? "";
    });
    expect(await press(next, "yes")).toMatchObject({
      status: 409,
      body: { type: "suspended" },
    });
    await send(await person(), "DELETE", "/stop");
    expect((await press(next, "yes")).status).toBe(200);
  });

  it("ends as the agent is suspended with the one above it, with no session open", async () => {
    const id = await allowed();
    await moveTo("ended");
    expect(await kept(id)).toMatchObject({ ended: null });
    await inAgent((c) => {
      AuditActs.act(c, { actor: Audit.NOBODY, now: Date.now() }, () => {
        StopOps.putTree(c, {
          at: Date.now(),
          by: { id: ACCOUNTS.person, login: "mona", rank: "person" },
          why: "Wait",
          root: { id: ACCOUNTS.person, login: "mona" },
          resume: null,
          outside: false,
        });
      });
    });
    expect(await kept(id)).toMatchObject({ ended: "suspended", input: null });
  });

  it("can be read and taken back by whoever may open its machine while the agent is on somebody else's computer", async () => {
    const id = await allowed();
    await inAgent((c) =>
      c.sql.exec(
        "UPDATE Session SET place = 'computer', runnerOwnerId = ?",
        ACCOUNTS.stranger,
      ),
    );
    expect(await list()).toMatchObject({ open: [{ id, can: ["back"] }] });
    expect((await press(id, "back")).status).toBe(200);
    // With none of those open, what it asks there is only for whose computer it is.
    expect((await send(await person(), "GET", "/questions")).status).toBe(403);
  });

  it("asks anew where the yes has just run out, and leaves how a step went to its plugin", async () => {
    const id = await allowed();
    await inAgent((c) =>
      c.sql.exec(
        "UPDATE Permission SET answeredAt = answeredAt - ?",
        24 * HOUR,
      ),
    );
    const next = await asked();
    expect(next).not.toBe(id);
    expect(await kept(id)).toMatchObject({ ended: "expired" });
    await press(next, "yes");
    expect(await use()).toEqual({ id: next });
    await inObject("person", (c) =>
      c.sql.exec("DELETE FROM Token WHERE tokenId = 't-full'"),
    );
    // Its reply was lost, and it asks again signed out.
    expect(await use()).toBeNull();
    expect(await kept(next)).toMatchObject({ ended: null });
  });

  it("goes with its conversation where somebody deletes it, and with the agent's person where somebody takes it over", async () => {
    const id = await allowed();
    const session = await inAgent(
      (c) => SessionSql.selectLive(c.sql, AGENT)?.id ?? "",
    );
    // Deleting is its reader's: signed in, or on a full-access token.
    const gone = await send(
      await person(),
      "DELETE",
      "/transcripts/" + session,
    );
    expect(gone.status, JSON.stringify(gone)).toBeLessThan(300);
    expect(await kept(id)).toMatchObject({ ended: "left", input: null });
    await inAgent((c) =>
      c.sql.exec("UPDATE Transcript SET deletedAt = NULL, deletedBy = NULL"),
    );
    const next = await allowed();
    await inAgent((c) => {
      c.sql.exec(
        "INSERT OR REPLACE INTO ChainSince (accountId, since) VALUES (?, ?)",
        AGENT,
        ChainSince.encode(new Map([[ACCOUNTS.person, Date.now() + 1000]])),
      );
    });
    expect(await use()).toBeNull();
    await lookIn(0);
    expect(await kept(next)).toMatchObject({ ended: "left" });
  });

  it("is only for the agent at work on githost's own machine, and never given by the agent", async () => {
    const id = await asked();
    for (const seal of [
      await plugin(),
      await principalSeal("agent", "full"),
      await principalSeal("stranger", "full"),
    ])
      expect((await press(id, "yes", {}, seal)).status).toBe(404);
    await press(id, "yes");
    expect(await use({}, await principalSeal("agent", "full"))).toBeNull();
    for (const place of ["computer", "codespace"]) {
      await inAgent((c) => c.sql.exec("UPDATE Session SET place = ?", place));
      expect(await use(), place).toBeNull();
    }
    await inAgent((c) => c.sql.exec("UPDATE Session SET place = 'githost'"));
    expect(await use()).toEqual({ id });
  });

  it("that was taken back before its message got through is never told as allowed", async () => {
    const id = await allowed();
    await press(id, "back");
    await runDurableObjectAlarm(stubOf("agent"));
    const told = (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter(
      (s) => s.path === "/person-said",
    );
    expect(told.map((s) => s.body)).toMatchObject([
      { text: expect.stringContaining("was taken back") as unknown },
    ]);
  });

  it("is told to the agent as its person's message, once", async () => {
    await allowed();
    await runDurableObjectAlarm(stubOf("agent"));
    const told = (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter(
      (s) => s.path === "/person-said",
    );
    expect(told.map((s) => s.body)).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{21}$/) as unknown,
        by: { id: ACCOUNTS.person, login: "mona" },
        text: expect.stringContaining("Allowed, once") as unknown,
      },
    ]);
  });
});
