// The timers an agent sets itself, told to githost so that one due while it sleeps is said (githost/githost#861).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  byPlugin,
  type Goes,
  type HeldTimer,
  heldTimers,
  type LostTimer,
  type Next,
  type TimerCall,
  Timers,
} from "../hooks/register.ts";

const timer = (id: string, more: Partial<HeldTimer> = {}): HeldTimer => ({
  id,
  words: "Check " + id,
  cron: "53 * * * *",
  every: "Every hour",
  repeats: true,
  dueAt: Date.UTC(2026, 11, 22, 21, 55),
  ...more,
});

type Kept = {
  process: string;
  timers: { id: string; words?: string; was?: string; due_at: string }[];
  gone?: string[];
  no_data_rule?: boolean;
};

/** A Claude Code with timers, and a githost that answers `answers` in turn, then an ordinary one. */
function dock(...answers: (object | Error)[]) {
  return dockUnder(() => ({ rule: "unasked", shared: true }), ...answers);
}

/** The same, where what's said goes to githost as `goes` says, on a clock that stands still. */
function dockUnder(goes: () => Goes, ...answers: (object | Error)[]) {
  const held: HeldTimer[] = [];
  const kept: Kept[] = [];
  const set: LostTimer[] = [];
  const saved: string[] = [];
  const told: string[] = [];
  const clock = { now: 0 };
  let n = 0;
  return {
    told,
    clock,
    held,
    kept,
    set,
    saved,
    timers: new Timers({
      list: () => Promise.resolve([...held]),
      set: (lost, inFile) => {
        set.push(lost);
        const id = "new" + String(++n);
        if (inFile) saved.push(id);
        held.push(timer(id, { words: lost.words, repeats: lost.repeats }));
        return Promise.resolve(id);
      },
      end: (id) => {
        const at = held.findIndex((t) => t.id === id);
        if (at >= 0) held.splice(at, 1);
        return Promise.resolve();
      },
      goes: () => Promise.resolve(goes()),
      now: () => clock.now,
      tell: (text) => {
        told.push(text);
        return Promise.resolve();
      },
      keep: (args) => {
        kept.push(args as Kept);
        const answer = answers.shift() ?? {
          restore: [],
          refused: [],
          wakes: true,
        };
        return answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve(answer);
      },
    }),
  };
}

const sets = (words: string): TimerCall => ({ tool: "CronCreate", words });
const made = (id: string) => ({ result: { id } });

