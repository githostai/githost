import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";
import type {
  MachineUnpushed,
  UnpushedClone,
} from "@githost/lib/machine-unpushed";
import { unpushedLines } from "../src/lib/unpushed-words.ts";

const clone = (of: Partial<UnpushedClone>): UnpushedClone => ({
  path: "vault",
  repository: "acme/vault",
  own: true,
  branch: "main",
  commits: 0,
  behind: 0,
  files: 0,
  stashes: 0,
  unsure: false,
  ...of,
});
const looked = (of: Partial<MachineUnpushed>): MachineUnpushed => ({
  at: 1,
  clones: [clone({})],
  more: 0,
  unread: 0,
  cut: false,
  ...of,
});
const NOTHING = "Nothing in its repositories is waiting to be pushed.";

void test("a repository's unpushed work is named and counted", () => {
  deepStrictEqual(
    unpushedLines(
      looked({
        clones: [
          clone({ commits: 2, files: 1, stashes: 1 }),
          clone({ repository: null, path: "tools/x", stashes: 2 }),
          clone({ repository: "acme/big", commits: 1000, unsure: true }),
        ],
        more: 3,
      }),
    ),
    [
      "acme/vault: 2 commits, 1 changed file and 1 stash not pushed.",
      "tools/x: 2 stashes not pushed.",
      "acme/big: about 1,000 commits not pushed.",
      "3 more repositories with work not pushed.",
    ],
  );
});

void test("nothing is said only when githost looked everywhere", () => {
  deepStrictEqual(unpushedLines(looked({})), [NOTHING]);
  const short: readonly Partial<MachineUnpushed>[] = [
    { cut: true },
    { unread: 1 },
    { more: 1 },
    { clones: [clone({ unsure: true })] },
    { clones: [clone({ files: 1 })] },
  ];
  for (const of of short) {
    const lines = unpushedLines(looked(of));
    deepStrictEqual([lines.length, lines.includes(NOTHING)], [1, false]);
  }
});

void test("what githost couldn't look at follows what it found", () => {
  deepStrictEqual(
    unpushedLines(
      looked({
        clones: [clone({ files: 1 }), clone({ unsure: true })],
        unread: 1,
        cut: true,
      }),
    ),
    [
      "acme/vault: 1 changed file not pushed.",
      "githost couldn't look in 2 more.",
      "githost couldn't look everywhere, so there may be more.",
    ],
  );
});
