import assert from "node:assert/strict";
import { test } from "node:test";
import { applyChanges } from "../src/lib/workspace/merge-text.ts";
import {
  arrived,
  opened,
  puttingBack,
  readText,
  saved,
  toBytes,
} from "../src/lib/workspace/shared-file.ts";

const start = "a\nb\nc\nd\ne\n";

void test("somebody writes elsewhere while you type: theirs arrive and nothing of yours is missing", () => {
  const f = opened(start, "1");
  const r = arrived(f, "a\nb, typing\nc\nd\ne\n", "a\nb\nc\nd\nE\n", "2");
  assert.equal(
    applyChanges("a\nb, typing\nc\nd\ne\n", r.changes),
    "a\nb, typing\nc\nd\nE\n",
  );
  assert.deepEqual(r.clashes, []);
  assert.equal(r.takenOut, undefined);
  assert.equal(r.file.etag, "2");
});

void test("you saved, then an older copy is written back: it's noticed, and one press puts yours beside theirs", () => {
  const mine = "a\nb\nc, mine\nd\ne\n";
  const f = saved(opened(start, "1"), mine, "2");
  const r = arrived(f, mine, "a, scout\nb\nc\nd\ne\n", "3");
  const now = applyChanges(mine, r.changes);
  assert.equal(now, "a, scout\nb\nc\nd\ne\n");
  assert.ok(r.takenOut !== undefined);
  // Typed something more since: it stays too.
  const later = now.replace("e\n", "e, more\n");
  const back = puttingBack(r.takenOut, later);
  assert.equal(
    applyChanges(later, back.changes),
    "a, scout\nb\nc, mine\nd\ne, more\n",
  );
  assert.deepEqual(back.clashes, []);
});

void test("left out, it isn't asked about again; put back and saved, it's yours again", () => {
  const mine = "a\nb\nc, mine\nd\ne\n";
  const first = arrived(saved(opened(start, "1"), mine, "2"), mine, start, "3");
  assert.ok(first.takenOut !== undefined);
  assert.equal(
    arrived(first.file, start, "A\nb\nc\nd\ne\n", "4").takenOut,
    undefined,
  );
  const again = saved(first.file, mine, "5");
  assert.ok(arrived(again, mine, start, "6").takenOut !== undefined);
});

void test("an agent that read yours and wrote around it takes nothing out", () => {
  const mine = "a\nb\nc, mine\nd\ne\n";
  let f = saved(opened(start, "1"), mine, "2");
  let text = mine;
  for (const theirs of [
    "a\nb\nc, mine\nd\ne\nf\n",
    "zero\na\nb\nc, mine\ne\nf\n",
  ]) {
    const r = arrived(f, text, theirs, "n");
    assert.equal(r.takenOut, undefined);
    text = applyChanges(text, r.changes);
    assert.equal(text, theirs);
    f = r.file;
  }
  // And the older copy is still noticed after all that.
  assert.ok(
    arrived(f, text, "zero\na\nb\nc\ne\nf\n", "n").takenOut !== undefined,
  );
});

void test("your line, rewritten by somebody else, is said too, with yours to go back to", () => {
  const mine = "a\nb\nc, mine\nd\ne\n";
  const r = arrived(
    saved(opened(start, "1"), mine, "2"),
    mine,
    "a\nb\nc, scout\nd\ne\n",
    "3",
  );
  assert.ok(r.takenOut !== undefined);
  const back = puttingBack(r.takenOut, "a\nb\nc, scout\nd\ne\n");
  assert.deepEqual(
    back.clashes.map((c) => [c.mine, c.theirs]),
    [["c, scout\n", "c, mine\n"]],
  );
});

void test("a line you saved and went on typing in, changed by somebody else: one question about it, not two", () => {
  const f = saved(opened(start, "1"), "a\nb\nc, mine\nd\ne\n", "2");
  const r = arrived(
    f,
    "a\nb\nc, mine and more\nd\ne\n",
    "a\nb\nc, scout\nd\ne\n",
    "3",
  );
  assert.deepEqual(
    r.clashes.map((c) => [c.mine, c.theirs]),
    [["c, mine and more\n", "c, scout\n"]],
  );
  assert.equal(r.takenOut, undefined);
  // Another line of yours went at the same time, and that one is said.
  const two = saved(opened(start, "1"), "a, mine\nb\nc, mine\nd\ne\n", "2");
  const both = arrived(
    two,
    "a, mine\nb\nc, mine and more\nd\ne\n",
    "a\nb\nc, scout\nd\ne\n",
    "3",
  );
  assert.deepEqual(both.takenOut?.lost, ["a, mine"]);
});

const bytes = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;

void test("a file is saved with the bytes it had, wherever nobody changed it", () => {
  for (const s of [
    "",
    "a\n",
    "a\r\nb\r\n",
    "a\r\nb\n",
    "\uFEFFa\n",
    "a\rb\r\n",
    "é 日本 🚢",
    "\n\n",
    "\r\n",
  ]) {
    const r = readText(bytes(s));
    assert.ok(r !== undefined);
    assert.equal(
      new TextDecoder("utf-8", { ignoreBOM: true }).decode(
        toBytes(r.text, r.ends),
      ),
      s,
      JSON.stringify(s),
    );
  }
  assert.equal(readText(bytes("a\r\nb\r\n"))?.text, "a\nb\n");
});

void test("what isn't text isn't opened to edit", () => {
  assert.equal(readText(new Uint8Array([0xff, 0xfe, 0x00]).buffer), undefined);
  assert.equal(readText(bytes("a\0b")), undefined);
});

void test("any two sets of edits, saved then overwritten: every line you wrote can be put back beside theirs", () => {
  for (let seed = 1; seed <= 3000; seed++) {
    let s = seed;
    const roll = (n: number): number => {
      s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
      return (s >> 8) % n;
    };
    const from = Array.from({ length: 2 + roll(7) }, (_, i) => `l${String(i)}`);
    const edit = (who: string): string => {
      const lines = [...from];
      for (let n = 1 + roll(2); n > 0; n--) {
        const at = roll(lines.length);
        if (roll(2) === 0) lines.splice(at, 0, `${who}${String(n)}`);
        else lines[at] = `${lines[at] ?? ""} ${who}${String(n)}`;
      }
      return `${lines.join("\n")}\n`;
    };
    const b = `${from.join("\n")}\n`;
    const [mine, theirs] = [edit("m"), edit("t")];
    const why = JSON.stringify({ seed, b, mine, theirs });
    const r = arrived(saved(opened(b, "1"), mine, "2"), mine, theirs, "3");
    const shown = applyChanges(mine, r.changes);
    assert.equal(shown, theirs, why);
    assert.ok(r.takenOut !== undefined, why);
    const back = puttingBack(r.takenOut, shown);
    const all = [
      applyChanges(shown, back.changes),
      ...back.clashes.map((c) => c.theirs),
    ]
      .join("\n")
      .split("\n");
    for (const l of [...mine.split("\n"), ...theirs.split("\n")])
      if (/[mt]\d/.test(l)) assert.ok(all.includes(l), `${l}: ${why}`);
  }
});
