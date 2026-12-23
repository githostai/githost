import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentFolder } from "../src/agent-folders.ts";
import {
  deletedWithOf,
  foundThere,
  lostThere,
} from "../src/codespace-deleted.ts";
import type {
  MachineUnpushed,
  UnpushedClone,
} from "../src/machine-unpushed.ts";

const clone = (over: Partial<UnpushedClone>): UnpushedClone => ({
  path: "/work/.githost-runner/agents/ada/scout/site",
  repository: "ada/site",
  own: false,
  branch: "main",
  commits: 0,
  behind: 0,
  files: 0,
  stashes: 0,
  unsure: false,
  ...over,
});
const look = (
  clones: readonly UnpushedClone[],
  over: Partial<MachineUnpushed> = {},
): MachineUnpushed => ({
  at: 7,
  clones,
  more: 0,
  unread: 0,
  cut: false,
  ...over,
});
const folder = (over: Partial<AgentFolder>): AgentFolder => ({
  agent: "ada/scout",
  path: null,
  bytes: 1,
  last_used_at: 3,
  looked_at: 5,
  session: false,
  retired: false,
  loose: { files: 0, named: [], whole: true },
  unpushed: look([]),
  ...over,
});

void describe("what went with a deleted codespace", () => {
  void it("counts what the look at the agent's own folder found saved nowhere, and none of what was saved", () => {
    const found = foundThere(
      "Ada/Scout",
      {
        folders: [
          folder({
            loose: { files: 2, named: ["diary.txt"], whole: true },
            unpushed: look([
              clone({ commits: 1, files: 3 }),
              clone({ stashes: 1 }),
              clone({ commits: 9, saved: "ended/ada/scout/x" }),
            ]),
          }),
        ],
        more: 0,
      },
      null,
    );
    assert.deepEqual(found, {
      lookedAt: 5,
      commits: 1,
      files: 3,
      stashes: 1,
      loose: 2,
      whole: true,
    });
    assert.equal(lostThere(found), true);
  });

  void it("goes by the whole codespace's look where the folder wasn't looked in by itself, for that agent's clones alone", () => {
    const found = foundThere(
      "ada/scout",
      {
        folders: [folder({ session: true, loose: null, unpushed: null })],
        more: 0,
      },
      look([
        clone({ commits: 2 }),
        clone({
          path: "/work/.githost-runner/agents/ada/scout-2/site",
          commits: 5,
        }),
        clone({ path: "/workspaces/site", commits: 7 }),
      ]),
    );
    assert.deepEqual(found, {
      lookedAt: 7,
      commits: 2,
      files: 0,
      stashes: 0,
      loose: null,
      whole: false,
    });
  });

  void it("goes by a look taken as it was deleted before any older one, unless that had no room for every clone", () => {
    const folders = {
      folders: [folder({ unpushed: look([clone({ commits: 1 })]) })],
      more: 0,
    };
    const now = look([clone({ commits: 3, files: 1 })], { at: 9 });
    const found = foundThere("ada/scout", folders, null, now);
    assert.deepEqual(found, {
      lookedAt: 9,
      commits: 3,
      files: 1,
      stashes: 0,
      loose: 0,
      whole: true,
    });
    const full = { ...now, more: 4 };
    assert.equal(foundThere("ada/scout", folders, null, full)?.commits, 1);
    // Nothing older to go by.
    assert.equal(foundThere("ada/scout", undefined, null, full)?.commits, 3);
  });

  void it("knows nothing where nobody looked, and never says it was everything where the look stopped short", () => {
    assert.equal(foundThere("ada/scout", undefined, null), null);
    assert.equal(lostThere(null), false);
    for (const over of [
      { more: 1 },
      { unread: 1 },
      { cut: true },
      { clones: [clone({ unsure: true })] },
    ]) {
      const found = foundThere(
        "ada/scout",
        { folders: [folder({ unpushed: look([], over) })], more: 0 },
        null,
      );
      assert.equal(found?.whole, false);
      assert.equal(lostThere(found), false);
    }
  });

  void it("reads back what was said, and what it can't read of it as if nobody had looked", () => {
    const found = {
      lookedAt: 1,
      commits: 1,
      files: 0,
      stashes: 0,
      loose: null,
      whole: false,
    };
    const said = { why: "person", at: 9, found };
    assert.deepEqual(deletedWithOf(JSON.parse(JSON.stringify(said))), said);
    assert.deepEqual(
      deletedWithOf({ ...said, why: "a fault", found: { commits: -1 } }),
      { why: null, at: 9, found: null },
    );
    assert.equal(deletedWithOf("gone"), undefined);
  });
});
