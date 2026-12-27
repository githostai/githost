// Why an agent isn't working, in a person's words (program#393): each end githost or its runner
// writes today reads as a plain sentence with a fixed cause and the act beside it, and the
// runner's text stays as detail.

import { causeRow, COMMAND_STOPPED } from "@githost/lib/causes";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Cause } from "@githost/lib/causes";
import {
  AGAIN_LATE_MS,
  CAUSES,
  cutTo,
  causeOfEnd,
  causeOfRefusal,
  endedOf,
  type EndingFacts,
  endingOf,
  folds,
  type Place,
  toldOf,
} from "../src/session/ending.ts";

/** An ended session, with the cause a move gives it from its words. */
const ended = (endedWhy: string, by: string | null = null): EndingFacts => ({
  state: "ended",
  endedWhy,
  wakeRefused: null,
  waitsUntil: null,
  wakeAgainAt: null,
  exhausted: false,
  by,
  cause: causeOfEnd(endedWhy, null),
});

/** An asleep one: refused a wake, with the cause a move gives it from its words and `cause`, its runner's. */
const asleep = (
  f: Partial<EndingFacts> & { readonly cause?: Cause | null },
): EndingFacts => ({
  state: "asleep",
  endedWhy: null,
  wakeRefused: null,
  waitsUntil: null,
  wakeAgainAt: null,
  exhausted: false,
  by: null,
  ...f,
  cause:
    f.wakeRefused === null || f.wakeRefused === undefined
      ? null
      : causeOfRefusal(f.wakeRefused, f.cause ?? null),
});

/** [endedWhy as githost or githostd writes it today, cause, sentence, next]. */
const ENDS: readonly (readonly [string, string, string, string])[] = [
  ["stopped", "stopped", "ended by lead", "none"],
  [
    "stopped, not confirmed: its runner didn't answer within 25 minutes",
    "stop-unconfirmed",
    "ended by lead; its machine didn't confirm it",
    "none",
  ],
  [
    "stopped; its runner didn't finish stopping within the hour",
    "stop-unconfirmed",
    "ended by lead; its machine didn't confirm it",
    "none",
  ],
  [
    "stopped; the runner had nothing to stop (ended)",
    "stopped",
    "ended by lead",
    "none",
  ],
  [
    "stopped, not confirmed: session 1 of 2 is still running: claude stop failed",
    "stop-unconfirmed",
    "ended by lead; its machine didn't confirm it",
    "none",
  ],
  [
    "stopped: its repository was deleted",
    "repo-deleted",
    "stopped: its repository was deleted",
    "none",
  ],
  ["renewed", "renewed", "ended for a fresh session by lead", "none"],
  ["retired", "retired", "retired by lead", "none"],
  [
    "retired; its folder was kept: mona/scout's work wasn't all kept",
    "retired",
    "retired by lead",
    "none",
  ],
  [
    "lost: its folder isn't on this runner",
    "machine-lost",
    "lost contact with its machine",
    "restart",
  ],
  [
    "ended on the runner",
    "machine-lost",
    "lost contact with its machine",
    "restart",
  ],
  [
    "failed: git clone: no answer in 900s",
    "fetch-failed",
    "couldn't fetch its repository",
    "restart",
  ],
  [
    "failed: mona/program didn't answer for the role's guide: try again",
    "role-unread",
    "couldn't read its role: githost didn't answer",
    "restart",
  ],
  [
    "failed: githost couldn't run it: every container is in use",
    "no-machine",
    "no machine was free to run it",
    "restart",
  ],
  [
    "failed: githost couldn't run it: ann has used 2,100 minutes",
    "machine-minutes",
    "its owner's machine minutes are used up",
    "restart",
  ],
  [
    "failed: its account's cloud machines reached their limit for the month",
    "machine-limit",
    "its account's cloud machines reached their limit for the month",
    "restart",
  ],
  [
    "failed: never started: no runner took it, and studio has never been in touch with githost",
    "never-taken",
    "couldn't start: its computer was off",
    "restart",
  ],
  [
    "failed: called off: its issue was closed while it waited",
    "called-off",
    "wasn't started: its issue was closed while it waited",
    "none",
  ],
  [
    "failed: claude: not logged in on this machine",
    "credential",
    "its machine isn't signed in to Claude",
    "restart",
  ],
  [
    "its computer was removed",
    "computer-removed",
    "its computer was removed",
    "restart",
  ],
  [
    "failed: Its computer was removed: start it on another one",
    "computer-removed",
    "its computer was removed",
    "restart",
  ],
  [
    "failed: githost couldn't run it: Anthropic refused this agent's Claude key: invalid x-api-key",
    "key-refused",
    "Claude refused its key: save a new one, then start it again",
    "restart",
  ],
  [
    "failed: the disk is nearly full",
    "disk-full",
    "its machine's disk is full",
    "restart",
  ],
  ["failed: The queue is down", "start-failed", "couldn't start", "restart"],
  [
    "failed: role: couldn't fetch roles/ghost.md (in mona/program)",
    "role-unread",
    "couldn't read its role",
    "restart",
  ],
  [
    "failed: cloning https://githost.ai/githost/program: no answer in 900s",
    "fetch-failed",
    "couldn't fetch its repository",
    "restart",
  ],
  [
    "failed: the engine didn't answer: no answer in 30 s",
    "start-failed",
    "couldn't start",
    "restart",
  ],
  [
    "failed: see https://example.com/login for help",
    "start-failed",
    "couldn't start",
    "restart",
  ],
  ["ended on its machine", "closed", "closed on its computer", "none"],
  ["moved to another window", "moved", "went on in another window", "none"],
  [
    "moved: its computer was offline",
    "moved",
    "moved, since its computer was offline",
    "none",
  ],
  [
    "moved: its codespace was stopped",
    "moved",
    "moved, since its codespace was stopped",
    "none",
  ],
  ["something new", "ended", "its session ended on its machine", "restart"],
];

