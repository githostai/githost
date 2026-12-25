// One secret's address in a log (src/secret-place.ts).
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type * as Audit from "../src/audit.ts";
import * as SecretPlace from "../src/secret-place.ts";

const orbit = { kind: "repository", id: 12 } as const;

void test("a secret's place reads back as it was written, an environment's name whole", () => {
  for (const [text, place] of [
    [
      "r12/codespaces/NPM_TOKEN",
      {
        on: orbit,
        for: "codespaces",
        name: "NPM_TOKEN",
        environment: undefined,
      },
    ],
    [
      "a5/actions/_X1",
      {
        on: { kind: "account", id: 5 },
        for: "actions",
        name: "_X1",
        environment: undefined,
      },
    ],
    [
      "r12/actions/NPM_TOKEN/a/b c",
      { on: orbit, for: "actions", name: "NPM_TOKEN", environment: "a/b c" },
    ],
  ] as const) {
    strictEqual(SecretPlace.format(place), text);
    deepStrictEqual(SecretPlace.parse(text), place);
  }
});

void test("a name typed in lower case is the same secret's", () => {
  strictEqual(
    SecretPlace.parse("r12/actions/npm_token/Stage")?.name,
    "NPM_TOKEN",
  );
  strictEqual(
    SecretPlace.parse("r12/actions/npm_token/Stage")?.environment,
    "Stage",
  );
});

void test("nothing else is one", () => {
  for (const text of [
    "",
    "NPM_TOKEN",
    "r12/NPM_TOKEN",
    "x12/actions/NPM_TOKEN",
    "r0/actions/NPM_TOKEN",
    "r9999999999999999/actions/NPM_TOKEN",
    "r12/other/NPM_TOKEN",
    "r12/actions/NPM TOKEN",
    "r12/actions/NPM_TOKEN/",
  ])
    strictEqual(SecretPlace.parse(text), undefined, text);
});

void test("an entry is of the secret with its name, its place, what gets it and its environment", () => {
  const entry = (more: Partial<Audit.Entry>): Audit.Entry => ({
    v: 1,
    at: 1,
    act: "x",
    by: null,
    through: null,
    admin: false,
    what: "secret",
    who: null,
    on: orbit,
    before: null,
    after: { name: "NPM_TOKEN", for: "actions" },
    from: null,
    ...more,
  });
  const is = (more: Partial<Audit.Entry>, text = "r12/actions/NPM_TOKEN") => {
    const place = SecretPlace.parse(text);
    return place !== undefined && SecretPlace.isOf(entry(more), place);
  };
  strictEqual(is({}), true);
  strictEqual(is({ what: "secret-use" }), true);
  // Removed: what it was is all there is.
  strictEqual(
    is({ before: { name: "NPM_TOKEN", for: "actions" }, after: null }),
    true,
  );
  strictEqual(is({ what: "key" }), false);
  strictEqual(is({ on: { kind: "repository", id: 13 } }), false);
  strictEqual(is({ on: { kind: "account", id: 12 } }), false);
  strictEqual(is({}, "r12/codespaces/NPM_TOKEN"), false);
  strictEqual(is({}, "r12/actions/OTHER"), false);
  const staged = {
    after: { name: "NPM_TOKEN", for: "actions", environment: "a/b" },
  };
  strictEqual(is(staged), false);
  strictEqual(is(staged, "r12/actions/NPM_TOKEN/a/b"), true);
});
