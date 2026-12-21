import assert from "node:assert/strict";
import { test } from "node:test";
import { findFiles } from "../src/lib/workspace/find.ts";

const files = [
  "README.md",
  "crates/githostd/src/machine_door.rs",
  "crates/githostd/src/main.rs",
  "apps/web/src/lib/machine.ts",
  "apps/web/src/lib/machine-view.ts",
  "apps/web/src/islands/MachineShell.tsx",
  "docs/readme-images/door.png",
];
const first = (asked: string, recent: string[] = []): string | undefined =>
  findFiles(files, asked, recent)[0]?.path;

void test("part of a name finds it, whatever case and with letters left out", () => {
  assert.equal(first("readme"), "README.md");
  assert.equal(first("mdoor"), "crates/githostd/src/machine_door.rs");
  assert.equal(first("mshell"), "apps/web/src/islands/MachineShell.tsx");
  assert.equal(first("machine.ts"), "apps/web/src/lib/machine.ts");
});

void test("a folder's name narrows it", () => {
  assert.equal(first("githostd/main"), "crates/githostd/src/main.rs");
  assert.equal(first("web machine"), "apps/web/src/lib/machine.ts");
});

void test("a folder and a name run together find the file of that name", () => {
  const many = [
    "apps/web/src/components/InvitationForm.astro",
    "apps/web/src/components/GoalForms.astro",
    "apps/web/src/lib/format.ts",
    "apps/web/test/format.test.ts",
  ];
  assert.equal(findFiles(many, "webformat")[0]?.path, many[2]);
  assert.equal(findFiles(many, "format.ts")[0]?.path, many[2]);
});

void test("nothing typed: what was open lately, then the rest", () => {
  assert.deepEqual(
    findFiles(files, "", ["apps/web/src/lib/machine.ts", "gone.ts"], 2).map(
      (f) => f.path,
    ),
    ["apps/web/src/lib/machine.ts", "README.md"],
  );
});

void test("what's marked is what was typed", () => {
  const [f] = findFiles(files, "mdoor");
  assert.equal(f?.at.map((i) => f.path.charAt(i)).join(""), "mdoor");
  assert.deepEqual(findFiles(files, "zzz"), []);
});
