// A yes given in a window nothing was typed in yet, where Claude Code has written no file for the
// conversation (githost/githost#612). A file of its own, as the plugin keeps one session's state in its module.
//
//   node --test plugins/githost/test/first-prompt.test.ts

import { noTimers } from "./stub.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { dock, type Host, register } from "../hooks/register.ts";

type Hook = (
  $: Host,
  e: unknown,
  next: (e: unknown) => Promise<unknown>,
) => Promise<unknown>;

void test("the first message ever typed goes, where the yes came after the window opened", async () => {
  const hooks = new Map<string, Hook>();
  register((event: string, a: unknown, b?: unknown): void => {
    hooks.set(event, (b ?? a) as Hook);
  });
  const enc = new TextEncoder();
  const store = new Map<string, unknown>();
  const waits: Promise<unknown>[] = [];
  let transcripts = "unasked";
  let file: string | undefined;
  let exists = false;
  let held = "";
  const answer = (tool: string, args: Record<string, unknown>): unknown => {
    const yes = transcripts === "githost" ? { yes: "yes1" } : {};
    if (tool === "begin_session")
      return {
        session: "run-1",
        transcripts,
        earlier: false,
        ...yes,
        agent_id: 7,
        origin: "http://localhost",
      };
    if (tool === "append_transcript") {
      if (transcripts !== "githost") return { refused: "not-chosen" };
      held += String(args.text);
      const bytes = enc.encode(held).byteLength;
      return { bytes, final: false, earlier: false, ...yes };
    }
    if (tool === "session")
      return {
        agent: true,
        session: {
          id: "run-1",
          started_at: "2026-12-19T10:00:00Z",
          goal: null,
        },
      };
    return tool === "take_delivery" ? { delivery: null } : {};
  };
  const $: Host = {
    tool: noTimers,
    fs: {
      write: async () => undefined,
      rename: async () => undefined,
      exists: async () => exists,
      list: async () => [],
      stat: async () => {
        if (file === undefined) throw new Error("stat failed: ENOENT");
        return { size: enc.encode(file).byteLength };
      },
      read: async (_p: string, o: { offset?: number; length?: number }) => ({
        base64: Buffer.from(enc.encode(file ?? ""))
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
      ) => ({
        content: [],
        isError: false,
        structuredContent: answer(tool, args),
      }),
    },
    prompt: { submit: async () => ({}) },
    session: {
      cwd: async () => "/w",
      id: async () => "11111111-1111-4111-8111-111111111111",
      info: async () => ({ transcriptPath: "/t.jsonl", dataRules: [] }),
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
      log: () => undefined,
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
  const fire = async (
    event: string,
    e: unknown = {},
    next: () => void = () => undefined,
  ): Promise<unknown> =>
    await hooks.get(event)?.($, e, (x) => {
      next();
      return Promise.resolve(x);
    });
  const line = (type: string, text: string): string =>
    JSON.stringify({
      type,
      message: { content: [{ type: "text", text }] },
      timestamp: new Date().toISOString(),
    }) + "\n";

  await fire("session.start");
  await Promise.all(waits);
  transcripts = "githost";
  await fire(
    "prompt.submit",
    { text: "ONE", origin: { kind: "composer" } },
    () => {
      file = line("user", "ONE");
    },
  );
  await fire("turn.start");
  file += line("assistant", "answers ONE");
  await fire("turn.complete");
  await Promise.all(waits);
  assert.match(held, /ONE[^]*answers ONE/);
  // Nothing was said before the yes, so nothing is said to have been kept.
  assert.doesNotMatch(held, /before-yes/);

  // A file that's there and can't be read isn't an empty one: what it holds may be from before a yes.
  file = undefined;
  assert.equal(await dock($).written("/t.jsonl"), 0);
  exists = true;
  await assert.rejects(dock($).written("/t.jsonl"), /ENOENT/);
});
