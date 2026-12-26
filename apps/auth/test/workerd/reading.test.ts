// What a reader's credential has of an agent's sessions and goal (session/reading.ts). Every field of both is listed
// here with who reads it: a field added to either doesn't compile until it's given a value and put on a side.
import { describe, expect, it } from "vitest";
import type * as Goal from "../../src/goal/goal.ts";
import { goalAs, type Reading, sessionAs } from "../../src/session/reading.ts";
import type * as Session from "../../src/session/session.ts";

/** `always`: whoever may read its sessions at all. The others are left out where the reader hasn't that. */
type Side = "always" | "words" | "files" | "brief";

const SESSION: Record<
  keyof Session.View,
  readonly [Side, Required<Session.View>[keyof Session.View]]
> = {
  id: ["always", "s1"],
  runner: ["always", "r1"],
  runnerOwnerId: ["always", 7],
  harness: ["always", "claude-code"],
  state: ["always", "ended"],
  since: ["always", 1],
  startedAt: ["always", 1],
  startedBy: ["always", 7],
  goal: ["words", { repo: "mona/site", number: 7, text: "MARK goal" }],
  // Said only where the goal is left out.
  goalWithheld: ["always", undefined],
  message: ["brief", "MARK brief"],
  renews: ["always", "s0"],
  resumes: ["always", "s0"],
  resumed: ["always", false],
  // Its runner's own sentences about its machine and its end, which can name a repository.
  freshWhy: ["words", "MARK folder was gone"],
  nativeId: ["always", "n1"],
  workdir: ["words", "/work/MARK"],
  endedAt: ["always", 2],
  endedWhy: ["words", "failed: MARK end"],
  stopCause: ["always", null],
  unheardAt: ["always", null],
  wakeRefused: ["words", "MARK full"],
  waitsUntil: ["always", null],
  wakeAgainAt: ["always", null],
  queued: ["always", true],
  remoteControl: ["always", false],
  // For one person alone, whom withLink asks for.
  remoteControlUrl: ["always", null],
  remoteControlLink: ["always", null],
  asking: ["always", { for: null, since: 1 }],
  setup: ["files", { skipped: "MARK setup" }],
  failedTurn: ["words", { cause: "turn-refused", why: "MARK turn", at: 1 }],
  model: ["always", "claude-opus-5-6"],
  effort: ["always", "medium"],
  modelFrom: ["always", "role"],
  effortFrom: ["always", "role"],
  ran: ["always", null],
  goalSetAt: ["always", 1],
  goalSetBy: ["always", 7],
  goalVersion: ["always", 1],
  endedBy: ["always", 7],
  cause: [
    "words",
    {
      kind: "assignment",
      repo: { repoId: 5, name: "MARK/cause" },
      issue: 7,
      by: { accountId: 7, login: "mona" },
    },
  ],
  wokenBy: ["always", 7],
  wokenAt: ["always", 1],
  wokenFrom: ["words", { by: 7, repoId: 5, number: 7, what: "comment", id: 9 }],
  wokenAlso: ["words", { count: 2, also: [] }],
  overflowed: ["always", "offline"],
  kept: [
    "words",
    [
      {
        repo: "site",
        repository: "MARK/kept",
        ref: "MARK-branch",
        sha: null,
        result: null,
        notes: ["MARK note"],
      },
    ],
  ],
  // By its own fields, below.
  guide: ["always", null],
  place: ["always", "githost"],
  retiredWork: ["always", null],
  deletedWith: ["always", null],
};

/** What's left of a field that says a state too, where its words are left out: null for any other. */
const LEFT: Partial<Record<keyof Session.View, unknown>> = {
  wakeRefused: "",
  failedTurn: { cause: "turn-refused", why: "", at: 1 },
};

const GUIDE: Record<
  keyof Session.Guide,
  readonly [Side, Session.Guide[keyof Session.Guide]]
> = {
  role: ["always", "lead"],
  program: ["words", "MARK/program"],
  commit: ["words", "c0"],
  text: ["files", "MARK Lead it."],
  cut: ["always", false],
  files: ["words", ["roles/MARK.md"]],
  setAt: ["always", 1],
  setBy: ["always", 7],
};

type HeldGoal = NonNullable<Goal.View["goal"]>;

