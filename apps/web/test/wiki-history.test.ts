import assert from "node:assert/strict";
import { test } from "node:test";
import { routeOf, wikiComparePath, wikiVersionPath } from "../src/lib/wiki.ts";
import {
  fileEdited,
  touched,
  undoMessage,
  versionsOf,
} from "../src/lib/wiki-history.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);

void test("a page's version, its compare, and its history are GitHub's addresses", () => {
  assert.equal(wikiVersionPath("o/r", "Home", A), `/o/r/wiki/Home/${A}`);
  assert.equal(
    wikiComparePath("o/r", "Plan", A, B),
    `/o/r/wiki/Plan/_compare/${A}...${B}`,
  );
  assert.deepEqual(routeOf(`Plan/${A}`), {
    name: "Plan",
    view: "version",
    arg: A,
  });
  assert.equal(routeOf(`Plan/_compare/${A}...${B}`)?.arg, `${A}...${B}`);
  assert.equal(routeOf("Plan/_compare")?.view, "compare");
  // A folder's page still reads at its own address.
  assert.equal(routeOf("plans/Plan")?.moved, true);
});

void test("what a compare address names", () => {
  assert.deepEqual(versionsOf(A), { edit: A });
  assert.deepEqual(versionsOf(`${A}...${B}`), { from: A, to: B });
  for (const bad of ["", "main", `${A}...`, `${A}..${B}`, `${A}...${B}...${A}`])
    assert.equal(versionsOf(bad), null);
});

void test("an edit says which part of the page it touched, and the words where that's one part", () => {
  const page =
    "# Plan\n\nWhy.\n\n## Now\n\nA.\n\n## Next\n\nB.\n\n## Later\n\nC.\n";
  assert.equal(
    touched(page, page.replace("B.", "B2.")),
    "Next: “B” is now “B2”",
  );
  assert.equal(
    touched(page, page.replace("A.", "A2.").replace("B.", "B2.")),
    "Now and Next",
  );
  assert.equal(
    touched(page, page.replace(/([ABC])\./g, "$12.")),
    "Now and 2 more sections",
  );
  assert.equal(
    touched(page, page.replace("Why.", "Because.")),
    "the opening: “Why” is now “Because”",
  );
  assert.equal(touched(page, `${page}\n## Never\n\nD.\n`), "Never");
  assert.equal(touched(page, page.replaceAll("\n", "\r\n")), "");
  // Two edits to a page with no headings are told apart by their words.
  const plain = "The quick fox.\n\nIt sleeps at noon.\n";
  assert.equal(
    touched(plain, plain.replace("quick", "slow")),
    "“quick” is now “slow”",
  );
  assert.equal(
    touched(plain, plain.replace(" at noon", "")),
    "“sleeps at noon” is now “sleeps”",
  );
  assert.equal(touched(plain, `${plain}\nTwice.\n`), "added “Twice.”");
  assert.equal(
    touched(plain, `${plain}\n${"word ".repeat(20)}\n`),
    "added “word word word word word wo…”",
  );
  // Markdown's marks aren't words.
  assert.equal(touched(plain, plain.replace("quick", "**quick**")), "");
  // A comment in a code block is no heading.
  const code = "## Run\n\n```sh\n## not one\nls\n```\n";
  assert.equal(touched(code, code.replace("ls", "ls -l")), "Run: added “-l”");
});

void test("an edit is its page's when it's to one page, and a commit when it's to more", () => {
  const f = (path: string, status = "modified") => ({ path, status });
  const plan = { name: "Plan", path: "ops/Plan.md" };
  assert.deepEqual(fileEdited([f("ops/Plan.md", "deleted")]), plan);
  assert.deepEqual(fileEdited([f("_Sidebar.md")]), {
    name: "_Sidebar",
    path: "_Sidebar.md",
  });
  // A rename brings the sidebar's links and the list of old names.
  assert.deepEqual(
    fileEdited([
      f("_Renamed.md"),
      f("_Sidebar.md"),
      f("ops/Plan.md", "renamed"),
    ]),
    plan,
  );
  assert.equal(fileEdited([f("_Sidebar.md"), f("ops/Plan.md")]), undefined);
  assert.equal(fileEdited([f("A.md"), f("B.md")]), undefined);
  assert.equal(fileEdited([f("ops/Plan.md"), f("plan.png")]), undefined);
  assert.equal(fileEdited([f("plan.png")]), undefined);
  assert.equal(fileEdited([]), undefined);
});

void test("an undo says what it does, from the edit back to before it", () => {
  const [eight, nine] = ["It opens at eight.", "It opens at nine."];
  const mine = "Update Undo trial: “eight” is now “nine”";
  assert.equal(
    undoMessage("Undo trial", mine, eight, nine),
    "Undo: “nine” is now “eight”",
  );
  assert.equal(
    undoMessage("Undo trial", "Update Undo trial", "One.", "One.\n\nTwo."),
    "Undo: removed “Two.”",
  );
  // Nothing a reader would see: it names the page.
  assert.equal(
    undoMessage("Undo trial", "Update Undo trial", eight, eight + "\n"),
    "Undo an edit to Undo trial",
  );
  // A message someone wrote, or another page's, is quoted whole.
  assert.equal(
    undoMessage("Undo trial", "Fix the hours", eight, nine),
    'Revert "Fix the hours"',
  );
  assert.equal(
    undoMessage("Undo", "Update Undo trial: more", eight, nine),
    'Revert "Update Undo trial: more"',
  );
});

void test("a full stop at both ends of what changed is left out, and kept where it changed", () => {
  assert.equal(
    touched("It opens at eight.", "It opens at nine."),
    "“eight” is now “nine”",
  );
  assert.equal(
    touched("It opens at eight.", "It opens at eight!"),
    "“eight.” is now “eight!”",
  );
});