void it("a move is githost's to explain, so its computer is never said to have said it (githost#237)", () => {
  const moved = endedOf(
    "moved: its computer was offline",
    null,
    null,
    "computer",
    "moved",
  );
  assert.equal(moved?.why, "moved, since its computer was offline");
  assert.equal(moved.detail, null);
});

void describe("ending: a session that ended", () => {
  for (const [why, cause, sentence, next] of ENDS)
    void it(`${why} reads as "${sentence}"`, () => {
      const e = endingOf(ended(why, "lead"));
      assert.ok(e !== null);
      assert.equal(e.cause, cause);
      assert.equal(e.why, sentence);
      assert.equal(e.next, next);
    });

  void it("keeps the runner's text as detail, never in the sentence", () => {
    const e = endingOf(ended("failed: git clone: no answer in 900s"));
    assert.ok(e !== null);
    assert.equal(e.detail, "git clone: no answer in 900s");
    assert.equal(endingOf(ended("stopped", "lead"))?.detail, null);
  });

  void it("takes the cause its runner reported over its text", () => {
    const e = endingOf({
      ...ended("failed: something githostd reworded"),
      cause: "fetch-failed",
    });
    assert.ok(e !== null);
    assert.equal(e.why, "couldn't fetch its repository");
    assert.equal(e.detail, "something githostd reworded");
  });

  void it("says no one when nobody asked", () => {
    assert.equal(endingOf(ended("stopped"))?.why, "ended");
  });
});

