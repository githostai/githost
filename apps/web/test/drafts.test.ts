import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { DraftSender, thisWindow } from "../src/lib/workspace/drafts.ts";

/** Calls as they reached the machine: which window's copy, and what was done with it. */
const was = globalThis.fetch;
function machine(answers: (n: number) => number): string[] {
  const calls: string[] = [];
  globalThis.fetch = (url, init) => {
    assert.ok(typeof url === "string" && typeof init?.body === "string");
    const q = new URL(url, "http://x").searchParams;
    const tab = q.get("tab") === thisWindow() ? "mine" : (q.get("tab") ?? "");
    const body = JSON.parse(init.body) as { base?: string } | null;
    calls.push(
      q.get("act") === "remove"
        ? `remove ${tab}`
        : `put ${tab}${body?.base === undefined ? "" : " with base"}`,
    );
    return Promise.resolve(
      new Response("{}", { status: answers(calls.length) }),
    );
  };
  return calls;
}
afterEach(() => {
  globalThis.fetch = was;
});
const words = { base: "a", text: "ab" };

void test("the file as it was goes once, and again when the file changed or the machine hasn't got it", async () => {
  const calls = machine((n) => (n === 4 ? 409 : 200));
  const s = new DraftSender({ agent: "a/b" }, "f");
  await s.send("1", words, true);
  await s.send("1", words, true);
  await s.send("2", words, false);
  await s.send("2", words, true);
  assert.deepEqual(calls, [
    "put mine with base",
    "put mine",
    "put mine with base",
    "put mine",
    "put mine with base",
  ]);
});

void test("another window's copy goes only once these words are there", async () => {
  const calls = machine((n) => (n === 1 ? 500 : 200));
  const s = new DraftSender({ agent: "a/b" }, "f");
  s.takeOver("old");
  await s.send("1", words, true);
  assert.deepEqual(calls, ["put mine with base"]);
  await s.send("1", words, true);
  assert.deepEqual(calls.slice(1), ["put mine with base", "remove old"]);
});

void test("saving with nothing sent asks for nothing, and typing after it is still kept", async () => {
  const calls = machine(() => 200);
  const s = new DraftSender({ agent: "a/b" }, "f");
  s.forget();
  await s.send("1", words, true);
  s.forget();
  await s.send("2", words, true);
  assert.deepEqual(calls.at(-1), "put mine with base");
  assert.equal(calls[0], "put mine with base");
});
