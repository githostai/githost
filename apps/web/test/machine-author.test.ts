import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutAuthor } from "../src/lib/machine-author.ts";

void test("a page's commit never says who it's by", async () => {
  const said = new Request(
    "https://web/-/machine/commit?agent=a%2Fb&path=shop&author_name=x&author_name=y&author_email=z",
    { method: "PUT", body: '{"push":true}' },
  );
  const sent = withoutAuthor(said);
  assert.equal(sent.url, "https://web/-/machine/commit?agent=a%2Fb&path=shop");
  assert.equal(sent.method, "PUT");
  assert.equal(await sent.text(), '{"push":true}');
});