void describe("ending: a session that isn't running", () => {
  void it("is nothing while it runs, or sleeps with nothing against it", () => {
    assert.equal(endingOf(asleep({ state: "running" })), null);
    assert.equal(endingOf(asleep({})), null);
  });

  void it("waits on its owner's Claude limit until it resets, and githost wakes it", () => {
    const e = endingOf(asleep({ waitsUntil: 1_000 }));
    assert.ok(e !== null);
    assert.deepEqual(e, {
      cause: "limit",
      why: "out of Claude usage",
      until: 1_000,
      detail: null,
      next: "wait",
    });
  });

  void it("waits for a place, starting or asleep, and for nothing once it runs", () => {
    for (const state of ["starting", "asleep"] as const)
      assert.deepEqual(endingOf(asleep({ state, queued: true })), {
        cause: "no-place",
        why: "waiting for another of its owner's agents to finish: as many are running as may at once",
        until: null,
        detail: null,
        next: "wait",
      });
    assert.equal(endingOf(asleep({ state: "running", queued: true })), null);
    assert.equal(endingOf(asleep({ state: "starting" })), null);
    // A spent budget is what it waits for first: a place wouldn't let it go on.
    assert.equal(
      endingOf(asleep({ exhausted: true, queued: true }))?.cause,
      "budget",
    );
  });

  void it("a spent budget asks for funds", () => {
    const e = endingOf(asleep({ exhausted: true }));
    assert.ok(e !== null);
    assert.equal(e.why, "ran out of budget");
    assert.equal(e.next, "fund");
  });

  void it("held by its account's limit for the month, waits until the month turns", () => {
    const now = Date.UTC(2026, 11, 21, 9);
    for (const [wakeRefused, cause] of [
      [
        "failed: githost couldn't run it: ann has used 2,100 minutes of machine time and CI in December",
        "machine-minutes",
      ],
      [
        "failed: its account's cloud machines reached their limit for the month",
        "machine-limit",
      ],
    ] as const)
      for (const named of [cause, null]) {
        const e = endingOf(asleep({ wakeRefused, cause: named }), now);
        assert.equal(e?.cause, cause);
        assert.equal(e.until, Date.UTC(2027, 0, 1));
        assert.equal(e.next, "wait");
      }
  });

  void it("refused for what may pass, waits while githost is going to try again, and no longer", () => {
    const now = Date.UTC(2026, 11, 22, 9);
    const at = now + 4 * 60_000;
    const refused = (cause: Cause, wakeAgainAt: number | null, when = now) =>
      endingOf(asleep({ wakeRefused: "failed: x", cause, wakeAgainAt }), when);
    assert.partialDeepStrictEqual(refused("secrets-unread", at), {
      why: "waiting for its secrets, which githost couldn't read",
      until: at,
      next: "wait",
    });
    // The last try, or a time gone by with none: a person starts it.
    const over = {
      why: "couldn't start: the secrets chosen for it couldn't be read",
      until: null,
      next: "restart",
    };
    assert.partialDeepStrictEqual(refused("secrets-unread", null), over);
    assert.partialDeepStrictEqual(
      refused("secrets-unread", at, at + AGAIN_LATE_MS),
      over,
    );
    // Trying again doesn't put these right, and only a person does.
    for (const cause of ["disk-full", "key-refused", "credential"] as const)
      assert.partialDeepStrictEqual(
        refused(cause, at),
        { until: null, next: "restart" },
        cause,
      );
  });

  void it("a refused wake says why, plainly", () => {
    assert.equal(
      endingOf(
        asleep({
          wakeRefused:
            "failed: stopped 3 times in a row while it worked, the last time because its container stopped (exit code 137)",
        }),
      )?.cause,
      "machine-lost",
    );
    // Claude Code crashing in the middle of its turn, the third time in a row (cut-ops.ts CRASHED).
    const crashed = endingOf(
      asleep({
        wakeRefused:
          "failed: stopped 3 times in a row while it worked, the last time because Claude Code crashed in the middle of its turn",
        place: "githost",
      }),
    );
    assert.ok(crashed !== null);
    assert.equal(crashed.cause, "harness-failed");
    assert.equal(
      crashed.why,
      "Claude Code kept crashing in the middle of its turn",
    );
    assert.equal(crashed.next, "restart");
    // githost away as its turn ended, the third time in a row (githost#777): not a crash, and a message wakes it.
    const unasked = endingOf(
      asleep({
        cause: "goal-unasked",
        wakeRefused:
          "failed: githost couldn't be reached as its turn ended, 3 times in a row, so its goal was never asked about: write to it and it goes on",
      }),
    );
    assert.equal(
      unasked?.why,
      "couldn't reach githost as its turn ended, several times in a row",
    );
    assert.equal(causeRow("goal-unasked").messageWakes, true);
    // Claude Code couldn't reach githost from there, the third time in a row (githost#1009).
    const away = endingOf(
      asleep({
        cause: "githost-away",
        place: "computer",
        wakeRefused:
          "failed: Claude Code on its computer couldn't reach githost: write to it and it goes on",
      }),
    );
    assert.equal(
      away?.why,
      "Claude Code couldn't reach githost from its computer",
    );
    assert.equal(causeRow("githost-away").messageWakes, true);
    // A command stopped at its limit, and again once it had been told (githost/program#474).
    const stopped = endingOf(
      asleep({
        cause: "command-stopped",
        wakeRefused: `failed: ${COMMAND_STOPPED}: write to it and it goes on`,
      }),
    );
    assert.equal(
      stopped?.why,
      "a command it left running reached the two-hour limit and was stopped",
    );
    assert.equal(causeRow("command-stopped").messageWakes, true);
    assert.equal(
      endingOf(
        asleep({
          wakeRefused:
            "failed: stopped 3 times in a row while it worked, the last time because its machine stopped in the middle of its turn",
        }),
      )?.cause,
      "machine-stopped",
    );
    assert.equal(
      endingOf(
        asleep({ wakeRefused: "its last turn failed: API Error: 400 away" }),
      )?.why,
      "Claude refused its last turn",
    );
    assert.equal(
      endingOf(
        asleep({
          wakeRefused:
            "failed: still on its owner's Claude usage limit after 24 waits in a row, so it isn't woken again until someone does (You've hit your weekly limit)",
        }),
      )?.why,
      "out of Claude usage, and no longer woken by itself",
    );
  });
});

