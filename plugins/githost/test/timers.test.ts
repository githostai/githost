// The timers an agent sets itself, told to githost so that one due while it sleeps is said (githost/githost#861).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  type HeldTimer,
  heldTimers,
  type LostTimer,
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
  timers: { id: string; words: string; due_at: string }[];
  gone?: string[];
};

/** A Claude Code with timers, and a githost that answers `answers` in turn, then an ordinary one. */
function dock(...answers: (object | Error)[]) {
  const held: HeldTimer[] = [];
  const kept: Kept[] = [];
  const set: LostTimer[] = [];
  let n = 0;
  return {
    held,
    kept,
    set,
    timers: new Timers({
      list: () => Promise.resolve([...held]),
      set: (lost) => {
        set.push(lost);
        const id = "new" + String(++n);
        held.push(timer(id, { words: lost.words, repeats: lost.repeats }));
        return Promise.resolve(id);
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
      return Promise.resolve("set");
    }, words);
    assert.equal(result, "set");
    assert.equal(note, undefined);
    assert.equal(d.kept[0]?.timers[0]?.words, words);
  });

  void test("deleted ones are named, so githost doesn't take them for lost", async () => {
    const d = dock();
    d.held.push(timer("a"), timer("b"));
    await d.timers.around(() => {
      d.held.shift();
      return Promise.resolve();
    }, undefined);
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
      d.kept[1].timers.map((t) => [t.id, t.words]),
      [["new1", words]],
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
    const sets = async (answer: object | Error) => {
      const d = dock(answer);
      return await d.timers.around(() => {
        d.held.push(timer("a"));
        return Promise.resolve();
      }, "Check a");
    };
    assert.match(
      (await sets(new Error("down"))).note ?? "",
      /couldn't be kept on githost just now/,
    );
    assert.match(
      (await sets({ restore: [], refused: ["a"], wakes: true })).note ?? "",
      /can't keep this timer/,
    );
    assert.match(
      (await sets({ restore: [], refused: [], wakes: false })).note ?? "",
      /on a person's own computer/,
    );
  });

  void test("one githost didn't hear of is told again at the next look", async () => {
    const d = dock(new Error("down"));
    d.held.push(timer("a"));
    await assert.rejects(d.timers.look());
    await d.timers.look();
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
