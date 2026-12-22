// Which of a person's codespaces a start in them goes to, and what the page says of it first (program#474).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as InCodespaces from "../src/place/in-codespaces.ts";

const codespace = (
  id: string,
  over: Partial<InCodespaces.Candidate> = {},
): InCodespaces.Candidate => ({
  id,
  name: id + "-x1",
  displayName: id,
  standingBy: true,
  signedIn: true,
  state: "Available",
  capacity: 2,
  live: 0,
  placed: over.live ?? 0,
  ...over,
});

const at = (id: string): InCodespaces.At => ({
  id,
  name: id + "-x1",
  displayName: id,
});

const asleep = { state: "Shutdown" } as const;
const full = { live: 2 } as const;
const signedOut = { signedIn: false } as const;
const stopped = { standingBy: false } as const;

void describe("a start in their codespaces", () => {
  void it("goes to one that can run it now, before one that can't", () => {
    const all = [
      codespace("a", stopped),
      codespace("b", signedOut),
      codespace("c", full),
      codespace("d", { signedIn: null }),
      codespace("e", asleep),
      codespace("f"),
    ];
    // Each in turn, once those before it are gone.
    const order: string[] = [];
    let left = all;
    while (left.length > 0) {
      const to = InCodespaces.standing(left);
      if (to.state === "none") break;
      order.push(to.at.id);
      left = left.filter((c) => c.id !== to.at.id);
    }
    assert.deepEqual(order, ["f", "e", "d", "c", "b", "a"]);
  });

  void it("that its person doesn't make goes to one they haven't stopped, full or asleep, and to a stopped one before one it can't run in", () => {
    const all = [
      codespace("a", asleep),
      codespace("b", { ...asleep, capacity: 1 }),
      codespace("c", full),
      codespace("d", signedOut),
    ];
    const held = new Set(["a"]);
    const goes = (among: readonly InCodespaces.Candidate[]) =>
      InCodespaces.forAgent(among, null, false, held);
    assert.deepEqual(goes(all), {
      state: "ready",
      wakes: true,
      at: at("b"),
      back: false,
      left: null,
    });
    const [a, , c, d] = all;
    assert.ok(a !== undefined && c !== undefined && d !== undefined);
    assert.equal(goes([a, c, d]).state, "full");
    assert.deepEqual(goes([a, d]), {
      state: "ready",
      wakes: true,
      at: at("a"),
      back: false,
      left: null,
    });
  });

  void it("spreads agents: the one with the most room", () => {
    assert.deepEqual(
      InCodespaces.standing([
        codespace("a", { capacity: 4, live: 2 }),
        codespace("b", { capacity: 4, live: 1 }),
      ]),
      { state: "ready", wakes: false, at: at("b") },
    );
  });

  void it("isn't full of agents asleep there, and goes first where fewer are", () => {
    const sleepers = codespace("a", { placed: 2 });
    assert.deepEqual(InCodespaces.standing([sleepers]), {
      state: "ready",
      wakes: false,
      at: at("a"),
    });
    assert.deepEqual(InCodespaces.standing([sleepers, codespace("b")]), {
      state: "ready",
      wakes: false,
      at: at("b"),
    });
  });

  void it("says what it waits for, and where", () => {
    const cases: readonly [
      readonly InCodespaces.Candidate[],
      InCodespaces.Standing,
    ][] = [
      [[], { state: "none" }],
      [[codespace("a", asleep)], { state: "ready", wakes: true, at: at("a") }],
      [[codespace("a", full)], { state: "full", at: at("a") }],
      [[codespace("a", signedOut)], { state: "sign-in", at: at("a") }],
      [[codespace("a", stopped)], { state: "not-standing-by", at: at("a") }],
    ];
    for (const [codespaces, said] of cases)
      assert.deepEqual(InCodespaces.standing(codespaces), said);
  });
});

void describe("a start of an agent that worked in one", () => {
  void it("goes back there, full or signed out, though another has room", () => {
    for (const [over, state] of [
      [full, "full"],
      [signedOut, "sign-in"],
    ] as const)
      assert.deepEqual(
        InCodespaces.forAgent(
          [codespace("mine", over), codespace("other")],
          "mine",
          true,
        ),
        { state, at: at("mine"), back: true, left: null },
      );
  });

  void it("leaves one its person stopped agents in only for a start of their own", () => {
    const all = [codespace("mine", stopped), codespace("other")];
    assert.deepEqual(InCodespaces.forAgent(all, "mine", true), {
      state: "ready",
      wakes: false,
      at: at("other"),
      back: false,
      left: at("mine"),
    });
    assert.deepEqual(InCodespaces.forAgent(all, "mine", false), {
      state: "not-standing-by",
      at: at("mine"),
      back: true,
      left: null,
    });
  });

  void it("is any other's once its conversation is on a computer", () => {
    assert.deepEqual(InCodespaces.forAgent([codespace("a")], "laptop", true), {
      state: "ready",
      wakes: false,
      at: at("a"),
      back: false,
      left: null,
    });
  });
});
