// What the agent is doing now, kept in the file its runner names (GITHOST_NOW), for whoever follows
// it live (githost/program#489). A file of its own, as the plugin keeps one session's state in its
// module.
//
//   node --test plugins/githost/test/now.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Doing,
  FOLLOWED_TOOLS,
  type Hook,
  type Host,
  MAX_INPUT_CHARS,
  Now,
  register,
  type StepHook,
} from "../hooks/register.ts";
import { bareHost } from "./stub.ts";

/** A `Now` whose clock goes up by one each time it's read, and what it last said. */
function kept(): { now: Now; last: () => Doing | undefined; said: Doing[] } {
  const said: Doing[] = [];
  let at = 0;
  const now = new Now(
    (doing) => said.push(doing),
    () => ++at,
  );
  return { now, said, last: () => said.at(-1) };
}

void test("a turn says why nothing moves: waiting for the model, thinking, and neither once it answers", () => {
  const { now, last, said } = kept();
  // A process that died here may have left something: the first thing said is that nothing runs.
  assert.deepEqual(said, [{ running: [] }]);
  now.turn(true);
  assert.deepEqual(last(), { turn_since: 1, running: [] });
  now.asked();
  assert.deepEqual(last(), { turn_since: 1, waiting_since: 2, running: [] });
  // The envelope and other things of Claude Code's own are no answer yet.
  now.piece({ kind: "engine" });
  assert.deepEqual(last(), { turn_since: 1, waiting_since: 2, running: [] });
  now.piece({ kind: "thinking" });
  assert.deepEqual(last(), { turn_since: 1, thinking_since: 3, running: [] });
  // Said once, not for each piece.
  const sofar = said.length;
  now.piece({ kind: "thinking" });
  assert.equal(said.length, sofar);
  now.piece({ kind: "text" });
  assert.deepEqual(last(), { turn_since: 1, running: [] });
  now.piece({ kind: "text" });
  now.piece({ kind: "stop" });
  assert.equal(said.length, sofar + 1);
  now.turn(false);
  assert.deepEqual(last(), { running: [] });
});

void test("commands at once are each there until their own end, and a helper's outlives the turn", () => {
  const { now, last } = kept();
  const ids = () => last()?.running.map((c) => c.id);
  now.turn(true);
  const a = now.began({ tool: "Bash", tool_use_id: "a", command: "pnpm test" });
  const b = now.began({ tool: "Write", tool_use_id: "b", file_path: "/x" });
  now.began({ tool: "Bash", tool_use_id: "c", agentId: "h1", command: "ls" });
  assert.deepEqual(last()?.running, [
    { id: "a", tool: "Bash", input: { command: "pnpm test" }, at: 2 },
    { id: "b", tool: "Write", input: { file_path: "/x" }, at: 3 },
    { id: "c", tool: "Bash", input: { command: "ls" }, at: 4, helper: "h1" },
  ]);
  a();
  assert.deepEqual(ids(), ["b", "c"]);
  // The turn was stopped with b running; its end comes after, and takes nothing else away.
  now.turn(false);
  assert.deepEqual(ids(), ["c"]);
  b();
  assert.deepEqual(ids(), ["c"]);
});

void test("a long input keeps its short arguments, and says it was cut", () => {
  const { now, last } = kept();
  now.began({
    tool: "Write",
    tool_use_id: "a",
    file_path: "/long.txt",
    content: "x".repeat(MAX_INPUT_CHARS),
  });
  assert.deepEqual(last()?.running, [
    {
      id: "a",
      tool: "Write",
      input: { file_path: "/long.txt" },
      cut: true,
      at: 1,
    },
  ]);
});

