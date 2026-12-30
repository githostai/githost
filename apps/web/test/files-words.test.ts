// What a copy's page says of a project's files in Git LFS (githost#1193).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filesComing,
  filesLeft,
  mayBring,
  olderComing,
  olderLeft,
  todayMissing,
} from "../src/lib/repo/files-words.ts";
import type * as GithubImport from "@githost/repo/github-import";

type Files = GithubImport.Files;

const none = { files: 0, bytes: 0, came: 0, cameBytes: 0 };
const of = (files: number, came: number, each = 1_000_000) => ({
  files,
  bytes: files * each,
  came,
  cameBytes: came * each,
});
const whole: Files = {
  state: "here",
  today: of(214, 214),
  older: { ...none, wanted: false },
  left: {},
  names: [],
};

void test("while today's come, how many are here, and a share by size", () => {
  const coming: Files = { ...whole, state: "coming", today: of(214, 12) };
  assert.equal(filesComing(coming)?.now, "12 of its 214 large files are here");
  assert.equal(filesComing(coming)?.share, 5);
  assert.equal(
    filesComing({ ...coming, today: of(214, 0) })?.now,
    "Its 214 large files are on their way",
  );
  assert.equal(
    filesComing({ ...coming, today: of(1, 0) })?.now,
    "Its 1 large file is on its way",
  );
  // One video is most of it: a count would say nearly done.
  assert.equal(
    filesComing({
      ...coming,
      today: { files: 10, bytes: 1_000, came: 9, cameBytes: 100 },
    })?.share,
    10,
  );
});

void test("the older ones, asked for later, don't take back that the project is here", () => {
  const later: Files = {
    ...whole,
    state: "coming",
    older: { ...of(30, 4), wanted: true },
  };
  assert.equal(filesComing(later), undefined);
  assert.equal(todayMissing(later), 0);
  assert.match(
    olderComing(later) ?? "",
    /^30 older large files are coming too: .* so far\.$/,
  );
  assert.equal(olderComing(whole), undefined);
});

void test("a whole project has nothing to say or to bring", () => {
  for (const files of [undefined, whole]) {
    assert.equal(filesComing(files), undefined);
    assert.deepEqual(filesLeft(files), []);
    assert.equal(olderLeft(files), undefined);
    assert.equal(mayBring(files), undefined);
    assert.equal(todayMissing(files), 0);
  }
});

void test("what didn't come is said by reason, with names, and only what could come is offered", () => {
  const gone: Files = {
    ...whole,
    state: "missing",
    today: of(3, 1),
    left: { gone: { today: 2, older: 0 } },
    names: ["photos/chia-seeds.jpg", "photos/oats.jpg"],
  };
  assert.equal(todayMissing(gone), 2);
  assert.deepEqual(filesLeft(gone), [
    {
      what: "2 large files it uses now",
      short: undefined,
      why: "GitHub no longer has them, so they were missing there too. They're photos/chia-seeds.jpg and photos/oats.jpg.",
      needsRoom: undefined,
    },
  ]);
  assert.equal(mayBring(gone), undefined);
  const both: Files = {
    ...gone,
    today: of(9, 2),
    left: { gone: { today: 2, older: 0 }, "no-room": { today: 5, older: 0 } },
    names: ["a.mov", "b.mov", "c.mov"],
  };
  const [first, second] = filesLeft(both);
  assert.match(
    first?.why ?? "",
    /^There's no storage left .* Among those that didn't come: a\.mov, b\.mov, and c\.mov\.$/,
  );
  assert.doesNotMatch(second?.why ?? "", /\.mov/);
  // Its page then says where the storage is shown.
  assert.deepEqual([first?.needsRoom, second?.needsRoom], [true, undefined]);
  assert.equal(mayBring(both), "today");
});

void test("older ones left on GitHub are said before somebody deletes the original", () => {
  const files: Files = { ...whole, older: { ...of(1_310, 0), wanted: false } };
  assert.match(olderLeft(files)?.what ?? "", /^1,310 older large files, /);
  assert.match(
    olderLeft(files)?.why ?? "",
    /before you delete the project there/,
  );
  assert.equal(mayBring(files), "older");
  // Asked for, and GitHub has none of the rest: another press would bring nothing.
  const tried: Files = {
    ...files,
    state: "missing",
    older: { ...of(1_310, 1_300), wanted: true },
    left: { gone: { today: 0, older: 10 } },
  };
  assert.match(olderLeft(tried)?.why ?? "", /GitHub no longer has them/);
  assert.equal(mayBring(tried), undefined);
});

void test("a copy stopped partway says how many hadn't come", () => {
  const files: Files = { ...whole, state: "coming", today: of(214, 12) };
  assert.deepEqual(filesLeft(files), []);
  assert.equal(filesLeft(files, true)[0]?.short, "202 large files");
  assert.equal(mayBring(files), "today");
});
