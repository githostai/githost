// A key in words no repository holds (src/keys-written.ts). Every key here is made up, and put together as the test runs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { keysNewIn, refusalOf, refusedKeys } from "../src/keys-written.ts";
import { MAX_LEAKS } from "../src/leaked.ts";

const BODY = "4eC39HqLyjWDarjtT1zdp7";
const stripe = (n = 10): string => `sk_live_${BODY}${String(n)}`;
const own = (accountId = 42): string =>
  `ghp_${"Ab3".repeat(14)}x.1.${String(accountId)}`;
const by = { by: null, login: null };

void describe("keysNewIn", () => {
  void it("answers undefined for words with no key, and for a key's form with the end left off", () => {
    assert.equal(
      keysNewIn([
        { where: "its text", now: "It starts with sk_live_…, or ghp_…" },
        { where: "its title", now: undefined },
        { where: "its title", now: null, was: stripe() },
      ]),
      undefined,
    );
  });

  void it("names each key once, by its kind, its text and its line", () => {
    const keys = keysNewIn([
      { where: "its title", now: `Pay with ${stripe()}` },
      { where: "its text", now: `é\n\n${stripe()} ${stripe(11)}\n${own()}` },
    ]);
    assert.ok(keys !== undefined);
    assert.deepEqual(keys.named, [
      "Stripe API Key in its title line 1",
      "githost credential in its text line 4",
      "Stripe API Key in its text line 3",
    ]);
    assert.deepEqual(
      keys.own.map((k) => [k.token, k.accountId]),
      [[own(), 42]],
    );
  });

  void it("passes over a key any of the texts held before, and finds a new one past any number of old ones", () => {
    const old = Array.from({ length: MAX_LEAKS + 8 }, (_, i) =>
      stripe(10 + i),
    ).join("\n");
    const was = { where: "its text", was: old };
    assert.equal(keysNewIn([{ ...was, now: `${old}\nmore` }]), undefined);
    assert.equal(
      keysNewIn([
        { ...was, now: "none" },
        { where: "its title", now: stripe(10) },
      ]),
      undefined,
    );
    assert.deepEqual(
      keysNewIn([{ ...was, now: `${old}\n${stripe(99)}` }])?.named,
      [`Stripe API Key in its text line ${String(MAX_LEAKS + 9)}`],
    );
  });

  void it("names at most MAX_LEAKS, and says there are more", () => {
    const now = Array.from({ length: MAX_LEAKS + 1 }, (_, i) =>
      stripe(10 + i),
    ).join("\n");
    const keys = keysNewIn([{ where: "its text", now }]);
    assert.ok(keys !== undefined);
    assert.equal(keys.named.length, MAX_LEAKS + 1);
    assert.equal(keys.named.at(-1), "and more beyond these");
  });
});

void describe("a refusal", () => {
  void it("says what to do, and never the key", () => {
    const keys = keysNewIn([{ where: "its text", now: stripe() }]);
    assert.ok(keys !== undefined);
    const said = refusedKeys("this status", keys, false);
    assert.match(
      said,
      /^Secret scanning refused this status, and none of it was kept/,
    );
    assert.match(said, /Take it out, then try again\. If it's made up/);
    assert.ok(!said.includes(BODY));
  });

  void it("sends githost's own tokens by hash, one message to each holder, and says when it couldn't", async () => {
    const keys = keysNewIn([
      { where: "its text", now: `${own(7)} ${own(8)} ${stripe()}` },
    ]);
    assert.ok(keys !== undefined);
    const sent: unknown[] = [];
    const answer = {
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    };
    const write = {
      what: "this status",
      place: "a status",
      by: {
        by: { kind: "agent" as const, id: 9, owner: 7, chain: [7] },
        login: "sam/scout",
      },
    };
    const refusal = await refusalOf(
      {
        sendBatch: (messages) => {
          sent.push(...[...messages].map((m) => m.body));
          return Promise.resolve(answer);
        },
      },
      write,
      keys,
    );
    assert.equal(refusal.status, 422);
    assert.match(refusal.message, /it's being ended/);
    assert.deepEqual(
      sent.map((m): unknown[] => [
        Reflect.get(Object(m), "accountId"),
        Reflect.get(Object(m), "where"),
      ]),
      [
        [7, "in a status by scout"],
        [8, "in a status on githost"],
      ],
    );
    assert.ok(!JSON.stringify(sent).includes("Ab3"));
    const failed = await refusalOf(
      { sendBatch: () => Promise.reject(new Error("full")) },
      { ...write, by },
      keys,
    );
    assert.match(failed.message, /couldn't be sent to be ended just now/);
  });
});
