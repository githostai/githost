// An issue file's page address (src/record-page.ts): the root's issues/ folder isn't named twice.
import assert from "node:assert/strict";
import { it } from "node:test";
import { issueSlug } from "../src/record-page.ts";

void it("leaves out the root's issues folder, and keeps any other path whole", () => {
  assert.equal(issueSlug("issues/csv/quoting.md"), "csv/quoting.md");
  assert.equal(
    issueSlug("projects/web/issues/x.md"),
    "projects/web/issues/x.md",
  );
  assert.equal(issueSlug("issues/issues/x.md"), "issues/issues/x.md");
});
