// After /clear the same Claude Code process goes on in another conversation, with no session.start:
// the plugin begins that one's run too, and sends its transcript. A file of its own, as the plugin
// keeps one session's state in its module.
//
//   node --test plugins/githost/test/follow.test.ts

import { noTimers } from "./stub.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Host,
  register,
  type StepHook,
  type KeptTurn,
  type Turn,
} from "../hooks/register.ts";

const ONE = "11111111-1111-4111-8111-111111111111";
const TWO = "22222222-2222-4222-8222-222222222222";
const THREE = "33333333-3333-4333-8333-333333333333";
const FOUR = "44444444-4444-4444-8444-444444444444";

type Hook = (
  $: Host,
  e: unknown,
  next: (e: unknown) => Promise<unknown>,
) => Promise<unknown>;

void test("a conversation opened with /clear has its own run and transcript, the one before is ended, and a run githost couldn't be reached for begins at a later turn's end", async () => {
  const hooks = new Map<string, Hook>();
  let step: StepHook | undefined;
  const on = (event: string, a: unknown, b?: unknown): void => {
    if (event === "turn.step") step = a as StepHook;
    else hooks.set(event, (b ?? a) as Hook);
  };
  register(on);
  const files = new Map<string, string>();
  const store = new Map<string, unknown>();
  const held = new Map<string, string>();
  const closed = new Set<string>();
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const waits: Promise<unknown>[] = [];
  let id = ONE;
  let reached = true;
  const logged: string[] = [];
  const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
  const answer = (tool: string, args: Record<string, unknown>): unknown => {
    if (tool === "begin_session")
      return {
        session: `run-${String(args.native_id)}`,
        transcripts: "githost",
        yes: "yes1",
        agent_id: 7,
        origin: "http://localhost",
      };
    if (tool === "append_transcript") {
      const s = String(args.session);
      held.set(s, (held.get(s) ?? "") + String(args.text));
      if (args.last === true) closed.add(s);
      return {
        bytes: bytes(held.get(s) ?? "").byteLength,
        final: false,
        yes: "yes1",
      };
    }
    // Another window's, which the agent's live run is by now: none of this one's use goes there.
    if (tool === "session")
      return {
        agent: true,
        session: {
          id: "run-of-another-window",
          started_at: "2026-12-19T10:00:00Z",
          goal: null,
        },
      };
    return tool === "take_delivery" ? { delivery: null } : {};
  };
  const path = (): string => `/${id}.jsonl`;
  const text = (p: string): string => {
    const t = files.get(p);
    if (t === undefined) throw new Error("no such file");
    return t;
  };
  const $: Host = {
    tool: noTimers,
    fs: {
      exists: async () => false,
      write: async () => undefined,
      rename: async () => undefined,
      list: async () => [],
      stat: async (p: string) => ({ size: bytes(text(p)).byteLength }),
      read: async (p: string, o: { offset?: number; length?: number }) => ({
        base64: Buffer.from(bytes(text(p)))
          .subarray(o.offset ?? 0, (o.offset ?? 0) + (o.length ?? Infinity))
          .toString("base64"),
      }),
    },
    process: { run: async () => ({ exitCode: 0, stdout: "laptop\n" }) },
    mcp: {
      connect: async () => ({ isConnected: true }),
      call: async (
        _s: string,
        tool: string,
        args: Record<string, unknown> = {},
      ) => {
        // As they are now: what the plugin holds may change after.
        calls.push({ tool, args: structuredClone(args) });
        // As a Claude Code session is answered when githost can't be reached: a result, never a throw.
        if (!reached)
          return {
            content: [
              { type: "text", text: "Error POSTing to endpoint: unavailable" },
            ],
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
      id: async () => id,
      info: async () => ({ transcriptPath: path(), dataRules: [] }),
      messages: async () => [],
      redact: async (t: string) => t,
      waitUntil: (p: Promise<unknown>) => void waits.push(p),
    },
    env: { get: async () => undefined },
    command: { register: async () => undefined },
    clock: {
      every: () => undefined,
      sleep: (ms: number) => new Promise((ok) => setTimeout(ok, ms).unref()),
    },
    ui: {
      log: (text: string) => void logged.push(text),
      invalidate: () => undefined,
      resolve: () => ({ Text: "Text" }),
    },
    store: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: unknown) => void store.set(k, v),
      delete: async (k: string) => void store.delete(k),
      keys: async () => [...store.keys()],
    },
  };
  const fire = async (event: string, e: unknown = {}): Promise<unknown> =>
    await hooks.get(event)?.($, e, (x) => Promise.resolve(x));
  const turn = async (said: string): Promise<void> => {
    await fire("prompt.submit", { text: said });
    // The run begins beside the prompt.
    await new Promise((ok) => setTimeout(ok, 20));
    files.set(
      path(),
      (files.get(path()) ?? "") +
        JSON.stringify({
          type: "user",
          message: { content: said },
          timestamp: new Date().toISOString(),
        }) +
        "\n",
    );
    // One request, whose input tokens are its words' length: which turn it was shows in its report.
    assert.ok(step !== undefined);
    for await (const _ of step($, {}, async function* () {
      yield* [];
      return {
        usage: {
          model: "claude-opus-5-5",
          input_tokens: said.length * 1000,
          output_tokens: 0,
        },
      };
    }));
    await fire("turn.complete");
    await Promise.all(waits);
  };

  await fire("session.start");
  await turn("first");
  // /clear: the conversation ends, and the process goes on under another id.
  await fire("session.end", { reason: "clear", sessionId: ONE });
  // Ended, it's closed on githost then, not only once a later session here catches up.
  assert.ok(closed.has(`run-${ONE}`));
  id = TWO;
  // What Claude Code has in the new file by then: /clear's own lines.
  const own = [
    { type: "derived-from", sessionId: TWO, sessions: [ONE] },
    { type: "system", subtype: "local_command" },
    { type: "user", message: { content: "<command-name>/clear" } },
    { type: "user", message: { content: "said at once" } },
  ];
  files.set(
    path(),
    own
      .map((l) => ({ ...l, timestamp: new Date().toISOString() }))
      .map((l) => JSON.stringify(l) + "\n")
      .join(""),
  );
  await turn("second");
  await turn("third");

  assert.deepEqual(
    calls
      .filter((c) => c.tool === "begin_session")
      .map((c) => c.args.native_id),
    [ONE, TWO],
  );
  assert.match(held.get(`run-${ONE}`) ?? "", /first/);
  assert.doesNotMatch(held.get(`run-${ONE}`) ?? "", /second|third/);
  assert.match(held.get(`run-${TWO}`) ?? "", /said at once[^]*second[^]*third/);
  assert.doesNotMatch(
    held.get(`run-${TWO}`) ?? "",
    /derived-from|local_command|command-name/,
  );
  assert.equal(
    (store.get(`transcript/${ONE} http://localhost 7`) as { ended: boolean })
      .ended,
    true,
  );

  // githost out of reach as the next one starts: said in the log, and all of it goes once it's back.
  await fire("session.end", { reason: "clear", sessionId: TWO });
  id = THREE;
  reached = false;
  await turn("fourth");
  assert.equal(held.get(`run-${THREE}`), undefined);
  assert.ok(logged.some((l) => l.includes("couldn't begin on githost")));
  reached = true;
  await turn("fifth");
  assert.match(held.get(`run-${THREE}`) ?? "", /fourth[^]*fifth/);

  // What each turn used is its own run's, once, though the agent's live one is another window's. The
  // fourth turn's waited for the run it belongs to.
  await new Promise((done) => setTimeout(done, 200));
  const spent = new Map<string, Map<string, number>>();
  for (const c of calls.filter((x) => x.tool === "report_usage")) {
    const run = String(c.args.session);
    for (const t of c.args.turns as Turn[])
      for (const u of t.usage)
        spent.set(
          run,
          (spent.get(run) ?? new Map<string, number>()).set(
            t.turn,
            u.input_tokens,
          ),
        );
  }
  assert.deepEqual(
    Object.fromEntries(
      [...spent].map(([run, turns]) => [run, [...turns.values()]]),
    ),
    {
      [`run-${ONE}`]: [5000],
      [`run-${TWO}`]: [6000, 5000],
      [`run-${THREE}`]: [6000, 5000],
    },
  );

  // Quit: Claude Code has closed its connection to githost by then, so nothing is asked of it. The
  // conversation is marked ended, for the next session here to close.
  // What the turn before set going in the background has settled first.
  await new Promise((done) => setTimeout(done, 200));
  const asked = calls.length;
  await fire("session.end", { reason: "prompt_input_exit", sessionId: THREE });
  assert.deepEqual(
    calls
      .slice(asked)
      .filter((c) => ["append_transcript", "end_session"].includes(c.tool))
      .map((c) => `${c.tool} ${String(c.args.session)} ${String(c.args.last)}`),
    [],
  );
  assert.equal(
    (store.get(`transcript/${THREE} http://localhost 7`) as { ended: boolean })
      .ended,
    true,
  );

  // Ended before githost could say which run it is: what it used is kept for the next session to send,
  // on the live run as last read, not lost.
  id = FOUR;
  reached = false;
  await turn("the sixth");
  await fire("session.end", { reason: "prompt_input_exit", sessionId: FOUR });
  const left = [...store.entries()]
    .filter(([k]) => k.startsWith("uncounted/"))
    .flatMap(([, v]) => (v as { turns: KeptTurn[] }).turns);
  assert.deepEqual(
    left.map((t) => [t.session, t.usage.map((u) => u.input_tokens)]),
    [["run-of-another-window", [9000]]],
  );
});
