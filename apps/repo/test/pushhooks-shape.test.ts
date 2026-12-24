// A registered hook crosses two parsers on its way to the Repo's table: the leaf's answer, checked
// (pushhooks-check.ts), and a push's verdict, read back from RepoService's body (pushhooks-messages.ts).
// Each copies field by field, so a field one leaves out is lost without a word: `start` was, for a
// mod landed by git push (every start then said its matcher named no agent). The hook below
// has every field, so a new one fails to compile here until it's added, and a parser that drops it
// fails the comparison. Some fields belong to one event (`work` to a push, `schedule` to a schedule):
// each is checked on a hook of its own event.
import { describe, expect, it } from "vitest";
import { nameIn, type RegisteredHook } from "@githost/hooks/types";
import { checkRegistered } from "../src/pushhooks/pushhooks-check.ts";
import { judge } from "../src/pushhooks/pushhooks-judge.ts";
import { parseVerdict } from "../src/pushhooks/pushhooks-messages.ts";

const EVERY: Required<RegisteredHook> = {
  name: "triage/fix",
  event: "push",
  ref: ["refs/heads/main"],
  paths: ["src/**"],
  content: true,
  partial: true,
  work: true,
  catches: true,
  from: "anyone",
  start: "octo/fixer",
  schedule: { every: "day", at: "07:00" },
  fetch: ["githost"],
};

// `work` is a push's alone and `schedule` a schedule's: each field on the event that has it.
const { schedule: _schedule, ...ON_PUSH } = EVERY;
const ON_SCHEDULE: RegisteredHook = {
  ...EVERY,
  name: "triage/tick",
  event: "schedule",
  work: false,
};
const HOOKS: readonly RegisteredHook[] = [ON_PUSH, ON_SCHEDULE];

/** What a mod declares: each permission a mod can be given, at a level of its own. */
const PERMISSIONS = {
  contents: "none",
  issues: "write",
  pull_requests: "read",
} as const;

describe("a registered hook's every field, and what its file declares", () => {
  it("survives the leaf's answer, checked", () => {
    const answered = HOOKS.map((h) => ({ ...h, name: nameIn(h.name) }));
    expect(
      checkRegistered({ hooks: answered, permissions: PERMISSIONS }),
    ).toEqual({ hooks: answered, permissions: PERMISSIONS });
  });

  it("survives a push's verdict, read back", () => {
    const verdict = parseVerdict({
      judgedBy: [],
      refused: [],
      lines: [],
      runs: [],
      write: {
        ref: "refs/heads/main",
        mods: [
          {
            file: "triage.ts",
            bundle: "b".repeat(40),
            hooks: HOOKS,
            permissions: PERMISSIONS,
            code: null,
          },
        ],
      },
      registered: 1,
    });
    expect(verdict?.write?.mods[0]).toMatchObject({
      hooks: HOOKS,
      permissions: PERMISSIONS,
    });
  });
});

describe("a push whose file's size couldn't be read", () => {
  it("is refused for a hook that would have seen it, content or not, one that takes part of a push as well (githost#1020)", async () => {
    const hook: RegisteredHook = {
      name: "sizes/small",
      event: "pre-receive",
      ref: null,
      paths: null,
      content: false,
      partial: false,
      work: false,
      catches: false,
      from: null,
    };
    const ref = "refs/heads/main";
    const asked: string[] = [];
    const verdictOf = (partial: boolean, size?: number) =>
      judge({
        leaf: {
          key: "k",
          now: 0,
          hooks: {
            fetch: (url) => {
              asked.push(url);
              return Promise.resolve(Response.json([]));
            },
          },
        },
        mods: [
          {
            file: "sizes.ts",
            bundle: "b",
            hooks: [{ ...hook, partial }],
            permissions: null,
          },
        ],
        codes: { "sizes.ts": "" },
        engine: {
          refs: [
            {
              ref,
              changes: [
                {
                  path: "big.bin",
                  status: "A",
                  m: [0],
                  size,
                  omitted: "unreadable",
                },
              ],
            },
          ],
        },
        updates: [{ ref, old: "0".repeat(40), new: "1".repeat(40) }],
        pusher: { name: "cy", kind: "user" },
        admin: false,
        skip: false,
        isPublic: false,
        registering: { count: 0, limit: 100, resets: 0 },
      });
    for (const partial of [false, true]) {
      const blind = await verdictOf(partial);
      expect(blind.runs.map((r) => r.outcome)).toEqual(["cut"]);
      expect(blind.lines.join("\n")).toContain(
        "githost couldn't read big.bin, so this couldn't be checked",
      );
      expect(blind.lines.join("\n")).not.toContain("partial");
    }
    expect(asked).toEqual([]);
    // Its text alone, which this hook never asked for: it's run.
    await verdictOf(false, 5);
    await verdictOf(true, 5);
    expect(asked).toHaveLength(2);
  });
});

describe("a push that a hook passed", () => {
  it("is recorded with what the hook didn't see of it, for one that takes part of a push (githost#881)", async () => {
    const ref = "refs/heads/main";
    const hook = (content: boolean): RegisteredHook => ({
      name: "sizes/small",
      event: "pre-receive",
      ref: null,
      paths: null,
      content,
      partial: true,
      work: false,
      catches: false,
      from: null,
    });
    const passed = async (
      content: boolean,
      omitted: readonly string[],
      cut: number[],
    ) => {
      const verdict = await judge({
        leaf: {
          key: "k",
          now: 0,
          hooks: {
            fetch: () =>
              Promise.resolve(
                Response.json([
                  {
                    ran: true,
                    ms: 1,
                    result: [
                      {
                        ref,
                        verdict: null,
                        runs: [
                          {
                            hook: "small",
                            outcome: "pass",
                            message: null,
                            ms: 1,
                          },
                        ],
                        logs: [],
                      },
                    ],
                  },
                ]),
              ),
          },
        },
        mods: [
          {
            file: "sizes.ts",
            bundle: "b",
            hooks: [hook(content)],
            permissions: null,
          },
        ],
        codes: { "sizes.ts": "" },
        engine: {
          refs: [
            {
              ref,
              cut,
              changes: ["a.txt", "b.txt", "c.txt"].map((path) => ({
                path,
                status: "A" as const,
                m: [0],
                size: 5,
                ...(omitted.includes(path) ? { omitted: "size" as const } : {}),
              })),
            },
          ],
        },
        updates: [{ ref, old: "0".repeat(40), new: "1".repeat(40) }],
        pusher: { name: "cy", kind: "user" },
        admin: false,
        skip: false,
        isPublic: false,
        registering: { count: 0, limit: 100, resets: 0 },
      });
      expect(verdict.refused).toEqual([]);
      return verdict.runs.map((r) => [r.outcome, r.message]);
    };
    expect(await passed(true, [], [])).toEqual([["pass", null]]);
    // It never asked for the text, so nothing it would have looked at was left out.
    expect(await passed(false, ["a.txt"], [])).toEqual([["pass", null]]);
    expect(await passed(true, ["b.txt"], [])).toEqual([
      ["pass", "saw only part of this push: the text of b.txt was left out"],
    ]);
    expect(await passed(true, ["b.txt", "c.txt"], [])).toEqual([
      [
        "pass",
        "saw only part of this push: the text of 2 files was left out, b.txt among them",
      ],
    ]);
    expect(await passed(true, ["b.txt"], [0])).toEqual([
      [
        "pass",
        "saw only part of this push: it changes too much to show all of it",
      ],
    ]);
  });
});
