import assert from "node:assert/strict";
import { test } from "node:test";
import {
  savedSays,
  savedTitle,
  type Saved,
} from "../src/lib/account/saved-words.ts";

const saved = (over: Partial<Saved> = {}): Saved => ({
  id: 1,
  runner: "r1",
  codespace: "harbor",
  name: "left-0x2.zip",
  bytes: 3_400_000,
  files: 2,
  commits: 3,
  missing: 0,
  filesOnly: false,
  path: "agents/scout/atlas",
  agent: "ada/scout",
  repository: "ada/atlas",
  repoId: 5,
  repoOwnerId: 6,
  madeAt: 0,
  goesAt: 1,
  there: null,
  ...over,
});

void test("a download saved from a codespace says whose work it is, and how much", () => {
  assert.equal(savedTitle(saved()), "ada/atlas");
  assert.match(
    savedSays(saved(), "ada"),
    /^ada\/scout left 3 commits and 2 files in harbor, 3\.\d MB\.$/,
  );
  assert.match(
    savedSays(saved({ agent: null, commits: 1, files: 0 }), "ada"),
    /^You left 1 commit in harbor, /,
  );
});

void test("one in no repository on githost is called by its folder, and loose files by whose they are", () => {
  assert.equal(savedTitle(saved({ repository: null })), "agents/scout/atlas");
  assert.equal(
    savedTitle(
      saved({
        repository: null,
        path: "/work/.githost-runner/agents/ada/scout/notes",
      }),
    ),
    "notes in scout's folder",
  );
  const loose = { path: null, repository: null, commits: 0 };
  assert.equal(
    savedTitle(saved({ ...loose, agent: null })),
    "Files in no repository",
  );
  assert.equal(savedTitle(saved(loose)), "ada/scout's files in no repository");
});

void test("files that couldn't be read are counted, not passed over", () => {
  assert.match(
    savedSays(saved({ missing: 1 }), "ada"),
    / 1 file or folder couldn't be read, so it isn't in it\.$/,
  );
});

void test("a clone saved without its commits says so", () => {
  assert.match(
    savedSays(saved({ commits: 0, filesOnly: true }), "ada"),
    /left 2 files in harbor, .* Its commits couldn't be read, so all its files are saved without them\.$/,
  );
});
