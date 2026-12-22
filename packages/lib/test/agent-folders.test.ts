import assert from "node:assert/strict";
import { test } from "node:test";
import { agentFoldersOf } from "../src/agent-folders.ts";

const said = {
  agent: "ada/scout",
  path: "/home/ada/agents/scout",
  bytes: 42_000_000,
  last_used_at: 1_766_000_000_000,
  looked_at: 1_766_000_100_123,
  session: false,
  retired: true,
  loose: { files: 4, named: ["notes.md", "plan.md", "todo.md"], whole: true },
  unpushed: {
    at: 1_766_000_100_123,
    clones: [],
    more: 0,
    unread: 0,
    cut: false,
  },
};

test("a folder reads as its machine said it, and again as it was kept", () => {
  const read = agentFoldersOf({ folders: [{ ...said, extra: "x" }], more: 0 });
  assert.deepEqual(read, { folders: [said], more: 0 });
  assert.deepEqual(agentFoldersOf(JSON.parse(JSON.stringify(read))), read);
});

test("what nobody could look at is null, never nothing found", () => {
  const f = agentFoldersOf({
    folders: [{ ...said, path: undefined, loose: undefined, unpushed: "no" }],
    more: 0,
  })?.folders[0];
  assert.equal(f?.path, null);
  assert.equal(f?.loose, null);
  assert.equal(f?.unpushed, null);
});

test("a folder that can't be read, and those past the limit, are more", () => {
  const read = agentFoldersOf({
    folders: [
      { ...said, agent: "no slash" },
      ...Array.from({ length: 21 }, () => said),
    ],
    more: 2,
  });
  assert.equal(read?.folders.length, 19);
  assert.equal(read?.more, 5);
});

test("a machine names no more files than the page shows", () => {
  const f = agentFoldersOf({
    folders: [
      {
        ...said,
        loose: { files: 9, named: ["a", 1, "b", "c", "d"], whole: false },
      },
    ],
    more: 0,
  })?.folders[0];
  assert.deepEqual(f?.loose, {
    files: 9,
    named: ["a", "b", "c"],
    whole: false,
  });
});

test("anything that isn't a report is undefined", () => {
  for (const v of [null, "x", {}, { folders: [] }, { folders: [], more: -1 }])
    assert.equal(agentFoldersOf(v), undefined);
});
