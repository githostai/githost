import { expect, it } from "vitest";
import { EXCERPT_CHARS, passagesOf } from "../src/events/excerpt.ts";

it("quotes a long paragraph from the sentence that names each it names (githost#1197)", () => {
  const thanks = "@oss/helper, thank you: the page reads well. ";
  const between = "It has what was asked for, and nothing else. ".repeat(6);
  const theirs =
    "@sam, this is ready for you to look at. Merge it when you're happy.";
  const [sams, helpers, ...more] = passagesOf(thanks + between + theirs, false);
  expect(sams).toBe(theirs);
  expect(helpers?.startsWith("@oss/helper, thank you")).toBe(true);
  expect(helpers).toHaveLength(EXCERPT_CHARS + 1);
  expect(more).toEqual([]);
  // Short enough to quote whole, it is.
  expect(passagesOf(thanks + theirs, false)).toEqual([thanks + theirs]);
  // However many it names, a few are kept: the first, and the last ones.
  const many = ["ann", "ben", "cat", "dan"].map(
    (n) => `@${n}, look. ${"It holds. ".repeat(12)}`,
  );
  expect(passagesOf(many.join(""), false).map((p) => p.slice(0, 4))).toEqual([
    "@dan",
    "@cat",
    "@ann",
  ]);
});