const GOAL: Record<keyof HeldGoal, readonly [Side, HeldGoal[keyof HeldGoal]]> =
  {
    sentence: ["words", "MARK sentence"],
    body: ["words", "MARK body"],
    issue: ["words", { repository: "MARK/issue", number: 7 }],
    state: ["always", "says_done"],
    stateAt: ["always", 1],
    setBy: ["always", 7],
    setAt: ["always", 1],
    version: ["always", 1],
    claim: ["words", { at: 1, evidence: [{ kind: "commit", ref: "MARK@c0" }] }],
    started: ["always", true],
    heard: ["always", { at: 1 }],
  };

const VIEW: Record<keyof Goal.View, Side> = {
  // By its own fields, above.
  goal: "always",
  lastCall: "words",
  met: "words",
  mayCall: "always",
  withheld: "always",
};

/** `T` with the value listed for each of its fields. */
function filled<T>(
  of: Readonly<Record<keyof T & string, readonly [Side, unknown]>>,
): T {
  const values: unknown = Object.fromEntries(
    Object.entries<readonly [Side, unknown]>(of).map(([k, [, v]]) => [k, v]),
  );
  return values as T;
}

const READINGS: readonly Reading[] = [
  { words: true, files: true },
  { words: true, files: false },
  { words: false, files: false },
];

/** What of `of` should be left out for a reader. */
const heldFrom = (
  of: Readonly<Record<string, readonly [Side, unknown]>>,
  has: Readonly<Record<Side, boolean>>,
): string[] => Object.entries(of).flatMap(([k, [s]]) => (has[s] ? [] : [k]));

describe("reading", () => {
  it("a session says each reader what's theirs, and nothing else of it", () => {
    const whole = {
      ...filled<Session.View>(SESSION),
      guide: filled<Session.Guide>(GUIDE),
    };
    for (const reading of READINGS)
      for (const brief of [true, false]) {
        const at = JSON.stringify({ ...reading, brief });
        const seen = sessionAs(whole, reading, brief);
        const held = heldFrom(SESSION, { ...reading, brief, always: true });
        const { guide, goalWithheld, ...rest } = seen;
        for (const [field, value] of Object.entries(rest))
          expect(value, at + " " + field).toEqual(
            held.includes(field)
              ? (LEFT[field as keyof Session.View] ?? null)
              : SESSION[field as keyof Session.View][1],
          );
        const parts = heldFrom(GUIDE, { ...reading, brief, always: true });
        for (const [field, value] of Object.entries(guide ?? {}))
          expect(value, at + " guide " + field).toEqual(
            parts.includes(field)
              ? null
              : GUIDE[field as keyof Session.Guide][1],
          );
        expect(goalWithheld, at).toBe(reading.words ? undefined : true);
        if (!reading.words && !brief)
          expect(JSON.stringify(seen), at).not.toContain("MARK");
      }
    // With no goal, there's nothing withheld, and what was never refused isn't said to be.
    expect(
      sessionAs(
        { ...whole, goal: null, wakeRefused: null, failedTurn: null },
        { words: false, files: false },
        false,
      ),
    ).toMatchObject({
      goalWithheld: false,
      wakeRefused: null,
      failedTurn: null,
    });
  });

  it("a goal does too, and says that it leaves its words out", () => {
    const view: Goal.View = {
      goal: filled<HeldGoal>(GOAL),
      lastCall: {
        seq: 1,
        by: 7,
        at: 1,
        version: 1,
        verdict: "not_yet",
        reason: "MARK reason",
        evidence: [],
        overrules: null,
      },
      met: { sentence: "MARK met", issue: null },
      mayCall: true,
    };
    for (const reading of READINGS) {
      const at = JSON.stringify(reading);
      const seen = goalAs(view, reading);
      const has = { ...reading, brief: true, always: true };
      const held = heldFrom(GOAL, has);
      for (const [field, value] of Object.entries(seen.goal ?? {}))
        expect(value, at + " " + field).toEqual(
          held.includes(field) ? null : GOAL[field as keyof HeldGoal][1],
        );
      for (const field of ["lastCall", "met", "mayCall"] as const)
        expect(seen[field], at + " " + field).toEqual(
          has[VIEW[field]] ? view[field] : null,
        );
      expect(seen.withheld, at).toBe(reading.words ? undefined : true);
      expect(JSON.stringify(seen).includes("MARK"), at).toBe(reading.words);
    }
  });
});
