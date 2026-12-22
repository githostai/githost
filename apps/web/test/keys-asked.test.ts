// An agent's ask for a key once it's over (src/lib/keys-asked.ts).
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { became, beyond, type AskedKey } from "../src/lib/keys-asked.ts";

const key = (
  there: { notSet: "next-start" | "name-taken" | null } | null,
): AskedKey["key"] => ({
  number: 1,
  hosts: ["api.example.com"],
  has: { there: there === null ? null : { at: 1, ...there } },
});

void test("beyond: only the addresses the saved key doesn't go to", () => {
  deepStrictEqual(beyond(["a.example", "b.example"], ["b.example"]), [
    "a.example",
  ]);
  deepStrictEqual(beyond(["a.example"], ["a.example", "c.example"]), []);
});

void test("became: has it only once its machine says so, and never after it's taken away", () => {
  strictEqual(
    became("ada/bot", "MOON_KEY", null),
    "The key has been removed since.",
  );
  strictEqual(
    became("ada/bot", "MOON_KEY", {
      number: 1,
      hosts: ["api.example.com"],
      has: undefined,
    }),
    "ada/bot doesn't have it anymore.",
  );
  match(became("ada/bot", "MOON_KEY", key(null)), /as soon as it can use it/);
  match(
    became("ada/bot", "MOON_KEY", key({ notSet: null })),
    /^ada\/bot has it now/,
  );
  match(
    became("ada/bot", "MOON_KEY", key({ notSet: "next-start" })),
    /when it next starts/,
  );
  match(
    became("ada/bot", "MOON_KEY", key({ notSet: "name-taken" })),
    /another key or secret called MOON_KEY/,
  );
});
