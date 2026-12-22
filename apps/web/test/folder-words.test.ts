import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentFolder } from "@githost/lib/agent-folders";
import { folderLines } from "../src/lib/folder-words.ts";

const FOLDER: AgentFolder = {
  agent: "ada/scout",
  path: "/home/ada/agents/scout",
  bytes: 1,
  last_used_at: 1,
  looked_at: 2,
  session: false,
  retired: true,
  loose: { files: 0, named: [], whole: true },
  unpushed: { at: 2, clones: [], more: 0, unread: 0, cut: false },
};
const loose = (files: number, named: readonly string[], whole = true) =>
  folderLines({ ...FOLDER, loose: { files, named, whole } }, "computer");

void describe("what's only in an ended agent's folder", () => {
  void it("says nothing where nothing was found, never that all is saved", () => {
    assert.deepEqual(folderLines(FOLDER, "computer"), []);
  });

  void it("counts the files found, and names a few", () => {
    assert.deepEqual(loose(1, ["a.md"]), [
      "1 file found that isn't saved anywhere else: a.md.",
    ]);
    assert.deepEqual(loose(2, ["a.md", "b.md"]), [
      "2 files found that aren't saved anywhere else: a.md and b.md.",
    ]);
    assert.deepEqual(loose(3, ["a.md", "b.md"], false), [
      "At least 3 files found that aren't saved anywhere else: a.md, b.md and 1 more.",
    ]);
    assert.deepEqual(loose(3, []), [
      "3 files found that aren't saved anywhere else.",
    ]);
    assert.deepEqual(loose(0, [], false), [
      "githost couldn't look everywhere in it.",
    ]);
  });

  void it("says when nobody has looked, and when githost will", () => {
    const none = { ...FOLDER, loose: null, unpushed: null };
    assert.deepEqual(folderLines(none, "computer"), [
      "githost couldn't look in it, so it may have work that's nowhere else.",
    ]);
    const there = { ...none, session: true };
    assert.deepEqual(folderLines(there, { codespace: "harbor", up: false }), [
      "githost looks in it the next time harbor starts.",
    ]);
    assert.deepEqual(folderLines(there, { codespace: "harbor", up: true }), [
      "githost is about to look in it.",
    ]);
    assert.deepEqual(folderLines(there, "computer"), [
      "githost looks in it the next time githost-runner starts.",
    ]);
    assert.deepEqual(folderLines({ ...there, retired: false }, "computer"), [
      "scout still has a session there, so githost hasn't looked.",
    ]);
  });
});
