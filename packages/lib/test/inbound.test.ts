// The inbound queues' contract (src/inbound.ts): each fixture message is accepted or refused by its
// queue's validator as it says, so repo's producers and auth's consumers hold to one shape.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Inbound from "../src/inbound.ts";
import { INBOUND_FIXTURES } from "./fixtures/inbound.ts";

void describe("the inbound queues", () => {
  for (const f of INBOUND_FIXTURES)
    void it(f.name, () => {
      const accepted =
        f.queue === Inbound.WAKE_QUEUE
          ? Inbound.isWakeQueueMessage(f.message)
          : Inbound.isSessionMovedMessage(f.message);
      assert.equal(accepted, f.accepted);
    });

  void it("have unique names, and cover both queues both ways", () => {
    const names = INBOUND_FIXTURES.map((f) => f.name);
    assert.equal(new Set(names).size, names.length);
    for (const queue of [Inbound.WAKE_QUEUE, Inbound.SESSION_MOVED_QUEUE])
      for (const accepted of [true, false])
        assert.ok(
          INBOUND_FIXTURES.some(
            (f) => f.queue === queue && f.accepted === accepted,
          ),
          queue + " " + String(accepted),
        );
  });
});

void describe("githost-usage-notice", () => {
  const ok = {
    kind: "usage-notice",
    tenantId: 101,
    metric: "machine",
    period: "2026-12",
    level: 100,
    used: 5,
    included: 5,
    plan: "",
    at: 1,
  };
  void it("takes no limit, or a limit of nothing, only where a notice is over, or a machine limit of $0 refused a run", () => {
    for (const good of [
      ok,
      { ...ok, level: 0 },
      { ...ok, level: 0, included: 0 },
      { ...ok, included: 0 },
      { ...ok, level: 0, included: null },
      { ...ok, agents: [{ workflow: "push.yml", repo: null, micros: 1 }] },
    ])
      assert.equal(Inbound.isUsageNoticeMessage(good), true);
    for (const bad of [
      { ...ok, level: 50 },
      { ...ok, level: 80, included: 0 },
      { ...ok, metric: "ci", included: 0 },
      { ...ok, included: null },
      { ...ok, level: 0, included: undefined },
    ])
      assert.equal(Inbound.isUsageNoticeMessage(bad), false);
  });
});

void describe("githost-credential-leaked", () => {
  const hash = "a".repeat(64);
  const ok = {
    kind: "credential-leaked",
    accountId: 101,
    hashes: [hash],
    where: "in a push to acme/atlas",
  };
  void it("takes hashes and where words, never a token", () => {
    assert.equal(Inbound.isCredentialLeakedMessage(ok), true);
    assert.equal(
      Inbound.isCredentialLeakedMessage({ ...ok, kept: true }),
      true,
    );
    for (const bad of [
      { ...ok, hashes: [] },
      {
        ...ok,
        hashes: Array.from({ length: Inbound.LEAKED_HASHES + 1 }, () => hash),
      },
      { ...ok, hashes: ["ghp_" + "A".repeat(43) + ".1.101"] },
      { ...ok, hashes: [hash.toUpperCase()] },
      { ...ok, where: "" },
      { ...ok, where: "x".repeat(Inbound.LEAKED_WHERE + 1) },
      { ...ok, kept: 1 },
      { ...ok, accountId: 0 },
      { ...ok, kind: "usage-notice" },
    ])
      assert.equal(
        Inbound.isCredentialLeakedMessage(bad),
        false,
        JSON.stringify(bad).slice(0, 80),
      );
  });
});

void it("a download says what it lacks, and one that says it wrongly is still a download (githost#1023)", () => {
  const download = { name: "left-1.zip", bytes: 9, files: 2 };
  const missing = { files: 7, names: ["a.bin", "b.bin"], folders: true };
  const read = (lacks: unknown) =>
    Inbound.leftDownloadOf({ ...download, missing: lacks })?.missing;
  assert.deepEqual(read(missing), missing);
  assert.deepEqual(Inbound.leftDownloadOf(download), download);
  // Never as whole: what it lacks just isn't known.
  for (const odd of [null, "2", {}, { files: -1, names: ["a"] }])
    assert.deepEqual(read(odd), { files: 0, names: [], folders: false });
  // The count stands whatever the names are.
  assert.deepEqual(
    read({ files: 9, names: [1, "", "a", "b", "c", "d", "e", "f"] }),
    {
      files: 9,
      names: ["a", "b", "c", "d", "e"],
      folders: false,
    },
  );
});
