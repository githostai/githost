import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import {
  TARGETS,
  type RunnerList,
} from "../../apps/auth/src/release/runner-list.ts";
import { formula } from "./formula.ts";
import { formulaSum, type Entry } from "./list.ts";
import { differences, type Offered, type Seen } from "./look.ts";

const rb = (version: string): string =>
  formula("githost-runner", version, {
    "aarch64-apple-darwin": "a".repeat(64),
    "x86_64-apple-darwin": "a".repeat(64),
    "aarch64-unknown-linux-musl": "a".repeat(64),
    "x86_64-unknown-linux-musl": "a".repeat(64),
  });
const entry = (version: string, takenBack = false): Entry => ({
  version,
  commit: "c".repeat(40),
  formula: formulaSum(rb(version)),
  files: Object.fromEntries(
    TARGETS.map((t) => [`githost-runner-${version}-${t}`, "a".repeat(64)]),
  ),
  takenBack,
});
const listOf = (...entries: Entry[]): RunnerList => ({
  number: 1,
  digest: "",
  versions: entries.map((e) => ({ ...e, digest: "" })),
});
const release = (version: string, draft = false): Offered => ({
  tag_name: `runner-v${version}`,
  draft,
  assets: TARGETS.map((t) => ({
    name: `githost-runner-${version}-${t}`,
    digest: `sha256:${"a".repeat(64)}`,
  })),
});
const list = listOf(entry("1.0.0"), entry("1.1.0"));
const good: Seen = {
  // One from before the list, one being drafted, and githost's own releases, which aren't githost-runner's.
  releases: [
    release("0.9.0"),
    release("1.0.0"),
    release("1.1.0"),
    release("1.2.0", true),
    { ...release("2"), tag_name: "v2.0.0" },
  ],
  formula: rb("1.1.0"),
  scripts: [{ path: "install.sh", github: "x", ours: "x" }],
};

void test("nothing is said while GitHub offers what's listed", () => {
  assert.deepEqual(differences(list, good), []);
});

void test("each difference from the list is told", () => {
  const swapped = release("1.1.0");
  const [first, ...rest] = swapped.assets;
  assert.ok(first !== undefined);
  const other = { ...first, digest: `sha256:${"b".repeat(64)}` };
  const last = good.releases.filter((r) => r.tag_name !== "runner-v1.1.0");
  const cases: [Partial<Seen>, RegExp][] = [
    [
      { releases: [...good.releases, release("1.2.0")] },
      /runner-v1\.2\.0 is out and isn't on the list/,
    ],
    [
      {
        releases: [
          ...good.releases,
          { ...release("9"), tag_name: "runner-v9-new" },
        ],
      },
      /runner-v9-new is out/,
    ],
    [
      { releases: [...last, { ...swapped, assets: [other, ...rest] }] },
      /not the file that was listed/,
    ],
    [
      {
        releases: [
          ...last,
          { ...swapped, assets: [{ ...first, digest: null }, ...rest] },
        ],
      },
      /not the file/,
    ],
    [
      { releases: [...last, { ...swapped, assets: rest }] },
      /gone from its release/,
    ],
    [{ releases: last }, /1\.1\.0 is on the list and its release is gone/],
    [{ formula: rb("0.9.0") }, /installs 0\.9\.0, which isn't on the list/],
    [{ formula: "class GithostRunner" }, /installs nothing/],
    [
      { formula: rb("1.1.0").replace("githostai/githost/", "someone/else/") },
      /isn't the one that was listed/,
    ],
    [
      { scripts: [{ path: "install.sh", github: "y", ours: "x" }] },
      /install\.sh on GitHub isn't githost's own/,
    ],
  ];
  for (const [change, said] of cases) {
    const lines = differences(list, { ...good, ...change });
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0] ?? "", said);
  }
  assert.match(
    differences(listOf(entry("1.0.0"), entry("1.1.0", true)), good).join("\n"),
    /was taken back/,
  );
});

void test("not having been able to look is its own answer", () => {
  const r = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "look.ts"), "", ""],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 2);
  assert.match(r.stdout, /^Couldn't look: /);
});

void test("a listed release too old to be on the pages read isn't called gone", () => {
  const versions = Array.from({ length: 60 }, (_, i) => `1.${String(i)}.0`);
  const seen = {
    ...good,
    releases: versions.slice(10).map((v) => release(v)),
    formula: rb("1.59.0"),
  };
  const all = listOf(...versions.map((v) => entry(v)));
  assert.deepEqual(differences(all, seen), []);
  assert.equal(
    differences(all, { ...seen, releases: seen.releases.slice(1) }).length,
    1,
  );
});
