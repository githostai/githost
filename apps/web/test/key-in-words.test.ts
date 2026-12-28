// The refusal of a key in what somebody wrote, read for the page (src/lib/key-in-words.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { allowedOf, keysIn } from "../src/lib/key-in-words.ts";

const at = (c: string) => c.repeat(27);
const one = (kind: string, where: string, c: string) =>
  `${kind} in ${where}, which you can allow at https://githost.ai/ada/my.shop/security/secret-scanning/unblock-secret/${at(c)}`;
const refusal = (each: string[], what = "this comment") =>
  `Push protection refused ${what}, and none of it was kept: it holds another service's key: ${each.join("; ")}. Remove it, or allow it and try again. If it's live, end it where it was made, since it has left where it was kept: https://dashboard.stripe.com/apikeys.`;

void test("each key's kind and place, the repository and what allows it", () => {
  assert.deepEqual(
    keysIn(
      refusal([
        one("Stripe API Key", "its title line 1", "a"),
        one("npm Access Token", "its comment on src/a b.ts line 12", "b"),
      ]),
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

void test("more than a page allows at once: named, and none to allow", () => {
  const four = keysIn(
    refusal(
      ["a", "b", "c", "d"].map((c) =>
        one("Stripe API Key", "its text line 1", c),
      ),
    ),
  );
  assert.equal(four?.keys.length, 4);
  assert.deepEqual(four?.placeholders, []);
});

void test("any other refusal is left as it's worded", () => {
  assert.equal(keysIn("This wasn't saved."), undefined);
  assert.equal(
    keysIn(refusal(["Stripe API Key in its text line 1"])),
    undefined,
  );
});

void test("only a few placeholders, each of its form", () => {
  assert.deepEqual(allowedOf(at("a")), [at("a")]);
  assert.equal(allowedOf(""), undefined);
  assert.equal(allowedOf(["a", "b", "c", "d"].map(at).join(",")), undefined);
});
