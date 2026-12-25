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
import * as PermissionLineOps from "../../src/question/permission-line-ops.ts";
import * as Permission from "../../src/question/permission.ts";
import * as PermissionSql from "../../src/question/permission-sql.ts";
import * as Question from "../../src/question/question.ts";
import * as QuestionOps from "../../src/question/question-ops.ts";
import * as QuestionSql from "../../src/question/question-sql.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as StopOps from "../../src/stop/stop-ops.ts";
import type * as InboxClient from "@githost/repo/inbox";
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
/** What githost says as a turn of the agent's ends: whether its person has been asked about a step, unanswered. */
const stepAsked = async (): Promise<unknown> => {
  const r = await send(await plugin(), "POST", "/goal/turn", {
    nudged: null,
    live: null,
  });
  expect(r.status, JSON.stringify(r)).toBe(200);
  return (r.body as { stepAsked: unknown }).stepAsked;
};
const list = async () =>
  (await send(await person(), "GET", "/questions")).body as {
    open: Record<string, unknown>[];
    ended: Record<string, unknown>[];
  };
/**
 * What's on its way to the agent as its person's message, oldest first. Not by when each is due: one that was tried and
 * waits to be tried again is due later, whichever was first.
 */
const saying = () =>
  inAgent((c) =>
    c.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = 'question/said' ORDER BY messageId",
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
/** What somebody's Inbox was told of the agent's steps, oldest first, once what's queued to tell it has run. */
const heard = async (who: number = ACCOUNTS.person) => {
  await runInDurableObject(stubOf("agent"), async (instance, state) => {
    if (!(instance instanceof AccountDomain)) throw new Error("no context");
    const context = instance.view(reads(env.directory), reads(env.signin));
    if (context === undefined) throw new Error("no context");
    const { sql } = state.storage;
    const sends = sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = 'question/line'",
      )
      .toArray()
      .map((r) => JSON.parse(r.payload) as PermissionLineOps.Send);
    sql.exec("DELETE FROM actor_queue WHERE type = 'question/line'");
    for (const one of sends) await PermissionLineOps.send(context, one);
  });
  return (await sentTo(env.InboxDomain, "i" + String(who)))
    .filter((s) => s.path === "/deliver")
    .map((s) => s.body as InboxClient.Delivery)
    .filter((d) => d.subject.type === "PermissionAsk");
};
/** Each as its line reads: its title, the step, whether the agent waits for it, and whether a phone rings. */
const lines = async (who?: number) =>
  (await heard(who)).map((d) => [
    d.subject.title,
    d.state?.now["ask"] === "1" ? d.state.now["step"] : null,
    { "0": "goes on", "1": "waits", held: "held" }[d.state?.now["waits"] ?? ""],
    d.quiet === true ? "quiet" : "rings",
  ]);
