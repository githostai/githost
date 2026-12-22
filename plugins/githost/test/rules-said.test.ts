// The plugin telling a runner which of its session's conversation no data rule covers (GITHOST_DATA_RULES).
//
//   node --test plugins/githost/test/rules-said.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Host,
  type Rules,
  register,
  type RulesNote,
  rulesNote,
  RulesSaid,
} from "../hooks/register.ts";
import { bareHost } from "./stub.ts";

/** A session whose file, answer and clock the test sets, and what its runner was told last. */
function session(size = 0, before?: RulesNote) {
  const at = {
    name: "n1",
    size: size as number | Error,
    first: 0,
    now: 1_000_000,
    answer: "unknown" as Rules | Error,
    /** Written between the size being read and the answer. */
    meanwhile: 0,
  };
  let told: RulesNote | undefined;
  const it = new RulesSaid(
    {
      file: async () => {
        if (at.size instanceof Error) throw at.size;
        const first = at.size === 0 ? Infinity : at.first;
        return { name: at.name, size: at.size, first: async () => first };
      },
      rules: async () => {
        if (!(at.size instanceof Error)) at.size += at.meanwhile;
        if (at.answer instanceof Error) throw at.answer;
        return at.answer;
      },
      now: () => at.now,
    },
    before,
    async (note) => void (told = note),
  );
  return {
    /** A look `ms` later, with the file `wrote` longer and this the answer. */
    async look(
      answer: Rules | Error,
      { wrote = 0, ms = 1000, meanwhile = 0 } = {},
    ): Promise<RulesNote | undefined> {
      Object.assign(at, { answer, meanwhile });
      if (!(at.size instanceof Error)) at.size += wrote;
      at.now += ms;
      await it.look();
      return told;
    },
    at,
    told: () => told,
  };
}

void test("a first answer within the minute covers what this launch wrote, and it goes on from there", async () => {
  const s = session(100);
  await s.look("unknown", { wrote: 10 });
  await s.look("unknown", { wrote: 10 });
  assert.deepEqual(s.told(), {
    now: "unknown",
    file: "n1",
    spans: [],
  });
  await s.look("clear", { wrote: 10 });
  assert.deepEqual(s.told()?.spans, [[110, 130]]);
  // What's written after the size was read waits for the next answer.
  await s.look("clear", { wrote: 10, meanwhile: 7 });
  assert.deepEqual(s.told()?.spans, [[110, 140]]);
  await s.look("clear");
  assert.deepEqual(s.told()?.spans, [[110, 147]]);
});

void test("what was said while Claude Code didn't say stays out, however soon it says clear after", async () => {
  // Past the minute.
  const s = session();
  await s.look("unknown");
  await s.look("unknown", { wrote: 50, ms: 61_000 });
  await s.look("clear", { wrote: 10 });
  assert.deepEqual(s.told()?.spans, []);
  await s.look("clear", { wrote: 10 });
  assert.deepEqual(s.told()?.spans, [[60, 70]]);
  // Clear, then not said, then clear.
  await s.look("unknown", { wrote: 10 });
  assert.equal(s.told()?.now, "unknown");
  await s.look("clear", { wrote: 10 });
  await s.look("clear", { wrote: 5 });
  assert.deepEqual(s.told()?.spans, [
    [60, 70],
    [90, 95],
  ]);
  // A reading that failed isn't an answer: nothing is covered until the next, and nothing is lost.
  await s.look(new Error("away"), { wrote: 5 });
  assert.deepEqual(
    [s.told()?.now, s.told()?.spans.at(-1)],
    ["clear", [90, 95]],
  );
  await s.look("clear", { wrote: 5 });
  assert.deepEqual(s.told()?.spans.at(-1), [90, 105]);
});

void test("the next launch keeps what was covered, and covers nothing else from before it", async () => {
  // The one before never had an answer.
  const s = session(80, { now: "unknown", file: "n1", spans: [] });
  await s.look("clear");
  await s.look("clear", { wrote: 10 });
  assert.deepEqual(s.told(), {
    now: "clear",
    file: "n1",
    spans: [[80, 90]],
  });
  // Covered to its end: one span.
  const t = session(80, {
    now: "clear",
    file: "n1",
    spans: [[0, 80]],
  });
  await t.look("clear", { wrote: 0 });
  await t.look("clear", { wrote: 10 });
  assert.deepEqual(t.told()?.spans, [[0, 90]]);
  // On a machine that went back to an older save, what was past it is gone.
  const u = session(50, {
    now: "clear",
    file: "n1",
    spans: [
      [0, 30],
      [40, 80],
    ],
  });
  await u.look("unknown");
  assert.deepEqual(u.told()?.spans, [
    [0, 30],
    [40, 50],
  ]);
});

