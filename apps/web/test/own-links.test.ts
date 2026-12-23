import assert from "node:assert/strict";
import { test } from "node:test";
import { ownLinks } from "../src/lib/own-links.ts";

const HERE = "https://githost.test";
const shown = (t: string) =>
  ownLinks(t, HERE)
    .map((p) => (p.href === undefined ? p.text : `[${p.text}](${p.href})`))
    .join("");

void test("an address on this githost is a link, by its path", () => {
  assert.equal(
    shown(
      "Billing, for ann: https://githost.test/settings/billing#machines. Then",
    ),
    "Billing, for ann: [https://githost.test/settings/billing#machines](/settings/billing#machines). Then",
  );
});

void test("any other address stays text", () => {
  for (const t of [
    "See https://elsewhere.test/settings/billing",
    "See https://githost.test.elsewhere.test/a",
    "See http://githost.test/a",
    "See https://githost.test@elsewhere.test/a",
    "https://",
    "nothing here",
    "",
  ])
    assert.equal(shown(t), t);
});
