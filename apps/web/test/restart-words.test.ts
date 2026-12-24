import assert from "node:assert/strict";
import { test } from "node:test";
import {
  leftWords,
  rowSays,
  sinceOf,
  sinceWords,
  type Since,
} from "../src/lib/account/restart-words.ts";

void test("one press for several says who was left alone, and who wasn't restarted and why", () => {
  assert.equal(
    leftWords({ restarting: ["ada/scout", "ada/box"], refused: [], fine: [] }),
    "",
  );
  assert.equal(
    leftWords({
      restarting: ["ada/scout"],
      refused: [{ name: "lens", why: "somebody opened its window" }],
      fine: ["box", "reef"],
    }),
    "box and reef get messages again, so nothing was cut off there. " +
      "lens wasn't restarted: somebody opened its window.",
  );
  assert.equal(
    leftWords({ restarting: [], refused: [], fine: ["box"] }),
    "box gets messages again, so nothing was cut off there.",
  );
});

void test("after the press, nobody is said to be back before they are, and one that isn't is named", () => {
  const said = (...of: readonly (readonly [string, Since])[]): string => {
    const { title, detail } = sinceWords(
      of.map(([name, since]) => ({ name, since })),
      false,
    );
    return `${title}|${detail}`;
  };
  const goOn =
    "They go on with the same conversation, and read what was sent to them meanwhile.";
  assert.equal(
    said(["scout", "starting"], ["box", "starting"]),
    `Restarting 2 agents|${goOn}`,
  );
  assert.equal(
    said(["scout", "back"], ["box", "starting"], ["lens", "not"]),
    "Restarting 3 agents|1 is running again, 1 is still starting, and 1 isn't back.",
  );
  assert.equal(
    said(["scout", "back"], ["box", "back"]),
    `Both agents are running again|${goOn}`,
  );
  assert.equal(
    said(["scout", "back"], ["box", "back"], ["lens", "not"]),
    "lens isn't back|scout and box are running again.",
  );
  assert.equal(
    said(["scout", "not"], ["box", "not"], ["lens", "back"]),
    "2 of 3 agents aren't back|lens is running again.",
  );
  assert.equal(
    said(["scout", "starting"]),
    "Restarting scout|It goes on with the same conversation, and reads what was sent to it meanwhile.",
  );
  assert.equal(
    said(["scout", "back"]),
    "scout is running again|It goes on with the same conversation, and reads what was sent to it meanwhile.",
  );
  assert.equal(
    said(["scout", "not"]),
    "scout isn't back|What's wrong is said below.",
  );
});

void test("one still starting long after the press isn't said as if it had just been pressed", () => {
  const said = (...of: readonly (readonly [string, Since])[]): string => {
    const { title, detail } = sinceWords(
      of.map(([name, since]) => ({ name, since })),
      true,
    );
    return `${title}|${detail}`;
  };
  const each =
    "That's taking longer than usual. Each one's page says if its computer is off or full.";
  assert.equal(
    said(["scout", "starting"], ["box", "starting"]),
    `2 agents are still starting|${each}`,
  );
  assert.equal(
    said(["scout", "starting"], ["box", "starting"], ["lens", "back"]),
    `2 of 3 agents are still starting|${each}`,
  );
  assert.equal(
    said(["scout", "starting"], ["box", "back"]),
    "scout is still starting|That's taking longer than usual. Its page says if its computer is off or full.",
  );
  assert.equal(
    said(["scout", "back"], ["box", "back"]),
    "Both agents are running again|They go on with the same conversation, and read what was sent to them meanwhile.",
  );
});

void test("one is back only once its session is up: not while its start is held, nor when it isn't running", () => {
  type Row = Parameters<typeof sinceOf>[0];
  const none: Row = {
    starting: false,
    waiting: false,
    working: false,
    asleep: false,
    asks: null,
    trouble: null,
  };
  const asks = (on: string, thing: string | null): Row["asks"] => ({
    id: 7,
    since: 0,
    on,
    repoId: null,
    thing,
    machine: null,
  });
  const as = (row: Partial<Row>, unread = false): Since =>
    sinceOf({ ...none, ...row }, unread);
  assert.equal(as({ working: true, starting: true }), "starting");
  assert.equal(as({ waiting: true }), "starting");
  assert.equal(as({ working: true }), "back");
  assert.equal(as({ asleep: true }), "back");
  assert.equal(as({ asleep: true, asks: asks("message", null) }), "back");
  assert.equal(as({ asks: asks("session", null) }), "back");
  // Its computer is off: nothing is wrong with the agent, and it isn't running.
  assert.equal(as({ asks: asks("computer", "offline") }), "not");
  assert.equal(as({ asleep: true, asks: asks("codespace", "full") }), "not");
  assert.equal(as({}), "not");
  assert.equal(as({ working: true }, true), "starting");
});

void test("each row says first how that one stands, and what's late isn't said as if it were well", () => {
  const says = (since: Since, slow = false, full = false): string => {
    const { text, tone } = rowSays(since, slow, full);
    return `${text}, ${tone}`;
  };
  assert.equal(says("starting"), "Starting, plain");
  assert.equal(says("starting", true), "Still starting, late");
  assert.equal(says("starting", false, true), "Waiting for a place, late");
  assert.equal(says("back", true), "Running again, good");
  assert.equal(says("not"), "Not back, late");
});
