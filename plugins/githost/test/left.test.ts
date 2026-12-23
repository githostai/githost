// A window the agent was moved from begins again by itself at a turn's end once nothing else holds it
// (githost#725), stays left while something does (#315), and the model hears both, once. A file of its
// own, as the plugin keeps one session's state in its module.
//
//   node --test plugins/githost/test/left.test.ts

import { noTimers } from "./stub.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  backText,
  type Host,
  heldWhere,
  endedLine,
  endedText,
  GOES,
  hereAgainText,
  leftText,
  logged,
  movedText,
  register,
  STOPPED,
} from "../hooks/register.ts";

const ONE = "11111111-1111-4111-8111-111111111111";
const HOUR = 3_600_000;

type Hook = (
  $: Host,
  e: unknown,
  next: (e: unknown) => Promise<unknown>,
) => Promise<unknown>;

type StepHook = (
  $: Host,
  e: unknown,
  next: (e: unknown) => AsyncGenerator<unknown, unknown>,
) => AsyncGenerator<unknown, unknown>;

void test("a left window asks once a turn whether anything else holds the agent, begins again when nothing does, and tells the model both", async () => {
  const hooks = new Map<string, Hook>();
  let step: StepHook | undefined;
  register((event: string, a: unknown, b?: unknown): void => {
    if (event === "turn.step") step = a as StepHook;
    else hooks.set(event, (b ?? a) as Hook);
  });
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const loops: (() => unknown)[] = [];
  // What the window's person reads.
  const read: string[] = [];
  let toldKept = 0;
  // Whether its person has said yes to sharing, on githost.
  let yes = false;
  let held = 0;
  const stored = new Map<string, unknown>();
  // The conversation's file, a line longer each turn.
  let said = "";
  const reads = (...lines: string[]): void => {
    assert.deepEqual(
      read.filter((l) => l.includes("builder-7")),
      lines.map(logged),
    );
    toldKept += read.filter((l) => l.includes("haven't said yes")).length;
    read.length = 0;
  };
  // What githost holds: this window's generation, and whether another session holds the agent.
  let live = 3;
  let elsewhere = false;
  let knowsComeBack = true;
  // The agent's session was ended or replaced from githost, which no take can say (its Inbox knows of
  // later windows alone): only a turn's end does.
  let endedThere = false;
  let questions: unknown;
  // Whether a report says so too, as githost's does since it could.
  let reportsEnd = false;
  // Who ended this window's own session there, which it doesn't undo by itself.
  let endedBy: string | undefined;
  let endedAt = 0;
  const answer = (tool: string, args: Record<string, unknown>): unknown => {
    if (tool === "begin_session" || tool === "come_back") {
      const typed = typeof args.typed_ago === "number";
      if (
        tool === "come_back" &&
        endedBy !== undefined &&
        !(typed && Date.now() - Number(args.typed_ago) > endedAt)
      )
        return {
          back: false,
          held: { place: null, state: "ended", since: Date.now() },
          ended_by: endedBy,
        };
      if (tool === "come_back" && elsewhere)
        return {
          back: false,
          held: {
            place: "codespace",
            state: "asleep",
            since: Date.now() - 3 * HOUR,
          },
        };
      live += 2;
      return {
        ...(tool === "come_back" ? { back: true } : {}),
        session: "run-1",
        transcripts: yes ? "githost" : "machine",
        ...(yes ? { earlier: false, yes: "yes-1" } : {}),
        agent_id: 7,
        login: "acme/builder-7",
        origin: "http://localhost",
        live,
      };
    }
    if (tool === "session")
      return {
        agent: true,
        session: {
          id: "run-1",
          started_at: "2026-12-21T10:00:00Z",
          goal: null,
        },
      };
    if (tool === "turn_end")
      return {
        goal: endedThere
          ? null
          : { sentence: "Ship it", url: "", version: 1, state: "working" },
        waiting: [],
        ready: [],
        questions,
        ...(endedThere ? { moved: true } : {}),
      };
    if (tool === "report_usage")
      return reportsEnd && endedThere
        ? { budget: null, ended: true }
        : { budget: null };
    if (tool === "take_delivery")
      return elsewhere ? { delivery: null, moved: true } : { delivery: null };
    // Its person hasn't said whether transcripts go.
    if (tool === "append_transcript") {
      if (!yes) return { refused: "not-chosen" };
      held = Number(args.offset) + String(args.text).length;
      return { bytes: held, earlier: false, yes: "yes-1" };
    }
    return {};
  };
  const $: Host = {
    tool: noTimers,
    fs: {
      exists: async () => false,
      write: async () => undefined,
      rename: async () => undefined,
      list: async () => [],
      stat: async () => ({ size: said.length }),
      read: async (
        _path: string,
        o?: { readonly offset?: number; readonly length?: number },
      ) => {
        const from = o?.offset ?? 0;
        const piece = said.slice(from, from + (o?.length ?? said.length));
        return { base64: Buffer.from(piece).toString("base64") };
      },
    },
    process: { run: async () => ({ exitCode: 0, stdout: "laptop\n" }) },
    mcp: {
      connect: async () => ({ isConnected: true }),
      call: async (
        _s: string,
        tool: string,
        args: Record<string, unknown> = {},
      ) => {
        calls.push({ tool, args: structuredClone(args) });
        // A githost from before this: the tool isn't there.
        if (tool === "come_back" && !knowsComeBack)
          return {
            content: [{ type: "text", text: "unknown tool: come_back" }],
            isError: true,
          };
        return {
          content: [],
          isError: false,
          structuredContent: answer(tool, args),
        };
      },
    },
    prompt: { submit: async () => ({}) },
    session: {
      cwd: async () => "/w",
      id: async () => ONE,
      info: async () => ({ transcriptPath: `/${ONE}.jsonl`, dataRules: [] }),
      messages: async () => [],
      redact: async (t: string) => t,
      waitUntil: () => undefined,
    },
    env: { get: async () => undefined },
    command: { register: async () => undefined },
    clock: {
      every: (_ms: number, f: () => unknown) => void loops.push(f),
      sleep: (ms: number) => new Promise((ok) => setTimeout(ok, ms).unref()),
    },
    ui: {
      log: (t: string) => void read.push(t),
      invalidate: () => undefined,
      resolve: () => ({ Text: "Text" }),
    },
    store: {
      get: async (k: string) => stored.get(k),
      set: async (k: string, v: unknown) => void stored.set(k, v),
      delete: async (k: string) => void stored.delete(k),
      keys: async () => [...stored.keys()],
    },
  };
  /** What it was told of sharing since last asked. */
  const shared = (): string[] => {
    const lines = read.filter((l) =>
      [logged(GOES), logged(STOPPED)].includes(l),
    );
    const kept = read.filter((l) => l.includes("haven't said yes"));
    read.length = 0;
    return [...lines, ...kept];
  };
  const settle = (): Promise<void> => new Promise((ok) => setTimeout(ok, 30));
  const fire = async (event: string, e: unknown = {}): Promise<unknown> =>
    await hooks.get(event)?.($, e, (x) => Promise.resolve(x));
  const tick = async (): Promise<void> => {
    for (const f of loops) await f();
    await settle();
  };
  const count = (tool: string): number =>
    calls.filter((c) => c.tool === tool).length;
  const takes = (): unknown[] =>
    calls.filter((c) => c.tool === "take_delivery").map((c) => c.args.live);
  /** A turn, as a program's message starts one: what the model was handed beside it. */
  const turn = async (): Promise<string[]> => {
    const sent = await fire("prompt.submit", {
      text: "go on",
      origin: { kind: "sdk" },
    });
    await fire("turn.start");
    said +=
      JSON.stringify({
        type: "user",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "go on" },
      }) + "\n";
    await fire("turn.complete");
    await settle();
    const context =
      typeof sent === "object" && sent !== null && "context" in sent
        ? sent.context
        : [];
    return (Array.isArray(context) ? context : []).map((c) =>
      JSON.stringify(c),
    );
  };

  await fire("session.start");
  await settle();
  await tick();
  assert.equal(takes().at(-1), 5, "it takes at the generation it began at");
  // Held here, a turn asks nothing more of it.
  await turn();
  assert.equal(count("come_back"), 0, "a window that wasn't left never asks");

  // A start elsewhere ends this window's run: its next take hears it moved, between turns, and asks
  // at once where the agent is held.
  elsewhere = true;
  await tick();
  assert.equal(count("come_back"), 1, "asked once on leaving");
  const where = "a session in a codespace (asleep for 3 hours)";
  assert.equal(
    heldWhere({ place: "codespace", state: "asleep", since: 0 }, 3 * HOUR),
    where,
  );
  assert.equal(
    heldWhere({ place: "githost", state: "asleep", since: 0 }, 3 * HOUR),
    "a session in githost's own container (asleep for 3 hours)",
  );
  reads(movedText("builder-7", where, true));
  const left = await turn();
  assert.ok(
    left.some((c) =>
      c.includes(JSON.stringify(leftText("builder-7", where)).slice(1, -1)),
    ),
    "the model hears it was left, and where it's held",
  );
  assert.equal(
    count("come_back"),
    2,
    "its first turn's end asks too: what held the agent may be long gone by then",
  );
  // Still held elsewhere: it stays left, takes nothing, and the model isn't told again.
  const again = await turn();
  assert.equal(count("come_back"), 3, "one call a turn");
  assert.ok(!again.some((c) => c.includes("live session")), "said once");
  const before = takes().length;
  await tick();
  assert.equal(takes().length, before, "a left window takes nothing");
  assert.equal(count("begin_session"), 1, "nor takes the agent back");

  // A githost without the call: it stays left, quietly, and asks again next turn.
  knowsComeBack = false;
  elsewhere = false;
  await turn();
  assert.equal(count("come_back"), 4);
  await tick();
  assert.equal(takes().length, before, "still left");

  // Nothing holds the agent now: it begins here again, as the same run, at the next generation.
  knowsComeBack = true;
  await turn();
  assert.equal(count("come_back"), 5);
  assert.equal(count("begin_session"), 1, "come_back's answer begins it");
  await tick();
  assert.equal(takes().at(-1), 7, "it takes again, at the new generation");
  const back = await turn();
  assert.ok(
    back.some((c) =>
      c.includes(JSON.stringify(backText("builder-7")).slice(1, -1)),
    ),
    "the model hears it's back",
  );
  assert.equal(count("come_back"), 5, "held here again, it asks nothing more");
  reads(hereAgainText("builder-7"));

  // Left while a turn runs: asking as it leaves stands in for that turn's end.
  await fire("turn.start");
  elsewhere = true;
  await tick();
  assert.equal(count("come_back"), 6, "asked as it leaves");
  await fire("turn.complete");
  await settle();
  assert.equal(count("come_back"), 6, "and not again at that turn's end");
  await turn();
  assert.equal(count("come_back"), 7, "the next turn's end asks");
  elsewhere = false;
  await turn();
  await tick();
  const now = takes().at(-1);
  assert.equal(now, live, "back again");
  reads(movedText("builder-7", where, true), hereAgainText("builder-7"));

  // Its session is ended from githost: takes go on as if nothing had happened, and its turn's end hears.
  const nudged = await fire("classic.Stop", {});
  assert.ok(
    JSON.stringify(nudged).includes("Ship it"),
    "held here, it's asked to go on with its goal",
  );
  assert.equal(
    calls.filter((c) => c.tool === "turn_end").at(-1)?.args.live,
    now,
    "it says which window it is",
  );
  endedThere = true;
  elsewhere = true;
  await fire("turn.start");
  const stopped = await fire("classic.Stop", {});
  assert.ok(
    !JSON.stringify(stopped).includes("Ship it"),
    "a window the agent isn't live in is never nudged",
  );
  await settle();
  assert.equal(count("come_back"), 9, "it asks at once whether it can return");
  await fire("turn.complete");
  await settle();
  assert.equal(count("come_back"), 9, "once that turn");
  // What replaced it is stopped: its next turn's end brings it back, and its page is right again.
  elsewhere = false;
  endedThere = false;
  await turn();
  await tick();
  assert.equal(takes().at(-1), live, "it's live here again");
  assert.notEqual(live, now);
  reads(movedText("builder-7", where, true), hereAgainText("builder-7"));

  // What replaced it has ended by the time it hears: it's back at once, and nobody is told it was gone.
  endedThere = true;
  await fire("turn.start");
  await fire("classic.Stop", {});
  endedThere = false;
  await fire("turn.complete");
  await settle();
  await tick();
  assert.equal(takes().at(-1), live, "back within the turn");
  reads();
  const quiet = await turn();
  assert.ok(!quiet.some((c) => c.includes("live session")));

  // githost can't say where it went: its person is told only that it left, and once.
  endedThere = true;
  knowsComeBack = false;
  await fire("turn.start");
  await fire("classic.Stop", {});
  await fire("turn.complete");
  await settle();
  await turn();
  reads(movedText("builder-7"));
  endedThere = false;
  knowsComeBack = true;
  await turn();
  reads(hereAgainText("builder-7"));

  // Somebody ends this window's session on githost: it stays left, and the model hears who ended it.
  endedThere = true;
  endedBy = "pia";
  await fire("turn.start");
  await fire("classic.Stop", {});
  await fire("turn.complete");
  await settle();
  reads(endedLine("builder-7", "pia"));
  const heard = await turn();
  assert.ok(
    heard.some((c) =>
      c.includes(JSON.stringify(endedText("builder-7", "pia")).slice(1, -1)),
    ),
    "the model hears who ended it",
  );
  const taken = takes().length;
  await turn();
  await tick();
  assert.equal(takes().length, taken, "it takes nothing, however many turns");
  reads();
  assert.ok(
    count("append_transcript") > 1,
    "it asks whether to send each time",
  );
  assert.equal(
    toldKept,
    1,
    "that it's kept here is said once, however often it comes back",
  );

  // Its person types there, so it's back. A changed answer is said each time, and coming back says nothing more.
  endedThere = false;
  endedBy = undefined;
  await fire("prompt.submit", { text: "hi", origin: { kind: "composer" } });
  await settle();
  /** Replaced from githost, and back at the next turn's end. */
  const leaveAndReturn = async (
    away: () => void = () => undefined,
  ): Promise<void> => {
    const at = live;
    endedThere = true;
    elsewhere = true;
    await fire("turn.start");
    await fire("classic.Stop", {});
    await fire("turn.complete");
    endedThere = false;
    elsewhere = false;
    away();
    await turn();
    await turn();
    assert.ok(live > at, "it left and came back");
  };
  await turn();
  assert.deepEqual(shared(), []);
  yes = true;
  await turn();
  await turn();
  assert.deepEqual(shared(), [logged(GOES)]);
  assert.ok(held > 0, "and it's sent");
  await leaveAndReturn();
  assert.deepEqual(shared(), []);
  yes = false;
  await turn();
  await turn();
  assert.deepEqual(shared(), [logged(STOPPED)]);
  await leaveAndReturn();
  assert.deepEqual(shared(), [], "the no isn't said again as it comes back");
  // The answer changes while the agent is away: said as it comes back, a no as much as a yes.
  await leaveAndReturn(() => (yes = true));
  assert.deepEqual(shared(), [logged(GOES)]);
  await leaveAndReturn(() => (yes = false));
  assert.equal(shared().length, 1, "that it stays here now is said");
  await leaveAndReturn();
  assert.deepEqual(shared(), []);

  // Ended while it's idle, which the window can't know yet: the first thing its person types brings it back.
  const byHand = async (when: "before" | "after"): Promise<void> => {
    const type = async (): Promise<void> => {
      await fire("prompt.submit", { text: "hi", origin: { kind: "composer" } });
      await fire("turn.start");
      await settle();
    };
    if (when === "after") await type();
    endedThere = true;
    endedBy = "pia";
    endedAt = Date.now();
    await settle();
    if (when === "before") await type();
    read.length = 0;
    await fire("classic.Stop", {});
    endedThere = false;
    await fire("turn.complete");
    await settle();
  };
  const begun = live;
  await byHand("before");
  assert.ok(live > begun, "typed once is enough");
  assert.deepEqual(
    read.filter((l) => l.includes("builder-7")),
    [],
    "and nothing says it was gone",
  );
  // Ended in the middle of the turn they typed, it stays ended.
  const until = live;
  await byHand("after");
  assert.equal(live, until);
  assert.ok(read.includes(logged(endedLine("builder-7", "pia"))));

  // The report as a turn starts says it was ended, so what its person typed brings it back then, and not
  // once the turn is over: its page would say "ended" for as long as the turn runs.
  await fire("prompt.submit", { text: "hi", origin: { kind: "composer" } });
  await settle();
  reportsEnd = true;
  endedThere = true;
  endedBy = "pia";
  endedAt = Date.now();
  await settle();
  const gone = live;
  const asked = count("come_back");
  read.length = 0;
  await fire("prompt.submit", { text: "hi", origin: { kind: "composer" } });
  await fire("turn.start");
  await settle();
  assert.ok(live > gone, "back while the turn still runs");
  endedThere = false;
  await fire("classic.Stop", {});
  await fire("turn.complete");
  await settle();
  assert.equal(count("come_back"), asked + 1, "asked once");
  assert.deepEqual(
    read.filter((l) => l.includes("builder-7")),
    [],
  );

  // Beside what its person types, and never beside another prompt, the questions it had open (githost#886).
  questions = [{ to: "pia", on: "pia/tides#1", at: new Date().toISOString() }];
  await fire("classic.Stop", {});
  const beside = async (kind: string): Promise<string> =>
    JSON.stringify(
      await fire("prompt.submit", { text: "Meters.", origin: { kind } }),
    );
  assert.doesNotMatch(await beside("sdk"), /pia\/tides#1/);
  assert.match(await beside("composer"), /to pia, on pia\/tides#1/);
  await settle();
  assert.doesNotMatch(await beside("composer"), /pia\/tides#1/);
  // A window that's closing reports what it used last, which mustn't begin the session again.
  await fire("turn.start");
  await settle();
  const request = step?.($, {}, async function* () {
    yield { kind: "text", index: 0, text: "Hello" };
    return { usage: { model: "m", input_tokens: 10, output_tokens: 5 } };
  });
  assert.ok(request !== undefined);
  while ((await request.next()).done !== true);
  const reports = count("report_usage");
  endedThere = true;
  endedBy = undefined;
  await fire("session.end", { reason: "other" });
  await settle();
  assert.equal(count("report_usage"), reports + 1, "its last use is reported");
  assert.equal(count("come_back"), asked + 1, "closing asks for nothing");
});
