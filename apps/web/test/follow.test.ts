import assert from "node:assert/strict";
import { test } from "node:test";
import { Follower, inFolder } from "../src/lib/workspace/follow.ts";

const command = (id: string, text: string, over?: { failed: boolean }) => ({
  step: id,
  whole: over !== undefined,
  kind: "command",
  command: text,
  why: "Run the test",
  at: 5,
  began: 1,
  ...(over === undefined ? {} : { result: "out", ...over }),
});
const edit = (id: string, path: string, whole = false) => ({
  step: id,
  whole,
  kind: "edit",
  path,
  at: 1,
  began: 1,
});
const changed = (path: string, by?: string) => ({
  changed: path,
  diff: "@@ -1 +1 @@\n-a\n+b\n",
  gone: false,
  during: ["s"],
  ...(by === undefined ? {} : { by }),
});

void test("a command is gone to as it begins, once, and again as it ends", () => {
  const f = new Follower();
  assert.deepEqual(f.hear(command("a", "npm test")).sights, [
    { kind: "run", step: "a" },
  ]);
  const end = f.hear(command("a", "npm test", { failed: true }));
  assert.deepEqual(end.sights, [{ kind: "ran", step: "a", failed: true }]);
  assert.deepEqual(end.command?.over, { result: "out", failed: true });
  // One that was only heard of once it was over still has its beginning.
  assert.deepEqual(
    f.hear(command("b", "ls", { failed: false })).sights.map((s) => s.kind),
    ["run", "ran"],
  );
});

void test("a script is gone to while it's written, and not again as it runs", () => {
  const f = new Follower();
  const writing = {
    now: { turn_since: 1, writing: { id: "a", tool: "Bash", since: 2 } },
  };
  assert.deepEqual(f.hear(writing).sights, [{ kind: "run", step: "a" }]);
  assert.deepEqual(f.hear(command("a", "npm test")).sights, []);
});

void test("its face sets off when it names a file, and goes to what its edit changed", () => {
  const f = new Follower();
  const writing = {
    now: { writing: { id: "e", tool: "Edit", path: "a.ts", since: 2 } },
  };
  assert.deepEqual(f.hear(writing).sights, [{ kind: "look", path: "a.ts" }]);
  f.hear(edit("e", "a.ts"));
  assert.deepEqual(f.hear(changed("a.ts", "e")), {
    sights: [{ kind: "change", path: "a.ts" }],
    changed: ["a.ts"],
  });
});

void test("every changed file is marked, and its face goes only to one the machine says is its own", () => {
  const f = new Follower();
  assert.deepEqual(f.hear(changed("day.ts", "s")).sights, [
    { kind: "change", path: "day.ts" },
  ]);
  // Its tests rewrote it, or its person saved it meanwhile: nobody's face.
  assert.deepEqual(f.hear(changed("snapshot.json")), {
    sights: [],
    changed: ["snapshot.json"],
  });
});

void test("a script comes as it's written", () => {
  assert.deepEqual(new Follower().hear({ writing: "a", more: "sed -i" }).more, {
    id: "a",
    text: "sed -i",
    again: false,
  });
});

void test("what it did before the page came is told and not gone to; what it's still running is", () => {
  const f = new Follower();
  const over = f.hear({ ...command("a", "ls", { failed: false }), past: true });
  assert.deepEqual(over.sights, []);
  assert.equal(over.command?.id, "a");
  assert.equal(
    f.hear({ ...command("b", "make"), past: true }).sights.length,
    1,
  );
});

void test("words are said, a pause says since when, and what it doesn't know is nothing", () => {
  const f = new Follower();
  const said = { step: "w", whole: true, kind: "said", text: "Hm.", at: 9 };
  assert.deepEqual(f.hear(said).said, {
    id: "w",
    by: "agent",
    text: "Hm.",
    at: 9,
  });
  const thinking = { now: { turn_since: 1, thinking_since: 4, running: [] } };
  assert.deepEqual(f.hear(thinking).now, {
    turn: 1,
    asking: false,
    thinking: 4,
    waiting: undefined,
    writing: undefined,
  });
  const asking = { for: "permission prompt", since: 5 };
  assert.equal(
    f.hear({ now: { turn_since: 1, running: ["c"], asking } }).now?.asking,
    true,
  );
  assert.equal(f.hear({ away: "It's asleep." }).away, "It's asleep.");
  for (const odd of [null, 3, "x", {}, { step: 4 }, { changed: 1 }])
    assert.deepEqual(f.hear(odd).sights, []);
});

void test("a command says its folder as the tree does, and is otherwise as written", () => {
  const f = new Follower();
  assert.equal(f.hear({ folder: "/work/a1" }).folder, "/work/a1");
  assert.equal(
    inFolder("cd /work/a1/app/ && npm test", "/work/a1"),
    "cd app/ && npm test",
  );
  assert.equal(inFolder("cd /work/a1 && ls", "/work/a1/"), "cd . && ls");
  assert.equal(inFolder("cat /etc/hosts", undefined), "cat /etc/hosts");
  assert.equal(inFolder("cd /work/a", "/work/a1"), "cd ");
});

void test("what somebody wrote to it shows as they wrote it, and githost's own reminders to it don't", () => {
  const told = (words: string): string | undefined =>
    new Follower().hear({
      step: "t",
      kind: "told",
      whole: true,
      at: 1,
      text: `The githost plugin sent a message:\n${words}\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above.`,
    }).said?.text;
  assert.equal(
    told(
      "githost delivery a6082331d6d5: a message for you.\n- Message from ada (your person), sent just now (Dec 22, 3:35 AM UTC):\n  > Run the tests,\n  > please.",
    ),
    "Run the tests,\nplease.",
  );
  assert.equal(
    told("githost: you've done work and haven't said what you're on."),
    undefined,
  );
});
