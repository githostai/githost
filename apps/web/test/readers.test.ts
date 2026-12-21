// Who can read what's written to an agent (lib/account/readers.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aboveIt,
  readersParts,
  sameReaders,
} from "../src/lib/account/readers.ts";

const line = (above: readonly string[] | null, writerAgent = false) =>
  readersParts({ short: "maps", above, writerAgent })
    .map((p) => p.text)
    .join("");

void test("everyone who can read it is named, however many", () => {
  assert.equal(line([]), "Only you and maps can read this.");
  assert.equal(
    line(["lead"]),
    "Only you, maps and those it answers to can read this: lead.",
  );
  assert.equal(
    line(["storage-lead", "platform-head", "lead"]),
    "Only you, maps and those it answers to can read this: storage-lead, platform-head and lead.",
  );
  const eight = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "ines"];
  for (const name of eight) assert.ok(line(eight).includes(name));
  assert.doesNotMatch(line(eight), /those above/);
  assert.equal(
    line(null),
    "Only you, maps and those it answers to can read this.",
  );
  assert.equal(
    line(["ines"], true),
    "Only you, maps, ines and those above you can read this.",
  );
});

void test("the viewer is left out, and the owner's other agents go by their own names", () => {
  assert.deepEqual(
    aboveIt(["harbor/lead", "other/lead", "Ines"], "ines", "harbor/maps"),
    ["lead", "other/lead"],
  );
});

void test("a chain is the same whatever its order or case, and not with one more", () => {
  assert.ok(sameReaders(["harbor/lead", "Ines"], ["ines", "harbor/lead"]));
  assert.ok(!sameReaders(["ines"], ["ines", "harbor/lead"]));
});
