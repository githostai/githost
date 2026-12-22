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
    pictures: [],
    session: undefined,
    untold: false,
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
    told(
      "githost: there's work under your name on githost, and no status says what you're on.",
    ),
    undefined,
  );
});

void test("a file outside its folder isn't gone to, since the files here can't open it", () => {
  const elsewhere = [
    "/home/agent/tmp/phone.png", // paths-ok: made up
    "C:\\tmp\\phone.png",
  ];
  for (const path of elsewhere) {
    const f = new Follower();
    const writing = { id: "e", tool: "Write", path, since: 2 };
    assert.deepEqual(f.hear({ now: { writing } }).sights, []);
    assert.deepEqual(f.hear(edit("e", path)).sights, []);
    assert.deepEqual(f.hear(edit("e", path, true)).sights, []);
  }
});

void test("a picture it looked at comes with the words that follow, by the session it's kept with", () => {
  const hear = (more: object) =>
    new Follower().hear({
      step: "s",
      kind: "said",
      whole: true,
      at: 1,
      text: "The picture above is it.",
      ...more,
    }).said;
  const picture = "a".repeat(64);
  const named = { type: "image", picture, width: 390, height: 844 };
  const said = hear({ session: "s1", pictures: [named, { type: "image" }] });
  assert.equal(said?.session, "s1");
  assert.deepEqual(said.pictures, [
    { id: picture, size: { width: 390, height: 844 } },
    { id: null, size: null },
  ]);
  // From a machine that doesn't say, as one not started since the deploy.
  assert.deepEqual(hear({})?.pictures, []);
  assert.deepEqual(hear({ pictures: "x" })?.pictures, []);
});

void test("a machine that doesn't say which picture leaves it known that there was one, once", () => {
  const f = new Follower();
  const read = (path: string, more = {}) =>
    f.hear({ step: "r", kind: "read", whole: true, path, at: 1, ...more });
  const said = (kind = "said", more = {}) =>
    f.hear({ step: "s", kind, whole: true, at: 2, text: "Here.", ...more }).said
      ?.untold;
  read("app/phone.PNG");
  assert.equal(said(), true);
  assert.equal(said(), false);
  read("app/index.ts");
  assert.equal(said(), false);
  read("gone.png", { failed: true });
  assert.equal(said(), false);
  // Said by the machine after all, or told something else first.
  read("a.webp");
  const picture = "b".repeat(64);
  assert.equal(said("said", { pictures: [{ type: "image", picture }] }), false);
  read("a.webp");
  said("told");
  assert.equal(said(), false);
});