void describe("ending: a move's cause, read as it arrives", () => {
  void it("is what the session says of the same words, for every end githost writes", () => {
    for (const [why, cause] of ENDS)
      assert.equal(causeOfEnd(why, null), cause, why);
    assert.equal(causeOfEnd("revoked", null), "revoked");
  });

  void it("takes only an end somebody asked for as stopped, not words that begin the same", () => {
    assert.equal(causeOfEnd("stopped by ada", null), "stopped");
    assert.equal(causeOfEnd("stopped reporting", null), "machine-lost");
    assert.equal(causeOfEnd("stopped 3 times in a row", null), "machine-lost");
  });

  void it("takes the runner's cause for a refused wake, but a spent budget's words over it", () => {
    const turn = "failed: its last turn failed: ";
    assert.equal(causeOfRefusal(turn + "API Error: 400", null), "turn-refused");
    assert.equal(
      causeOfRefusal(turn + "API Error: 400", "provider-away"),
      "provider-away",
    );
    assert.equal(
      causeOfRefusal(turn + "its budget is spent", "turn-refused"),
      "budget",
    );
    assert.equal(causeOfRefusal("failed: no", null), "wake-refused");
  });

  void it("takes the words over a cause for a reason none of the others names, and no other", () => {
    const key = "failed: There's no Claude credential for this agent";
    assert.equal(causeOfRefusal(key, "wake-refused"), "no-key");
    assert.equal(causeOfRefusal(key, "disk-full"), "disk-full");
    assert.equal(causeOfRefusal("failed: no", "start-failed"), "start-failed");
    assert.equal(
      causeOfEnd("failed: " + "git clone: no", "start-failed"),
      "fetch-failed",
    );
    assert.equal(causeOfEnd("something new", "ended"), "ended");
    assert.equal(causeOfEnd("stopped", "machine-lost"), "machine-lost");
  });
});

