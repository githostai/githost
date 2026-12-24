import assert from "node:assert/strict";
import { test } from "node:test";

import { diskLargestOf } from "../src/disk-largest.ts";

void test("the largest folders of a disk are read as githostd says them", () => {
  const target = { path: "~/harbor/target", bytes: 5_368_709_120 };
  assert.deepEqual(diskLargestOf([target]), [target]);
  assert.equal(diskLargestOf([target, target, target, target])?.length, 3);
  for (const none of [undefined, null, "~", {}, []])
    assert.equal(diskLargestOf(none), undefined);
  // One that can't be read is left out, and the rest are said.
  assert.deepEqual(
    diskLargestOf([{ path: "", bytes: 5 }, { path: "~/a", bytes: -1 }, target]),
    [target],
  );
});

void test("a folder's name is said on one line, and a long one by its end", () => {
  assert.equal(
    diskLargestOf([{ path: "~/a\n\u202eb", bytes: 1 }])?.[0]?.path,
    "~/ab",
  );
  const long = diskLargestOf([
    { path: "~/" + "x".repeat(200) + "/target", bytes: 1 },
  ])?.[0]?.path;
  assert.equal(long?.length, 80);
  assert.match(long, /^…x+\/target$/);
});
