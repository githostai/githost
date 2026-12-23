// The timers an agent set itself (githost/githost#861): each is said to it once where no Claude Code was there to
// run it, never where one was, and a repeating one goes on until the agent deletes it.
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
import * as SessionSql from "../../src/session/session-sql.ts";
import * as Timer from "../../src/timer/timer.ts";
import * as TimerOps from "../../src/timer/timer-ops.ts";
import * as TimerSql from "../../src/timer/timer-sql.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { makeWorld, principalSeal, storeRunner, stubOf } from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const HOUR = 3_600_000;

async function inAgent<T>(run: (c: Account.Context) => T): Promise<T> {
  return await runInDurableObject(stubOf("agent"), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("no context");
    const context = instance.view(reads(env.directory), reads(env.signin));
    if (context === undefined) throw new Error("no context");
    return run(context);
  });
}

async function put(
  body: object,
  as: "agent" | "person" = "agent",
  // The session its token is of, as a runner's is.
  session: string | null = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf("agent").fetch("https://auth/timers", {
    method: "PUT",
    headers: {
      Authorization:
        "Bearer " + (await principalSeal(as, "session", false, session)),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const timer = (more: Partial<Timer.Listed> = {}): Timer.Listed => ({
  id: "one",
  words: "Read the tide tables.",
  cron: "0 17 22 12 *",
  every: "Dec 22 at 5:00 PM",
  repeats: false,
  dueAt: Date.now() + HOUR,
  ...more,
});
const hourly = (more: Partial<Timer.Listed> = {}): Timer.Listed =>
  timer({
    id: "hourly",
    cron: "53 * * * *",
    every: "Every hour",
    repeats: true,
    ...more,
  });
const liveId = () =>
  inAgent((c) => SessionSql.selectLive(c.sql, AGENT)?.id ?? null);
const runsOn = (place: string | null) =>
  inAgent((c) => c.sql.exec("UPDATE Session SET place = ?", place));
/** What a Claude Code process says it holds, in the session a runner started. */
const holds = async (
  process: string,
  timers: readonly Timer.Listed[],
  gone: readonly string[] = [],
) => {
  return await put({ process, timers, gone }, "agent", await liveId());
};

const kept = () => inAgent((c) => TimerSql.selectAll(c.sql));
/** What it was said, each a message to itself waiting to go to its Inbox. */
const said = () =>
  inAgent((c) =>
    c.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = 'goal/message' ORDER BY messageId",
      )
      .toArray()
      .map((r): unknown => JSON.parse(r.payload)),
  );
/** timer/look runs at `at`: its own message is off the queue by then. */
const look = (at: number) =>
  inAgent((c) => {
    c.sql.exec("DELETE FROM actor_queue WHERE type = 'timer/look'");
    TimerOps.look(c, at);
  });
const looksAt = () =>
  inAgent((c) =>
    c.sql
      .exec<{ scheduled: number }>(
        "SELECT scheduled FROM actor_queue WHERE type = 'timer/look'",
      )
      .toArray()
      .map((r) => r.scheduled),
  );
const moveTo = (state: "running" | "asleep", at: number) =>
  inAgent((c) => {
    const session = SessionSql.selectLive(c.sql, AGENT);
    if (session === undefined) throw new Error("no live session");
    SessionSql.move(c.sql, session, state, at, {});
    if (state === "asleep") TimerOps.lookAfter(c, session.id, at);
  });
/** The person the agent answers to took it over at `at`. */
const takenOver = (at: number) =>
  inAgent((c) =>
    c.sql.exec(
      "INSERT OR REPLACE INTO ChainSince (accountId, since) VALUES (?, ?)",
      AGENT,
      ChainSince.encode(new Map([[ACCOUNTS.person, at]])),
    ),
  );

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  const answer = await stubOf("agent").fetch("https://auth/session", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      runner: null,
      goal: null,
      message: null,
      fresh: false,
      resume: false,
    }),
  });
  expect(answer.status).toBe(202);
  await runDurableObjectAlarm(stubOf("agent"));
  await moveTo("running", Date.now() - HOUR);
  await runsOn("githost");
});

