// The refusal of a key in what somebody wrote, read for the page (src/lib/key-in-words.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowedOf,
  foundIn,
  keysIn,
  linesIn,
} from "../src/lib/key-in-words.ts";

const at = (c: string) => c.repeat(27);
const UNBLOCK =
  "https://githost.ai/ada/my.shop/security/secret-scanning/unblock-secret/";
const refusal = (each: string[], allow: string[]) =>
  `Push protection refused this comment, and none of it was kept: it holds another service's key: ${each.join("; ")}. Take it out, then try again. A key that's needed goes in the repository's secrets, where nobody can read it: https://githost.ai/ada/my.shop/settings/secrets/actions/new. If it's live, end it where it was made, since it has left where it was kept: https://dashboard.stripe.com/apikeys.` +
  (allow.length === 0
    ? ""
    : ` Only if it's made up, as in an example, allow it and send the same again: ${allow.map((c) => UNBLOCK + at(c)).join(" , ")}`);

void test("each key's kind and place, the repository and what allows it", () => {
  assert.deepEqual(
    keysIn(
      refusal(
        [
          "Stripe API Key in its title line 1",
          "npm Access Token in its comment on src/a b.ts line 12",
        ],
        ["a", "b"],
      ),
    ),
    {
      keys: [
        { kind: "Stripe API Key", where: "its title", line: 1 },
        {
          kind: "npm Access Token",
          where: "its comment on src/a b.ts",
          line: 12,
        },
      ],
      repo: "ada/my.shop",
      placeholders: [at("a"), at("b")],
    },
  );
});

void test("where each is, as a page says it, and the lines to point at", () => {
  const found = keysIn(
    refusal(
      [
        "Stripe API Key in its name line 1",
        "Stripe API Key in a label's name line 1",
        "npm Access Token in its notes line 7",
      ],
      [],
    ),
  );
  assert.ok(found !== undefined);
  assert.equal(
    foundIn(found),
    "Stripe API Key, in the name; Stripe API Key, in a label's name; npm Access Token, line 7",
  );
  assert.deepEqual(linesIn(found, "its notes", "its text"), [7]);
});

void test("more than a page allows at once: named, and none to allow", () => {
  const four = keysIn(
    refusal(
      Array.from({ length: 4 }, () => "Stripe API Key in its text line 1"),
      ["a", "b", "c", "d"],
    ),
  );
  assert.ok(four !== undefined);
  assert.equal(four.keys.length, 4);
  assert.deepEqual(four.placeholders, []);
});

void test("one nobody can allow is still said", () => {
  const none = keysIn(refusal(["Stripe API Key in its text line 1"], []));
  assert.ok(none !== undefined);
  assert.deepEqual(none.placeholders, []);
});

void test("any other refusal is left as it's worded", () => {
  assert.equal(keysIn("This wasn't saved."), undefined);
});

void test("only a few placeholders, each of its form", () => {
  assert.deepEqual(allowedOf(at("a")), [at("a")]);
  assert.equal(allowedOf(""), undefined);
  assert.equal(allowedOf(["a", "b", "c", "d"].map(at).join(",")), undefined);
});