void test("once held it stays held, in the next launch too", async () => {
  const s = session();
  await s.look("clear", { wrote: 10 });
  await s.look("clear", { wrote: 10 });
  await s.look("held", { wrote: 10 });
  const held = await s.look("clear", { wrote: 10 });
  assert.deepEqual([held?.now, held?.spans], ["held", [[10, 20]]]);
  const t = session(40, held);
  await t.look("clear", { wrote: 10 });
  await t.look("clear", { wrote: 10 });
  assert.deepEqual([t.at.size, t.told() ?? held], [60, held]);
});

void test("a look that can't read the file changes nothing", async () => {
  const s = session();
  await s.look("clear");
  await s.look("clear", { wrote: 10 });
  await s.look("unknown", { wrote: 500 });
  await s.look("clear");
  const was = await s.look("clear", { wrote: 10 });
  assert.deepEqual(was?.spans, [
    [0, 10],
    [510, 520],
  ]);
  const { size } = s.at;
  // Can't be read, or read as shorter than it is.
  for (const wrong of [new Error("away"), 0, 15]) {
    s.at.size = wrong;
    await s.look("clear");
    assert.deepEqual(s.told(), was);
  }
  s.at.size = size;
  await s.look("clear", { wrote: 5 });
  assert.deepEqual(s.told()?.spans, [
    [0, 10],
    [510, 525],
  ]);
});

void test("what Claude Code answers counts though the file can't be read then", async () => {
  for (const wrong of [new Error("away"), 3])
    for (const said of ["unknown", "held"] as const) {
      const s = session();
      await s.look("clear");
      await s.look("clear", { wrote: 10 });
      s.at.size = wrong;
      await s.look(said);
      s.at.size = 30;
      await s.look("clear");
      await s.look("clear", { wrote: 5 });
      assert.deepEqual(
        [s.told()?.now, s.told()?.spans],
        said === "held"
          ? ["held", [[0, 10]]]
          : [
              "clear",
              [
                [0, 10],
                [30, 35],
              ],
            ],
      );
    }
  // Not for the whole of this launch's first minute.
  const s = session();
  s.at.size = new Error("away");
  for (let i = 0; i < 61; i++) await s.look("unknown");
  Object.assign(s.at, { size: 40, first: s.at.now });
  await s.look("clear");
  await s.look("clear", { wrote: 5 });
  assert.deepEqual(s.told()?.spans, [[40, 45]]);
});

void test("held, a conversation that came back shorter is covered no further than it is", async () => {
  const s = session(30, {
    now: "held",
    file: "n1",
    spans: [
      [0, 20],
      [25, 90],
    ],
  });
  await s.look("clear");
  await s.look("clear", { wrote: 100 });
  assert.deepEqual(s.told(), {
    now: "held",
    file: "n1",
    spans: [
      [0, 20],
      [25, 30],
    ],
  });
});

void test("a session whose file wasn't known at first is covered from its start", async () => {
  const s = session();
  s.at.size = new Error("no conversation yet");
  await s.look("clear");
  assert.equal(s.told(), undefined);
  Object.assign(s.at, { size: 40, first: s.at.now });
  await s.look("clear");
  assert.deepEqual(s.told()?.spans, [[0, 40]]);
});

void test("another conversation in the same process is covered from its start if it began here", async () => {
  const s = session();
  await s.look("clear", { wrote: 10 });
  Object.assign(s.at, { name: "n2", size: 30, first: s.at.now + 500 });
  await s.look("clear");
  assert.deepEqual(s.told(), {
    now: "clear",
    file: "n2",
    spans: [[0, 30]],
  });
  // One from before isn't.
  Object.assign(s.at, { name: "n3", size: 300, first: 5 });
  await s.look("clear");
  await s.look("clear", { wrote: 10 });
  assert.deepEqual(s.told()?.spans, [[300, 310]]);
});

void test("a session writes it where its runner named, as it starts", async () => {
  type Hook = ($: Host, e: unknown, next: () => unknown) => unknown;
  const hooks = new Map<string, Hook>();
  register((event: string, a: unknown, b?: unknown): void => {
    hooks.set(event, (b ?? a) as Hook);
  });
  const before: RulesNote = {
    now: "clear",
    file: "n1",
    spans: [[0, 7]],
  };
  const files = new Map([["/s/rules.json", JSON.stringify(before)]]);
  const bare = bareHost();
  const $: Host = {
    ...bare,
    env: {
      get: async (name) =>
        name === "GITHOST_DATA_RULES" ? "/s/rules.json" : undefined,
    },
    session: {
      ...bare.session,
      info: async () => ({ transcriptPath: "/c/n1.jsonl", dataRules: ["zdr"] }),
    },
    fs: {
      ...bare.fs,
      stat: async () => ({ size: 9 }),
      read: async (path) => btoa(files.get(path) ?? ""),
      write: async (path, data) => void files.set(path, data),
      rename: async (from, to) => {
        files.set(to, files.get(from) ?? "");
        files.delete(from);
      },
    },
  };
  await hooks.get("session.start")?.($, {}, () => ({}));
  assert.deepEqual(rulesNote(files.get("/s/rules.json") ?? ""), {
    ...before,
    now: "held",
  });
  assert.equal(rulesNote('{"now":"clear"}'), undefined);
});
