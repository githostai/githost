// A window opened while githost is out of reach, through the plugin's own hooks (githost/githost#775): its person
// isn't shown Claude Code's error, and once they reconnect, its session begins without a word typed. A file of its
// own, as the plugin keeps one session's state in its module.
//
//   node --test plugins/githost/test/cut-off.test.ts

import { noTimers } from "./stub.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Host, register } from "../hooks/register.ts";

type Hook = (
  $: Host,
  e: unknown,
  next: (e: unknown) => Promise<unknown>,
) => Promise<unknown>;

void test("a window opened while githost is out of reach begins its session once it's back, with no error shown", async () => {
  const hooks = new Map<string, Hook>();
  register((event: string, a: unknown, b?: unknown): void => {
    hooks.set(event, (b ?? a) as Hook);
  });
  const store = new Map<string, unknown>();
  const logged: string[] = [];
  const begun: unknown[] = [];
  let connected = false;
  let tick: (() => unknown) | undefined;
  const answer = (tool: string, args: Record<string, unknown>): unknown => {
    if (tool === "begin_session") {
      begun.push(args.native_id);
      return {
        session: "run-1",
        transcripts: "machine",
        earlier: false,
        agent_id: 7,
        origin: "http://localhost",
      };
    }
    if (tool === "session")
      return {
        agent: true,
        session: {
          id: "run-1",
          started_at: "2026-12-22T10:00:00Z",
          goal: null,
        },
      };
    if (tool === "append_transcript") return { refused: "not-chosen" };
    return tool === "take_delivery" ? { delivery: null } : {};
  };
  const $: Host = {
    tool: noTimers,
    fs: {
      write: async () => undefined,
      rename: async () => undefined,
      exists: async () => false,
      list: async () => [],
      stat: async () => ({ size: 0 }),
      read: async () => ({ base64: "" }),
    },
    process: { run: async () => ({ exitCode: 0, stdout: "laptop\n" }) },
    mcp: {
      connect: async () => ({ isConnected: connected }),
      call: async (
        server: string,
        tool: string,
        args: Record<string, unknown> = {},
      ) => {
        if (!connected)
          throw new Error(
            `githost: $.mcp.call: no connected MCP tool "${tool}" on a server named "${server}"`,
          );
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
      id: async () => "11111111-1111-4111-8111-111111111111",
      info: async () => ({ transcriptPath: "/t.jsonl", dataRules: [] }),
      messages: async () => [],
      redact: async (t: string) => t,
      waitUntil: () => undefined,
    },
    env: { get: async () => undefined },
    command: { register: async () => undefined },
    clock: {
      every: (_ms: number, f: () => unknown) => void (tick = f),
      sleep: (ms: number) => new Promise((ok) => setTimeout(ok, ms).unref()),
    },
    ui: {
      log: (line: string) => void logged.push(line),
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
  await hooks.get("session.start")?.($, {}, (x) => Promise.resolve(x));
  const seconds = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      await tick?.();
      await new Promise((ok) => setTimeout(ok, 1));
    }
  };
  await seconds(30);
  assert.deepEqual(begun, []);
  assert.ok(logged.some((l) => l.includes("githost can't be reached")));
  assert.ok(!logged.some((l) => /HooksError|mcp\.call|MCP tool/.test(l)));
  // Its person reconnects, and types nothing.
  connected = true;
  await seconds(10);
  assert.deepEqual(begun, ["11111111-1111-4111-8111-111111111111"]);
});
