import assert from "node:assert/strict";
import { test } from "node:test";
import { UPDATE_AGAIN_MS } from "@githost/lib/runner-versions";
import {
  failedUpdate,
  madeUpdates,
  updateNotice,
  versionNotices,
  versionRows,
} from "../src/lib/account/runner-versions.ts";

const none = {
  runnerVersion: null,
  runnerInstalledVersion: null,
  claudeCodeVersion: null,
};

void test("a computer's summary names the githost-runner and Claude Code it runs, each only when known", () => {
  assert.deepEqual(versionRows(none), []);
  assert.deepEqual(
    versionRows({
      ...none,
      runnerVersion: "0.1.0-dev",
      claudeCodeVersion: "2.1.350",
    }),
    [
      { term: "githost-runner", value: "0.1.0-dev" },
      { term: "Claude Code", value: "2.1.350" },
    ],
  );
  assert.deepEqual(versionRows({ ...none, claudeCodeVersion: "2.1.350" }), [
    { term: "Claude Code", value: "2.1.350" },
  ]);
});

void test("a computer up to date, or that hasn't said, has no notice", () => {
  assert.deepEqual(versionNotices(none, true), []);
  assert.deepEqual(
    versionNotices(
      {
        runnerVersion: "0.2.0",
        runnerInstalledVersion: "0.2.0",
        claudeCodeVersion: "2.1.348",
      },
      true,
    ),
    [],
  );
  // Installed unknown: nothing to say of it.
  assert.deepEqual(
    versionNotices(
      {
        ...none,
        runnerVersion: "0.1.0",
        claudeCodeVersion: "2.1.1000",
      },
      true,
    ),
    [],
  );
});

void test("a githost-runner installed but not yet running says to start it", () => {
  assert.deepEqual(
    versionNotices(
      {
        ...none,
        runnerVersion: "0.1.0",
        runnerInstalledVersion: "0.2.0",
      },
      true,
    ),
    [
      {
        lead: "githost-runner 0.2.0 is installed on this computer, but 0.1.0 is still running. It goes on as the new one once no job is under way. If this stays, stop githost-runner there (Ctrl-C) and run",
        command: "githost-runner",
        tail: "again.",
      },
    ],
  );
});

void test("a Claude Code older than githost-runner needs says to update it, compared by number", () => {
  assert.deepEqual(
    versionNotices({ ...none, claudeCodeVersion: "2.1.347" }, true),
    [
      {
        lead: "Claude Code 2.1.347 on this computer is older than githost-runner needs (2.1.348 or later), so agents may stop starting there. Run",
        command: "claude update",
        tail: "on it.",
      },
    ],
  );
  // 2.1.1000 is newer than 2.1.348, though it sorts first as text.
  assert.deepEqual(
    versionNotices({ ...none, claudeCodeVersion: "2.1.1000" }, true),
    [],
  );
  // Both at once: the runner's first.
  assert.deepEqual(
    versionNotices(
      {
        runnerVersion: "0.1.0",
        runnerInstalledVersion: "0.2.0",
        claudeCodeVersion: "2.0.9",
      },
      true,
    ).map((n) => n.command),
    ["githost-runner", "claude update"],
  );
});

void test("a computer with an older githost-runner than the newest is told, with what it's missing", () => {
  const newest = {
    version: "0.9.13",
    mends: { version: "0.9.11", why: "What agents gain." },
    needed: { version: "0.9.8", why: "Why nobody should wait." },
  };
  const said = (
    runnerVersion: string | null,
    runnerInstalledVersion: string | null = runnerVersion,
    os: string | null = null,
  ) => updateNotice({ runnerVersion, runnerInstalledVersion }, newest, os);
  assert.equal(
    said("0.9.12")?.title,
    "githost-runner 0.9.13 is out. This computer has 0.9.12.",
  );
  assert.deepEqual(said("0.9.12")?.why, []);
  assert.deepEqual(said("0.9.9")?.why, ["What agents gain."]);
  // Missing both, it says both, the more pressing first.
  assert.deepEqual(said("0.9.7")?.why, [
    "Why nobody should wait.",
    "What agents gain.",
  ]);
  assert.equal(said("0.9.9")?.needed, false);
  assert.equal(said("0.9.7")?.needed, true);
  assert.deepEqual(
    said("0.9.12")?.commands.map((c) => c.command.split(" ")[0]),
    ["curl", "brew", "irm"],
  );
  // One that says it's a Mac isn't shown the command for Windows.
  assert.deepEqual(
    said("0.9.12", "0.9.12", "macos")?.commands.map(
      (c) => c.command.split(" ")[0],
    ),
    ["curl", "brew"],
  );
  // Installed and not running yet: the other notice's to say.
  assert.equal(said("0.9.12", "0.9.13"), null);
  // Installed isn't said by an older one: the running one is what's known.
  assert.notEqual(said("0.9.12", null), null);
  for (const v of ["0.9.13", "0.10.0", "0.1.0-dev", null])
    assert.equal(said(v), null, String(v));
  assert.equal(
    updateNotice(
      { runnerVersion: "0.1.0", runnerInstalledVersion: null },
      null,
      null,
    ),
    null,
  );
});

void test("the last update asked for says why it failed, until another goes through", () => {
  const failed = { at: 2, from: "0.9.12", failed: "It couldn't be downloaded" };
  const made = { at: 1, from: "0.9.11", to: "0.9.12" };
  const later = 2 + UPDATE_AGAIN_MS;
  assert.deepEqual(failedUpdate([failed, made], later), {
    at: 2,
    why: "It couldn't be downloaded.",
    byItself: false,
    tooSoon: false,
  });
  // Until then the computer wouldn't try, so its page doesn't offer to.
  assert.equal(failedUpdate([failed, made], later - 1)?.tooSoon, true);
  assert.equal(
    failedUpdate([{ ...failed, by_itself: true }], later)?.byItself,
    true,
  );
  assert.equal(failedUpdate([made, failed], later), null);
  assert.equal(failedUpdate([], later), null);
  // One that found the newest there already changed nothing.
  assert.deepEqual(
    madeUpdates(
      [
        { at: 3, from: "1", to: "1" },
        failed,
        { ...made, by_itself: true },
        made,
      ],
      "0.9.12",
    ),
    [
      { ...made, byItself: true },
      { ...made, byItself: false },
    ],
  );
});

void test("an update counts once its version runs: installed and not heard from, the page says to start it", () => {
  const update = { at: 1, from: "0.9.12", to: "0.9.13" };
  assert.deepEqual(madeUpdates([update], "0.9.12"), []);
  assert.deepEqual(madeUpdates([update], null), []);
  assert.deepEqual(madeUpdates([update], "0.9.13"), [
    { ...update, byItself: false },
  ]);
  // A later one, however it came there, has been through it.
  assert.deepEqual(madeUpdates([update], "0.9.14"), [
    { ...update, byItself: false },
  ]);
  const v = {
    ...none,
    runnerVersion: "0.9.12",
    runnerInstalledVersion: "0.9.13",
  };
  assert.deepEqual(versionNotices(v, false), [
    {
      lead: "githost-runner 0.9.13 is installed on this computer, but hasn't connected yet. To start it, run",
      command: "githost-runner",
      tail: "there.",
    },
  ]);
  assert.match(versionNotices(v, true)[0]?.lead ?? "", /is still running/);
});
