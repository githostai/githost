// A retired agent's downloads as its page's rows say them (lib/account/left-words.ts, githost#780).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  leftDeleting,
  leftLead,
  leftMissing,
  leftSays,
  leftSize,
  leftTitle,
  leftWhy,
  type LeftRow,
} from "../src/lib/account/left-words.ts";

const row = (over: Partial<LeftRow> = {}): LeftRow => ({
  id: 1,
  folder: "site",
  repository: "mona/site",
  hidden: false,
  why: "githost refused the push to https://githost.test/mona/site.git: ",
  bytes: 3_565_158,
  files: 1200,
  missing: null,
  goesAt: 0,
  may: true,
  who: null,
  ...over,
});

void test("says what it is, its size, and why it wasn't pushed", () => {
  assert.deepEqual(
    [leftTitle(row()), leftSize(row()), leftWhy(row())],
    [
      "mona/site",
      "1,200 files, 3.6 MB",
      "githost refused the push, and didn't say why.",
    ],
  );
  assert.equal(leftSays(row()), null);
  const files = row({ folder: "/files", repository: null, files: 1 });
  assert.deepEqual(
    [leftTitle(files), leftWhy(files)],
    ["Files in no repository", null],
  );
  assert.equal(leftSize(files), "1 file, 3.6 MB");
  assert.equal(leftSize(row({ files: 0 })), "3.6 MB");
  assert.equal(leftTitle(row({ folder: "old", repository: null })), "old");
  assert.equal(
    leftTitle(row({ folder: ".", repository: null })),
    "Everything in its folder",
  );
});

void test("says which files a download lacks", () => {
  const lacks = (files: number, names: string[], folders = false) =>
    leftMissing(row({ missing: { files, names, folders } }));
  assert.equal(leftMissing(row()), null);
  assert.equal(
    lacks(1, ["notes/key.pem"]),
    "This download isn't complete. 1 file couldn't be read, so it's missing or cut short: notes/key.pem.",
  );
  assert.equal(
    lacks(1200, ["a.bin", "b.bin"]),
    "This download isn't complete. 1,200 files couldn't be read, so they're missing or cut short: a.bin, b.bin and 1,198 more.",
  );
  assert.equal(
    lacks(1, []),
    "This download isn't complete. 1 file couldn't be read, so it's missing or cut short.",
  );
  assert.equal(
    lacks(0, [], true),
    "This download isn't complete. Some folders couldn't be looked in, so what was in them isn't here.",
  );
  assert.equal(
    lacks(0, []),
    "This download may not be complete. A note in it, Not here.txt, names what it lacks.",
  );
});

void test("says who can have it, and names nothing its reader can't see", () => {
  assert.equal(
    leftSays(row({ may: false, who: "mona" })),
    "mona can download it.",
  );
  assert.equal(leftSays(row({ may: false })), null);
  const hidden = row({
    folder: "",
    repository: null,
    hidden: true,
    why: null,
    may: false,
  });
  assert.deepEqual(
    [leftTitle(hidden), leftWhy(hidden)],
    ["A repository you can't see", null],
  );
});

void test("says which files were left out, where the rest was saved", () => {
  const large = row({
    why: "1 file in it was too large to save with the rest: video.raw",
    files: 1,
  });
  assert.equal(
    leftWhy(large),
    "1 file in it was too large to save with the rest: video.raw.",
  );
  assert.equal(
    leftLead([large]),
    "Some of its files couldn't be saved to githost. You can download them here.",
  );
  assert.equal(
    leftDeleting(large).ask,
    "Delete its files left out of mona/site?",
  );
  assert.equal(leftDeleting(row()).ask, "Delete its work for mona/site?");
  assert.match(leftLead([large, row()]), /^What it hadn't pushed/);
});

void test("says one with no download is kept until it's deleted", () => {
  const none = row({ bytes: null, files: null, goesAt: null });
  assert.equal(leftSize(none), null);
  assert.equal(
    leftSays(none),
    "githost couldn't make a download of it. It's kept until you delete it.",
  );
});

void test("says a machine that never answered may still have it, and claims no more", () => {
  const silent = row({
    folder: ".",
    repository: null,
    why: "its machine didn't answer",
    bytes: null,
    files: null,
    goesAt: null,
  });
  assert.equal(
    leftLead([silent]),
    "Its machine didn't answer, so what it hadn't pushed may still be only there.",
  );
  assert.equal(leftTitle(silent), "Everything in its folder");
  assert.equal(leftWhy(silent), null);
  assert.equal(
    leftSays(silent),
    "githost asks its machine again each day for a week after it's retired. The folder is kept until you delete it.",
  );
});

void test("says above the rows why they're there, and what their reader can have", () => {
  const files = row({ folder: "/files", repository: null });
  const none = row({ bytes: null, files: null });
  assert.deepEqual(
    [[row(), files], [row(), none], [row({ may: false })], [files]].map(
      leftLead,
    ),
    [
      "What it hadn't pushed couldn't be saved to githost. You can download it here.",
      "What it hadn't pushed couldn't be saved to githost. You can download some of it here.",
      "What it hadn't pushed couldn't be saved to githost.",
      "githost saves only what's in a repository. You can download them here.",
    ],
  );
});

void test("says githost's answer to the push, without git's words around it", () => {
  const why =
    "githost won't take a push to https://githost.ai/mona/site.git from here (http status 403: pushing to this " +
    "repository needs the write role (you have read) (open a pull request or ask an admin for write access))";
  assert.equal(
    leftWhy(row({ why })),
    "It wasn't pushed: pushing to this repository needs the write role.",
  );
});
