import assert from "node:assert/strict";
import { test } from "node:test";
import { Follower, names } from "../src/lib/workspace/follow.ts";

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
const changed = (path: string, during: string[]) => ({
  changed: path,
  diff: "@@ -1 +1 @@\n-a\n+b\n",
  gone: false,
  during,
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
  assert.deepEqual(f.hear(changed("a.ts", ["e"])), {
    sights: [{ kind: "change", path: "a.ts" }],
    changed: ["a.ts"],
  });
});

void test("every changed file is marked, and its face goes only to one it can answer for", () => {
  const f = new Follower();
  f.hear(command("s", "sed -i s/a/b/ src/day.ts && npm test"));
  f.hear(edit("e", "other.ts"));
  const face = (path: string, during: string[]): boolean => {
    const h = f.hear(changed(path, during));
    assert.deepEqual(h.changed, [path]);
    return h.sights.length > 0;
  };
  assert.equal(face("app/src/day.ts", ["s"]), true);
  // The tests rewrote it, or its person saved it meanwhile: the page can't say.
  assert.equal(face("app/test/snapshot.json", ["s"]), false);
  assert.equal(face("app/src/day.ts", ["e"]), false);
  assert.equal(face("app/src/day.ts", []), false);
  assert.equal(face("app/src/day.ts", ["unheard of"]), false);
});

void test("a file is named by its whole name only", () => {
  assert.ok(names("cat > src/day.ts <<'E'", "app/src/day.ts"));
  assert.ok(names('open("day.ts").read()', "day.ts"));
  assert.ok(names("Then look at day.ts.", "day.ts"));
  assert.ok(names("birthday.ts day.ts", "day.ts"));
  assert.ok(!names("cat birthday.ts", "day.ts"));
  assert.ok(!names("cat day.tsx", "day.ts"));
  assert.ok(!names("cat day.ts.bak", "day.ts"));
  assert.ok(!names("cat day.test.ts", "day.ts"));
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
    thinking: 4,
    waiting: undefined,
  });
  assert.equal(f.hear({ away: "It's asleep." }).away, "It's asleep.");
  for (const odd of [null, 3, "x", {}, { step: 4 }, { changed: 1 }])
    assert.deepEqual(f.hear(odd).sights, []);
});
