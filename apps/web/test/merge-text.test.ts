import assert from "node:assert/strict";
import { test } from "node:test";
import { applyChanges, mergeText } from "../src/lib/workspace/merge-text.ts";

const merged = (base: string, mine: string, theirs: string) => {
  const m = mergeText(base, mine, theirs);
  return { text: applyChanges(mine, m.changes), clashes: m.clashes };
};

const base = "one\ntwo\nthree\nfour\nfive\n";

void test("a file you haven't touched becomes what's there now", () => {
  assert.deepEqual(merged(base, base, "one\n2\nthree\nfour\nfive\nsix\n"), {
    text: "one\n2\nthree\nfour\nfive\nsix\n",
    clashes: [],
  });
});

void test("different lines: both changes stay, each where it was made", () => {
  assert.deepEqual(merged(base, `// mine\n${base}`, `${base}// scout\n`), {
    text: `// mine\n${base}// scout\n`,
    clashes: [],
  });
  assert.deepEqual(
    merged(
      base,
      "ONE\ntwo\nthree\nfour\nfive\n",
      "one\nTWO\nthree\nfour\nfive\n",
    ),
    { text: "ONE\nTWO\nthree\nfour\nfive\n", clashes: [] },
  );
});

void test("the same change twice is made once, and asks nothing", () => {
  const both = base.replace("three", "3");
  assert.deepEqual(merged(base, both, both), { text: both, clashes: [] });
  assert.deepEqual(merged(base, `ONE${both.slice(3)}`, both), {
    text: `ONE${both.slice(3)}`,
    clashes: [],
  });
});

void test("the same line changed differently: yours stays, theirs comes back beside it", () => {
  const r = merged(
    base,
    base.replace("three", "my three"),
    `zero\n${base.replace("three", "scout's three")}`,
  );
  assert.equal(r.text, `zero\n${base.replace("three", "my three")}`);
  assert.equal(r.clashes.length, 1);
  const [c] = r.clashes;
  assert.equal(c?.mine, "my three\n");
  assert.equal(c.theirs, "scout's three\n");
  assert.equal(r.text.slice(c.from, c.to), c.mine);
});

void test("a line you changed and they took out isn't lost, and is asked about", () => {
  const r = merged(
    base,
    base.replace("three", "THREE"),
    base.replace("three\n", ""),
  );
  assert.equal(r.text, base.replace("three", "THREE"));
  assert.deepEqual(
    r.clashes.map((c) => [c.mine, c.theirs]),
    [["THREE\n", ""]],
  );
});

void test("a file emptied or rewritten while you typed keeps what you typed", () => {
  for (const theirs of ["", "all new\nnothing kept\n"]) {
    const r = merged(base, base.replace("two", "two, mine"), theirs);
    assert.ok(r.clashes.length > 0);
    assert.match(r.text, /two, mine/);
  }
});

/** A small repeatable random source, so a failure can be run again. */
function rolls(seed: number): (n: number) => number {
  let s = seed;
  return (n) => {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return (s >> 8) % n;
  };
}

void test("any two sets of edits: no line of either is lost, and who went first doesn't matter", () => {
  for (let seed = 1; seed <= 6000; seed++) {
    const roll = rolls(seed);
    const from = Array.from(
      { length: roll(9) },
      (_, i) => `l${String(roll(3) === 0 ? 0 : i)}`,
    );
    const edit = (who: string): string => {
      const lines = [...from];
      for (let n = 1 + roll(3); n > 0; n--) {
        const at = roll(lines.length + 1);
        const what = roll(3);
        if (what === 0) lines.splice(at, 0, `${who}${String(n)}`);
        else if (what === 1) lines.splice(at, 1);
        else if (at < lines.length)
          lines[at] = `${lines[at] ?? ""} ${who}${String(n)}`;
      }
      return lines.join("\n") + (roll(3) === 0 ? "" : "\n");
    };
    const b = from.join("\n") + (roll(3) === 0 ? "" : "\n");
    const mine = edit("m");
    const theirs = edit("t");
    const why = `seed ${String(seed)}: ${JSON.stringify({ b, mine, theirs })}`;
    const r = merged(b, mine, theirs);
    assert.equal(merged(b, b, theirs).text, theirs, why);
    for (const c of r.clashes)
      assert.equal(r.text.slice(c.from, c.to), c.mine, why);
    // Every line that one of them wrote is in the text, or in a clash as theirs.
    const kept =
      `${r.text}\n${r.clashes.map((c) => c.theirs).join("\n")}`.split("\n");
    for (const l of [...mine.split("\n"), ...theirs.split("\n")])
      if (/[mt]\d/.test(l)) assert.ok(kept.includes(l), `${l} lost; ${why}`);
    const back = merged(b, theirs, mine);
    assert.equal(back.clashes.length, r.clashes.length, why);
    if (r.clashes.length === 0) assert.equal(back.text, r.text, why);
  }
});
