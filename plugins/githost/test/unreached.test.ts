// An agent's session on a person's own machine that ends before githost says which run it is: what
// it used stays on disk, and once that conversation's run is known here (it's resumed, and its run
// begins), the next session sends it there, once. Each session is its own copy of the plugin's
// module, as each is its own Claude Code process.
//
//   node --test plugins/githost/test/unreached.test.ts

import { noTimers } from "./stub.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  Host,
  KeptTurn,
  register,
  StepHook,
  Turn,
} from "../hooks/register.ts";

type Hook = (
  $: Host,
  e: unknown,
  next: (e: unknown) => Promise<unknown>,
) => Promise<unknown>;

/** The plugin as a new Claude Code process loads it: a module of its own. */
async function process(copy: string): Promise<{
  hooks: Map<string, Hook>;
  step: () => StepHook;
}> {
  const m = (await import(`../hooks/register.ts?${copy}`)) as {
    register: typeof register;
  };
  const hooks = new Map<string, Hook>();
  let step: StepHook | undefined;
  m.register((event: string, a: unknown, b?: unknown): void => {
    if (event === "turn.step") step = a as StepHook;
    else hooks.set(event, (b ?? a) as Hook);
  });
  return {
    hooks,
    step: () => {
      assert.ok(step !== undefined);
      return step;
    },
  };
}

void test("a session that ends before learning its run keeps what it used, and its conversation's next session sends it there, once", async () => {
  // Shared by every session on this computer.
  const store = new Map<string, unknown>();
  const reports: { session: string; turns: Turn[] }[] = [];
  let reached = false;
  const answer = (tool: string, args: Record<string, unknown>): unknown => {
    if (tool === "begin_session")
      return {
        session: `run-${String(args.native_id)}`,
        transcripts: "githost",
        agent_id: 7,
        origin: "http://localhost",
      };
    if (tool === "report_usage") {
      reports.push({
        session: String(args.session),
        turns: structuredClone(args.turns) as Turn[],
      });
      return {};
    }
    if (tool === "session")
      return {
        agent: true,
        session: {
          id: "run-conversation-1",
          started_at: "2026-12-20T10:00:00Z",
          goal: null,
        },
      };
    return tool === "take_delivery" ? { delivery: null } : {};
  };
  const $: Host = {
    tool: noTimers,
    fs: {
      exists: async () => false,
      write: async () => undefined,
      rename: async () => undefined,
      list: async () => [],
      stat: async () => ({ size: 0 }),
      read: async () => ({ base64: "" }),
    },
    process: { run: async () => ({ exitCode: 0, stdout: "laptop\n" }) },
    mcp: {
      connect: async () => ({ isConnected: reached }),
      call: async (
        _s: string,
        tool: string,
        args: Record<string, unknown> = {},
      ) => {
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
      id: async () => "conversation-1",
      info: async () => ({ transcriptPath: "/c.jsonl", dataRules: [] }),
      messages: async () => [],
      redact: async (t: string) => t,
      waitUntil: () => undefined,
    },
    env: { get: async () => undefined },
    command: { register: async () => undefined },
    clock: {
      every: () => undefined,
      sleep: (ms: number) => new Promise((ok) => setTimeout(ok, ms).unref()),
    },
    ui: {
      log: () => undefined,
      invalidate: () => undefined,
      resolve: () => ({ Text: "Text" }),
    },
    store: {
      get: async (k: string) => structuredClone(store.get(k)),
      set: async (k: string, v: unknown) =>
        void store.set(k, structuredClone(v)),
      delete: async (k: string) => void store.delete(k),
      keys: async () => [...store.keys()],
    },
  };
  const settle = () => new Promise((ok) => setTimeout(ok, 50));
  const request = async (step: StepHook, input: number): Promise<void> => {
    for await (const _ of step($, {}, async function* () {
      yield* [];
      return {
        usage: {
          model: "claude-opus-5-5",
          input_tokens: input,
          output_tokens: 0,
        },
      };
    }));
  };
  const kept = (): KeptTurn[] =>
    [...store.entries()]
      .filter(([k]) => k.startsWith("uncounted/"))
      .flatMap(([, v]) => (v as { turns: KeptTurn[] }).turns);

  // The first session never reaches githost: a turn, more used after it, and the session ends.
  const first = await process("first");
  const fire1 = (event: string, e: unknown = {}) =>
    first.hooks.get(event)?.($, e, (x) => Promise.resolve(x));
  await fire1("session.start");
  await fire1("prompt.submit", { text: "first" });
  await request(first.step(), 1000);
  await fire1("turn.complete");
  await settle();
  await request(first.step(), 2000);
  await fire1("session.end", { reason: "prompt_input_exit" });
  assert.equal(reports.length, 0);
  assert.deepEqual(
    kept().map((t) => [t.session, t.conversation, t.usage[0]?.input_tokens]),
    [
      [null, "conversation-1", 1000],
      [null, "conversation-1", 2000],
    ],
  );

  // The conversation is resumed, githost reachable: its run begins, and what was kept goes to it.
  reached = true;
  const next = await process("next");
  const fire2 = (event: string, e: unknown = {}) =>
    next.hooks.get(event)?.($, e, (x) => Promise.resolve(x));
  await fire2("session.start");
  await settle();
  assert.deepEqual(
    reports.map((r) => [
      r.session,
      r.turns.map((t) => t.usage[0]?.input_tokens),
    ]),
    [["run-conversation-1", [1000, 2000]]],
  );
  assert.deepEqual(kept(), []);
  // A later session finds nothing more to send.
  const later = await process("later");
  await later.hooks.get("session.start")?.($, {}, (x) => Promise.resolve(x));
  await settle();
  assert.equal(reports.length, 1);
});