void describe("an agent's own timers", () => {
  void test("are told as the session starts, and after that only where they changed", async () => {
    const d = dock();
    await d.timers.look();
    await d.timers.look();
    assert.equal(d.kept.length, 1);
    d.held.push(timer("a"));
    await d.timers.look();
    await d.timers.look();
    assert.equal(d.kept.length, 2);
    assert.equal(d.kept[1]?.timers[0]?.due_at, "2026-12-22T21:55:00.000Z");
    assert.equal(d.kept[0]?.process, d.kept[1].process);
  });

  void test("go with their words whole, though Claude Code's list cuts them", async () => {
    const d = dock();
    const words = "x".repeat(3000);
    const { result, note } = await d.timers.around(() => {
      d.held.push(timer("a", { words: "x… [+2999 chars]" }));
      return Promise.resolve(made("a"));
    }, sets(words));
    assert.deepEqual(result, made("a"));
    assert.match(note ?? "", /githost keeps this timer/);
    assert.equal(d.kept[0]?.timers[0]?.words, words);
  });

  void test("deleted ones are named, so githost doesn't take them for lost", async () => {
    const d = dock();
    d.held.push(timer("a"), timer("b"));
    await d.timers.around(
      () => {
        d.held.shift();
        return Promise.resolve({ result: {} });
      },
      { tool: "CronDelete", id: "a" },
    );
    assert.deepEqual(d.kept[0]?.gone, ["a"]);
    await d.timers.look();
    assert.equal(d.kept.length, 1);
  });

  void test("lost ones are set again whole, and told under their new ids", async () => {
    const words = "y".repeat(3000);
    const d = dock({
      restore: [{ id: "old", words, cron: "53 * * * *", repeats: true }],
    });
    await d.timers.look();
    assert.deepEqual(d.set, [
      { id: "old", words, cron: "53 * * * *", repeats: true },
    ]);
    assert.deepEqual(d.kept[1]?.gone, ["old"]);
    assert.deepEqual(
      d.kept[1].timers.map((t) => [t.id, t.was, t.words]),
      [["new1", "old", undefined]],
    );
    assert.equal(d.kept.length, 2);
  });

  void test("a lost one-time timer is set for when it's due, by this computer's clock", async () => {
    const at = new Date(2026, 11, 24, 17, 5);
    const d = dock({
      restore: [
        {
          id: "old",
          words: "Tides",
          cron: "5 1 25 12 *",
          repeats: false,
          due_at: at.toISOString(),
        },
      ],
    });
    await d.timers.look();
    assert.equal(d.set[0]?.cron, "5 17 24 12 *");
  });

  void test("the agent hears at once of one githost couldn't keep, and of one it can't wake it for", async () => {
    const noteOf = async (answer: object | Error) => {
      const d = dock(answer);
      return await d.timers.around(() => {
        d.held.push(timer("a"));
        return Promise.resolve(made("a"));
      }, sets("Check a"));
    };
    assert.match(
      (await noteOf(new Error("down"))).note ?? "",
      /couldn't be kept on githost just now/,
    );
    assert.match(
      (await noteOf({ restore: [], refused: ["a"], wakes: true })).note ?? "",
      /can't keep this timer/,
    );
    assert.match(
      (await noteOf({ restore: [], refused: [], wakes: false })).note ?? "",
      /on a person's own computer/,
    );
  });

  void test("end in the window the agent left, and are told anew once it's back", async () => {
    const d = dock();
    d.held.push(timer("a"));
    await d.timers.look();
    d.timers.left();
    await d.timers.look();
    assert.deepEqual(d.held, []);
    assert.equal(d.kept.length, 1);
    d.timers.back();
    await d.timers.look();
    assert.equal(d.kept.length, 2);
    assert.deepEqual(d.kept[1]?.timers, []);
    assert.equal(d.kept[1].gone, undefined);
    // Ended here as the agent left, and not run: another process's, to githost.
    assert.notEqual(d.kept[1].process, d.kept[0]?.process);
  });

  void test("one that leaves and comes straight back holds each timer once", async () => {
    const lost = { id: "theirs", words: "Tides", cron: "53 * * * *" };
    const d = dock(
      { restore: [], refused: [], wakes: true },
      { restore: [{ ...lost, repeats: true }], refused: [], wakes: true },
    );
    d.held.push(timer("a"));
    await d.timers.look();
    d.timers.left();
    d.timers.back();
    await d.timers.look();
    assert.deepEqual(
      d.held.map((t) => t.id),
      ["new1"],
    );
  });

  const yes: Goes = { rule: "clear", shared: true };
  const setIn = async (d: ReturnType<typeof dock>, id: string) =>
    (
      await d.timers.around(
        () => {
          d.held.push(timer(id));
          return Promise.resolve(made(id));
        },
        sets("Check " + id),
      )
    ).note ?? "";
  const listed = (d: ReturnType<typeof dock>) =>
    d.kept.map((k) => k.timers.map((t) => t.id));
  const settled = () => new Promise((r) => setTimeout(r, 5));
  const lost = { words: "Tides", cron: "53 * * * *", repeats: true };

  void test("under a data rule, no words go, and what githost kept is set again here and removed there", async () => {
    const d = dockUnder(() => ({ rule: "held", shared: true }), {
      restore: [{ id: "old", ...lost }],
    });
    d.held.push(timer("a"));
    await d.timers.look();
    assert.deepEqual(
      d.held.map((t) => t.words),
      ["Check a", "Tides"],
    );
    assert.deepEqual(
      d.kept.map((k) => [k.timers, k.gone, k.no_data_rule]),
      [
        [[], undefined, undefined],
        [[], ["old", "new1"], undefined],
      ],
    );
    assert.match(d.told.join(), /stopped keeping your timers/);
    assert.match(await setIn(d, "b"), /runs only while you're awake/);
    // Said once each, and not at every turn's end.
    await d.timers.look();
    assert.equal(d.kept.length, 2);
    assert.equal(d.told.length, 1);
    assert.ok(!JSON.stringify(d.kept).includes("Check"));
    // githost has none to give another window, so the agent's leaving ends none here.
    d.timers.left();
    await settled();
    assert.equal(d.held.length, 3);
  });

  void test("once a rule has applied, no words go after it's lifted, and the agent hears that githost stopped", async () => {
    let goes = yes;
    const d = dockUnder(() => goes);
    assert.match(await setIn(d, "a"), /githost keeps this timer/);
    assert.equal(d.kept[0]?.no_data_rule, true);
    goes = { rule: "held", shared: true };
    await d.timers.look();
    goes = yes;
    assert.match(await setIn(d, "b"), /stays where it's running/);
    assert.deepEqual(listed(d), [["a"], []]);
    assert.deepEqual(d.kept[1]?.gone, ["a"]);
    assert.equal(d.kept.at(-1)?.no_data_rule, undefined);
    assert.equal(d.told.length, 1);
  });

  void test("before its person says yes to sharing, only what githost had already is kept", async () => {
    let goes: Goes = { rule: "clear", shared: false };
    const d = dockUnder(() => goes, { restore: [{ id: "old", ...lost }] });
    await d.timers.look();
    assert.deepEqual(
      d.kept.map((k) => [k.gone, k.no_data_rule]),
      [
        [undefined, true],
        [["old"], true],
      ],
    );
    assert.match(await setIn(d, "a"), /stays where it's running/);
    goes = yes;
    await setIn(d, "b");
    assert.deepEqual(listed(d), [[], ["new1"], ["new1", "b"]]);
    assert.ok(!JSON.stringify(d.kept).includes("Check a"));
    // The agent goes on elsewhere, with those githost keeps: the other is nowhere else.
    d.timers.left();
    await settled();
    assert.deepEqual(
      d.held.map((t) => t.id),
      ["a"],
    );
  });

  void test("until githost has said whether it's shared, nothing is decided", async () => {
    let goes: Goes = { rule: "clear", shared: undefined };
    const d = dockUnder(() => goes);
    assert.match(await setIn(d, "a"), /couldn't be kept on githost just now/);
    goes = yes;
    d.timers.heard();
    await settled();
    assert.deepEqual(listed(d), [["a"]]);
  });

  void test("resumed, one Claude Code has still goes on only where githost has it too", async () => {
    const d = dockUnder(() => yes, { restore: [{ id: "kept", ...lost }] });
    d.held.push(timer("kept"), timer("stayed"));
    await d.timers.look();
    assert.deepEqual(listed(d), [[], ["kept"]]);
    assert.deepEqual(d.set, []);
    assert.equal(d.kept[1]?.gone, undefined);
    assert.ok(!JSON.stringify(d.kept).includes("Check stayed"));
  });

  void test("one set while Claude Code doesn't say goes only with a first answer, soon after the start", async () => {
    for (const [after, first] of [
      [30_000, true],
      [90_000, false],
    ] as const) {
      let goes: Goes = { rule: "unknown", shared: true };
      const d = dockUnder(() => goes);
      assert.match(await setIn(d, "a"), /hasn't said whether a data rule/);
      goes = yes;
      d.clock.now = after;
      await d.timers.look();
      // Unsure again: what's set then stays, whatever it says later.
      goes = { rule: "unknown", shared: true };
      await setIn(d, "b");
      goes = yes;
      await setIn(d, "c");
      assert.deepEqual(listed(d).at(-1), first ? ["a", "c"] : ["c"]);
      const words = JSON.stringify(d.kept);
      assert.equal(words.includes("Check a"), first);
      assert.ok(!words.includes("Check b"));
    }
  });

  void test("where Claude Code never says, what githost keeps goes on by its id, and the agent can end it", async () => {
    const d = dockUnder(() => ({ rule: "unknown", shared: true }), {
      restore: [
        { id: "old", ...lost },
        { id: "here", ...lost },
      ],
    });
    d.held.push(timer("here"));
    await d.timers.look();
    const said = d.kept[1];
    assert.deepEqual(
      said?.timers.map((t) => [t.id, t.was]),
      [
        ["here", undefined],
        ["new1", "old"],
      ],
    );
    assert.deepEqual([said.gone, said.no_data_rule], [["old"], undefined]);
    assert.ok(!JSON.stringify(d.kept).includes("words"));
    await d.timers.around(
      () => {
        d.held.pop();
        return Promise.resolve({ result: {} });
      },
      { tool: "CronDelete", id: "new1" },
    );
    assert.deepEqual(d.kept[2]?.gone, ["new1"]);
    assert.deepEqual(listed(d).at(-1), ["here"]);
    // Nothing owed: githost's answers bring no other look.
    d.timers.heard();
    await settled();
    assert.equal(d.kept.length, 3);
  });

  void test("one githost turns out not to have is said again with its words", async () => {
    const d = dock(
      { restore: [], refused: [], wakes: true },
      { restore: [], refused: ["a"], wakes: true },
    );
    await setIn(d, "a");
    await setIn(d, "b");
    assert.deepEqual(
      d.kept.map((k) => k.timers.map((t) => t.words)),
      [["Check a"], [undefined, "Check b"], ["Check a", undefined]],
    );
  });

  /** The agent sets one that's to be saved in a file: what it hears, and whether Claude Code was to save it. */
  const saves = async (
    d: ReturnType<typeof dock>,
    id: string,
    repeats = true,
  ) => {
    let inFile = true;
    const { note } = await d.timers.around(
      (unsaved) => {
        inFile = !unsaved;
        d.held.push(timer(id, { repeats }));
        return Promise.resolve(made(id));
      },
      { ...sets("Check " + id), saves: true },
    );
    return { inFile, note: note ?? "" };
  };

  void test("one githost keeps isn't saved in a file too, or it would be called missed as githost wakes the agent", async () => {
    const d = dock();
    await d.timers.look();
    const { inFile, note } = await saves(d, "a");
    assert.equal(inFile, false);
    assert.match(note, /githost keeps this timer/);
    assert.deepEqual([d.held.map((t) => t.id), d.saved], [["a"], []]);
  });

  void test("one githost refuses, or can't be told of, is saved in the file after all, and the agent hears its id", async () => {
    const nothing = { restore: [], refused: [], wakes: true };
    for (const second of [
      { ...nothing, refused: ["a"] },
      new Error("not now"),
    ]) {
      const d = dock(nothing, second);
      await d.timers.look();
      const { note } = await saves(d, "a");
      assert.match(note, /its id is now new1/);
      assert.deepEqual(d.saved, ["new1"]);
      assert.deepEqual(
        d.held.map((t) => t.id),
        ["new1"],
      );
      assert.equal(d.set[0]?.words, "Check a");
      await d.timers.look();
      assert.deepEqual(d.kept.at(-1)?.gone, ["a"]);
      assert.equal(d.kept.at(-1)?.timers[0]?.words, "Check a");
    }
  });

  void test("one due within the minute isn't set again for the file, as its cron could mean next year by then", async () => {
    const d = dock({ restore: [], refused: [], wakes: true }, new Error("no"));
    await d.timers.look();
    d.clock.now = timer("a").dueAt - 30_000;
    const { note } = await saves(d, "a", false);
    assert.match(note, /couldn't be kept/);
    assert.deepEqual([d.held.map((t) => t.id), d.set], [["a"], []]);
  });

  void test("of two set side by side, one the other's look told githost of isn't saved in the file", async () => {
    const d = dock({ restore: [], refused: [], wakes: true }, new Error("no"));
    await d.timers.look();
    const both = await Promise.all([saves(d, "a"), saves(d, "b")]);
    for (const { note } of both) assert.match(note, /githost keeps this timer/);
    assert.deepEqual([d.held.map((t) => t.id), d.set], [["a", "b"], []]);
  });

  void test("one is saved in the file as asked until githost has said it keeps them, and where a rule or a window means it won't", async () => {
    const early = dock();
    assert.equal((await saves(early, "a")).inFile, true);
    const here = dock({ restore: [], refused: [], wakes: false });
    await here.timers.look();
    assert.equal((await saves(here, "a")).inFile, true);
    const ruled = dockUnder(() => ({ rule: "held", shared: true }));
    await ruled.timers.look();
    assert.equal((await saves(ruled, "a")).inFile, true);
    assert.deepEqual([early.set, here.set, ruled.set], [[], [], []]);
  });

  void test("words that may not go to githost don't go once they're saved in the file under a new id", async () => {
    let rule: Goes["rule"] = "clear";
    const d = dockUnder(() => ({ rule, shared: true }));
    await d.timers.look();
    rule = "held";
    const { note } = await saves(d, "a");
    assert.match(note, /stays where it's running.*its id is now new1/);
    rule = "clear";
    await d.timers.look();
    assert.ok(!JSON.stringify(d.kept).includes("Check a"));
  });

  void test("one said from where the agent isn't live is never called kept", async () => {
    const d = dock({ moved: true, restore: [], refused: [], wakes: false });
    const { note } = await d.timers.around(() => {
      d.held.push(timer("a"));
      return Promise.resolve(made("a"));
    }, sets("Check a"));
    assert.match(note ?? "", /couldn't be kept on githost just now/);
  });

  void test("a call that a plugin made isn't taken for the agent's", () => {
    const next = (origin?: object): Next =>
      Object.assign(() => Promise.resolve(undefined), { origin });
    assert.equal(byPlugin(next({ plugin: "githost", tier: "user" })), true);
    assert.equal(byPlugin(next({ plugin: "engine", tier: "core" })), false);
    assert.equal(byPlugin(next()), false);
  });

  void test("one githost didn't hear of is told again at the next look", async () => {
    const d = dock(new Error("down"));
    d.held.push(timer("a"));
    await assert.rejects(d.timers.look());
    d.timers.heard();
    await d.timers.held();
    await d.timers.look();
    assert.equal(d.kept.length, 2);
    // Nothing owed: hearing from githost again asks Claude Code for nothing.
    d.timers.heard();
    d.held.push(timer("b"));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(d.kept.length, 2);
  });

  void test("are read from CronList, and one with no next time is left out", () => {
    const job = {
      id: "a",
      cron: "53 * * * *",
      humanSchedule: "Every hour",
      prompt: "Check a",
      recurring: true,
      nextFireAt: 1000,
    };
    assert.deepEqual(
      heldTimers({ jobs: [job, { ...job, id: "b", nextFireAt: undefined }] }),
      [
        {
          id: "a",
          words: "Check a",
          cron: "53 * * * *",
          every: "Every hour",
          repeats: true,
          dueAt: 1000,
        },
      ],
    );
    assert.deepEqual(heldTimers("No scheduled jobs."), []);
  });
});
