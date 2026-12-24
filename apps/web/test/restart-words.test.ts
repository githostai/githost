import assert from "node:assert/strict";
import { test } from "node:test";
import {
  failedWords,
  leftWords,
  notBackFirst,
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

void test("one is back only once its session is up: not while its start is held or tried again, nor when it isn't running", () => {
  type Of = Parameters<typeof sinceOf>[0];
  const asks = (on: string, thing: string | null): Of["agent"]["asks"] => ({
    id: 7,
    since: 0,
    on,
    repoId: null,
    thing,
    machine: null,
  });
  const as = (
    is: NonNullable<Of["stands"]>["is"],
    row: Partial<Of["agent"]> = {},
    cause: NonNullable<Of["stands"]>["cause"] = null,
    unread = false,
  ): Since =>
    sinceOf(
      {
        agent: { working: false, asleep: false, asks: null, ...row },
        stands: { is, cause, since: null },
      },
      unread,
    );
  const asleep = { asleep: true };
  assert.equal(as("starting", { working: true }), "starting");
  assert.equal(as("goes-on", {}, "no-place"), "starting");
  assert.equal(as("working", { working: true }), "back");
  assert.equal(as("resting", asleep), "back");
  assert.equal(as("goal-not-done", asleep), "back");
  assert.equal(
    as("asking", { asleep: true, asks: asks("message", null) }),
    "back",
  );
  assert.equal(as("asking", { asks: asks("session", null) }), "back");
  // Its computer is off: nothing is wrong with the agent, and it isn't running.
  assert.equal(as("asking", { asks: asks("computer", "offline") }), "not");
  assert.equal(
    as("goes-on", { asleep: true, asks: asks("codespace", "full") }),
    "not",
  );
  // It only looks asleep: githost couldn't wake it, and tries again by itself.
  assert.equal(as("goes-on", asleep, "machine-lost"), "not");
  assert.equal(as("unheard", { working: true }), "not");
  // Asleep in a window that's closed: writing to it doesn't bring it back.
  assert.equal(
    as("resting", { asleep: true, window: { computer: null } }),
    "not",
  );
  // Its goal isn't done and its session has ended: a word to it is what starts it.
  assert.equal(as("goal-not-done"), "not");
  assert.equal(as("ended"), "not");
  assert.equal(as("working", { working: true }, null, true), "starting");
  assert.equal(
    sinceOf(
      { agent: { working: false, asleep: false, asks: null }, stands: null },
      false,
    ),
    "not",
  );
});

void test("just pressed, one the list still says hears nothing is on its way; after that, or marked since, it isn't back", () => {
  const at = 1_000_000;
  const as = (since: number, after: number): Since =>
    sinceOf(
      {
        agent: { working: true, asleep: false, asks: null },
        stands: { is: "unheard", cause: null, since },
      },
      false,
      at,
      at + after,
    );
  assert.equal(as(at - 60_000, 500), "starting");
  // Its restart failed, and it's put back as it was.
  assert.equal(as(at - 60_000, 20_000), "not");
  assert.equal(as(at + 100, 500), "not");
});

void test("those that aren't back come first, each kind in the order it was", () => {
  const of = (name: string, since: Since) => ({ name, since });
  assert.deepEqual(
    notBackFirst([
      of("a", "back"),
      of("b", "starting"),
      of("c", "not"),
      of("d", "back"),
      of("e", "not"),
    ]).map((x) => x.name),
    ["c", "e", "b", "a", "d"],
  );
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

void test("a restart that failed says where and why, and what to do where the next one would find the same", () => {
  const of = (
    why: string,
    on: string | null = null,
    place: "computer" | "codespace" | null = "computer",
  ) => failedWords({ why, place }, on);
  // The computer's own words say what to do, and Claude Code's are left to the session's page.
  assert.deepEqual(
    of(
      "failed: Claude Code has stopped answering on the agent's computer, so no agent can start there. Restart that computer, then start the agent again. (Claude Code said: Couldn't reach the background service (exit code 1) \u2014 run 'claude daemon status')",
      "studio",
    ),
    {
      lead: "The restart on studio failed",
      why: "Claude Code has stopped answering on studio, so no agent can start there. Restart the computer studio, then start the agent again",
      next: null,
    },
  );
  // githost-runner 0.9.2 calls it "this computer", which on a phone would be the phone.
  const ended =
    "failed: it couldn't go on with its conversation, which is kept for its next start: Claude Code has stopped answering on this computer, so no agent can start there. Restart the computer, then start the agent again. (Claude Code said: Starting background service\u2026 / Couldn't reach";
  assert.equal(
    of(ended, "studio").why,
    "it couldn't go on with its conversation, which is kept for its next start: Claude Code has stopped answering on studio, so no agent can start there. Restart the computer studio, then start the agent again",
  );
  assert.equal(
    of(ended).why,
    "it couldn't go on with its conversation, which is kept for its next start: Claude Code has stopped answering on its computer, so no agent can start there. Restart that computer, then start the agent again",
  );
  // Never a session's id. The computer goes by name only where the reader may see it.
  const still =
    "failed: session b521a2447ed1aeddba86 of ada/scout is still running: claude stop exited 1";
  assert.deepEqual(of(still, "studio"), {
    lead: "The restart on studio failed",
    why: "its computer couldn't stop its current session",
    next: "If the next one fails too, restart the computer studio first.",
  });
  assert.deepEqual(of(still), {
    lead: "The restart failed",
    why: "its computer couldn't stop its current session",
    next: "If the next one fails too, restart that computer first.",
  });
  assert.equal(of("failed: claude exited 1", null, "codespace").next, null);
  assert.equal(
    of("failed: its runner took it and never answered").why,
    "its computer took it and never answered",
  );
  assert.equal(of("failed: ", null, null).why, "its machine didn't say why");
});