void describe("ending: one cause over many agents", () => {
  void it("folds only what nobody asked for", () => {
    assert.deepEqual(
      CAUSES.filter((c) => !folds(c)),
      [
        "stopped",
        "stop-unconfirmed",
        "repo-deleted",
        "retired",
        "revoked",
        "closed",
        "renewed",
        "moved",
        "codespace-deleted",
        "called-off",
      ],
    );
  });
});

void describe("ending: where it ran", () => {
  void it("is its container, its codespace, its computer, or its machine where that isn't known", () => {
    const lost = (place: Place | null) =>
      endingOf({ ...ended("lost: its runner stopped reporting"), place })?.why;
    assert.equal(lost("githost"), "lost contact with its container");
    assert.equal(lost("codespace"), "lost contact with its codespace");
    assert.equal(lost("computer"), "lost contact with its computer");
    assert.equal(lost(null), "lost contact with its machine");
    assert.equal(
      endedOf("ended on its machine", null, null, "computer", "closed")?.why,
      "closed on its computer",
    );
  });
});

void describe("ending: who ended it", () => {
  void it("a stop names who stopped it, never the next session's starter; a renewal names its starter", () => {
    assert.equal(
      endedOf("stopped", "ada", "ines", null, "stopped")?.why,
      "ended by ada",
    );
    assert.equal(
      endedOf("renewed", "ada", "ines", null, "renewed")?.why,
      "ended for a fresh session by ines",
    );
    assert.equal(
      endedOf("renewed", "ada", null, null, "renewed")?.why,
      "ended for a fresh session by ada",
    );
  });
});

