import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type {
  MachineUnpushed,
  UnpushedClone,
} from "@githost/lib/machine-unpushed";
import {
  ALL_PUSHED,
  foundWork,
  unpushedLines,
} from "../src/lib/unpushed-words.ts";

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
      "acme/vault: 2 commits, 1 changed file and 1 stash.",
      "tools/x: 2 stashes.",
      "acme/big: about 1,000 commits.",
      "3 more repositories.",
    ],
  );
});

void test("two agents' clones of one repository say whose each is", () => {
  const at = (agent: string): string =>
    `/work/.githost-runner/agents/ada/${agent}/vault`;
  const clones = [
    clone({ path: at("scout"), files: 1 }),
    clone({ path: at("wren"), files: 1 }),
    clone({ path: at("wren") + "/x", repository: null, files: 1 }),
  ];
  deepStrictEqual(unpushedLines(looked({ clones })), [
    "acme/vault, in scout's folder: 1 changed file.",
    "acme/vault, in wren's folder: 1 changed file.",
    `${at("wren")}/x: 1 changed file.`,
  ]);
});

void test("nothing is said only when githost looked everywhere", () => {
  deepStrictEqual(unpushedLines(looked({})), [ALL_PUSHED]);
  const short: readonly Partial<MachineUnpushed>[] = [
    { cut: true },
    { unread: 1 },
    { more: 1 },
    { clones: [clone({ unsure: true })] },
    { clones: [clone({ files: 1 })] },
  ];
  for (const of of short) {
    const lines = unpushedLines(looked(of));
    deepStrictEqual([lines.length, lines.includes(ALL_PUSHED)], [1, false]);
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
      "acme/vault: 1 changed file.",
      "githost couldn't look in 2 more.",
      "githost couldn't look everywhere, so there may be more.",
    ],
  );
});

void test("work is said to be never pushed only when some was found", () => {
  strictEqual(foundWork(null), false);
  strictEqual(foundWork(looked({ unread: 2, cut: true })), false);
  strictEqual(foundWork(looked({ clones: [clone({ unsure: true })] })), false);
  strictEqual(foundWork(looked({ clones: [clone({ stashes: 1 })] })), true);
  strictEqual(foundWork(looked({ more: 1 })), true);
});