void test("a call being written says which file it's for once the path is whole, and stops at its last letter", () => {
  const { now, last, said } = kept();
  const path = 'C:\\a "quoted" {file}.ts';
  const args = JSON.stringify({
    file_path: path,
    content: '} "file_path": "/other" \\',
  });
  now.asked();
  now.piece({ kind: "tool", id: "a", name: "Write", index: 1 });
  const call = { id: "a", tool: "Write", since: 2 };
  assert.deepEqual(last(), { writing: call, running: [] });
  const from = said.length;
  // Another block's piece isn't this call's.
  now.piece({ kind: "input", index: 0, json: "}" });
  for (const json of args) now.piece({ kind: "input", index: 1, json });
  // The file once, then its text as it's written, no oftener than a person could see it, then that
  // it's written.
  const told = said.slice(from);
  assert.deepEqual(told[0], { writing: { ...call, path }, running: [] });
  assert.deepEqual(told.at(-1), { running: [] });
  const texts = told.slice(1, -1).map((d) => d.writing?.text ?? "");
  assert.ok(texts.length >= 1 && texts.length < 5, String(texts.length));
  assert.equal(texts[0], "");
  for (const t of texts)
    assert.ok('} "file_path": "/other" \\'.startsWith(t), t);
  // One stopped halfway goes with its answer.
  now.piece({ kind: "tool", id: "b", name: "Bash", index: 2 });
  now.piece({ kind: "input", index: 2, json: '{"command":"sl' });
  now.answered();
  assert.deepEqual(last(), { running: [] });
});

void test("the script being written is told as it comes, decoded, and only its own argument's", () => {
  let at = 0;
  const said: Doing[] = [];
  const now = new Now(
    (d) => said.push(d),
    () => (at += 60),
  );
  const command =
    "cd web && python3 - <<'E'\nprint(\"caf\u00e9 \\\\ done\")\nE";
  const args = JSON.stringify({
    description: 'a quoted "command": x',
    command,
    timeout: 5,
  });
  now.asked();
  now.piece({ kind: "tool", id: "a", name: "Bash", index: 0 });
  // A letter at a time, and escapes cut in the middle.
  for (const json of args) now.piece({ kind: "input", index: 0, json });
  const texts = said.flatMap((d) =>
    d.writing?.text === undefined ? [] : [d.writing.text],
  );
  assert.ok(texts.length > 2, String(texts.length));
  for (const t of texts) assert.ok(command.startsWith(t), t);
  // The last piece said ends its text; the call's own beginning has it whole.
  assert.ok((texts.at(-1) ?? "").length > command.length / 2);
});

void test("with nobody following nothing is said and no argument read, and somebody who comes is told all of it", async () => {
  const said: Doing[] = [];
  let isWanted = false;
  let looks = 0;
  const now = new Now(
    (d) => said.push(d),
    () => 1,
    async () => (looks++, isWanted),
  );
  const settle = () => new Promise((ok) => setTimeout(ok, 0));
  await settle();
  now.turn(true);
  now.asked();
  now.piece({ kind: "thinking" });
  now.piece({ kind: "tool", id: "a", name: "Bash", index: 0 });
  now.piece({ kind: "input", index: 0, json: '{"command":"sleep 9"}' });
  const ended = now.began({
    tool: "Bash",
    tool_use_id: "a",
    command: "sleep 9",
  });
  await settle();
  assert.equal(said.length, 0);
  // Looked at once when it began, once for the request and once as each call begins: never per piece.
  assert.equal(looks, 3);

  // Somebody comes while the command runs: the next look tells them all of it.
  isWanted = true;
  now.began({
    tool: "Bash",
    tool_use_id: "b",
    command: "x".repeat(70 * 1024),
    description: "long",
  });
  await settle();
  assert.deepEqual(
    said.at(-1)?.running.map((c) => [c.id, c.cut ?? false]),
    [
      ["a", false],
      ["b", true],
    ],
  );
  assert.deepEqual(said.at(-1)?.running[1]?.input, { description: "long" });
  ended();
  assert.deepEqual(
    said.at(-1)?.running.map((c) => c.id),
    ["b"],
  );

  // They leave: nothing more is said.
  isWanted = false;
  now.asked();
  await settle();
  const count = said.length;
  now.turn(false);
  assert.equal(said.length, count);
});