void describe("ending: a failure in a notice, in plain words", () => {
  const refused = (detail: string) => ({
    cause: causeOfRefusal("its last turn failed: " + detail, null),
    detail,
  });
  const failed = (detail: string) =>
    toldOf({ cause: causeOfEnd("failed: " + detail, null), detail });
  void it("says the person's causes with their act, and githost's own in its words", () => {
    assert.deepEqual(failed("claude: not logged in on this machine"), {
      words: "can't use your Claude login",
      act: "login",
    });
    assert.equal(
      failed("its last turn failed: You've hit your weekly limit").words,
      "is out of Claude usage",
    );
    assert.deepEqual(failed("never started: no runner took it"), {
      words: "couldn't start: its computer was off",
      act: "start",
    });
    assert.equal(failed("The queue is down").words, null);
    assert.equal(toldOf({ cause: "budget", detail: null }).act, "fund");
  });
  void it("says it never answered, not that Claude refused it, whether or not its runner names the cause", () => {
    const sentence =
      "It hasn't answered since it was last started, though it was tried again.";
    for (const cause of [null, "unanswered"] as const) {
      const e = endingOf(
        asleep({
          wakeRefused: "its last turn failed: " + sentence,
          cause,
        }),
      );
      assert.equal(e?.cause, "unanswered");
      assert.equal(e.why, "didn't answer after its last start");
      assert.equal(e.detail, sentence);
      assert.equal(e.next, "restart");
    }
    assert.deepEqual(toldOf(refused(sentence)), {
      words:
        "hasn't answered since it was last started, though githost tried again. Wake it, or send it a message",
      act: "start",
    });
  });
  void it("names the model there isn't, on the session and in the notice", () => {
    const sentence = "There's no model named claude-opus-55 that it can use.";
    for (const cause of [null, "no-model"] as const) {
      const e = endingOf(
        asleep({
          wakeRefused: "failed: its last turn failed: " + sentence,
          cause,
        }),
      );
      assert.equal(e?.cause, "no-model");
      assert.equal(
        e.why,
        "there's no model named claude-opus-55 that it can use",
      );
      assert.equal(e.next, "restart");
    }
    const told = (detail: string) => toldOf({ cause: "no-model", detail });
    assert.deepEqual(told(sentence), {
      words:
        "stopped: there's no model named claude-opus-55 that it can use. Start it again on another",
      act: "start",
    });
    assert.equal(
      told("Its model wasn't found.").words,
      "stopped: its model wasn't found. Start it again on another",
    );
  });
  void it("has a session its computer won't wake for want of githost's plugin renewed, and a computer without one put right (githost#468)", () => {
    const why =
      "its session came up without githost's plugin, which keeps it to its budget";
    for (const [said, cause] of [
      [
        "mona/scout has a budget, and its session came up twice without githost's plugin, so nothing would count what it spends or stop it. Renew it: a new session starts with the plugin",
        null,
      ],
      [
        "mona/scout has a budget, and its session wasn't started with githost's plugin, so nothing would count what it spends or stop it. Renew it: a new session starts with the plugin",
        "wake-refused",
      ],
      ["whatever it says", "no-plugin"],
    ] as const) {
      const e = endingOf(asleep({ wakeRefused: "failed: " + said, cause }));
      assert.equal(e?.cause, "no-plugin", said);
      assert.equal(e.why, why);
      assert.equal(e.next, "renew");
      assert.equal(e.detail, said);
    }
    assert.deepEqual(toldOf({ cause: "no-plugin", detail: null }, true), {
      words:
        "didn't wake: its session came up without githost's plugin, which keeps it to its budget. Renew it for a fresh session",
      act: "renew",
    });
    // Ended, there's no session to renew.
    const over = endingOf({ ...ended("failed: x"), cause: "no-plugin" });
    assert.equal(over?.next, "restart");
    assert.equal(toldOf({ cause: "no-plugin", detail: null }).act, "start");
    // The computer has no plugin: githost would refuse a fresh session there too.
    const none = endingOf(
      asleep({
        wakeRefused:
          "failed: mona/scout has a budget, and nothing here would count what it spends or stop it: /srv/harbor/plugin has no plugin in it. Take `plugin_dir` out of config.json, so githost-runner uses the one it carries, and restart githost-runner",
        cause: "wake-refused",
      }),
    );
    assert.equal(none?.cause, "wake-refused");
    assert.equal(none.next, "restart");
  });
  void it("says it couldn't sign in to githost where it runs, for its person to put right (githost#1009)", () => {
    const refused = asleep({
      wakeRefused: "its githost tools didn't answer, on a second try too",
      cause: "no-githost",
    });
    for (const [place, on] of [
      ["computer", "its computer"],
      ["codespace", "its codespace"],
      [null, "its machine"],
    ] as const) {
      const e = endingOf({ ...refused, place });
      assert.equal(e?.cause, "no-githost");
      assert.equal(e.why, "couldn't sign in to githost on " + on);
      assert.equal(e.next, "restart");
    }
    // Its maker can't put a machine right. A message has it try once more: the machine may only have been slow.
    assert.equal(causeRow("no-githost").move, "person");
    assert.equal(causeRow("no-githost").messageWakes, true);
    assert.equal(
      toldOf({ cause: "no-githost", detail: null }, true).act,
      "start",
    );
  });
  void it("says there's no Claude secret it can use, after a turn, a wake or a start was refused for it", () => {
    for (const why of [
      "its last turn failed: There's no secret for its model that it can use.",
      "githost couldn't run it: There's no Claude credential for this agent to run on: mona can set ANTHROPIC_API_KEY as a Codespaces secret of mona",
      "githost couldn't run it: ANTHROPIC_API_KEY isn't for this agent. Its person can choose it under “Which of your agents”, on that secret in Settings › Codespaces",
    ]) {
      const e = endingOf(
        asleep({ wakeRefused: "failed: " + why, cause: null }),
      );
      assert.equal(e?.cause, "no-key", why);
      assert.equal(
        e.why,
        "there's no Claude secret for it to use: give it one, and it goes on by itself",
      );
    }
    assert.deepEqual(
      toldOf(
        refused(
          "its last turn failed: There's no secret for its model that it can use.",
        ),
      ),
      {
        words:
          "has no Claude secret it can use. Choose one for it in Settings › Codespaces, then start it again",
        act: "start",
      },
    );
  });
  void it("says an asleep agent goes on by itself once it has a key Claude takes, and one that never started doesn't", () => {
    const lacking = (cause: "key-refused" | "no-key", kept: boolean) =>
      toldOf({ cause, detail: null }, kept).words;
    assert.equal(
      lacking("key-refused", true),
      "stopped: Claude refused its key or sign-in. Save a new one, and it goes on by itself",
    );
    assert.equal(
      lacking("key-refused", false),
      "couldn't start: Claude refused its key. Save a new one, then start it again",
    );
    assert.match(lacking("no-key", true) ?? "", /, and it goes on by itself$/);
    assert.match(lacking("no-key", false) ?? "", /, then start it again$/);
    assert.equal(
      endingOf(asleep({ wakeRefused: "Login expired", cause: "key-refused" }))
        ?.why,
      "Claude refused its key or sign-in: save a new one, and it goes on by itself",
    );
  });
  void it("says which sign-in to save again where the one for Remote Control stopped working, and opens where it's saved", () => {
    const told = (kept: boolean) =>
      toldOf({ cause: "sign-in-refused", detail: null }, kept);
    assert.deepEqual(told(true), {
      words:
        "stopped: the Claude sign-in you saved for Remote Control isn't working. Save a new one, and the agent goes on by itself",
      act: "saved-login",
    });
    assert.match(told(false).words ?? "", /, then start the agent again$/);
    assert.equal(
      endingOf(
        asleep({ wakeRefused: "Login expired", cause: "sign-in-refused" }),
      )?.why,
      "the Claude sign-in saved for its Remote Control isn't working: save a new one, and the agent goes on by itself",
    );
  });
  void it("says a stop nothing confirmed may still be running, and opens its sessions", () => {
    const stopped = (detail: string) =>
      toldOf({ cause: causeOfEnd(detail, null), detail });
    for (const detail of [
      "stopped, not confirmed: its runner didn't answer within 25 minutes",
      "stopped; its runner didn't finish stopping within the hour",
    ])
      assert.deepEqual(stopped(detail), {
        words:
          "was stopped, but may still be running: nothing confirmed it ended",
        act: "look",
      });
    assert.equal(stopped("stopped").words, null);
  });
  void it("never says lease, container or machine", () => {
    for (const text of [
      "every container is in use",
      "has used 3,000 minutes",
      "disk is full",
      "lost: stopped reporting",
    ])
      assert.doesNotMatch(failed(text).words ?? "", /lease|container|machine/i);
  });
});

