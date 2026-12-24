// A yes to sharing, heard as the next message is sent, through the plugin's own hooks
// (githost/githost#479). A file of its own, as the plugin keeps one session's state in its module.
//
//   node --test plugins/githost/test/hear.test.ts

import { noTimers } from "./stub.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Host,
  KEPT_BEFORE,
  PICTURES_GO,
  PICTURES_STAY,
  register,
} from "../hooks/register.ts";

type Hook = (
  $: Host,
  e: unknown,
  next: (e: unknown) => Promise<unknown>,
) => Promise<unknown>;

void test("the first message after a yes is sent, and one that entered a turn under way isn't", async () => {
  const hooks = new Map<string, Hook>();
  register((event: string, a: unknown, b?: unknown): void => {
    hooks.set(event, (b ?? a) as Hook);
  });
  const enc = new TextEncoder();
  const store = new Map<string, unknown>();
  const waits: Promise<unknown>[] = [];
  let transcripts = "machine";
  let pictures = false;
  let file = "";
  let held = "";
  const answer = (tool: string, args: Record<string, unknown>): unknown => {
    if (tool === "begin_session")
      return {
        session: "run-1",
        transcripts,
        earlier: false,
        ...(transcripts === "githost" ? { yes: "yes1", pictures } : {}),
        agent_id: 7,
        origin: "http://localhost",
      };
    if (tool === "append_transcript") {
      if (transcripts !== "githost") return { refused: "not-chosen" };
      if (args.text !== "" && args.yes !== "yes1")
        return { refused: "changed" };
      held += String(args.text);
      return {
        bytes: enc.encode(held).byteLength,
        final: false,
        earlier: false,
        yes: "yes1",
        pictures,
      };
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
      exists: async () => false,
      list: async () => [],
      stat: async () => ({ size: enc.encode(file).byteLength }),
      read: async (_p: string, o: { offset?: number; length?: number }) => ({
        base64: Buffer.from(enc.encode(file))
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
  // Claude Code writes the message once the hook lets it on.
  const typed = { kind: "composer" };
  let beside: unknown[] = [];
  const prompt = async (
    text: string,
    origin: { kind: string } = typed,
  ): Promise<void> => {
    const sent = await fire("prompt.submit", { text, origin }, () => {
      file += line("user", text);
    });
    beside = (sent as { context?: unknown[] }).context ?? [];
  };
  // One typed over a running turn, held until that turn is over: written by `write`.
  const queue = async (text: string): Promise<{ write: () => void }> => {
    await fire("prompt.submit", { text, origin: typed, turnId: "t1" });
    return {
      write: () => {
        file += line("user", text);
      },
    };
  };
  const over = async (): Promise<void> => {
    await fire("turn.complete");
    await Promise.all(waits);
  };

  await fire("session.start");
  await prompt("ONE under no");
  await fire("turn.start");
  // A message typed over that turn, still under the no, then the yes. Claude Code writes the message
  // only once the turn is over and githost has said yes.
  const two = await queue("TWO under no, held");
  transcripts = "githost";
  file += line("assistant", "answers ONE");
  await over();
  // What githost has for the agent is handed over just then, by the plugin itself, before the held
  // message is written: it doesn't take the yes.
  await prompt("from githost, first", { kind: "plugin" });
  two.write();
  await fire("turn.start");
  file += line("assistant", "answers TWO");
  await over();
  assert.equal(held, "");

  // A no, then a yes before the next message: that message goes.
  transcripts = "machine";
  await prompt("THREE under no");
  await fire("turn.start");
  file += line("assistant", "answers THREE");
  await over();
  transcripts = "githost";
  await prompt("FOUR after the yes");
  await fire("turn.start");
  file += line("assistant", "answers FOUR");
  await over();
  assert.doesNotMatch(held, /ONE|TWO|THREE/);
  assert.doesNotMatch(held, /from githost/);
  assert.ok(held.startsWith(KEPT_BEFORE));
  assert.match(held, /FOUR after the yes[^]*answers FOUR/);

  // A no, a turn, then a yes, and the next message comes from githost, with nothing of the person's
  // waiting: it goes.
  transcripts = "machine";
  await prompt("FIVE under no");
  await fire("turn.start");
  await over();
  transcripts = "githost";
  await prompt("SIX from githost", { kind: "plugin" });
  await fire("turn.start");
  await over();
  assert.doesNotMatch(held, /FIVE/);
  assert.match(held, /SIX from githost/);
  // None of those yeses covered pictures, and the agent wasn't told that they show.
  assert.deepEqual(beside, []);

  // One does: the agent is told once how to show its person something, and once that it stopped (githost#764).
  const next = async (text: string): Promise<unknown[]> => {
    await prompt(text);
    const told = beside;
    await fire("turn.start");
    await over();
    return told;
  };
  // Under a yes that stands, the message doesn't wait for githost's answer, so either of the two may say it.
  // And the size of the file is trusted a second after a turn's end.
  pictures = true;
  await new Promise((ok) => setTimeout(ok, 1_100));
  assert.deepEqual(
    [...(await next("SEVEN")), ...(await next("EIGHT"))],
    [PICTURES_GO],
  );
  assert.deepEqual(await next("NINE"), []);
  pictures = false;
  assert.deepEqual(
    [...(await next("TEN")), ...(await next("ELEVEN"))],
    [PICTURES_STAY],
  );
  assert.deepEqual(await next("TWELVE"), []);
});
