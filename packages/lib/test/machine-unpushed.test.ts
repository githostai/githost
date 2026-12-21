import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  machineUnpushedOf,
  nothingUnpushed,
  type MachineUnpushed,
} from "../src/machine-unpushed.ts";

const CLONE = {
  path: "/workspaces/vault",
  repository: "acme/vault",
  own: true,
  branch: "main",
  commits: 0,
  behind: 3,
  files: 0,
  stashes: 0,
  unsure: false,
};
const CLEAN: MachineUnpushed = {
  at: 7,
  clones: [CLONE],
  more: 0,
  unread: 0,
  cut: false,
};

void describe("what's unpushed in a codespace", () => {
  void it("takes one whole, its own fields only, and nothing that isn't one", () => {
    assert.deepEqual(
      machineUnpushedOf({
        ...CLEAN,
        clones: [{ ...CLONE, url: "x" }],
        why: "x",
      }),
      CLEAN,
    );
    for (const not of [
      null,
      "nothing",
      {},
      { ...CLEAN, cut: undefined },
      { ...CLEAN, more: -1 },
    ])
      assert.equal(machineUnpushedOf(not), undefined);
  });

  void it("holds a machine to its bounds, and what's dropped is never nothing", () => {
    assert.deepEqual(
      machineUnpushedOf({
        ...CLEAN,
        clones: [{ ...CLONE, commits: "2" }, { ...CLONE, files: 1.5 }, CLONE],
      }),
      { ...CLEAN, unread: 2 },
    );
    assert.deepEqual(
      machineUnpushedOf({
        ...CLEAN,
        clones: Array.from({ length: 23 }, () => CLONE),
      }),
      { ...CLEAN, clones: Array.from({ length: 20 }, () => CLONE), more: 3 },
    );
    assert.equal(
      machineUnpushedOf({
        ...CLEAN,
        clones: [{ ...CLONE, branch: "b".repeat(9000) }],
      })?.clones[0]?.branch?.length,
      200,
    );
    // So that what's added up from them is still a count.
    assert.equal(
      machineUnpushedOf({
        ...CLEAN,
        clones: [{ ...CLONE, commits: Number.MAX_SAFE_INTEGER }],
      })?.clones[0]?.commits,
      1_000_000,
    );
  });

  void it("is nothing only when it looked everywhere and found none", () => {
    assert.ok(nothingUnpushed(CLEAN));
    assert.ok(nothingUnpushed({ ...CLEAN, clones: [] }));
    for (const some of [
      { ...CLEAN, more: 1 },
      { ...CLEAN, unread: 1 },
      { ...CLEAN, cut: true },
      { ...CLEAN, clones: [{ ...CLONE, commits: 1 }] },
      { ...CLEAN, clones: [{ ...CLONE, files: 1 }] },
      { ...CLEAN, clones: [{ ...CLONE, stashes: 1 }] },
      { ...CLEAN, clones: [{ ...CLONE, unsure: true }] },
    ])
      assert.ok(!nothingUnpushed(some));
  });
});
