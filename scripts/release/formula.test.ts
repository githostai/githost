import { test } from "node:test";
import assert from "node:assert/strict";
import { formula, mattering } from "./formula.ts";

const sums = {
  "aarch64-apple-darwin": "a".repeat(64),
  "x86_64-apple-darwin": "b".repeat(64),
  "aarch64-unknown-linux-musl": "c".repeat(64),
  "x86_64-unknown-linux-musl": "d".repeat(64),
};

void test("each kind of computer gets its own archive and sum", () => {
  const f = formula("githost-runner", "1.2.3", sums);
  assert.match(f, /^class GithostRunner < Formula$/m);
  const at =
    "https://github.com/githostai/githost/releases/download/runner-v1.2.3";
  for (const [os, cpu, target] of [
    ["macos", "arm", "aarch64-apple-darwin"],
    ["macos", "intel", "x86_64-apple-darwin"],
    ["linux", "arm", "aarch64-unknown-linux-musl"],
    ["linux", "intel", "x86_64-unknown-linux-musl"],
  ] as const) {
    const part = f.slice(f.indexOf(`on_${os} do`));
    const block =
      part.slice(part.indexOf(`on_${cpu} do`)).split("end")[0] ?? "";
    assert.ok(
      block.includes(`"${at}/githost-runner-1.2.3-${target}.tar.gz"`),
      target,
    );
    assert.ok(block.includes(`"${sums[target]}"`), target);
  }
});

void test("it says what to do next, and tries the version it installed", () => {
  const f = formula("githost-runner", "1.2.3", sums);
  assert.match(f, /in a terminal: githost-runner join <code>$/m);
  assert.match(f, /run githost-runner leave/);
  assert.ok(
    f.includes(
      'assert_equal "githost-runner #{version}", shell_output("#{bin}/githost-runner --version").strip',
    ),
  );
});

void test("nothing but a plain name, version and sum gets into it", () => {
  assert.throws(() => formula('x"; system("x")', "1.2.3", sums), /name/);
  assert.throws(() => formula("githost-runner", "v1.2.3", sums), /version/);
  assert.throws(
    () =>
      formula("githost-runner", "1.2.3", {
        ...sums,
        "x86_64-apple-darwin": "",
      }),
    /x86_64-apple-darwin/,
  );
});

void test("what a release mends stands in the formula until a later one mends something (githost#1177)", () => {
  const lines = (f: string): string[] =>
    f.split("\n").filter((l) => /^ {2}(version|# )/.test(l));
  const release = (version: string, notes: string, last: string) =>
    mattering(formula("githost-runner", version, sums), notes, version, last);
  const before = formula("githost-runner", "1.2.2", sums);

  const one = release(
    "1.2.3",
    "Mends: Agents keep $& and what they're sent.\nNeeded: no\n\nThe notes.\n",
    before,
  );
  assert.deepEqual(lines(one.formula), [
    '  version "1.2.3"',
    "  # mends 1.2.3: Agents keep $& and what they're sent.",
  ]);
  assert.equal(one.body, "The notes.\n");

  const two = release(
    "1.2.4",
    "Mends: nothing\nNeeded: Agents can't start with an older one.\n\nNotes.",
    one.formula,
  );
  assert.deepEqual(lines(two.formula), [
    '  version "1.2.4"',
    "  # mends 1.2.3: Agents keep $& and what they're sent.",
    "  # needed 1.2.4: Agents can't start with an older one.",
  ]);

  const three = release(
    "1.2.5",
    "Mends: Something else.\nNeeded: no\n\nNotes.",
    two.formula,
  );
  assert.deepEqual(lines(three.formula), [
    '  version "1.2.5"',
    "  # mends 1.2.5: Something else.",
    "  # needed 1.2.4: Agents can't start with an older one.",
  ]);
});

void test("notes that don't say what matters aren't published", () => {
  const f = formula("githost-runner", "1.2.3", sums);
  const refused = (notes: string, why: RegExp): void => {
    assert.throws(() => mattering(f, notes, "1.2.3", f), why);
  };
  refused("The notes.", /don't begin with/);
  refused("Mends: nothing\n\nThe notes.", /don't begin with/);
  refused("Mends:\nNeeded: no\n", /don't begin with/);
  refused(`Mends: ${"x".repeat(201)}\nNeeded: no\n`, /over 200/);
});
