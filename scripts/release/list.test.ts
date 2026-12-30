import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  TARGETS,
  type RunnerList,
} from "../../apps/auth/src/release/runner-list.ts";
import { formula, mattering } from "./formula.ts";
import {
  type Entry,
  formulaSum,
  keyIn,
  readList,
  takeBack,
  withRelease,
  writeList,
} from "./list.ts";

const folder = mkdtempSync(join(tmpdir(), "list-"));
process.on("exit", () => {
  rmSync(folder, { recursive: true, force: true });
});
const make = (
  name: string,
): { file: string; status: number | null; out: string } => {
  const file = join(folder, name);
  const r = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "list-key.ts"), file],
    { encoding: "utf8" },
  );
  return { file, status: r.status, out: r.stdout + r.stderr };
};

const release = (version: string): Entry => ({
  version,
  commit: "c".repeat(40),
  formula: "f".repeat(64),
  files: Object.fromEntries(
    TARGETS.map((t) => [`githost-runner-${version}-${t}`, "a".repeat(64)]),
  ),
  takenBack: false,
});

void test("the key is made once, for its owner alone, and only its public half is printed", async () => {
  const { file, out } = make("one.key");
  const secret = readFileSync(file, "utf8").trim();
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(out.trim(), (await keyIn(file)).open);
  assert.ok(!out.includes(secret));
  const again = make("one.key");
  assert.notEqual(again.status, 0);
  assert.ok(!again.out.includes(secret));
  assert.equal(readFileSync(file, "utf8").trim(), secret);
});

void test("releases are added and taken back, one number at a time, and another key opens none of it", async () => {
  const key = await keyIn(make("two.key").file);
  const other = await keyIn(make("three.key").file);
  const next = async (
    last: RunnerList | undefined,
    versions: readonly Entry[],
  ): Promise<RunnerList> =>
    readList(await writeList(last, versions, key), key.open);
  const one = await next(undefined, withRelease(undefined, release("1.0.0")));
  const file = await writeList(one, withRelease(one, release("1.1.0")), key);
  const two = await readList(file, key.open);
  const three = await next(two, takeBack(two, "1.1.0"));
  assert.deepEqual([one.number, two.number, three.number], [1, 2, 3]);
  assert.deepEqual(
    three.versions.map((v) => [v.version, v.takenBack]),
    [
      ["1.0.0", false],
      ["1.1.0", true],
    ],
  );
  // Nothing is signed that undoes what the last list said.
  await assert.rejects(writeList(three, two.versions, key), /can't return/);
  await assert.rejects(writeList(two, one.versions, key), /is missing/);
  await assert.rejects(
    writeList(one, [{ ...release("1.0.0"), commit: "d".repeat(40) }], key),
    /isn't what the last list says/,
  );
  await assert.rejects(readList(file, other.open), /signature is wrong/);
  assert.throws(() => withRelease(two, release("1.1.0")), /already/);
  assert.throws(() => takeBack(two, "9.9.9"), /isn't on the list/);
});

void test("what a release mends can be reworded, and nothing else in the formula can", () => {
  const sums = {
    "aarch64-apple-darwin": "a".repeat(64),
    "x86_64-apple-darwin": "b".repeat(64),
    "aarch64-unknown-linux-musl": "c".repeat(64),
    "x86_64-unknown-linux-musl": "d".repeat(64),
  };
  const plain = formula("githost-runner", "1.2.3", sums);
  const says = (mends: string): string =>
    mattering(plain, `Mends: ${mends}\nNeeded: no\n`, "1.2.3", "").formula;
  assert.notEqual(says("one"), says("two"));
  assert.equal(formulaSum(says("one")), formulaSum(says("two")));
  assert.equal(formulaSum(says("one")), formulaSum(plain));
  for (const other of [
    plain.replace("a".repeat(64), "e".repeat(64)),
    plain.replace("  version", "  # mends nothing\n  version"),
    plain.replace("  version", '  system "x" # mends 1.2.3: one\n  version'),
  ])
    assert.notEqual(formulaSum(other), formulaSum(plain));
});