const RUN = "mona/scout asks to run a command";
const OVER = [
  "mona/scout needs no answer from you any more",
  null,
  "goes on",
  "quiet",
];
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
  it("is something the agent waits on as its turn ends, until it's answered", async () => {
    const set = await send(
      await principalSeal("person", "session"),
      "PUT",
      "/goal",
      { goal: { sentence: "Deploy it", body: "", issue: null } },
    );
    expect(set.status, JSON.stringify(set)).toBe(200);
    expect(await stepAsked()).toBe(false);
    const id = await asked();
    expect(await stepAsked()).toBe(true);
    // Allowed and not run yet: the agent's move.
    expect(await press(id, "yes")).toMatchObject({ status: 200 });
    expect(await stepAsked()).toBe(false);
  });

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
    // Its turn ends with the question still open: that's its line in their Inbox, and no notice.
    await rest(true);
    await lookIn(32_000);
    expect(await notices()).toEqual([]);
    expect((await lines()).at(-1)).toEqual([
      RUN,
      "make deploy",
      "waits",
      "rings",
    ]);
    // Claude Code stands still for one: the same line is about that now, which is news.
    expect(
      await asks({
        step: "toolu_7",
        held: true,
        input: inputOf({ command: "make test" }),
      }),
    ).toMatchObject({
      status: 200,
      body: { held: true },
    });
    await lookIn(40_000);
    expect((await lines()).at(-1)).toEqual([RUN, "make test", "held", "rings"]);
    await lookIn(24 * 30 * HOUR);
    await moveTo("asleep");
    await moveTo("ended");
    expect(await kept(id)).toMatchObject({ ended: null, input: inputOf() });
    expect(await list()).toMatchObject({ open: [{ id }] });
  });

  it("is a line in its person's Inbox from when it's asked, which rings once the agent has stopped, and once", async () => {
    const id = await asked();
    const [first] = await heard();
    expect(first).toMatchObject({
      repo: null,
      subject: {
        type: "PermissionAsk",
        id: String(AGENT),
        title: RUN,
        url: "/agents/mona/scout#question",
      },
      reason: "permission_ask",
      actor: { accountId: AGENT, kind: "Bot", ownerId: ACCOUNTS.person },
      state: {
        v: first?.at,
        now: {
          ask: "1",
          wants: "run a command",
          step: "make deploy",
          why: "Deploy",
          waits: "0",
        },
      },
      quiet: true,
    });
    const goes = [RUN, "make deploy", "goes on", "quiet"];
    const rings = [RUN, "make deploy", "waits", "rings"];
    const waits = [RUN, "make deploy", "waits", "quiet"];
    // It rests before the question is half a minute old: not yet.
    await rest(true);
    await lookIn(10_000);
    expect(await lines()).toEqual([goes]);
    await lookIn(31_000);
    expect(await lines()).toEqual([goes, rings]);
    await lookIn(32_000);
    await rest(false);
    await lookIn(33_000);
    await rest(true);
    await lookIn(34_000);
    // Back at work and stopped again before the queue ran: what stands is told, once.
    expect(await lines()).toEqual([goes, rings, waits]);
    // Another while that one is open waits behind it, and takes its place without ringing.
    await inAgent((c) =>
      c.sql.exec("UPDATE Permission SET askedAt = askedAt - 60000"),
    );
    await asked({
      step: "toolu_3",
      tool: "Write",
      input: JSON.stringify({ file_path: "/srv/harbor/a.md", content: "x" }),
    });
    expect(await lines()).toHaveLength(3);
    expect((await press(id, "no")).status).toBe(200);
    const all = await heard();
    expect(all.at(-1)).toMatchObject({
      subject: { title: "mona/scout asks to write a file" },
      state: { now: { wants: "write a file", step: "/srv/harbor/a.md" } },
      quiet: true,
    });
    const times = all.map((d) => d.state?.v ?? 0);
    expect(times).toEqual([...new Set(times)].toSorted((a, b) => a - b));
  });

  it("leaves its person's Inbox once it's answered, with none of its words, and the next rings again", async () => {
    const id = await asked();
    await rest(true);
    await lookIn(31_000);
    const rings = [RUN, "make deploy", "waits", "rings"];
    expect(await lines()).toEqual([rings]);
    expect((await press(id, "no")).status).toBe(200);
    expect(await lines()).toEqual([rings, OVER]);
    expect((await heard()).at(-1)?.state?.now).toEqual({
      ask: "0",
      wants: "",
      step: "",
      why: "",
      waits: "0",
    });
    expect(await inAgent((c) => PermissionSql.selectLines(c.sql))).toEqual([]);
    await asked({ step: "toolu_5" });
    await lookIn(62_000);
    expect(await lines()).toEqual([rings, OVER, rings]);
  });

  it("names no computer, though the agent has gone on to one: only githost's own machine runs the step", async () => {
    await asked();
    await inAgent((c) => {
      c.sql.exec(
        "UPDATE Session SET place = 'computer', runner = 'machine:m1'",
      );
      c.sql.exec(
        "INSERT INTO SessionMachine (accountId, session, machineId, name, transcripts, askedId) " +
          "SELECT accountId, id, 'm1', 'studio', 'githost', ? FROM Session",
        ACCOUNTS.stranger,
      );
    });
    expect((await heard())[0]?.subject.title).toBe(RUN);
  });

  it("keeps the command off a locked screen, and cuts a long one", async () => {
    await asked({ input: inputOf({ command: "x".repeat(400) }) });
    const [one] = await heard();
    expect(one?.subject.title).toBe(RUN);
    expect(one?.state?.now["step"]).toBe("x".repeat(300) + "…");
  });

  it("says what it's about for a page, a search and a server's tool, and names no tool on a locked screen", async () => {
    for (const [tool, input, title, now] of [
      [
        "WebFetch",
        { url: "https://tides.example/tern", prompt: "The next low tide" },
        "fetch a web page",
        { wants: "fetch a web page", step: "https://tides.example/tern" },
      ],
      [
        "WebSearch",
        { query: "tern colonies" },
        "search the web",
        { wants: "search the web", step: "tern colonies" },
      ],
      [
        "mcp__bank__pay",
        { amount: 7 },
        "use a tool",
        { wants: "use pay on bank", step: "" },
      ],
    ] as const) {
      const id = await asked({
        step: tool,
        tool,
        input: JSON.stringify(input),
      });
      const last = (await heard()).at(-1);
      expect(last?.subject.title, tool).toBe("mona/scout asks to " + title);
      expect(last?.state?.now, tool).toMatchObject({ ask: "1", ...now });
      expect(
        (
          await press(id, "no", {
            digest: await digestOf(JSON.stringify(input)),
          })
        ).status,
      ).toBe(200);
      expect((await lines()).at(-1), tool).toEqual(OVER);
    }
  });

  it("moves to whoever the agent answers to now", async () => {
    await asked();
    expect(await lines()).toHaveLength(1);
    // As it would stand had it answered to somebody else when it asked.
    await inAgent((c) => {
      c.sql.exec("UPDATE PermissionLine SET person = ?", ACCOUNTS.stranger);
    });
    await lookIn(1_000);
    expect(await lines(ACCOUNTS.stranger)).toEqual([OVER]);
    expect(await lines()).toHaveLength(2);
    expect(
      await inAgent((c) =>
        PermissionSql.selectLines(c.sql).map((l) => l.person),
      ),
    ).toEqual([ACCOUNTS.person]);
  });

  it("keeps trying to close it though it's refused, and lets one still open go until it changes", async () => {
    const inboxAnswers = (...statuses: number[]) =>
      runInDurableObject(
        env.InboxDomain.getByName("i" + String(ACCOUNTS.person)),
        async (_i, state) => {
          await state.storage.put(
            "answers:POST /deliver",
            statuses.map((status) => ({ status, body: {} })),
          );
        },
      );
    const stands = () => inAgent((c) => PermissionSql.selectLines(c.sql));
    await inboxAnswers(403);
    const id = await asked();
    expect(await heard()).toHaveLength(1);
    expect(await stands()).toMatchObject([{ sent: true }]);
    expect(await heard()).toHaveLength(1);
    // Refused as it would have rung, it hasn't: it rings when the line next changes.
    await inboxAnswers(403);
    await rest(true);
    await lookIn(31_000);
    expect(await heard()).toHaveLength(2);
    expect(await stands()).toMatchObject([{ sent: true, rung: 0 }]);
    await inboxAnswers(403);
    expect((await press(id, "no")).status).toBe(200);
    expect(await heard()).toHaveLength(3);
    expect(await stands()).toMatchObject([{ ask: null, sent: false }]);
    await inboxAnswers(404);
    expect(await heard()).toHaveLength(4);
    expect(await stands()).toEqual([]);
  });

  it("is told again when their Inbox couldn't hear it, and still rings", async () => {
    await runInDurableObject(
      env.InboxDomain.getByName("i" + String(ACCOUNTS.person)),
      async (_i, state) => {
        await state.storage.put("answers:POST /deliver", [
          { status: 503, body: {} },
        ]);
      },
    );
    await asked();
    await rest(true);
    await lookIn(31_000);
    const [failed] = await heard();
    expect(
      await inAgent((c) => PermissionSql.selectLines(c.sql)),
    ).toMatchObject([{ rung: 0, sent: false }]);
    const all = await heard();
    expect(all).toHaveLength(2);
    expect(all[1]).toEqual(failed);
    expect(
      await inAgent((c) => PermissionSql.selectLines(c.sql)),
    ).toMatchObject([{ rung: 1, sent: true }]);
    expect(await heard()).toHaveLength(2);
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

  it("gives way to one command of it asked for by itself, unless it's allowed already or the command is another (githost#1004)", async () => {
    const input = (command: string) => JSON.stringify({ command });
    const long = input("npm test && git push origin main 2>&1");
    const push = input("git push origin main");
    const open = async () => new Set((await list()).open.map((q) => q["id"]));
    const whole = await asked({ step: "a", input: long });
    const elsewhere = await asked({
      step: "b",
      input: long,
      folder: "/srv/dock",
    });
    const forced = await asked({
      step: "c",
      input: input("git push origin main --force"),
    });
    const short = await asked({ step: "d", input: push });
    expect(await open()).toEqual(new Set([elsewhere, forced, short]));
    expect(await kept(whole)).toMatchObject({ ended: "left", input: null });
    // One that goes there first, asked from above, gives way as well.
    const above = await asked({
      step: "h",
      input: input("cd app && npm test && npm run tides; echo $?"),
      folder: "/srv",
    });
    const there = await asked({
      step: "i",
      input: input("npm run tides"),
      folder: "/srv/app",
    });
    expect(await open()).toEqual(new Set([elsewhere, forced, short, there]));
    expect(await kept(above)).toMatchObject({ ended: "left", input: null });
    // Nobody can say yes to it now.
    expect(
      await press(whole, "yes", { digest: await digestOf(long) }),
    ).toMatchObject({ status: 409 });
    // Allowed before the agent asks for the push alone, it stands.
    expect(
      await press(elsewhere, "yes", { digest: await digestOf(long) }),
    ).toMatchObject({ status: 200 });
    await asked({ step: "e", input: push, folder: "/srv/dock" });
    expect((await open()).has(elsewhere)).toBe(true);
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

describe("a question as the goal is called done (githost#1075)", () => {
  type By = "person" | "admin";
  const goal = async (): Promise<void> => {
    const set = await send(
      await principalSeal("person", "session"),
      "PUT",
      "/goal",
      { goal: { sentence: "Count the tides", body: "", issue: null } },
    );
    expect(set.status, JSON.stringify(set)).toBe(200);
  };
  const calls = async (
    verdict: "done" | "not_yet",
    more: object = {},
    by: By = "person",
  ): Promise<void> => {
    const r = await send(
      await principalSeal(by, "session"),
      "POST",
      "/goal/calls",
      { verdict, reason: "It counts them.", ...more },
    );
    expect(r.status, JSON.stringify(r)).toBe(201);
  };
  /** The last the agent is to hear of its goal. */
  const told = () =>
    inAgent((c) =>
      c.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'session/line' ORDER BY messageId",
        )
        .toArray()
        .map((r) => (JSON.parse(r.payload) as { line: { now: string } }).line)
        .at(-1),
    );

  it("is over where Done named it: off its person's list, allowed by nobody, and told in the same line", async () => {
    await goal();
    const id = await asked();
    await lines();
    await calls("done", { questions: [id] });
    expect(await list()).toMatchObject({
      open: [],
      ended: [{ id, state: "over", ended: "goal_done", answer: null }],
    });
    expect(await kept(id)).toMatchObject({ input: null, answeredBy: null });
    expect((await lines()).at(-1)).toEqual(OVER);
    expect((await told())?.now).toBe(
      "called done: It counts them. Your question about `make deploy` is closed too, and it wasn't allowed.",
    );
    // No message of its own, which would wake the agent, and nothing to run on.
    expect(await saying()).toEqual([]);
    expect(await use()).toBeNull();
    // Asked again, it's a new question, and nobody is said to have refused it.
    const again = await asked();
    expect(again).not.toBe(id);
    expect((await list()).open).toMatchObject([{ id: again, saidNo: null }]);
  });

  it("stays where Done didn't name it, as when it was asked since the page was read", async () => {
    await goal();
    const named = await asked();
    const since = await asked({ input: inputOf({ command: "make test" }) });
    await calls("done", { questions: [named] });
    expect((await list()).open.map((q) => q["id"])).toEqual([since]);
    // Nor does one by the API or a lead, which names none.
    await goal();
    await calls("done");
    expect((await list()).open.map((q) => q["id"])).toEqual([since]);
    expect((await told())?.now).toBe("called done: It counts them.");
  });

  it("stays after Not yet, and a yes that waits stays after Done", async () => {
    await goal();
    const id = await asked();
    await calls("not_yet", { questions: [id] });
    expect(await kept(id)).toMatchObject({ endedAt: null });
    expect(await press(id, "yes")).toMatchObject({ status: 200 });
    await calls("done", { questions: [id] });
    expect(await kept(id)).toMatchObject({ endedAt: null, answer: "yes" });
  });

  it("stays where whoever pressed Done couldn't have answered it", async () => {
    await goal();
    const id = await asked();
    await calls("done", { questions: [id] }, "admin");
    expect(await kept(id)).toMatchObject({ endedAt: null });
    // On somebody else's Claude login, only they may answer.
    await goal();
    await inAgent((c) => {
      SessionSql.setRemoteControl(c.sql, AGENT, {
        by: ACCOUNTS.stranger,
        at: Date.now(),
      });
    });
    await calls("done", { questions: [id] });
    expect(await kept(id)).toMatchObject({ endedAt: null });
  });

  /** The rows `run` costs the agent's object, all told. */
  const rowsOf = async (run: () => Promise<void>) => {
    type Cursor = ReturnType<Account.Context["sql"]["exec"]>;
    const cursors: Cursor[] = [];
    await inAgent(({ sql }) => {
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (query: string, ...bindings: unknown[]): Cursor => {
          const cursor = exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        },
      });
    });
    await run();
    const rows = {
      read: cursors.reduce((n, c) => n + c.rowsRead, 0),
      written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
    };
    await inAgent(({ sql }) => {
      Reflect.deleteProperty(sql, "exec");
    });
    return rows;
  };

  it("ends as many as may be open within the route's declared rows", async () => {
    await goal();
    const ids: string[] = [];
    for (let i = 0; i < Permission.MAX_OPEN; i++)
      ids.push(
        await asked({ input: inputOf({ command: "make t" + String(i) }) }),
      );
    // As many that ended as are kept, which ending these looks through.
    await inAgent(({ sql }) =>
      sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) " +
          "INSERT INTO Permission (id, session, tool, digest, askedAt, answeredBy, ended, endedAt) " +
          "SELECT 'old' || i, 's', 'Bash', 'd', i, iif(i % 2 = 0, 1, NULL), 'left', i FROM n",
      ),
    );
    const { read, written } = await rowsOf(() =>
      calls("done", { questions: ids }),
    );
    expect((await list()).open).toEqual([]);
    expect((await told())?.now).toContain(
      "Your 20 questions about what you may run are closed too, and none was allowed.",
    );
    const declared = ACCOUNT_ROUTES.find((r) => r.path === "/goal/calls")?.rows;
    expect(read, "read").toBeLessThanOrEqual(declared?.read ?? 0);
    expect(written, "written").toBeLessThanOrEqual(declared?.written ?? 0);
  });
});