void describe("ending: a turn the proxy refused for a spent budget", () => {
  void it("waits on funds, whatever the runner called it (githost#126)", () => {
    const why =
      "failed: its last turn failed: API Error: 400 This agent's budget is spent, so the call wasn't made: whoever is above it can raise it";
    for (const cause of [null, "turn-refused"] as const) {
      const e = endingOf(asleep({ wakeRefused: why, cause }));
      assert.ok(e !== null);
      assert.equal(e.cause, "budget");
      assert.equal(e.why, "ran out of budget");
      assert.equal(e.next, "fund");
    }
  });
});

void describe("ending: its runner's words", () => {
  void it("come whole, with a folder's path in them and what to do (githost#630)", () => {
    const said = `claude --bg exited 1: Workspace not trusted. Run \`claude\` in /srv/ada/${"work/".repeat(30)}scribe once and accept the trust prompt, then start it again.`;
    assert.equal(
      endedOf("failed: " + said, null, null, null, "start-failed")?.detail,
      said,
    );
  });
  void it("past the most kept, are cut after a word, and say so", () => {
    assert.equal(cutTo("one two three", 13), "one two three");
    assert.equal(cutTo("one two three", 12), "one two…");
    assert.equal(cutTo("a/very/long/path", 8), "a/very/…");
    assert.ok(cutTo("x".repeat(7) + "\u{1F600}y", 9).isWellFormed());
  });
});