describe("an agent's own timers", () => {
  it("says a one-time timer due while the agent sleeps, once, with its words whole", async () => {
    const words = "Read the tide tables.\n" + "x".repeat(5000) + "\nEnd.";
    const t = timer({ words });
    expect(await holds("p1", [t])).toEqual({
      status: 200,
      body: { moved: false, restore: [], refused: [], wakes: true },
    });
    expect(await looksAt()).toEqual([t.dueAt]);
    await moveTo("asleep", Date.now());
    await look(t.dueAt - 1);
    expect(await said()).toEqual([]);
    await look(t.dueAt);
    await look(t.dueAt + HOUR);
    expect(await said()).toEqual([
      expect.objectContaining({
        to: AGENT,
        from: AGENT,
        at: t.dueAt,
        text: expect.stringContaining(words) as unknown,
      }),
    ]);
    expect(await kept()).toEqual([]);
  });

  it("leaves one to the Claude Code that holds it, and says it if that goes to sleep first", async () => {
    const t = timer();
    await holds("p1", [t]);
    await look(t.dueAt);
    expect(await said()).toEqual([]);
    expect(await kept()).toHaveLength(1);
    // Asleep before it ran: the move asks for a look, which says it.
    await moveTo("asleep", t.dueAt + 1000);
    expect(await looksAt()).toEqual([t.dueAt + 1000]);
    await look(t.dueAt + 1000);
    expect(await said()).toHaveLength(1);
  });

  it("gives an agent that just woke a moment to say what it holds, then says what it doesn't", async () => {
    const t = timer({ dueAt: Date.now() + 1000 });
    await holds("p1", [t]);
    await moveTo("asleep", Date.now());
    await moveTo("running", t.dueAt - 500);
    await look(t.dueAt);
    expect(await said()).toEqual([]);
    expect(await looksAt()).toEqual([t.dueAt - 500 + Timer.GRACE_MS]);
    await look(t.dueAt - 500 + Timer.GRACE_MS);
    expect(await said()).toHaveLength(1);
  });

  it("says nothing of one that ran, or that the agent deleted", async () => {
    const [ran, deleted] = [timer(), timer({ id: "two" })];
    await holds("p1", [ran, deleted]);
    await holds("p1", [deleted]);
    // Deleted in a later process, before that one's first list.
    await holds("p2", [], ["two"]);
    expect(await kept()).toEqual([]);
    await moveTo("asleep", Date.now());
    await look(ran.dueAt);
    expect(await said()).toEqual([]);
  });

  it("asks a later Claude Code to set what the one before lost, and takes it under its new id", async () => {
    const [once, every] = [timer(), hourly()];
    await holds("p1", [once, every]);
    const answer = await holds("p2", []);
    expect(answer.body).toMatchObject({
      restore: [
        { id: "one", words: once.words, cron: once.cron },
        { id: "hourly" },
      ],
    });
    await holds(
      "p2",
      [timer({ id: "one-b" }), hourly({ id: "hourly-b" })],
      ["one", "hourly"],
    );
    expect((await kept()).map((t) => t.id).sort()).toEqual([
      "hourly-b",
      "one-b",
    ]);
    expect(await said()).toEqual([]);
  });

  it("says a repeating one once for a night of missed rounds, and goes on with the next", async () => {
    const due = Date.now() - 8 * HOUR;
    await holds("p1", [hourly({ dueAt: due })]);
    await moveTo("asleep", due - HOUR);
    for (let i = 0; i < 8; i++) await look(due + i * HOUR);
    expect(await said()).toHaveLength(1);
    // Awake again, its Claude Code lists the next round.
    const next = Date.now() + HOUR;
    await moveTo("running", Date.now());
    await holds("p2", [hourly({ dueAt: next })]);
    expect(await said()).toHaveLength(1);
    expect(await kept()).toMatchObject([{ dueAt: next, said: false }]);
    expect(await looksAt()).toEqual([next]);
  });

  it("says a round missed while it slept when something else woke it first", async () => {
    const due = Date.now() - 1000;
    await holds("p1", [hourly({ dueAt: due }), timer({ dueAt: due })]);
    await holds("p2", [hourly({ dueAt: due + HOUR })]);
    expect(await said()).toHaveLength(2);
    expect(await kept()).toMatchObject([{ id: "hourly", dueAt: due + HOUR }]);
  });

  it("sets a repeating one again that Claude Code ended by itself", async () => {
    await holds("p1", [hourly()]);
    expect((await holds("p1", [])).body).toMatchObject({
      restore: [{ id: "hourly" }],
    });
    expect(await holds("p1", [], ["hourly"])).toMatchObject({
      body: { restore: [] },
    });
    expect(await kept()).toEqual([]);
  });

  it("keeps a one-time timer's own time when it's due and hasn't run yet", async () => {
    const due = Date.now() - 1000;
    await holds("p1", [timer({ dueAt: due })]);
    await holds("p1", [timer({ dueAt: due + 365 * 24 * HOUR })]);
    expect(await kept()).toMatchObject([{ dueAt: due }]);
  });

  it("lets go of what was set before somebody took the agent over", async () => {
    await holds("p1", [timer()]);
    await takenOver(Date.now() + 1000);
    await look(Date.now() + 2 * HOUR);
    expect(await said()).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  it("refuses by name what it can't keep, and says where it can't wake the agent", async () => {
    const long = timer({ id: "long", words: "x".repeat(Timer.MAX_WORDS + 1) });
    const many = Array.from({ length: Timer.MAX_TIMERS + 1 }, (_, i) =>
      timer({ id: "t" + String(i) }),
    );
    expect((await holds("p1", [long, ...many])).body).toMatchObject({
      refused: ["long", "t" + String(Timer.MAX_TIMERS)],
    });
    expect((await put({ process: "p1", timers: [{}] })).status).toBe(422);
    expect((await put({ process: "p1", timers: [] }, "person")).status).toBe(
      403,
    );
  });

  it("doesn't keep what the conversation before still lists after a takeover", async () => {
    await holds("p1", [hourly()]);
    await takenOver(Date.now() + 5);
    await new Promise((r) => setTimeout(r, 20));
    const due = Date.now() + 2 * HOUR;
    await holds("p1", [hourly({ dueAt: due })]);
    expect(await kept()).toEqual([]);
    await moveTo("asleep", Date.now());
    await look(due);
    expect(await said()).toEqual([]);
  });

  it("leaves one message for a night of turns Claude refused, and says the next once a turn was answered", async () => {
    let id = "hourly";
    const from = Date.now() - 8 * HOUR;
    await holds("p0", [hourly({ dueAt: from })]);
    await moveTo("asleep", from - 1000);
    const round = async (i: number) => {
      const due = from + i * HOUR;
      await look(due);
      await moveTo("running", due + 1000);
      const p = "p" + String(i + 1);
      await holds(p, []);
      const again = "hourly-" + String(i);
      await holds(p, [hourly({ id: again, dueAt: due + HOUR })], [id]);
      id = again;
    };
    for (let i = 0; i < 4; i++) {
      await round(i);
      await moveTo("asleep", from + i * HOUR + 60_000);
    }
    expect(await said()).toHaveLength(1);
    await round(4);
    await inAgent((c) => TimerOps.answered(c));
    await moveTo("asleep", from + 4 * HOUR + 60_000);
    await round(5);
    expect(await said()).toHaveLength(2);
    expect(await kept()).toHaveLength(1);
  });

  it("leaves a timer to a Claude Code that listed it just before its session was said to run", async () => {
    const t = timer();
    await moveTo("asleep", Date.now() - 1000);
    await holds("p1", [t]);
    await moveTo("running", Date.now() + 500);
    await look(t.dueAt);
    expect(await said()).toEqual([]);
  });

  it("hears only the window the agent is live in, and keeps one timer as two take turns", async () => {
    await holds("p1", [hourly(), timer()]);
    const elsewhere = await put(
      {
        process: "p9",
        timers: [timer({ id: "other", words: "Not mine." })],
      },
      "agent",
      "0123456789abcdef0123",
    );
    expect(elsewhere.body).toMatchObject({ moved: true, restore: [] });
    expect((await kept()).map((t) => t.id).sort()).toEqual(["hourly", "one"]);
    // The second sets them again under ids of its own; back in the first, which still holds them, they're the same two.
    await holds("p2", []);
    await holds(
      "p2",
      [hourly({ id: "hourly-b" }), timer({ id: "one-b" })],
      ["hourly", "one"],
    );
    const back = await holds("p1", [hourly(), timer()]);
    expect(back.body).toMatchObject({ restore: [] });
    expect((await kept()).map((t) => t.id).sort()).toEqual(["hourly", "one"]);
    expect(await said()).toEqual([]);
  });

  it("knows a runner's session by its token, whatever deploy 56's plugin takes for its id", async () => {
    // Deploy 56's plugin sent GITHOST_SESSION, which isn't a session's id (githost#861).
    const body = {
      process: "p1",
      session: "5f".repeat(24),
      live: null,
      timers: [timer()],
      gone: [],
    };
    expect((await put(body, "agent", await liveId())).body).toMatchObject({
      moved: false,
      refused: [],
      wakes: true,
    });
    expect((await kept()).map((t) => t.id)).toEqual(["one"]);
    // A token of the session before, after a renewal.
    const before = await put(
      { ...body, timers: [] },
      "agent",
      "0123456789abcdef0123",
    );
    expect(before.body).toMatchObject({ moved: true });
    expect(await kept()).toHaveLength(1);
  });

  it("keeps none off githost's own machines without word that no data rule applies", async () => {
    const says = async (process: string, noRule: boolean, more: object) =>
      await put(
        { process, timers: [], gone: [], noRule, ...more },
        "agent",
        await liveId(),
      );
    for (const place of ["computer", "codespace", null]) {
      await runsOn(place);
      expect(await holds("p1", [timer()])).toMatchObject({
        status: 409,
        body: { type: "data-rule-unsaid" },
      });
    }
    expect(await kept()).toEqual([]);
    // With no rule they're kept. Under one, a later process is given them back, and githost keeps nothing.
    await says("p1", true, { timers: [timer(), hourly()] });
    expect(await kept()).toHaveLength(2);
    const back = await says("p2", false, {});
    expect(back.body).toMatchObject({
      restore: [{ id: "one" }, { id: "hourly" }],
    });
    // Set again under other ids, they go on by those, and none of the words is said.
    const { words: _, ...again } = hourly({ id: "new2" });
    const unheld = { ...again, id: "nobodys" };
    const on = await says("p2", false, {
      timers: [{ ...again, was: "hourly" }, unheld],
      gone: ["hourly"],
    });
    expect(on.body).toMatchObject({ refused: ["nobodys"] });
    expect(await kept()).toMatchObject([
      { id: "one", process: "p1" },
      { id: "new2", process: "p2", held: true, words: hourly().words },
    ]);
    await says("p2", false, { gone: ["one", "new2"] });
    expect(await kept()).toEqual([]);
    expect(await said()).toEqual([]);
  });

  it("keeps one deleted and set again alike between two lists", async () => {
    await holds("p1", [hourly()]);
    await holds("p1", [hourly({ id: "again" })], ["hourly"]);
    expect(await kept()).toMatchObject([{ id: "again" }]);
  });

  it("says the next one to whoever may read its sessions, and whether it wakes the agent", async () => {
    const list = async (token: "session" | "fine-grained" = "session") => {
      const response = await stubOf("agent").fetch(
        "https://auth/session/list",
        {
          headers: {
            Authorization: "Bearer " + (await principalSeal("person", token)),
          },
        },
      );
      expect(response.status).toBe(200);
      return await response.json();
    };
    expect(await list()).toMatchObject({ timer: null });
    const soon = timer({ words: "Tides. " + "x".repeat(900) });
    await holds("p1", [hourly({ dueAt: soon.dueAt + HOUR }), soon]);
    expect(await list()).toMatchObject({
      timer: {
        dueAt: soon.dueAt,
        words: soon.words.slice(0, 500),
        repeats: false,
        every: soon.every,
        wakes: true,
        more: 1,
      },
    });
    // The words are from its conversation: who sees the session without that hears only when.
    expect(await list("fine-grained")).toMatchObject({
      timer: { dueAt: soon.dueAt, words: null, more: 1 },
    });
    await takenOver(Date.now() + 1000);
    expect(await list()).toMatchObject({ timer: null });
  });

  it("writes nothing when nothing changed", async () => {
    const t = hourly();
    await holds("p1", [t]);
    const before = await kept();
    await holds("p1", [t]);
    expect(await kept()).toEqual(before);
  });
});
