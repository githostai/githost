import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentFolder } from "@githost/lib/agent-folders";
import { machineUnpushedOf } from "@githost/lib/machine-unpushed";
import {
  folderLines,
  leftThere,
  looseThere,
  mayLoseWork,
  workLeftBy,
} from "../src/lib/folder-words.ts";

const FOLDER: AgentFolder = {
  agent: "ada/scout",
  path: "/workspaces/agents/scout",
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
  void it("says what the look leaves out where nothing was found, never that all is saved", () => {
    assert.deepEqual(folderLines(FOLDER, "computer"), [
      "Nothing found that's only here. githost doesn't look for files git ignores.",
    ]);
  });

  void it("counts the files found, and names a few", () => {
    assert.deepEqual(loose(1, ["a.md"]), [
      "1 file found that is saved nowhere else: a.md.",
    ]);
    assert.deepEqual(loose(2, ["a.md", "b.md"]), [
      "2 files found that are saved nowhere else: a.md and b.md.",
    ]);
    assert.deepEqual(loose(3, ["a.md", "b.md"], false), [
      "At least 3 files found that are saved nowhere else: a.md, b.md and 1 more.",
    ]);
    assert.deepEqual(loose(3, []), [
      "3 files found that are saved nowhere else.",
    ]);
    assert.deepEqual(loose(0, [], false), [
      "githost couldn't look everywhere in it.",
    ]);
  });

  void it("says over the open folder how much was only there, and names what can be opened apart", () => {
    const clone = {
      path: "harbor",
      repository: "acme/harbor",
      own: false,
      branch: "main",
      commits: 2,
      behind: 0,
      files: 1,
      stashes: 0,
      unsure: false,
    };
    const left = (more: Partial<AgentFolder>) =>
      leftThere({ ...FOLDER, ...more }, "computer");
    const looked = (clones: readonly object[], cut = false) =>
      machineUnpushedOf({ ...FOLDER.unpushed, clones, cut }) ?? null;
    const files = { files: 4, named: ["notes.md", "a/plan.md"], whole: true };
    const both = left({ loose: files, unpushed: looked([clone]) });
    assert.equal(
      both.summary,
      "2 commits and 5 files were saved nowhere else when githost last looked",
    );
    assert.deepEqual(both.lines, [
      "In acme/harbor, 2 commits and 1 changed file were never pushed.",
    ]);
    assert.deepEqual(both.loose, files);
    // What was saved elsewhere isn't only there.
    const saved = left({
      unpushed: looked([{ ...clone, saved: "refs/heads/ended/ada/scout/1" }]),
    });
    assert.equal(
      saved.summary,
      "Nothing was found only here when githost last looked",
    );
    assert.deepEqual(saved.saved, [
      {
        repository: "acme/harbor",
        path: "harbor",
        branch: "ended/ada/scout/1",
      },
    ]);
    assert.equal(
      left({ unpushed: looked([{ ...clone, commits: 0 }], true) }).summary,
      "At least 1 file was saved nowhere else when githost last looked",
    );
    assert.equal(
      left({ unpushed: looked([], true) }).summary,
      "githost couldn't look everywhere in it",
    );
    assert.equal(
      left({ loose: null, unpushed: null }).summary,
      "githost couldn't look in it",
    );
  });

  void it("tells work saved as the agent ended from work that's only there", () => {
    const clone = {
      path: "harbor",
      repository: "acme/harbor",
      own: false,
      branch: "main",
      commits: 1,
      behind: 0,
      files: 2,
      stashes: 0,
      unsure: false,
    };
    const unpushed = (clones: readonly object[]) =>
      folderLines(
        {
          ...FOLDER,
          unpushed: machineUnpushedOf({ ...FOLDER.unpushed, clones }) ?? null,
        },
        "computer",
      );
    const saved = {
      ...clone,
      saved: "refs/heads/ended/ada/scout/2026-12-22T08-00Z",
    };
    const there =
      "What it hadn't pushed to acme/harbor is saved there, on ended/ada/scout/2026-12-22T08-00Z.";
    assert.deepEqual(unpushed([saved]), [there]);
    assert.deepEqual(unpushed([saved, { ...clone, repository: "acme/tide" }]), [
      "In acme/tide, 1 commit and 2 changed files were never pushed.",
      there,
    ]);
  });

  void it("says what's only there before what's saved", () => {
    const clone = {
      path: "harbor",
      repository: "acme/harbor",
      own: false,
      branch: "main",
      commits: 1,
      behind: 0,
      files: 2,
      stashes: 0,
      unsure: false,
      saved: "refs/heads/ended/ada/scout/1",
    };
    const unpushed =
      machineUnpushedOf({ ...FOLDER.unpushed, clones: [clone] }) ?? null;
    const loose = { files: 1, named: ["plan.md"], whole: true };
    const lines = folderLines({ ...FOLDER, loose, unpushed }, "computer");
    assert.deepEqual(
      lines.map((l) => l.includes("plan.md")),
      [true, false],
    );
  });

  void it("warns of a retired agent's folder where work was found or nobody could look", () => {
    const one = { files: 1, named: ["a.md"], whole: true };
    assert.equal(mayLoseWork(FOLDER), false);
    assert.equal(mayLoseWork({ ...FOLDER, loose: one }), true);
    assert.equal(
      mayLoseWork({ ...FOLDER, loose: { ...one, files: 0, whole: false } }),
      true,
    );
    assert.equal(mayLoseWork({ ...FOLDER, unpushed: null }), true);
    assert.equal(mayLoseWork({ ...FOLDER, loose: one, retired: false }), false);
  });

  void it("names whose work would be left on a removed computer, and says nothing where it isn't known", () => {
    const stopped = { ...FOLDER, retired: false };
    const one = { files: 1, named: ["a.md"], whole: true };
    const of = (...folders: AgentFolder[]) => workLeftBy({ folders, more: 0 });
    assert.deepEqual(of(stopped), []);
    assert.deepEqual(of(stopped, { ...stopped, agent: "ada/b", loose: one }), [
      "ada/b",
    ]);
    assert.deepEqual(of({ ...stopped, unpushed: null }), ["ada/scout"]);
    assert.equal(of({ ...stopped, session: true }), undefined);
    assert.equal(workLeftBy({ folders: [stopped], more: 1 }), undefined);
    assert.equal(workLeftBy(undefined), undefined);
  });

  void it("says when nobody has looked, and when githost will", () => {
    const none = { ...FOLDER, loose: null, unpushed: null };
    assert.deepEqual(folderLines(none, "computer"), [
      "githost couldn't look in it, so it may have work that's saved nowhere else.",
    ]);
    // Looked in by half, it never says that nothing was found.
    assert.deepEqual(folderLines({ ...FOLDER, unpushed: null }, "computer"), [
      "githost couldn't look in its repositories.",
    ]);
    assert.deepEqual(folderLines({ ...FOLDER, loose: null }, "computer"), [
      "githost couldn't look for files outside its repositories.",
    ]);
    const there = { ...none, session: true };
    assert.deepEqual(folderLines(there, { codespace: "harbor", up: false }), [
      "githost saves what scout hadn't pushed, and looks in its folder, the next time harbor starts.",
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

void describe("the question before a whole codespace is deleted", () => {
  void it("names files in no repository by whose folder they're in, and only those found", () => {
    const at = (agent: string, loose: AgentFolder["loose"]) => ({
      ...FOLDER,
      agent,
      loose,
    });
    assert.deepEqual(looseThere(null), []);
    assert.deepEqual(
      looseThere({
        folders: [
          at("ada/scout", { files: 1, named: ["plan.md"], whole: true }),
          at("ada/wren", { files: 5, named: ["a", "b", "c"], whole: false }),
          at("ada/idle", null),
          FOLDER,
        ],
        more: 0,
      }),
      [
        "In scout's folder, 1 file: plan.md.",
        "In wren's folder, at least 5 files: a, b, c and 2 more.",
      ],
    );
  });
});
