// A Git LFS pointer, read as crates/engine's lfs.rs reads one in a push.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lfsPointer } from "../src/lfs.ts";

const OID = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";
const POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${OID}\nsize 12345\n`;

void test("a pointer names its file's SHA-256 and size", () => {
  const file = { oid: OID, size: 12345 };
  assert.deepEqual(lfsPointer(POINTER), file);
  assert.deepEqual(lfsPointer(POINTER.replace("git-lfs", "hawser")), file);
  assert.deepEqual(
    lfsPointer(POINTER.replace("oid", "ext-0-foo sha256:aa\noid")),
    file,
  );
});

void test("anything else isn't one", () => {
  for (const text of [
    "",
    `See:\n${POINTER}`,
    POINTER.replace("size 12345", "size many"),
    POINTER.replace("size 12345", "size "),
    POINTER.replace("size 12345\n", ""),
    POINTER.replace(OID, "4d7a"),
    POINTER.replace(OID, OID.toUpperCase()),
    POINTER + "x".repeat(1024),
  ])
    assert.equal(lfsPointer(text), undefined, text);
});