void test("a command in the background is there until Claude Code says it ended", () => {
  const { now, last } = kept();
  const ids = () => last()?.running.map((c) => c.id);
  const start = (id: string, task: string) => {
    now.began({ tool: "Bash", tool_use_id: id, command: "pnpm test" })({
      result: { backgroundTaskId: task },
    });
  };
  now.turn(true);
  start("a", "task-a");
  start("b", "task-b");
  start("c", "task-c");
  assert.equal(last()?.running[0]?.background, true);
  now.turn(false);
  assert.deepEqual(ids(), ["a", "b", "c"]);
  now.notified("<task-id>task-a</task-id> has printed nothing for a while");
  assert.deepEqual(ids(), ["a", "b", "c"]);
  now.notified("<task-id>task-a</task-id><status>completed</status>");
  assert.deepEqual(ids(), ["b", "c"]);
  // One whose end wasn't told, such as one the agent stopped, goes when a turn ends without it.
  now.inBackground(undefined);
  assert.deepEqual(ids(), ["b", "c"]);
  now.inBackground([
    { id: "task-b", status: "running" },
    { id: "task-c", status: "killed" },
  ]);
  assert.deepEqual(ids(), ["b"]);
  // When it began is known while it runs, and only for a call that was seen.
  assert.equal(typeof now.beganAt("task-b"), "number");
  assert.equal(now.beganAt("task-c"), undefined);
});

void test("the session keeps the file its runner names, never waiting for it, and a command that fails leaves it", async () => {
  const hooks = new Map<string, Hook>();
  const matched = new Map<string, unknown>();
  let step: StepHook | undefined;
  register((event: string, a: unknown, b?: unknown): void => {
    if (event === "turn.step") step = a as StepHook;
    // Its first hook of `tool.run` is the one that follows; the other sends a comment's pictures.
    else if (event !== "tool.run" || !hooks.has(event)) {
      hooks.set(event, (b ?? a) as Hook);
      if (b !== undefined) matched.set(event, a);
    }
  });
  const files = new Map<string, string>();
  const bare = bareHost();
  let isStuck = false;
  const looked: string[] = [];
  const $: Host = {
    ...bare,
    env: {
      get: async (name) => (name === "GITHOST_NOW" ? "/s/now.json" : undefined),
    },
    fs: {
      ...bare.fs,
      // Somebody follows it.
      exists: async (path) => (looked.push(path), true),
      write: async (path, data) => {
        if (isStuck) await new Promise(() => undefined);
        files.set(path, data);
      },
      rename: async (from, to) => {
        files.set(to, files.get(from) ?? "");
        files.delete(from);
      },
    },
  };
  const settle = () => new Promise((ok) => setTimeout(ok, 20));
  const doing = async (): Promise<Doing> => {
    await settle();
    return JSON.parse(files.get("/s/now.json") ?? "") as Doing;
  };
  const fire = async (
    event: string,
    e: unknown,
    next: () => unknown = () => e,
  ) => await hooks.get(event)?.($, e, async () => next());

  await fire("session.start", {});
  assert.deepEqual(await doing(), { running: [] });
  assert.deepEqual(looked, ["/s/now.json.wanted"]);
  await fire("turn.start", {});
  assert.deepEqual(Object.keys(await doing()), ["turn_since", "running"]);

  assert.ok(step !== undefined);
  const seen: string[][] = [];
  const reply = step($, {}, async function* () {
    seen.push(Object.keys(await doing()));
    yield { kind: "thinking", index: 0, text: "secret" };
    seen.push(Object.keys(await doing()));
    yield { kind: "tool", index: 1, id: "a", name: "Bash" };
    seen.push(Object.keys(await doing()));
    return {};
  });
  for await (const _ of reply);
  assert.deepEqual(seen, [
    ["turn_since", "waiting_since", "running"],
    ["turn_since", "thinking_since", "running"],
    ["turn_since", "writing", "running"],
  ]);
  assert.deepEqual(Object.keys(await doing()), ["turn_since", "running"]);
  // A helper's request says nothing of the main conversation.
  for await (const _ of step($, { agentId: "h1" }, async function* () {
    assert.deepEqual(Object.keys(await doing()), ["turn_since", "running"]);
    yield { kind: "text", index: 0, text: "hi" };
    return {};
  }));

  assert.deepEqual(matched.get("tool.run"), { tool: FOLLOWED_TOOLS });
  const call = { tool: "Bash", tool_use_id: "a", command: "false" };
  await assert.rejects(
    fire("tool.run", call, async () => {
      assert.deepEqual(
        (await doing()).running.map((c) => c.input),
        [{ command: "false" }],
      );
      throw new Error("stopped");
    }),
    /stopped/,
  );
  assert.deepEqual((await doing()).running, []);

  // A disk that never answers holds nothing up.
  isStuck = true;
  assert.equal(await fire("tool.run", call, () => "ran"), "ran");
});
