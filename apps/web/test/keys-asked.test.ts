// An agent's ask for a key once it's over (src/lib/keys-asked.ts).
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  agentGone,
  became,
  beyond,
  directedToo,
  type AskedKey,
} from "../src/lib/keys-asked.ts";

const key = (
  there: { notSet: "next-start" | "name-taken" | null } | null,
): AskedKey["key"] => ({
  number: 1,
  hosts: ["api.example.com"],
  has: {
    there: there === null ? null : { at: 1, ...there },
    mayPassOn: true,
  },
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

void test("directedToo: names who else can have the agent use the key, and says nothing when only its reader can", () => {
  const by = (others: string[], viewer = true) =>
    directedToo("ada/bot", { others, viewer });
  strictEqual(by([]), undefined);
  strictEqual(
    by(["lin"]),
    "lin can direct ada/bot too, and what they ask of ada/bot can use the key. They can't see the key.",
  );
  match(
    by(["lin", "ada/lead"], false) ?? "",
    /^lin and ada\/lead can direct ada\/bot, and/,
  );
  match(by(["lin", "sam", "ada/lead"]) ?? "", /^lin, sam and 1 other can/);
  match(by(["lin", "sam", "a/b", "a/c"]) ?? "", /^lin, sam and 2 others can/);
  // Unread, it's still said, without names.
  match(
    directedToo("ada/bot", null) ?? "",
    /^Other people and agents may direct ada\/bot too/,
  );
});

void test("agentGone: revoked, retired for good, or not in the directory; never one that's only there", () => {
  const live = { retiredAt: undefined, revoked: false };
  strictEqual(agentGone(live), false);
  strictEqual(agentGone({ ...live, revoked: true }), true);
  strictEqual(agentGone({ ...live, retiredAt: 1 }), true);
  strictEqual(agentGone(undefined), true);
});