describe("a yes that waits", () => {
  it("runs the very same step once, and the step that has it may ask again", async () => {
    const id = await allowed();
    expect(await saying()).toEqual([
      "Allowed, once, until tomorrow: `make deploy`. You asked 1 minute ago. If you still need it, do exactly the same again, in `/srv/harbor`.",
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
    const from = (command: string) =>
      use({ folder: "/srv", input: inputOf({ command }) });
    expect(await from("cd /srv/dock && make deploy")).toBeNull();
    expect(await from("cd /srv/harbor && make deploy; make")).toBeNull();
    // Awake again it's in another folder, and goes back to that one first (githost#1004).
    expect(await from("cd /srv/harbor && make deploy")).toEqual({ id });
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
      result: null,
    });
    // How it went comes once it's over, and the first word of it stands (githost#948).
    for (const result of ["failed", "finished"])
      expect(
        (
          await send(await plugin(), "POST", "/questions/" + id + "/over", {
            how: "allowed",
            result,
          })
        ).status,
      ).toBe(204);
    expect(await list()).toMatchObject({
      ended: [{ id, ended: "allowed", result: "failed" }],
    });
    // Asked for once more, it's a new question.
    expect(await use({ step: "toolu_4" })).toBeNull();
    expect(await asked({ step: "toolu_4" })).not.toBe(id);
  });

  it("is pointed to from another folder, with nobody asked again, till it's used (githost#1004)", async () => {
    const id = await allowed();
    const opens = async (step: string, more: object = {}) =>
      (await asks({ step, folder: "/srv", points: true, ...more })).body;
    const pointed = {
      moved: false,
      id,
      run: "cd /srv/harbor && make deploy",
      folder: "/srv/harbor",
      settings: [],
      held: false,
      allowed: false,
    };
    expect(await opens("toolu_2")).toEqual(pointed);
    expect(await list()).toMatchObject({ open: [{ id, state: "allowed" }] });
    // Asked for again from there, once told, or by a plugin that can't read where: its person is asked, about that folder.
    const again = await opens("toolu_2b", { folder: "/opt", points: false });
    expect(again).toMatchObject({ allowed: false });
    expect(again).not.toHaveProperty("run");
    expect((await list()).open).toMatchObject([
      { id, state: "allowed" },
      { state: "open", folder: "/opt" },
    ]);
    // Nothing was allowed there.
    expect(await use({ step: "toolu_2", folder: "/srv" })).toBeNull();
    // Another command isn't it, and one that says this folder is meant for it: each is asked about.
    for (const [step, command] of [
      ["toolu_3", "make deploy-all"],
      ["toolu_4", "cd /srv && make deploy"],
    ] as const)
      expect(await opens(step, { input: inputOf({ command }) })).toMatchObject({
        allowed: false,
        id: expect.not.stringMatching(id) as unknown,
      });
    // More than was allowed: it's told which part was, wherever the line runs, unless that's another folder.
    for (const [step, folder, command, run] of [
      ["toolu_p1", "/srv", `${pointed.run} && head -1 out`, pointed.run],
      ["toolu_p2", "/srv", "make deploy && head -1 out", pointed.run],
      ["toolu_p3", "/srv/harbor", "ls && make deploy", "make deploy"],
    ] as const)
      expect(
        await opens(step, { folder, input: inputOf({ command }) }),
      ).toEqual({ ...pointed, run, part: true });
    expect(
      await opens("toolu_p4", {
        input: inputOf({ command: "cd /opt && make deploy && ls" }),
      }),
    ).not.toHaveProperty("run");
    // With another yes for a longer line, the very same command is found before the one that's only in it.
    const longer = "make deploy && make check";
    const input = inputOf({ command: longer, timeout: 9 });
    const both = await asked({ step: "toolu_p5", input });
    expect(
      await press(both, "yes", { digest: await digestOf(input) }),
    ).toMatchObject({ status: 200 });
    expect(await opens("toolu_p6", { input })).toEqual({
      ...pointed,
      id: both,
      run: `cd /srv/harbor && ${longer}`,
      settings: ["timeout: 9"],
    });
    // What it was told to run is the step allowed.
    expect(
      await use({
        step: "toolu_5",
        folder: "/srv",
        input: inputOf({ command: pointed.run }),
      }),
    ).toEqual({ id });
    expect(await opens("toolu_6", { folder: "/var" })).not.toHaveProperty(
      "run",
    );
  });

  it("is given whole to the agent's own live session, while its message says that it shows only the beginning (githost#1004)", async () => {
    const command =
      "make deploy &&\n  git push origin main # " + "x".repeat(200);
    const input = inputOf({ command, timeout: 9 });
    const id = await asked({ input });
    const whole = async (seal?: string) => {
      const r = await send(
        seal ?? (await plugin()),
        "GET",
        "/questions/allowed",
      );
      return r.status === 200 ? r.body : r.status;
    };
    // Nobody has said yes.
    expect(await whole()).toEqual({ allowed: [] });
    await press(id, "yes", { digest: await digestOf(input) });
    const [said] = await saying();
    expect(said).toMatch(
      /^Allowed, once, until tomorrow: `make deploy && git push origin main # x+…`\. That's only how it begins: the whole of it is in the call you made\. You asked 1 minute ago\. If you still need it, do exactly the same again, in `\/srv\/harbor`\.$/,
    );
    const yes = { id, tool: "Bash", input, folder: "/srv/harbor" };
    expect(await whole()).toEqual({ allowed: [yes] });
    expect(Question.yesIn(id + Question.SAID_AS.yes)).toBe(id);
    for (const other of [id, id + Question.SAID_AS.no, "196f2eb85001182f"])
      expect(Question.yesIn(other)).toBeUndefined();
    // Nobody else, its person and another session of the agent's included.
    expect(await whole(await person())).toBe(403);
    expect(
      await whole(
        await principalSeal("agent", "session", false, "f".repeat(20)),
      ),
    ).toEqual({ allowed: [] });
    // Still on its way up as its plugin takes the message.
    await moveTo("asleep");
    expect(await whole()).toEqual({ allowed: [yes] });
    await moveTo("running");
    expect(await use({ input })).toEqual({ id });
    expect(await whole()).toEqual({ allowed: [] });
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

  it("is the same step whether it was asked with the way to its folder or in it", async () => {
    const input = inputOf({ command: "cd /srv/harbor && make deploy" });
    const id = await asked({ folder: "/srv", input });
    expect(
      await press(id, "yes", { digest: await digestOf(input) }),
    ).toMatchObject({ status: 200 });
    expect(await use({ folder: "/srv" })).toBeNull();
    expect(await use()).toEqual({ id });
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

  it("is told to nobody while the agent is stopped, and again once it's started, if it still stands (#841)", async () => {
    const id = await asked();
    expect(await lines()).toHaveLength(1);
    const looks = () =>
      inAgent((c) => {
        const [due] = c.sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'question/look'",
          )
          .toArray();
        return due !== undefined && due.scheduled <= Date.now();
      });
    await send(await person(), "PUT", "/stop", { why: "A key leaked" });
    // Stopping it has the line looked at, whoever else is told of what.
    expect(await looks()).toBe(true);
    // At rest for as long as it takes to ring, it doesn't: the line is over, quietly.
    await lookIn(31_000);
    const over = await heard();
    expect(over).toHaveLength(2);
    expect(over[1]).toMatchObject({
      quiet: true,
      state: { now: { ask: "0" } },
    });
    expect(await inAgent((c) => PermissionSql.selectLines(c.sql))).toEqual([]);
    // It still stands, and its page shows it.
    expect(await list()).toMatchObject({ open: [{ id }] });
    await send(await person(), "DELETE", "/stop");
    expect(await looks()).toBe(true);
    await lookIn(0);
    const again = await heard();
    expect(again).toHaveLength(3);
    expect(again[2]).toMatchObject({ state: { now: { ask: "1" } } });
    expect((await press(id, "yes")).status).toBe(200);
  });

  it.each(["/retire", "/revoke"])(
    "is over, and its line with it, for an agent gone by POST %s with no session open (#841)",
    async (path) => {
      const id = await asked();
      await moveTo("ended");
      expect(await lines()).toHaveLength(1);
      expect(await kept(id)).toMatchObject({ ended: null });
      // As once its own look has passed: nobody else has it looked at again.
      await inAgent((c) =>
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'question/look'"),
      );
      const gone = await send(await person(), "POST", path, {});
      expect(gone.status, JSON.stringify(gone)).toBeLessThan(300);
      const due = await inAgent((c) =>
        c.sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'question/look'",
          )
          .toArray(),
      );
      expect(due.map((one) => one.scheduled <= Date.now())).toEqual([true]);
      await lookIn(0);
      expect(await kept(id)).toMatchObject({ ended: "left", input: null });
      expect((await heard()).at(-1)).toMatchObject({
        quiet: true,
        state: { now: { ask: "0" } },
      });
      expect(await inAgent((c) => PermissionSql.selectLines(c.sql))).toEqual(
        [],
      );
    },
  );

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
