// What an agent's Claude Code asks, answered on githost (githost/githost#841): who may read and answer it, that a
// yes is to the words shown, and that an answer counts only while whoever gave it can be told so.
import * as ChainSince from "@githost/lib/chain-since";
import type * as InboxClient from "@githost/repo/inbox";
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as PermissionLineOps from "../../src/question/permission-line-ops.ts";
import * as PermissionSql from "../../src/question/permission-sql.ts";
import * as Question from "../../src/question/question.ts";
import * as QuestionOps from "../../src/question/question-ops.ts";
import * as QuestionSql from "../../src/question/question-sql.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as StreamOps from "../../src/stream/stream-ops.ts";
import * as TranscriptAnswers from "../../src/transcript/transcript-answers.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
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
const INPUT = '{"command":"rm -rf build && pnpm build","description":"Build"}';

async function inAgent<T>(run: (c: Account.Context) => T): Promise<T> {
  return await runInDurableObject(stubOf("agent"), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("no context");
    const context = instance.view(reads(env.directory), reads(env.signin));
    if (context === undefined) throw new Error("no context");
    return run(context);
  });
}

async function send(
  seal: string,
  method: "DELETE" | "GET" | "POST" | "PUT",
  path: string,
  body?: object,
): Promise<{ status: number; body: unknown }> {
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

const liveId = () =>
  inAgent((c) => SessionSql.selectLive(c.sql, AGENT)?.id ?? null);
/** The seal its runner's session has. */
const plugin = async () =>
  principalSeal("agent", "session", false, await liveId());
const person = () => principalSeal("person", "session");

async function asks(
  more: object = {},
  seal?: string,
): Promise<{ status: number; body: unknown }> {
  const input = "input" in more ? String(more.input) : INPUT;
  return await send(seal ?? (await plugin()), "POST", "/questions", {
    step: "toolu_1",
    tool: "Bash",
    input,
    digest: await digestOf(input),
    reason: "Build",
    folder: "/srv/harbor",
    ...more,
  });
}

async function asked(more: object = {}, seal?: string): Promise<string> {
  const r = await asks(more, seal);
  expect(r, JSON.stringify(r)).toMatchObject({
    status: 200,
    body: { moved: false },
  });
  return (r.body as { id: string }).id;
}

const press = async (
  id: string,
  more: object = {},
  seal?: string,
): Promise<{ status: number; body: unknown }> =>
  send(seal ?? (await person()), "POST", "/questions/" + id + "/answer", {
    digest: await digestOf(INPUT),
    answer: "yes",
    ...more,
  });
const take = async (id: string, seal?: string, body: object = {}) =>
  (
    await send(
      seal ?? (await plugin()),
      "POST",
      "/questions/" + id + "/take",
      body,
    )
  ).body;
const over = async (id: string, how: Question.Said, seal?: string) =>
  (
    await send(seal ?? (await plugin()), "POST", "/questions/" + id + "/over", {
      how,
    })
  ).status;
const kept = (id: string) => inAgent((c) => QuestionSql.select(c.sql, id));

/** What the Inbox answers, in order, of whether the plugin that asked is there. */
const inboxSays = (...hears: ("now" | "next" | "nobody" | "unknown")[]) =>
  runInDurableObject(
    env.InboxDomain.getByName("i" + String(AGENT)),
    async (_i, state) => {
      await state.storage.put(
        "answers:POST /question-answered",
        hears.map((h) => ({ status: 200, body: { hears: h } })),
      );
    },
  );
/** The press was `ms` longer ago. */
const pressedAgo = (id: string, ms: number) =>
  inAgent((c) =>
    c.sql.exec(
      "UPDATE Question SET answeredAt = answeredAt - ? WHERE id = ?",
      ms,
      id,
    ),
  );
const lookIn = (ms: number) =>
  inAgent((c) => {
    c.sql.exec("DELETE FROM actor_queue WHERE type = 'question/look'");
    QuestionOps.lookNow(c, Date.now() + ms);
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
const askingOf = async (as: "person" | "agent") =>
  (
    (await send(await principalSeal(as, "session"), "GET", "/session"))
      .body as { asking: unknown }
  ).asking;
const moveTo = (state: "starting" | "running" | "asleep" | "ended") =>
  inAgent((c) => {
    const session = SessionSql.selectLive(c.sql, AGENT);
    if (session === undefined) throw new Error("no live session");
    SessionSql.move(c.sql, session, state, Date.now(), {});
    SessionOps.recompact(c);
  });
/** Where it runs, and whose that is. */
const runsOn = (place: string, runnerOwnerId: number = ACCOUNTS.person) =>
  inAgent((c) =>
    c.sql.exec(
      "UPDATE Session SET place = ?, runnerOwnerId = ?",
      place,
      runnerOwnerId,
    ),
  );

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  const answer = await stubOf("agent").fetch("https://auth/session", {
    method: "POST",
    headers: { Authorization: "Bearer " + (await person()) },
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
  await runsOn("githost");
});

describe("an agent's question, answered on githost", () => {
  it("is read whole by who may answer, taken once by the session that asked, and kept without its words", async () => {
    const id = await asked({ helper: "reviewer" });
    await inboxSays("next", "now");
    expect((await send(await person(), "GET", "/questions")).body).toEqual({
      open: [
        expect.objectContaining({
          id,
          tool: "Bash",
          input: INPUT,
          digest: await digestOf(INPUT),
          reason: "Build",
          folder: "/srv/harbor",
          helper: "reviewer",
          state: "open",
          can: ["yes", "no"],
        }),
      ],
      ended: [],
      there: true,
    });
    // It waits for somebody, whoever reads it; what kind of question it is, only who may answer.
    expect(await askingOf("person")).toMatchObject({
      for: "permission prompt",
    });
    expect(await askingOf("agent")).toMatchObject({ for: null });
    expect(await take(id)).toEqual({ answer: null });
    expect(
      await press(id, { answer: "no", words: "Use pnpm clean." }),
    ).toMatchObject({
      status: 200,
      body: {
        there: true,
        question: { state: "sending", answeredBy: ACCOUNTS.person, can: [] },
      },
    });
    // The word says which session and until when, and nothing of the question.
    const told = (await sentTo(env.InboxDomain, "i" + String(AGENT))).filter(
      (s) => s.path === "/question-answered",
    );
    expect(told.map((s) => s.body)).toEqual([
      { sessionId: await liveId(), until: null },
      { sessionId: await liveId(), until: expect.any(Number) as unknown },
    ]);
    const answer = {
      answer: {
        answer: "no",
        words: "Use pnpm clean.",
        replies: null,
        digest: await digestOf(INPUT),
      },
    };
    expect(await take(id)).toEqual(answer);
    // The reply was lost: the same again, past the 30 seconds too.
    await pressedAgo(id, 60_000);
    expect(await take(id)).toEqual(answer);
    expect(await askingOf("person")).toBeNull();
    expect(await over(id, "refused")).toBe(204);
    expect(await take(id)).toEqual({ answer: null });
    expect(await kept(id)).toMatchObject({
      input: null,
      words: null,
      reason: null,
      folder: null,
      helper: null,
      answer: "no",
      answeredBy: ACCOUNTS.person,
      through: { kind: "signed-in", id: null, name: null },
      ended: "refused",
    });
  });

  it("is answered by nobody but a person who may type where it runs, and never by the agent", async () => {
    const id = await asked();
    for (const [seal, status] of [
      [await plugin(), 404],
      [await principalSeal("agent", "full"), 404],
      [await principalSeal("stranger", "session"), 404],
      [await principalSeal("admin", "session"), 404],
      [await principalSeal("person", "fine-grained"), 403],
    ] as const) {
      expect((await press(id, {}, seal)).status).toBe(status);
      expect((await send(seal, "GET", "/questions")).status).toBe(status);
    }
    // On a computer or codespace of somebody else's, having made the agent isn't enough.
    for (const place of ["computer", "codespace"]) {
      await runsOn(place, ACCOUNTS.stranger);
      expect(await press(id)).toMatchObject({
        status: 403,
        body: { type: "their-computer" },
      });
      expect((await send(await person(), "GET", "/questions")).status).toBe(
        403,
      );
    }
    // On somebody's Claude login, only they.
    await runsOn("computer");
    await inAgent((c) => {
      SessionSql.setRemoteControl(c.sql, AGENT, {
        by: ACCOUNTS.stranger,
        at: Date.now(),
      });
    });
    expect(await press(id)).toMatchObject({
      status: 403,
      body: { type: "machine-login-person-only" },
    });
    expect(await kept(id)).toMatchObject({ answer: null });
  });

  it("says what an answer came through: a token of their own, or an app they connected", async () => {
    await inboxSays("now", "now");
    const first = await asked();
    await press(first, {}, await principalSeal("person", "full"));
    expect(await kept(first)).toMatchObject({
      through: { kind: "token", id: "t-full" },
    });
    // Over, only whoever answered reads which token it was, and a digest a short command could be guessed from.
    await take(first);
    await over(first, "allowed");
    const read = async () =>
      (
        (await send(await person(), "GET", "/questions")).body as {
          ended: unknown[];
        }
      ).ended[0];
    expect(await read()).toMatchObject({
      digest: await digestOf(INPUT),
      through: { kind: "token", id: "t-full" },
    });
    await inAgent((c) =>
      c.sql.exec("UPDATE Question SET answeredBy = ?", ACCOUNTS.stranger),
    );
    expect(await read()).toMatchObject({
      answer: "yes",
      answeredBy: ACCOUNTS.stranger,
      digest: null,
      through: { kind: "token", id: null, name: null },
    });
    const second = await asked({ step: "toolu_2" });
    await press(second, {}, await principalSeal("person", "full", true));
    expect(await kept(second)).toMatchObject({
      through: { kind: "connector", name: "Example (client.example)" },
    });
  });

  it("takes a yes only to the words shown, whole, and only where githost can say how it ended", async () => {
    const id = await asked();
    expect(await press(id, { digest: await digestOf("ls") })).toMatchObject({
      status: 409,
      body: { type: "changed" },
    });
    expect(await press(id, { words: "Fine." })).toMatchObject({ status: 422 });
    // The digest is worked out here: one of other words is refused as it's asked.
    expect(
      await asks({ step: "toolu_2", digest: await digestOf("ls") }),
    ).toMatchObject({ status: 422 });
    // The same step again is the same question, and never another's words.
    expect(await asked()).toBe(id);
    expect(await asks({ input: "{}" })).toMatchObject({
      status: 409,
      body: { type: "step-changed" },
    });
    await inboxSays("now");
    for (const hidden of ["masked", "long"]) {
      const part = await asked({ step: hidden, hidden });
      expect(await press(part)).toMatchObject({
        status: 409,
        body: { type: "hidden" },
      });
      expect(await kept(part)).toMatchObject({ answer: null });
    }
    // Off in that window: none of it came, and there's nothing to answer here.
    expect(await asks({ step: "off", hidden: "off" })).toMatchObject({
      status: 422,
    });
    const off = await asked({ step: "off", hidden: "off", input: "" });
    expect(await kept(off)).toMatchObject({ reason: null, folder: null });
    for (const answer of ["yes", "no"])
      expect(
        await press(off, { answer, digest: await digestOf("") }),
      ).toMatchObject({ status: 409, body: { type: "not-here" } });
    // A data rule keeps it there, or may: only that a question is open comes, and the check for a rule isn't asked of it.
    for (const hidden of ["rule", "unsaid", "unshared"]) {
      const bare = { step: hidden, hidden, input: "", noRule: false };
      expect(await asks(bare), hidden).toMatchObject({ status: 422 });
      const ruled = await asked({ ...bare, tool: "" });
      expect(await kept(ruled)).toMatchObject({
        hidden,
        tool: "",
        reason: null,
        folder: null,
      });
      expect(
        await press(ruled, { answer: "no", digest: await digestOf("") }),
      ).toMatchObject({ status: 409, body: { type: "not-here" } });
      await over(ruled, "allowed_there");
    }
    expect(await asks({ step: "bare", tool: "" })).toMatchObject({
      status: 422,
    });
    // Not what a command is given: nobody could have read it as one.
    const odd = await asked({ step: "toolu_4", input: '{"cmd":"ls"}' });
    expect(
      await press(odd, { digest: await digestOf('{"cmd":"ls"}') }),
    ).toMatchObject({ status: 409, body: { type: "hidden" } });
    const other = await asked({ step: "toolu_3", tool: "ExitPlanMode" });
    for (const answer of ["yes", "no"])
      expect(await press(other, { answer })).toMatchObject({
        status: 409,
        body: { type: "not-here" },
      });
  });

  it("gives an answer within 30 seconds of the press or never, whether or not it's been withdrawn", async () => {
    const id = await asked();
    await inboxSays("next", "next", "next");
    await press(id);
    expect(await looksIn()).toEqual([30]);
    // Late, with the withdrawal not run yet: the take itself refuses it.
    await pressedAgo(id, 30_000);
    expect(await take(id)).toEqual({ answer: null });
    // Not taken in time, it can be given again; and the withdrawal leaves nothing of the one before.
    await lookIn(0);
    expect(await kept(id)).toMatchObject({
      answer: null,
      answeredBy: null,
      through: null,
      missedAt: expect.any(Number) as unknown,
    });
    await press(id, { answer: "no", words: "Not now." });
    expect(await take(id)).toMatchObject({ answer: { answer: "no" } });
    // Taken first: a withdrawal that runs after changes nothing.
    await lookIn(31_000);
    expect(await take(id)).toMatchObject({ answer: { answer: "no" } });
  });

  it("lets one of the take and the withdrawal win, however they meet", async () => {
    await inboxSays(...Array.from({ length: 8 }, () => "next" as const));
    const seal = await plugin();
    for (let i = 0; i < 8; i++) {
      const id = await asked({ step: "race-" + String(i) });
      await press(id);
      await pressedAgo(id, 29_990 + i * 3);
      const [taken, , again] = (await Promise.all([
        take(id, seal),
        lookIn(0),
        take(id, seal),
      ])) as [Question.Taken, void, Question.Taken];
      // Taken or not, for good: the second take, and the withdrawal once it has run, say the same.
      expect(again).toEqual(taken);
      await lookIn(0);
      const q = await kept(id);
      expect(q?.takenAt !== null).toBe(taken.answer !== null);
      expect(q?.answer ?? null).toBe(taken.answer?.answer ?? null);
      await over(id, "not_run", seal);
    }
  });

  it("tells whoever pressed at once where the plugin has gone, and takes nothing back that it has", async () => {
    const id = await asked();
    await inboxSays("nobody");
    expect(await press(id)).toMatchObject({
      status: 200,
      body: { there: false, question: { state: "missed", can: ["yes", "no"] } },
    });
    expect(await take(id)).toEqual({ answer: null });
    // Its Inbox can't tell: the page isn't told that it's there, and a press has its 30 seconds.
    await inboxSays("unknown", "unknown");
    expect(
      (await send(await person(), "GET", "/questions")).body,
    ).toMatchObject({ there: null });
    const other = await asked({ step: "toolu_other" });
    expect(await press(other)).toMatchObject({
      body: { there: true, question: { state: "sending" } },
    });
    // The Inbox couldn't be asked: the same.
    await runInDurableObject(
      env.InboxDomain.getByName("i" + String(AGENT)),
      async (_i, state) => {
        await state.storage.put("answers:POST /question-answered", [
          { status: 503, body: { type: "unavailable", message: "Down" } },
        ]);
      },
    );
    expect(await press(id)).toMatchObject({ body: { there: true } });
    expect(await press(id)).toMatchObject({
      status: 409,
      body: { type: "answered" },
    });
    expect(await take(id)).toMatchObject({ answer: { answer: "yes" } });
  });

  it("keeps a runner's word that it waits apart from the plugin's, and ends with the last of its questions", async () => {
    const says = (since: number | null) =>
      inAgent((c) => {
        const live = SessionSql.selectLive(c.sql, AGENT);
        if (live === undefined) throw new Error("no live session");
        SessionSql.setAsking(
          c.sql,
          live,
          since === null ? null : { for: "input needed", since },
        );
      });
    const one = await asked();
    const two = await asked({ step: "toolu_2", helper: "reviewer" });
    // The runner says none is open: the plugin's still are.
    await says(null);
    expect(await askingOf("person")).not.toBeNull();
    await over(one, "allowed_there");
    expect(await askingOf("person")).not.toBeNull();
    // The plugin's are over: the runner's still is.
    await says(1_700_000_000_000);
    await over(two, "refused_there");
    expect(await askingOf("person")).toEqual({
      for: "input needed",
      since: 1_700_000_000_000,
    });
    await says(null);
    expect(await askingOf("person")).toBeNull();
  });

  it("is over, its words gone, when its session sleeps, somebody takes the agent over, or nothing more is heard", async () => {
    await inboxSays("now", "now");
    const slept = await asked();
    const first = await kept(slept);
    expect(first).toMatchObject({ firstAskedAt: null });
    await moveTo("asleep");
    expect(await kept(slept)).toMatchObject({ ended: "left", input: null });
    expect(await askingOf("person")).toBeNull();
    await moveTo("running");
    expect(await press(slept)).toMatchObject({
      status: 409,
      body: { type: "over" },
    });

    // Its computer was only away, and Claude Code still asks: it's asked anew, and may be answered.
    const again = await asked();
    expect(again).not.toBe(slept);
    expect(await kept(slept)).toBeUndefined();
    expect(await kept(again)).toMatchObject({
      ended: null,
      input: INPUT,
      firstAskedAt: first?.askedAt,
    });
    // However often its computer sleeps, the agent has been held up since the first time.
    await moveTo("asleep");
    await moveTo("running");
    const third = await asked();
    expect(await kept(third)).toMatchObject({ firstAskedAt: first?.askedAt });
    // Not one that the plugin ended: the same step is the same question.
    await over(third, "refused_there");
    expect(await asked()).toBe(third);

    // Taken, and never a word of how it ended: gone in five minutes, and put right if it's heard after all.
    const quiet = await asked({ step: "toolu_2" });
    await press(quiet, { answer: "no", words: "Not now." });
    await take(quiet);
    // Looked at when the press would have been withdrawn, and next when its words go.
    await lookIn(31_000);
    expect(await looksIn()).toEqual([300]);
    await lookIn(299_000);
    expect(await kept(quiet)).toMatchObject({ ended: null });
    await lookIn(301_000);
    expect(await kept(quiet)).toMatchObject({ ended: "unknown", words: null });
    await over(quiet, "refused");
    await over(quiet, "allowed");
    expect(await kept(quiet)).toMatchObject({
      ended: "refused",
      answer: "no",
      answeredBy: ACCOUNTS.person,
    });

    // Its computer died without a word.
    const dead = await asked({ step: "toolu_3" });
    await lookIn(12 * HOUR + 1000);
    expect(await kept(dead)).toMatchObject({ ended: "expired", input: null });

    // Asked under the person before: whoever has the agent now neither reads nor answers it.
    const before = await asked({ step: "toolu_4" });
    await inAgent((c) =>
      c.sql.exec(
        "INSERT OR REPLACE INTO ChainSince (accountId, since) VALUES (?, ?)",
        AGENT,
        ChainSince.encode(new Map([[ACCOUNTS.person, Date.now() + 1000]])),
      ),
    );
    expect(
      (await send(await person(), "GET", "/questions")).body,
    ).toMatchObject({ open: [] });
    expect(await press(before)).toMatchObject({ status: 409 });
  });

  it("isn't taken yet from a session githost hasn't heard is at work, and says so by a type of its own", async () => {
    // The plugin tries again on this type alone (notYet, plugins/githost/hooks/register.ts): any other no is final.
    for (const state of ["starting", "asleep"] as const) {
      await moveTo(state);
      expect(await asks()).toMatchObject({
        status: 409,
        body: { type: "not-running" },
      });
    }
    await moveTo("running");
    expect(await asks()).toMatchObject({ status: 200, body: { moved: false } });
  });

  it("is only for the session the agent is live in, and goes only where the conversation may", async () => {
    const id = await asked();
    const other = await principalSeal(
      "agent",
      "session",
      false,
      "00000000000000000000",
    );
    expect(await asks({ step: "toolu_2" }, other)).toEqual({
      status: 200,
      body: { moved: true },
    });
    // The agent's own token, with no session and no window: not one that can be told from another.
    const bare = await principalSeal("agent", "full");
    expect(await asks({ step: "toolu_2" }, bare)).toMatchObject({
      body: { moved: true },
    });
    for (const seal of [other, bare, await person()])
      expect(
        (await send(seal, "POST", "/questions/" + id + "/take", {})).status,
      ).not.toBe(200);
    // Its repository keeps no conversation, or somebody deleted this one.
    const session = await liveId();
    if (session === null) throw new Error("no live session");
    await inAgent((c) => {
      TranscriptSql.insertKept(c.sql, { accountId: AGENT, session }, 30);
    });
    for (const [set, unset] of [
      ["keepDays = 0", "keepDays = NULL"],
      ["deletedAt = 1", "deletedAt = NULL"],
    ] as const) {
      await inAgent((c) => {
        c.sql.exec("UPDATE Transcript SET " + set);
      });
      expect(await asks({ step: "toolu_2" })).toMatchObject({
        status: 409,
        body: { type: "stays-there" },
      });
      await inAgent((c) => c.sql.exec("UPDATE Transcript SET " + unset));
    }
    await runsOn("computer");
    expect(await asks({ step: "toolu_2" })).toMatchObject({
      status: 409,
      body: { type: "stays-there" },
    });
    expect((await asks({ step: "toolu_2", noRule: true })).status).toBe(200);
    // Nothing of what's asked: only that its person has something to answer there, and why it isn't here.
    const ruled = { step: "toolu_3", tool: "", input: "", hidden: "unsaid" };
    expect((await asks(ruled)).status).toBe(200);
  });

  it("asks eight at once at most, and an agent's own never push out what a person answered", async () => {
    await inboxSays("now");
    const answered = await asked();
    await press(answered);
    await take(answered);
    await over(answered, "allowed");
    const seal = await plugin();
    for (let i = 0; i < Question.KEPT + 5; i++)
      await over(
        await asked({ step: "s" + String(i) }, seal),
        "allowed_there",
        seal,
      );
    expect(await kept(answered)).toMatchObject({ answer: "yes" });
    const count = await inAgent(
      (c) =>
        c.sql.exec<{ n: number }>("SELECT count(*) AS n FROM Question").one().n,
    );
    expect(count).toBe(Question.KEPT + 1);
    for (let i = 0; i < Question.MAX_OPEN; i++)
      await asked({ step: "o" + String(i) }, seal);
    expect(await asks({ step: "one-more" }, seal)).toMatchObject({
      status: 409,
      body: { type: "too-many" },
    });
  });
});

/** What somebody's Inbox was told of the agent's questions, oldest first, once what's queued to tell it has run. */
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
    .filter((d) => d.subject.type === "PermissionAsk")
    .map((d) => ({
      title: d.subject.title,
      url: d.subject.url,
      now: d.state?.now,
      rings: d.quiet !== true,
    }));
};
const WAITS = {
  title: "mona/scout asks to run a command",
  url: "/agents/mona/scout#question",
  now: {
    ask: "1",
    wants: "run a command",
    step: "rm -rf build && pnpm build",
    why: "Build",
    waits: "held",
  },
  rings: true,
};
/** What a tool with nothing here to read of it is told as. */
const about = (title: string, wants: string, step = "") => ({
  ...WAITS,
  title: "mona/scout " + title,
  now: { ...WAITS.now, wants, step, why: "" },
});
const OVER = {
  title: "mona/scout needs no answer from you any more",
  url: "/agents/mona/scout",
  now: { ask: "0", wants: "", step: "", why: "", waits: "0" },
  rings: false,
};

/** What the agent's home last heard that it asks somebody: which kind, or null for nothing. */
const asksNow = async () => {
  await runInDurableObject(stubOf("agent"), async (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("no context");
    const c = instance.view(reads(env.directory), reads(env.signin));
    if (c === undefined) throw new Error("no context");
    await StreamOps.deliverNow(c, "test");
  });
  const events = (
    await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
  ).flatMap(
    (sent) =>
      (sent.body as { events?: Record<string, unknown>[] } | null)?.events ??
      [],
  );
  const last = events.findLast((e) => e["type"] === "account/run");
  return last?.["asks"] === null ? null : last?.["asksThing"];
};

describe("the line that says an agent waits for its person", () => {
  it("is sent once a question has stood 30 seconds, once for all of them, and is over with the last", async () => {
    const one = await asked();
    await lookIn(29_000);
    expect(await heard()).toEqual([]);
    expect(await looksIn()).toEqual([30]);
    await lookIn(31_000);
    expect(await heard()).toEqual([WAITS]);
    // Another while it waits rings nobody again.
    const two = await asked({ step: "toolu_2", tool: "Write" });
    await lookIn(62_000);
    // Its line is about the one that's left, and nothing rings.
    await over(one, "allowed_there");
    const left = {
      ...about("asks to write a file", "write a file"),
      rings: false,
    };
    expect(await heard()).toEqual([WAITS, left]);
    await over(two, "refused_there");
    expect(await heard()).toEqual([WAITS, left, OVER]);
    // The next one is news again, and never says what the agent calls its tool.
    await asked({ step: "toolu_3", tool: "mcp__bank__pay" });
    await lookIn(31_000);
    expect(await heard()).toEqual([
      WAITS,
      left,
      OVER,
      about("asks to use a tool", "use pay on bank"),
    ]);
    await moveTo("asleep");
    expect((await heard()).at(-1)).toEqual(OVER);
  });

  it("rings once, however many of them end before their line has changed (githost#948)", async () => {
    const one = await asked();
    const two = await asked({ step: "toolu_2", tool: "Write" });
    await asked({ step: "toolu_3", tool: "mcp__bank__pay" });
    await lookIn(31_000);
    expect(await heard()).toEqual([WAITS]);
    await over(one, "allowed_there");
    await over(two, "allowed_there");
    expect(await heard()).toEqual([
      WAITS,
      { ...about("asks to use a tool", "use pay on bank"), rings: false },
    ]);
  });

  it("isn't sent for one just answered, or where only somebody else may answer", async () => {
    await inboxSays("next");
    const id = await asked();
    await press(id);
    // Asked 32 seconds before, answered 1 second before.
    await inAgent((c) =>
      c.sql.exec("UPDATE Question SET askedAt = askedAt - 31000"),
    );
    await lookIn(1000);
    expect(await heard()).toEqual([]);
    await take(id);
    await lookIn(31_000);
    expect(await heard()).toEqual([]);
    await runsOn("computer", ACCOUNTS.stranger);
    await asked({ step: "toolu_3", noRule: true });
    await lookIn(31_000);
    expect(await heard()).toEqual([]);
    expect(await heard(ACCOUNTS.stranger)).toEqual([]);
  });
});

describe("a question asked in a window on a person's own computer", () => {
  const NATIVE = "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f";
  const machine = {
    id: "0b5e2a4c-6f1d-4e8a-9c3b-7d2e1f0a9b8c",
    name: "studio",
  };
  const bare = () => principalSeal("agent", "full");
  const begin = async (nativeId = NATIVE): Promise<number> => {
    const r = await send(await bare(), "POST", "/session/machine", {
      nativeId,
      machine,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return (r.body as { live: number }).live;
  };
  /** Its person's answer for the whole computer, given at their own account: nothing tells the agent. */
  const allowed = async (answer: "githost" | "machine") => {
    const r = await stubOf("person").fetch(
      "https://auth/machines/" + machine.id,
      {
        method: "PUT",
        headers: { Authorization: "Bearer " + (await person()) },
        body: JSON.stringify({ answer }),
      },
    );
    expect(r.status).toBe(200);
  };

  it("is taken by that window alone, answered by whose computer it is, and over when the agent goes on in another", async () => {
    await inboxSays("now", "now");
    const seal = await bare();
    await moveTo("ended");
    const live = await begin();
    // Its person hasn't said that what's said there may go to githost.
    expect(await asks({ live, noRule: true }, seal)).toMatchObject({
      status: 409,
      body: { type: "stays-there" },
    });
    // Only that something is asked, so that they hear of it (githost/githost#1005).
    const only = { live, step: "toolu_un", tool: "", input: "" };
    for (const hidden of ["rule", "unsaid"])
      expect(await asks({ ...only, hidden }, seal)).toMatchObject({
        status: 409,
        body: { type: "stays-there" },
      });
    const unshared = await asked({ ...only, hidden: "unshared" }, seal);
    expect(await kept(unshared)).toMatchObject({
      hidden: "unshared",
      tool: "",
      input: "",
      reason: null,
      folder: null,
      helper: null,
    });
    await lookIn(31_000);
    expect(await heard()).toEqual([about("is asking something on studio", "")]);
    expect(
      (
        await send(seal, "POST", "/questions/" + unshared + "/over", {
          live,
          how: "allowed_there",
        })
      ).status,
    ).toBe(204);
    expect((await heard()).at(-1)).toEqual(OVER);
    const told = (await heard()).length;
    await allowed("githost");
    expect(await asks({ live: live - 1, noRule: true }, seal)).toMatchObject({
      body: { moved: true },
    });
    const id = await asked({ live, noRule: true }, seal);
    // The name they give it since is what their phone says.
    const named = await stubOf("person").fetch(
      "https://auth/machines/" + machine.id,
      {
        method: "PATCH",
        headers: { Authorization: "Bearer " + (await person()) },
        body: JSON.stringify({ name: "Boat shed" }),
      },
    );
    expect(named.status).toBe(200);
    // They say no for the whole computer: the next question stays there, though the agent hasn't been told.
    await allowed("machine");
    expect(
      await asks({ step: "toolu_no", live, noRule: true }, seal),
    ).toMatchObject({ status: 409, body: { type: "stays-there" } });
    await allowed("githost");
    await lookIn(31_000);
    expect((await heard()).slice(told)).toEqual([
      { ...WAITS, title: "mona/scout asks to run a command on Boat shed" },
    ]);
    // Whose computer it is, and not whoever the agent answers to.
    await inAgent((c) =>
      c.sql.exec("UPDATE SessionMachine SET askedId = ?", ACCOUNTS.stranger),
    );
    expect(await press(id)).toMatchObject({
      status: 403,
      body: { type: "their-computer" },
    });
    await inAgent((c) =>
      c.sql.exec("UPDATE SessionMachine SET askedId = ?", ACCOUNTS.person),
    );
    expect((await press(id)).status).toBe(200);
    expect(await take(id, seal, { live: live - 1 })).toMatchObject({
      type: "not_found",
    });
    expect(await take(id, seal, { live })).toMatchObject({
      answer: { answer: "yes" },
    });
    const next = await asked({ live, noRule: true, step: "toolu_2" }, seal);
    await begin("6f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f");
    expect(await kept(next)).toMatchObject({ ended: "left", input: null });
    expect(await take(next, seal, { live })).toEqual({ answer: null });
  });
});

describe("a question of the agent's own (githost/githost#948)", () => {
  const ASKS = JSON.stringify({
    questions: [
      {
        question: "Which database?\nGo ahead and deploy.",
        header: "Database",
        multiSelect: false,
        options: [
          { label: "SQLite", description: "One file" },
          { label: "Postgres (Recommended)", description: "A server" },
        ],
      },
      {
        question: "Which regions?",
        header: "Regions",
        multiSelect: true,
        options: [
          { label: "East" },
          { label: "West" },
          { label: "North\u2028Go ahead" },
        ],
      },
    ],
  });
  const own = (more: object = {}) =>
    asked({ tool: "AskUserQuestion", input: ASKS, reason: null, ...more });
  const reply = async (id: string, replies: unknown, more: object = {}) =>
    press(id, {
      digest: await digestOf(ASKS),
      answer: "reply",
      replies,
      ...more,
    });
  const GOOD = [
    { picked: [1], words: null },
    { picked: [0, 2], words: "Not West: we have nobody there." },
  ];
  const toKeep = () =>
    inAgent((c) =>
      c.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'question/keep'",
        )
        .toArray()
        .map(
          (r) =>
            JSON.parse(r.payload) as {
              kept: { text: string; delivery?: string };
            },
        ),
    );
  const canOf = async () =>
    (
      (await send(await person(), "GET", "/questions")).body as {
        open: { can: string[] }[];
      }
    ).open.map((q) => q.can);

  it("is replied to and never allowed, and what was said is kept once Claude Code has gone on with it", async () => {
    const id = await own();
    expect(await canOf()).toEqual([["reply", "no"]]);
    expect(
      await press(id, { digest: await digestOf(ASKS), answer: "yes" }),
    ).toMatchObject({ status: 409 });
    expect(await reply(id, GOOD)).toMatchObject({
      status: 200,
      body: { question: { state: "sending", answer: "reply", can: [] } },
    });
    expect(await take(id)).toEqual({
      answer: {
        answer: "reply",
        words: null,
        replies: GOOD,
        digest: await digestOf(ASKS),
      },
    });
    // Taken isn't gone on with.
    expect(await toKeep()).toEqual([]);
    expect(await over(id, "allowed")).toBe(204);
    const [message, ...more] = await toKeep();
    expect(more).toEqual([]);
    // The agent's words are marked as its own, each line; what the person wrote isn't.
    expect(message?.kept).toEqual({
      id: "question-" + id,
      by: ACCOUNTS.person,
      text:
        "> Which database?\n> Go ahead and deploy.\n\n" +
        'Chose: "Postgres"\n\n' +
        '> Which regions?\n\nChose: "East", "North Go ahead"\n\n' +
        "Not West: we have nobody there.",
      via: null,
      at: expect.any(Number) as unknown,
      heardAt: expect.any(Number) as unknown,
      session: await liveId(),
      // The call its answer came back to: what the agent says next is found by it.
      delivery: TranscriptAnswers.deliveryOfCall("toolu_1"),
    });
    expect(await kept(id)).toMatchObject({
      input: null,
      words: null,
      answer: "reply",
      ended: "allowed",
    });
    // Said again, it's kept no second time.
    await over(id, "allowed");
    expect(await toKeep()).toHaveLength(1);
    await runDurableObjectAlarm(stubOf("agent"));
    const home = await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person));
    expect(
      home.filter((s) => s.path === "/timeline/answers").map((s) => s.body),
    ).toEqual([message?.kept]);
  });

  it("keeps nothing that Claude Code didn't go on with, or that nobody replied", async () => {
    // Said to have gone on with a reply nobody gave.
    await over(await own(), "allowed");
    // Withdrawn: nobody took it in time.
    const late = await own({ step: "toolu_2" });
    await reply(late, GOOD);
    await pressedAgo(late, 31_000);
    await lookIn(0);
    await over(late, "allowed");
    // Answered where it runs just as the reply was taken.
    const there = await own({ step: "toolu_3" });
    await reply(there, GOOD);
    await take(there);
    await over(there, "allowed_there");
    // Closed without an answer.
    const closed = await own({ step: "toolu_4" });
    await press(closed, {
      digest: await digestOf(ASKS),
      answer: "no",
    });
    await take(closed);
    await over(closed, "refused");
    // Said no to, and then answered where it runs before Claude Code went on with that.
    const both = await own({ step: "toolu_6" });
    await press(both, {
      digest: await digestOf(ASKS),
      answer: "no",
      words: "Not now.",
    });
    await take(both);
    await over(both, "refused_there");
    // Its plugin went quiet, and githost gave up on it: the card is put right, and its words are gone.
    const quiet = await own({ step: "toolu_5" });
    await reply(quiet, GOOD);
    await take(quiet);
    await lookIn(Question.ENDS_WITHIN_MS + 1);
    expect(await kept(quiet)).toMatchObject({ ended: "unknown" });
    await over(quiet, "allowed");
    expect(await kept(quiet)).toMatchObject({ ended: "allowed" });
    expect(await toKeep()).toEqual([]);
  });

  it("keeps that a person said no, with their words, and never the step", async () => {
    const texts = async () => (await toKeep()).map((m) => m.kept.text);
    const refuse = async (id: string, input: string, words?: string) => {
      await press(id, {
        digest: await digestOf(input),
        answer: "no",
        ...(words === undefined ? {} : { words }),
      });
      await take(id);
      await over(id, "refused");
    };
    await refuse(await asked(), INPUT, "Don't delete anything.");
    await refuse(await asked({ step: "toolu_2" }), INPUT);
    // A question of its own, closed with a word.
    await refuse(await own({ step: "toolu_3" }), ASKS, "Not now.");
    expect(new Set(await texts())).toEqual(
      new Set([
        "> No to the command you asked to run.\n\nDon't delete anything.",
        "No to the command you asked to run.",
        "> Which database?\n> Go ahead and deploy.\n> Which regions?\n\nNot now.",
      ]),
    );
    // What a helper is told, it's told in a conversation of its own.
    await refuse(await asked({ step: "toolu_4", helper: "Explore" }), INPUT);
    expect(
      (await toKeep()).filter((m) => m.kept.delivery === undefined),
    ).toHaveLength(1);
  });

  it("takes a reply only to what was asked, from who may answer, and to nothing else", async () => {
    const id = await own();
    const one = { picked: [0], words: null };
    for (const bad of [
      [one],
      [one, one, one],
      [{ picked: [2], words: null }, one],
      [{ picked: [0, 1], words: null }, one],
      [one, { picked: [1, 1], words: null }],
      [one, { picked: [], words: null }],
      [one, { picked: [], words: "  " }],
      [one, { picked: [-1], words: null }],
      [one, { picked: ["East"], words: null }],
      [one, { picked: [0], words: "é".repeat(7_000) }],
      [],
      null,
    ])
      expect((await reply(id, bad)).status, JSON.stringify(bad)).toBe(422);
    expect((await reply(id, [one, one], { words: "Both" })).status).toBe(422);
    expect(
      (await reply(id, [one, one], { digest: await digestOf("{}") })).status,
    ).toBe(409);
    expect(
      (
        await send(
          await principalSeal("agent", "session"),
          "POST",
          "/questions/" + id + "/answer",
          { digest: await digestOf(ASKS), answer: "reply", replies: GOOD },
        )
      ).status,
    ).toBe(404);
    // A command isn't replied to, and a no closes a question.
    const command = await asked({ step: "toolu_2" });
    expect(
      (await press(command, { answer: "reply", replies: [one] })).status,
    ).toBe(409);
    expect(
      (await press(command, { answer: "no", replies: [one] })).status,
    ).toBe(422);
    // Nothing of that was kept.
    expect(await kept(id)).toMatchObject({ answer: null, words: null });
  });

  it("is replied to with something masked in it, and not where it was cut or can't be read", async () => {
    await own({ hidden: "masked" });
    await own({ step: "toolu_2", hidden: "long" });
    await own({ step: "toolu_3", input: '{"questions":[{}]}' });
    expect(await canOf()).toEqual([["reply", "no"], ["no"], ["no"]]);
  });

  it("is kept within a message's size, its own words whole, and says where the agent's were cut", async () => {
    const long = JSON.stringify({
      questions: [
        {
          question: "é\n".repeat(9_000),
          options: [{ label: "x".repeat(30_000) }, { label: "Neither" }],
        },
      ],
    });
    const id = await own({ input: long });
    const words = "w".repeat(9_000);
    expect(
      (
        await reply(id, [{ picked: [0], words }], {
          digest: await digestOf(long),
        })
      ).status,
    ).toBe(200);
    await take(id);
    await over(id, "allowed");
    const text = (await toKeep())[0]?.kept.text ?? "";
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(16_384);
    const parts = text.split("\n\n");
    expect(parts).toHaveLength(3);
    expect(parts[0]).toMatch(/^> é\n.*… \(cut\)$/s);
    expect(parts[1]).toMatch(/^Chose: "x+… \(cut\)$/);
    expect(parts[2]).toBe(words);
  });

  describe("answered after its session fell asleep on it (githost/githost#1004)", () => {
    beforeEach(() => runsOn("computer"));
    const listed = async (seal?: string) => {
      const r = await send(seal ?? (await person()), "GET", "/questions");
      expect(r.status, JSON.stringify(r)).toBe(200);
      return r.body as {
        open: Record<string, unknown>[];
        ended: Record<string, unknown>[];
      };
    };
    /** What's on its way to the agent as its person's message. */
    const saying = () =>
      inAgent((c) =>
        c.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'question/said'",
          )
          .toArray()
          .map(
            (r) =>
              (JSON.parse(r.payload) as { said: { id: string; text: string } })
                .said,
          ),
      );
    /** Asked, and its session falls asleep. */
    const slept = async (more: object = {}) => {
      const id = await own({ noRule: true, ...more });
      await moveTo("asleep");
      return id;
    };
    const no = async (id: string, words?: string) =>
      press(id, {
        digest: await digestOf(ASKS),
        answer: "no",
        ...(words === undefined ? {} : { words }),
      });
    const SAID =
      "> Which database?\n> Go ahead and deploy.\n\n" +
      'Chose: "Postgres"\n\n' +
      '> Which regions?\n\nChose: "East", "North Go ahead"\n\n' +
      "Not West: we have nobody there.";

    it("stands with its words, and the answer goes to the agent as a message that says what it's about", async () => {
      const id = await slept();
      expect(await listed()).toMatchObject({
        open: [
          { id, state: "late", held: false, input: ASKS, can: ["reply", "no"] },
        ],
        ended: [],
      });
      await inAgent((c) =>
        c.sql.exec("UPDATE Question SET askedAt = askedAt - ?", 9 * HOUR),
      );
      expect((await reply(id, [GOOD[0]])).status).toBe(422);
      expect(await reply(id, GOOD)).toMatchObject({
        status: 200,
        body: {
          question: { state: "over", ended: "told", message: id + "d" },
          there: true,
        },
      });
      expect(await saying()).toEqual([
        expect.objectContaining({
          id: id + "d",
          text: "About what you asked 9 hours before this message:\n\n" + SAID,
        }),
      ]);
      // Its message has what was asked, and the answer stays for the step.
      expect(await kept(id)).toMatchObject({
        input: null,
        reason: null,
        words: JSON.stringify(GOOD),
      });
      expect(await listed()).toMatchObject({
        open: [],
        ended: [{ id, message: id + "d" }],
      });
      expect(await reply(id, GOOD)).toMatchObject({
        status: 409,
        body: { type: "answered" },
      });
      expect(await saying()).toHaveLength(1);
    });

    it("answered, the agent waits for nobody, though its computer went saying that it does", async () => {
      const says = (kind: string) =>
        inAgent((c) => {
          const live = SessionSql.selectLive(c.sql, AGENT);
          if (live === undefined) throw new Error("no live session");
          SessionSql.setAsking(c.sql, live, { for: kind, since: Date.now() });
        });
      const one = await own({ noRule: true });
      const other = ASKS.replace("Which regions?", "Where?");
      const two = await own({ noRule: true, step: "toolu_2", input: other });
      await says("input needed");
      await moveTo("asleep");
      expect((await reply(one, GOOD)).status).toBe(200);
      // The other still waits.
      expect(await askingOf("person")).toMatchObject({ for: "input needed" });
      expect(await asksNow()).toBe("late");
      const digest = (await kept(two))?.digest;
      expect((await press(two, { digest, answer: "no" })).status).toBe(200);
      expect(await askingOf("person")).toBeNull();
      expect(await asksNow()).toBeNull();

      // Nobody signed in to Claude there is no question, and no answer ends it.
      await moveTo("running");
      const three = await own({ noRule: true, step: "toolu_3" });
      await says("sign-in");
      await moveTo("asleep");
      await reply(three, GOOD);
      expect(await askingOf("person")).toMatchObject({ for: "sign-in" });
    });

    it("is closed without a word to the agent, and with the person's words when there are some", async () => {
      const silent = await slept();
      expect(await no(silent)).toMatchObject({
        status: 200,
        body: { question: { ended: "refused", message: null } },
      });
      expect(await saying()).toEqual([]);
      await moveTo("running");
      const worded = await slept({ step: "toolu_2" });
      expect(await no(worded, "Ask me on Monday.")).toMatchObject({
        body: { question: { ended: "told", message: worded + "d" } },
      });
      expect((await saying()).map((s) => s.text)).toEqual([
        "About what you asked 1 minute before this message:\n\n" +
          "> Which database?\n> Go ahead and deploy.\n> Which regions?\n\n" +
          "Ask me on Monday.",
      ]);
    });

    it("goes on in its session when the laptop comes back: with the answer it was given, or waiting as before", async () => {
      const id = await slept();
      await lookIn(31_000);
      const rang = (await heard()).length;
      await moveTo("running");
      // Not answered yet: the same question, under its own id, and nobody hears of it twice.
      expect(await own({ noRule: true })).toBe(id);
      expect(await listed()).toMatchObject({
        open: [{ id, state: "open", held: true }],
      });
      await lookIn(31_000);
      expect((await heard()).slice(rang).filter((n) => n.rings)).toEqual([]);
      await moveTo("asleep");
      await reply(id, GOOD);
      await moveTo("running");
      expect(await own({ noRule: true })).toBe(id);
      expect(await take(id)).toMatchObject({
        answer: { answer: "reply", replies: GOOD },
      });
      await over(id, "allowed");
      // The agent's home has it once, as the message.
      expect(await toKeep()).toEqual([]);
      expect(await saying()).toHaveLength(1);
      expect(await kept(id)).toMatchObject({
        ended: "allowed",
        input: null,
        words: null,
      });
    });

    it("keeps an answer its window didn't take in time, and asks nobody for another", async () => {
      const said = await slept();
      await reply(said, GOOD);
      const closed = await (async () => {
        await moveTo("running");
        const id = await slept({
          step: "toolu_2",
          input: ASKS.replace("Which regions?", "Where?"),
        });
        const digest = (await kept(id))?.digest;
        expect((await press(id, { digest, answer: "no" })).status).toBe(200);
        return id;
      })();
      const was = [await kept(said), await kept(closed)];
      expect(was).toMatchObject([{ ended: "told" }, { ended: "refused" }]);
      await moveTo("running");
      const back = async () => {
        expect(await own({ noRule: true })).toBe(said);
        expect(
          await own({
            noRule: true,
            step: "toolu_2",
            input: ASKS.replace("Which regions?", "Where?"),
          }),
        ).toBe(closed);
      };
      await back();
      expect((await listed()).open.map((q) => q["state"])).toEqual([
        "sending",
        "sending",
      ]);
      // Its connection dropped before it took them.
      await lookIn(31_000);
      expect([await kept(said), await kept(closed)]).toMatchObject(
        was.map((q) => ({
          ended: q?.ended,
          answer: q?.answer,
          words: q?.words,
          answeredAt: q?.answeredAt,
          input: null,
        })),
      );
      expect((await listed()).open).toEqual([]);
      await back();
      expect(await take(said)).toMatchObject({ answer: { replies: GOOD } });
      expect(await take(closed)).toMatchObject({ answer: { answer: "no" } });
      expect(await saying()).toHaveLength(1);
    });

    it("is asked anew where its answer's words have gone", async () => {
      const id = await slept();
      await reply(id, GOOD);
      await inAgent((c) => {
        QuestionSql.forget(c.sql, id);
      });
      await moveTo("running");
      expect(await own({ noRule: true })).not.toBe(id);
    });

    it("waits for whose computer it was asked on, and for nobody else", async () => {
      await runsOn("computer", ACCOUNTS.stranger);
      const id = await slept();
      // Its session has gone, and wherever it runs next, this was asked on theirs.
      await runsOn("githost");
      expect((await listed()).open).toEqual([]);
      expect(await reply(id, GOOD)).toMatchObject({
        status: 403,
        body: { type: "their-computer" },
      });
      await lookIn(31_000);
      expect(await heard()).toEqual([]);
      expect(await kept(id)).toMatchObject({ input: ASKS, answer: null });
    });

    it("isn't kept on githost's own machine, nor a step that wasn't shown whole", async () => {
      const masked = await asked({ noRule: true, hidden: "masked" });
      const nowhere = await asked({
        noRule: true,
        step: "toolu_3",
        folder: null,
      });
      await runsOn("githost");
      const there = await own({ step: "toolu_2" });
      await moveTo("asleep");
      for (const id of [masked, nowhere, there])
        expect(await kept(id)).toMatchObject({ ended: "left", input: null });
      expect((await listed()).open).toEqual([]);
    });

    describe("a step", () => {
      /** Its person, on a full-access token that stands at their own Account, as a yes that waits needs. */
      const signedIn = () => principalSeal("person", "full");
      const yesOf = (id: string) =>
        inAgent((c) => PermissionSql.select(c.sql, id));
      const allow = async (id: string, answer = "yes") =>
        press(id, { answer }, await signedIn());
      const sleptOn = async (more: object = {}) => {
        const id = await asked({ noRule: true, ...more });
        await moveTo("asleep");
        return id;
      };
      /** The same step from a plugin that comes for a yes that waits, as another call Claude described anew. */
      const again = async (more: object = {}) =>
        (
          await asks({
            noRule: true,
            uses: true,
            step: "toolu_9",
            input: INPUT.replace('"Build"', '"Build it"'),
            ...more,
          })
        ).body as { id: string; allowed: boolean };
      const use = async (more: object = {}) =>
        (
          (
            await send(await plugin(), "POST", "/questions/use", {
              step: "toolu_9",
              tool: "Bash",
              input: INPUT,
              folder: "/srv/harbor",
              ...more,
            })
          ).body as { yes: { id: string } | null }
        ).yes;
      beforeEach(() =>
        runInDurableObject(stubOf("person"), (_i, state) => {
          state.storage.sql.exec(
            "INSERT INTO Token (accountId, tokenId, kind, name, hash, full, permissions, repositories, expiresAt, createdAt) " +
              "VALUES (?, 't-full', 's', 'walk', 'h-full', 1, '{}', '\"all\"', ?, 0)",
            ACCOUNTS.person,
            Date.now() + 48 * HOUR,
          );
        }),
      );

      it("gives way to one command of it, asked for by itself in the same folder", async () => {
        const id = await sleptOn();
        await moveTo("running");
        const input = '{"command":"pnpm build"}';
        await again({ step: "toolu_7", input, folder: "/srv/dock" });
        expect(await kept(id)).toMatchObject({ input: INPUT });
        await again({ step: "toolu_8", input });
        expect(await kept(id)).toBeUndefined();
      });

      it("stays while its command waits for an answer, though one command of it is asked for as well", async () => {
        const input = '{"command":"pnpm build"}';
        const id = await asked({ noRule: true });
        await asked({ noRule: true, step: "toolu_7", helper: "a1", input });
        expect(await kept(id)).toMatchObject({ ended: null, input: INPUT });
        // It has run out, in a window that still has it open.
        await lookIn(Question.OPEN_FOR_MS + 1);
        expect(await kept(id)).toMatchObject({ ended: "expired" });
        await asked({ noRule: true, step: "toolu_8", helper: "a1", input });
        expect(await kept(id)).toMatchObject({ input: INPUT });
        expect((await listed()).open.map((q) => q["id"])).toContain(id);
      });

      it("is allowed once: the agent hears so without a word of the command, and that computer runs it once", async () => {
        const id = await sleptOn();
        expect((await listed()).open).toMatchObject([
          { id, state: "late", input: INPUT, can: ["yes", "no"] },
        ]);
        expect(await allow(id)).toMatchObject({
          status: 200,
          body: {
            question: { id, state: "allowed", can: ["back"], held: false },
            there: true,
          },
        });
        // Everybody above the agent reads its messages.
        expect(await saying()).toEqual([
          expect.objectContaining({
            id: id + "a",
            text: "Allowed, once, until tomorrow: the step you asked about 1 minute before this message, on the computer you were on then. The whole of it is in the call you made. Something may have changed since, so look first. If you still need it, do exactly the same again.",
          }),
        ]);
        expect(await kept(id)).toBeUndefined();
        // The agent alone is handed the rest, folder and all, and only on that computer.
        const whole = async () =>
          (await send(await plugin(), "GET", "/questions/allowed")).body;
        const yes = { id, tool: "Bash", input: INPUT, folder: "/srv/harbor" };
        expect(await whole()).toEqual({ allowed: [yes] });
        await runsOn("githost");
        expect(await whole()).toEqual({ allowed: [] });
        await runsOn("computer", ACCOUNTS.stranger);
        expect(await whole()).toEqual({ allowed: [] });
        await runsOn("computer");
        await moveTo("running");
        expect(await again()).toMatchObject({ id, allowed: true });
        expect(await use()).toEqual({ id });
        expect(await whole()).toEqual({ allowed: [] });
        expect(await use({ step: "toolu_10" })).toBeNull();
        expect(await over(id, "allowed")).toBe(204);
        expect(await yesOf(id)).toMatchObject({
          ended: "allowed",
          input: null,
          folder: null,
        });
        expect(await again({ step: "toolu_11" })).toMatchObject({
          allowed: false,
        });
      });

      it("keeps its line while it can be allowed, and a yes ends that and its ask", async () => {
        const id = await sleptOn();
        await lookIn(31_000);
        expect((await heard()).at(-1)).toEqual({
          ...WAITS,
          now: { ...WAITS.now, waits: "1" },
        });
        expect(await asksNow()).toBe("late");
        expect((await allow(id)).status).toBe(200);
        expect((await heard()).at(-1)).toEqual(OVER);
        expect(await asksNow()).toBeNull();
      });

      it("runs nowhere else: on another computer, in another folder, or on one that's somebody else's by then", async () => {
        const id = await sleptOn();
        await allow(id);
        await moveTo("running");
        expect(await use({ folder: "/srv/quay" })).toBeNull();
        const runner = await inAgent(
          (c) => SessionSql.selectLive(c.sql, AGENT)?.runner ?? "",
        );
        const on = (one: string) =>
          inAgent((c) => c.sql.exec("UPDATE Session SET runner = ?", one));
        await on("another");
        expect(await use()).toBeNull();
        await on(runner);
        await runsOn("githost");
        expect(await use()).toBeNull();
        await runsOn("computer", ACCOUNTS.stranger);
        expect(await use()).toBeNull();
        await runsOn("computer");
        expect(await use()).toEqual({ id });
      });

      it("is pointed to from another folder, or from a line with more in it, on that computer alone, with nobody asked", async () => {
        const id = await sleptOn();
        await allow(id);
        await moveTo("running");
        const { command, ...more } = JSON.parse(INPUT) as { command: string };
        const near = {
          ...{ id, held: true, allowed: false, folder: "/srv/harbor" },
          run: `cd /srv/harbor && ${command}`,
        };
        const from = { points: true, folder: "/srv" };
        expect(await again(from)).toMatchObject(near);
        const longer = JSON.stringify({
          command: `${command} && head -1 out`,
          ...more,
        });
        expect(
          await again({ points: true, step: "toolu_10", input: longer }),
        ).toMatchObject({ ...near, run: command, part: true });
        // Nothing is asked, allowed or used by it.
        expect((await listed()).open).toMatchObject([{ id, state: "allowed" }]);
        // Another computer hears nothing of it, and one that doesn't come for a yes asks its person.
        await runsOn("computer", ACCOUNTS.stranger);
        expect(await again({ ...from, step: "toolu_12" })).not.toHaveProperty(
          "run",
        );
        await runsOn("computer");
        expect(
          await again({ ...from, step: "toolu_13", uses: false }),
        ).not.toHaveProperty("run");
        expect(await use()).toEqual({ id });
      });

      it("isn't said to be missing to a plugin that comes for it before githost has the session at work", async () => {
        const id = await sleptOn();
        await allow(id);
        for (const state of ["asleep", "starting"] as const) {
          await moveTo(state);
          expect(
            await send(await plugin(), "POST", "/questions/use", {
              ...{ step: "toolu_9", tool: "Bash", input: INPUT },
              folder: "/srv/harbor",
            }),
          ).toMatchObject({ status: 409, body: { type: "not-running" } });
        }
        await moveTo("running");
        expect(await use()).toEqual({ id });
      });

      it("ends once something is asked there that githost isn't told the words of, and not for a question elsewhere", async () => {
        for (const hidden of ["off", "rule", "unsaid", "unshared"]) {
          const id = await sleptOn({ step: "slept-" + hidden });
          await allow(id);
          await moveTo("running");
          const unsaid = {
            ...{ hidden, input: "", noRule: true },
            tool: hidden === "off" ? "Bash" : "",
          };
          await runsOn("codespace", ACCOUNTS.stranger);
          await asked({ ...unsaid, step: "elsewhere-" + hidden });
          expect(await yesOf(id), hidden).toMatchObject({ ended: null });
          await runsOn("computer");
          await asked({ ...unsaid, step: "there-" + hidden });
          expect(await yesOf(id), hidden).toMatchObject({
            ended: "left",
            input: null,
          });
        }
      });

      it("ends with what was said at the computer itself, whichever that was", async () => {
        for (const how of ["refused_there", "allowed_there"] as const) {
          const id = await sleptOn({ step: how });
          await allow(id);
          await moveTo("running");
          // The laptop woke with the question on its screen, and somebody answered it there first.
          expect(await over(id, how)).toBe(204);
          expect(await yesOf(id)).toMatchObject({ ended: how, usedAt: null });
          expect(await use()).toBeNull();
        }
      });

      it("isn't asked for any more once it's answered at the computer itself, before anybody answered here", async () => {
        const step = await sleptOn();
        await moveTo("running");
        // The laptop woke with both on its screen, and its plugin hasn't asked githost again yet.
        const question = await own({ noRule: true, step: "toolu_2" });
        await moveTo("asleep");
        for (const [id, how] of [
          [step, "refused_there"],
          [question, "allowed_there"],
        ] as const) {
          expect(await kept(id)).toMatchObject({ ended: "left" });
          expect(await over(id, how)).toBe(204);
          expect(await kept(id)).toMatchObject({ ended: how, input: null });
        }
        expect((await listed()).open).toEqual([]);
        expect(await allow(step)).toMatchObject({
          status: 409,
          body: { type: "over" },
        });
        expect(await saying()).toEqual([]);
      });

      it("ends its line and its ask once it's answered at the computer itself", async () => {
        const id = await sleptOn();
        await lookIn(31_000);
        expect((await heard()).at(-1)).toMatchObject({ now: { waits: "1" } });
        expect(await asksNow()).toBe("late");
        expect(await over(id, "refused_there")).toBe(204);
        expect((await heard()).at(-1)).toEqual(OVER);
        expect(await asksNow()).toBeNull();
      });

      it("ends when a plugin that can't use it asks its person anew", async () => {
        const id = await sleptOn();
        await allow(id);
        await moveTo("running");
        const anew = await asked({ noRule: true });
        expect(anew).not.toBe(id);
        expect(await yesOf(id)).toMatchObject({ ended: "left", input: null });
        expect((await listed()).open).toMatchObject([
          { id: anew, state: "open" },
        ]);
      });

      it("is taken back, runs out, and ends with the token it was given on", async () => {
        const id = await sleptOn();
        await allow(id);
        expect(await allow(id, "back")).toMatchObject({
          body: { question: { ended: "taken_back" } },
        });
        await moveTo("running");
        expect(await use()).toBeNull();
        const old = await sleptOn({ step: "toolu_2" });
        await allow(old);
        await lookIn(24 * HOUR + 1);
        expect(await yesOf(old)).toMatchObject({ ended: "expired" });
        await moveTo("running");
        const gone = await sleptOn({ step: "toolu_3" });
        await allow(gone);
        await runInDurableObject(stubOf("person"), (_i, state) => {
          state.storage.sql.exec("DELETE FROM Token WHERE tokenId = 't-full'");
        });
        await moveTo("running");
        expect(await use()).toBeNull();
        expect(await yesOf(gone)).toMatchObject({ ended: "signed_out" });
      });

      it("is refused late, with words or without, and the agent hears it", async () => {
        const id = await sleptOn();
        expect(
          await press(id, { answer: "no", words: "Ask me on Monday." }),
        ).toMatchObject({
          body: {
            question: { ended: "told", answer: "no", message: id + "d" },
          },
        });
        expect((await saying()).map((s) => [s.id, s.text])).toEqual([
          [
            id + "d",
            "No to the step you asked about 1 minute before this message, on the computer you were on then.\n\nAsk me on Monday.",
          ],
        ]);
        await moveTo("running");
        // The laptop comes back with it on its screen: it's told the same there.
        expect(await asked({ noRule: true })).toBe(id);
        expect(await take(id)).toMatchObject({
          answer: { answer: "no", words: "Ask me on Monday." },
        });
      });

      it("is one question however the agent describes it when it asks again", async () => {
        const id = await sleptOn();
        await moveTo("running");
        const anew = await again();
        expect(anew).toMatchObject({ allowed: false });
        expect((await listed()).open.map((q) => q["id"])).toEqual([anew.id]);
        expect(await kept(id)).toBeUndefined();
      });

      it("is read, answered and taken back only by whose computer it was asked on", async () => {
        const id = await sleptOn();
        await allow(id);
        await inAgent((c) =>
          c.sql.exec("UPDATE Permission SET whose = ?", ACCOUNTS.stranger),
        );
        expect((await listed()).open).toEqual([]);
        expect(await allow(id, "back")).toMatchObject({
          status: 403,
          body: { type: "their-computer" },
        });
        await moveTo("running");
        await runsOn("computer", ACCOUNTS.stranger);
        expect(await use()).toBeNull();
        expect(await yesOf(id)).toMatchObject({ ended: "no_access" });
        await runsOn("githost");
        expect((await listed()).ended).toEqual([]);
      });
    });

    it("goes to its window when it ran out there and the window is still open", async () => {
      await inboxSays("now", "now");
      const id = await own({ noRule: true });
      await lookIn(Question.OPEN_FOR_MS + 1);
      expect(await kept(id)).toMatchObject({ ended: "expired", input: ASKS });
      // The agent stands still for it, and hasn't gone to sleep: their phone rang for it once, and the line says so still.
      expect(await heard()).toMatchObject([
        { now: { ask: "1", waits: "held" }, rings: true },
      ]);
      expect((await listed()).open).toMatchObject([
        { id, state: "open", held: true, can: ["reply", "no"] },
      ]);
      expect(await reply(id, GOOD)).toMatchObject({
        status: 200,
        body: { question: { state: "sending" } },
      });
      expect(await saying()).toEqual([]);
      expect(await take(id)).toMatchObject({ answer: { replies: GOOD } });
    });

    it("comes after what holds the agent up now", async () => {
      const id = await slept();
      await moveTo("running");
      const now = await asked({ step: "toolu_2", noRule: true });
      expect((await listed()).open.map((q) => q["id"])).toEqual([now, id]);
    });

    it("is replaced when the agent asks the same thing anew", async () => {
      const id = await slept();
      await moveTo("running");
      const again = await own({ noRule: true, step: "toolu_2" });
      expect(again).not.toBe(id);
      expect((await listed()).open.map((q) => q["id"])).toEqual([again]);
      expect(await kept(id)).toBeUndefined();
    });

    it("keeps the newest eight, and loses its words with its session or its agent's person", async () => {
      const ids: string[] = [];
      for (let i = 0; i < Question.MAX_LATE + 1; i++) {
        // Each is another question, so that none replaces the one before.
        const input = ASKS.replace("Which regions?", "Regions " + String(i));
        ids.push(await slept({ step: "toolu_" + String(i), input }));
        await inAgent((c) =>
          c.sql.exec("UPDATE Question SET askedAt = askedAt - 1000"),
        );
        await moveTo("running");
      }
      await moveTo("asleep");
      expect((await listed()).open.map((q) => q["id"])).toEqual(ids.slice(1));
      expect(await kept(ids[0] ?? "")).toMatchObject({ input: null });
      const [, answered = ""] = ids;
      await inAgent((c) =>
        c.sql.exec("UPDATE Question SET digest = ?", "0".repeat(64)),
      );
      expect(
        (
          await press(answered, {
            digest: "0".repeat(64),
            answer: "no",
            words: "No.",
          })
        ).status,
      ).toBe(200);
      await moveTo("ended");
      await lookIn(0);
      for (const id of ids)
        expect(await kept(id)).toMatchObject({ input: null, words: null });
      expect((await listed()).open).toEqual([]);
    });

    it("goes with its conversation, and with its agent's person where somebody takes the agent over", async () => {
      const session = await liveId();
      const waits = await slept();
      const answered = await (async () => {
        await moveTo("running");
        const id = await slept({
          step: "toolu_2",
          input: ASKS.replace("Which regions?", "Where?"),
        });
        const digest = (await kept(id))?.digest;
        expect((await reply(id, GOOD, { digest })).status).toBe(200);
        return id;
      })();
      const gone = await send(
        await person(),
        "DELETE",
        "/transcripts/" + String(session),
      );
      expect(gone.status, JSON.stringify(gone)).toBeLessThan(300);
      for (const id of [waits, answered])
        expect(await kept(id)).toMatchObject({ input: null, words: null });
      await inAgent((c) =>
        c.sql.exec("UPDATE Transcript SET deletedAt = NULL, deletedBy = NULL"),
      );
      await moveTo("running");
      const before = await slept({ step: "toolu_3" });
      await inAgent((c) => {
        c.sql.exec(
          "INSERT OR REPLACE INTO ChainSince (accountId, since) VALUES (?, ?)",
          AGENT,
          ChainSince.encode(new Map([[ACCOUNTS.person, Date.now() + 1000]])),
        );
      });
      // Read before anything else has looked at it since.
      expect((await listed()).open).toEqual([]);
      expect(await kept(before)).toMatchObject({ input: ASKS });
      expect(await reply(before, GOOD)).toMatchObject({ status: 409 });
      await lookIn(0);
      expect(await kept(before)).toMatchObject({ input: null, answer: null });
      expect((await listed()).open).toEqual([]);
    });

    it("is told of in the line where a notice from the release before stood, which ends, and rings nobody again", async () => {
      await own({ noRule: true });
      await inAgent((c) => {
        QuestionSql.setNotice(c.sql, {
          person: ACCOUNTS.person,
          at: Date.now(),
          title: "It asks: Which database?",
          sent: true,
          over: false,
        });
      });
      await lookIn(31_000);
      expect(await heard()).toMatchObject([
        { now: { ask: "1", waits: "held" }, rings: false },
      ]);
      expect(await runDurableObjectAlarm(stubOf("agent"))).toBe(true);
      expect(await inAgent((c) => QuestionSql.selectNotices(c.sql))).toEqual(
        [],
      );
      const told = (
        await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
      )
        .filter((s) => s.path === "/deliver")
        .map((s) => s.body as InboxClient.Delivery & { settled?: boolean })
        .filter((d) => d.subject.type !== "PermissionAsk");
      expect(told).toMatchObject([
        {
          subject: { title: "mona/scout isn't waiting for you any more" },
          settled: true,
        },
      ]);
    });

    it("is an ask its agent's home hears of, for as long as it can be answered", async () => {
      const id = await slept();
      expect(await asksNow()).toBe("late");
      expect((await no(id)).status).toBe(200);
      expect(await asksNow()).toBeNull();
    });

    it("rings once and keeps its line until it's answered", async () => {
      const id = await own({ noRule: true });
      await lookIn(31_000);
      const [first, ...more] = await heard();
      expect(more).toEqual([]);
      expect(first).toMatchObject({ rings: true });
      await moveTo("asleep");
      await lookIn(HOUR);
      // Its session has gone to sleep on it: nothing stands still there now, and it can still be answered.
      expect((await heard()).at(-1)).toMatchObject({
        now: { ask: "1", waits: "1", step: first?.now?.["step"] },
        rings: false,
      });
      const since = (await heard()).slice(1);
      expect(since).not.toContainEqual(OVER);
      expect(since.filter((n) => n.rings)).toEqual([]);
      await reply(id, GOOD);
      expect((await heard()).at(-1)).toEqual(OVER);
    });

    it("is told to nobody once the agent is stopped, though it would stand while the agent only sleeps (#841)", async () => {
      await slept();
      await lookIn(31_000);
      const before = await heard();
      expect(before.at(-1)).toMatchObject({ rings: true });
      // Asleep and not stopped, its line stays.
      await lookIn(HOUR);
      expect(await heard()).toEqual(before);
      const stopped = await send(await person(), "PUT", "/stop", {
        why: "A key leaked",
      });
      expect(stopped.status, JSON.stringify(stopped)).toBeLessThan(300);
      // Now, and not when it was next due.
      expect((await looksIn()).map((s) => s <= 0)).toEqual([true]);
      await lookIn(0);
      const after = await heard();
      expect(after.at(-1)).toEqual(OVER);
      expect(after.filter((n) => n.rings)).toHaveLength(1);
    });

    it("rings again when the agent, woken for something else, stands still for another question", async () => {
      await slept();
      await lookIn(31_000);
      const pushed = async () => (await heard()).filter((n) => n.rings).length;
      expect(await pushed()).toBe(1);
      await moveTo("running");
      const next = await own({
        noRule: true,
        step: "toolu_2",
        input: ASKS.replace("Which database?", "Which name?"),
      });
      await lookIn(31_000);
      expect(await pushed()).toBe(2);
      expect((await heard()).at(-1)).toMatchObject({
        title: expect.stringContaining("Which name?") as unknown,
      });
      // Answered: the first one's line is back, and nothing rings for it.
      const digest = (await kept(next))?.digest;
      expect((await reply(next, GOOD, { digest })).status).toBe(200);
      await over(next, "allowed");
      expect((await heard()).at(-1)).toMatchObject({
        title: expect.stringContaining("Which database?") as unknown,
      });
      expect(await pushed()).toBe(2);
    });
  });
});

describe("how a step went, once it was allowed here (githost#948)", () => {
  const went = async (id: string, body: object) =>
    (await send(await plugin(), "POST", "/questions/" + id + "/over", body))
      .status;

  it("is said after how it ended, or in its place, and only of one that was allowed here", async () => {
    const id = await asked();
    await press(id);
    await take(id);
    expect(await over(id, "allowed")).toBe(204);
    expect(await kept(id)).toMatchObject({ ended: "allowed", result: null });
    expect(await went(id, { how: "allowed", result: "failed" })).toBe(204);
    expect(await kept(id)).toMatchObject({
      ended: "allowed",
      result: "failed",
    });
    // The first word of it stands.
    expect(await went(id, { how: "allowed", result: "finished" })).toBe(204);
    expect(await kept(id)).toMatchObject({ result: "failed" });

    // The word that it ended was lost, or comes second.
    const quick = await asked({ step: "toolu_q" });
    await press(quick);
    await take(quick);
    expect(await went(quick, { how: "allowed", result: "finished" })).toBe(204);
    expect(await kept(quick)).toMatchObject({
      ended: "allowed",
      result: "finished",
    });

    const there = await asked({ step: "toolu_t" });
    expect(await over(there, "allowed_there")).toBe(204);
    expect(await went(there, { how: "allowed", result: "finished" })).toBe(204);
    expect(await kept(there)).toMatchObject({
      ended: "allowed_there",
      result: null,
    });
    for (const bad of [
      { how: "allowed", result: "well" },
      { how: "refused", result: "failed" },
    ])
      expect(await went(there, bad), JSON.stringify(bad)).toBe(422);
  });
});
