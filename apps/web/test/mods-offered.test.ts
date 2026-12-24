// The mods a repository is offered (githost#881): each file reads whole, tells whoever adds it, and a trial's answer
// is put in words that say nothing it didn't.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { type PastTrial, SAW_PART, type Trial } from "@githost/repo/pushhooks";
import {
  codeFor,
  madeUpFile,
  readOffered,
  saysOfMadeUp,
  tryPlan,
  unpicked,
  wouldHave,
  partlyOf,
  refusedOf,
  wouldHavePast,
} from "../src/lib/repo/mods-offered.ts";
import { opensWith } from "../src/lib/repo/mods-words.ts";

const DIR = new URL("../src/content/mods/", import.meta.url);

void test("every offered mod says what it does, what it writes and when to leave it out, and its code is whole", () => {
  const names = readdirSync(DIR).filter((f) => f.endsWith(".md"));
  assert.ok(names.length >= 2);
  const all = names.map((f) =>
    readOffered(f.slice(0, -3), readFileSync(new URL(f, DIR), "utf8")),
  );
  for (const m of all) {
    for (const said of [m.title, m.does, m.writes, m.skip])
      assert.match(said, /^[A-Z][^"]+$/, m.id);
    assert.notEqual(m.example.text, "");
    // Added, it's called on the page's list what it's called on its card.
    assert.equal(opensWith(m.code).title, m.title);
    assert.match(m.code, /export function register\(on\)/);
    const added = codeFor(m, "mona", "mona/fixer");
    assert.ok(!/your-(?:login|agent)/.test(added), m.id);
    assert.equal(added.includes('"mona/fixer"'), m.starts);
    // One that refuses pushes comes with a file it can be tried on.
    assert.equal(m.tries === null, !m.refuses, m.id);
    if (m.tries !== null) assert.ok(!("kind" in madeUpFile(m.tries)), m.id);
  }
  assert.equal(new Set(all.map((m) => m.order)).size, all.length);
  assert.ok(
    all.some((m) => codeFor(m, "mona").includes('const TELL = "mona"')),
  );
  // Read off the card's own words: in a private repository, the page says these have nobody to answer.
  assert.deepEqual(all.flatMap((m) => (m.outside ? [m.id] : [])).sort(), [
    "ask-for-more",
    "unanswered-issues",
  ]);
  assert.throws(() => readOffered("x", "---\ntitle: A\n---\n"), /x\.md/);
});

type Tried = Trial["hooks"][number];
const tried = (over: Partial<Tried>): Trial => ({
  file: { name: "a.ts", from: "code", permissions: {} },
  answers: "mona",
  on: {
    event: "schedule",
    id: null,
    from: "schedule",
    at: 1,
    by: null,
    writes: null,
    number: null,
    title: null,
  },
  payload: {},
  hooks: [
    {
      hook: "a/a",
      event: "schedule",
      ran: true,
      why: null,
      outcome: "pass",
      message: null,
      logs: [],
      ms: 1,
      comments: [],
      notices: [],
      start: null,
      calls: [],
      ...over,
    },
  ],
});

void test("a trial says whom it would tell, what it would open, and that it found nothing", () => {
  assert.deepEqual(wouldHave(tried({}), "mona"), {
    did: [],
    more: false,
    failed: null,
    unseen: null,
    past: null,
  });
  assert.deepEqual(
    wouldHave(
      tried({
        notices: [
          {
            to: ["mona", "ana"],
            text: "No answer: #4",
            key: "k",
            unheard: [],
            unchecked: [],
          },
        ],
      }),
      "mona",
    ).did,
    [{ what: "Notifies you, ana", text: "No answer: #4", markdown: false }],
  );
  // Whoever set it off isn't told of their own act, and one nobody would hear is no notice.
  const own = (to: string[]) =>
    wouldHave(
      tried({
        notices: [
          {
            to,
            text: "v1 is out",
            key: "k",
            unheard: ["mona", "nope"],
            unchecked: [],
          },
        ],
      }),
      "mona",
    ).did.map((d) => d.what);
  assert.deepEqual(own(["mona"]), []);
  assert.deepEqual(own(["mona", "ana", "nope"]), [
    "Notifies ana, nope (who wouldn't hear)",
  ]);
  const opens = wouldHave(
    tried({
      outcome: "stopped",
      calls: [
        {
          method: "GET",
          url: "https://githost.ai/api/v3/repos/a/b/issues?x=1",
          to: "githost",
          body: null,
          status: 200,
          message: null,
          stopped: false,
        },
        {
          method: "POST",
          url: "https://githost.ai/api/v3/repos/a/b/issues",
          to: "githost",
          body: '{"title":"What landed","body":"- #1"}',
          status: null,
          message: null,
          stopped: true,
        },
      ],
    }),
    "mona",
  );
  assert.deepEqual(opens, {
    did: [
      { what: "Opens the issue “What landed”", text: "- #1", markdown: true },
    ],
    more: true,
    failed: null,
    unseen: null,
    past: null,
  });
  const failed = tried({
    outcome: "threw",
    message: "threw: githost answered 422",
    calls: [
      {
        method: "GET",
        url: "https://githost.ai/x",
        to: "githost",
        body: null,
        status: 422,
        message: "since must be an ISO 8601 time",
        stopped: false,
      },
    ],
  });
  assert.deepEqual(wouldHave(failed, "mona"), {
    did: [],
    more: false,
    failed:
      "githost answered 422, to GET https://githost.ai/x: since must be an ISO 8601 time",
    unseen: null,
    past: null,
  });
  // A push refused is what the mod is for, and no failure of the mod's.
  assert.deepEqual(
    wouldHave(tried({ outcome: "refuse", message: "a.mov is 48 MB" }), "mona"),
    {
      did: [
        { what: "Refuses the push", text: "a.mov is 48 MB", markdown: false },
      ],
      more: false,
      failed: null,
      unseen: null,
      past: null,
    },
  );
  assert.equal(
    wouldHave(tried({ outcome: "timeout", message: "timed out." }), "mona")
      .failed,
    "timed out.",
  );
});

void test("a trial of the past says how often it would have acted, and shows the latest, each text once", () => {
  const page = (
    numbers: readonly number[],
    next: number | null,
    over: (n: number) => Partial<Tried>,
  ): PastTrial => ({
    file: { name: "a.ts", from: "code", permissions: {} },
    answers: "mona",
    hooks: [],
    events: numbers.map((n) => {
      const { on, hooks } = tried(over(n));
      return { on: { ...on, at: n, number: n, title: `T${String(n)}` }, hooks };
    }),
    gone: 0,
    next,
    through: 7,
  });
  const asks = (n: number): Partial<Tried> => ({
    comments:
      n % 2 === 0
        ? [
            {
              on: { issue: n },
              body: `<sub>mod a/a in x/y, on issues.opened by u${String(n)}</sub>\n\nWhat did you do?`,
              refused: null,
            },
          ]
        : [],
  });
  const got = wouldHavePast(
    [page([12, 11, 10], 9, asks), page([8, 6], null, asks)],
    "mona",
  );
  assert.deepEqual(got.past, { of: 5, times: 4, partly: 0, since: null });
  assert.deepEqual(
    got.did.map((d) => [d.what, d.text, d.about]),
    [
      ["Comments on #12", "What did you do?", { title: "T12", at: 12 }],
      ["Comments on #10", null, { title: "T10", at: 10 }],
      ["Comments on #8", null, { title: "T8", at: 8 }],
    ],
  );
  // Cut short, it says how far back it looked. A hook that failed is said, and an agent nobody picked has no name.
  assert.equal(wouldHavePast([page([3], 2, asks)], "mona").past?.since, 7);
  assert.equal(
    wouldHavePast(
      [page([3], null, () => ({ outcome: "threw", message: "threw: x" }))],
      "mona",
    ).failed,
    "x.",
  );
  const start = {
    agent: unpicked("mona"),
    message: "Fix it",
    goal: null,
    refused: null,
    checked: false,
  };
  assert.equal(
    wouldHavePast([page([3], null, () => ({ start }))], "mona").did[0]?.what,
    "Starts your agent",
  );
});

void test("a mod that refuses pushes says how many of those tried it would have refused", () => {
  assert.equal(
    refusedOf({ of: 15, times: 2 }),
    "It would have refused 2 of the 15 pushes that went in here",
  );
  assert.equal(
    refusedOf({ of: 15, times: 0 }),
    "It would have refused none of the 15 pushes that went in here",
  );
  assert.equal(
    refusedOf({ of: 1, times: 0 }),
    "It wouldn't have refused the one push that went in here",
  );
  assert.equal(refusedOf({ of: 0, times: 0 }), "Nobody has pushed here");
});

void test("a press on a mod's row tries every hook it can, and names the ones it leaves out", () => {
  const hook = (
    name: string,
    kind: "schedule" | "event" | "push",
    calls = false,
  ) => ({ name, kind, calls, outside: false });
  assert.deepEqual(tryPlan([hook("size", "push"), hook("paths", "push")]), {
    past: true,
    refuses: true,
    schedule: false,
    left: [],
  });
  // One that makes calls is tried on one event at a time; of those on a schedule, a trial runs one that does.
  assert.deepEqual(
    tryPlan([
      hook("size", "push"),
      hook("steps", "event"),
      hook("asks", "event", true),
      hook("monday", "schedule", true),
      hook("daily", "schedule", true),
    ]),
    { past: true, refuses: false, schedule: true, left: ["asks", "daily"] },
  );
  assert.deepEqual(tryPlan([hook("asks", "event", true)]), {
    past: false,
    refuses: false,
    schedule: false,
    left: ["asks"],
  });
});

void test("a file somebody makes up is tried by its text, or by its size where no text would fit", () => {
  assert.deepEqual(madeUpFile({ path: " notes.md ", text: "Hello" }), {
    path: "notes.md",
    text: "Hello",
  });
  assert.deepEqual(madeUpFile({ path: "a.csv", text: "é".repeat(300_000) }), {
    path: "a.csv",
    size: 600_000,
  });
  assert.deepEqual(madeUpFile({ path: "a.mov", megabytes: "50" }), {
    path: "a.mov",
    size: 50_000_000,
  });
  // Small enough that a trial wants its text: any will do for a mod that reads none.
  assert.deepEqual(madeUpFile({ path: "a", megabytes: "0,001" }), {
    path: "a",
    text: "x".repeat(1000),
  });
  const wrong = (made: Parameters<typeof madeUpFile>[0]) => {
    const got = madeUpFile(made);
    return "kind" in got ? got.field : null;
  };
  for (const path of ["", "/etc/hosts", "a/../b", "docs/"])
    assert.equal(wrong({ path, text: "" }), "path", path);
  for (const megabytes of ["", "big", "0", "-3", "1e999", "9".repeat(20)])
    assert.equal(wrong({ path: "a", megabytes }), "megabytes", megabytes);
});

void test("a made-up file is refused, let in or not looked at, and a pass never says it was checked", () => {
  const says = (...over: Partial<Tried>[]) =>
    saysOfMadeUp(
      over.flatMap((o) => tried({ event: "pre-receive", ...o }).hooks),
    );
  const refuses = { outcome: "refuse", message: "a.mov is 50 MB" } as const;
  assert.deepEqual(says({}, refuses), {
    kind: "refused",
    words: ["a.mov is 50 MB"],
  });
  assert.deepEqual(says({}), { kind: "in", words: [] });
  assert.deepEqual(
    says({ message: `${SAW_PART}the text of a.mov was left out\nlogged` }),
    {
      kind: "in",
      words: ["It saw only part of this push: the text of a.mov was left out."],
    },
  );
  const unasked = {
    ran: false,
    outcome: null,
    why: "it covers docs/**, and this push changed none of them",
  };
  assert.deepEqual(says(unasked), {
    kind: "unasked",
    words: ["It covers docs/**, and this push changed none of them."],
  });
  assert.equal(says(unasked, {}).kind, "in");
  assert.deepEqual(says({ outcome: "threw", message: "threw: no table" }), {
    kind: "failed",
    words: ["no table."],
  });
  // A hook that hears something else has nothing to say of a push.
  assert.deepEqual(says({ event: "issues.opened", ...unasked }), {
    kind: "unasked",
    words: [],
  });
});

void test("a push with a photo in it is counted, and what the mod wasn't shown is said", () => {
  const of = (messages: readonly (string | null)[]) =>
    wouldHavePast(
      [
        {
          file: { name: "a.ts", from: "code", permissions: {} },
          answers: "mona",
          hooks: [],
          events: messages.map((message, n) => {
            const { on, hooks } = tried({ message });
            return { on: { ...on, at: n }, hooks };
          }),
          gone: 0,
          next: null,
          through: 7,
        },
      ],
      "mona",
    );
  const saw = (path: string) =>
    `saw only part of this push: the text of ${path} was left out\nmore`;
  const one = of([null, saw("beans.jpg"), null]);
  assert.equal(one.failed, null);
  assert.deepEqual(one.past, { of: 3, times: 0, partly: 1, since: null });
  assert.equal(
    partlyOf(one),
    "It saw only part of one of them: the text of beans.jpg was left out.",
  );
  assert.equal(
    partlyOf(of([saw("b.jpg"), saw("a.jpg")])),
    "It saw only part of 2 of them. In the latest, the text of b.jpg was left out.",
  );
  assert.equal(
    partlyOf(of([saw("b.jpg")])),
    "It saw only part of that push: the text of b.jpg was left out.",
  );
  assert.equal(partlyOf(of([null])), "");
});
