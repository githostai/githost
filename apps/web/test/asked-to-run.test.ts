// Which question an agent's page shows, and what it says became of one (src/lib/account/asked-to-run.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Question from "@githost/auth/question";
import {
  NEXT,
  answeredFor,
  goesWith,
  inOwnFolder,
  looksAgainAt,
  mayHaveAsked,
  readBefore,
  shownOf,
} from "../src/lib/account/asked-to-run.ts";

const ME = 101;
const NOW = 1_000_000_000;
const me = { id: ME, tried: false };

const open = (
  id: string,
  more: Partial<Question.View> = {},
): Question.View => ({
  id,
  tool: "Bash",
  input: '{"command":"ls"}',
  digest: `d-${id}`,
  hidden: null,
  reason: null,
  folder: null,
  helper: null,
  askedAt: NOW - 60_000,
  firstAskedAt: null,
  answer: null,
  answeredBy: null,
  through: null,
  answeredAt: null,
  takenAt: null,
  result: null,
  session: "5c8d15a04e8d25ff3c7a",
  missedAt: null,
  held: true,
  message: null,
  rule: null,
  goodUntil: null,
  saidNo: null,
  ended: null,
  endedAt: null,
  state: "open",
  can: ["yes", "no"],
  ...more,
});
const over = (
  id: string,
  ended: Question.Ended,
  more: Partial<Question.View> = {},
): Question.View =>
  open(id, {
    state: "over",
    ended,
    endedAt: NOW - 1_000,
    input: null,
    digest: null,
    can: [],
    ...more,
  });
const list = (
  waiting: readonly Question.View[],
  ended: readonly Question.View[] = [],
): Question.List => ({ open: waiting, ended, there: true });

void test("the oldest that waits is shown, and how many wait after it", () => {
  const shown = shownOf(list([open("a"), open("b")]), null, me, false, NOW);
  assert.equal(shown?.ask.id, "a");
  assert.equal(shown.more, 1);
  assert.deepEqual(shown.ask.may, {
    allow: true,
    refuse: true,
    reply: false,
    back: false,
  });
});

void test("the one the address names stays, answered or not, while another waits", () => {
  const b = shownOf(list([open("a"), open("b")]), "b", me, false, NOW);
  assert.equal(b?.ask.id, "b");
  assert.equal(b.more, 1);
  const longAgo = over("a", "allowed", { endedAt: NOW - 3_600_000 });
  const a = shownOf(list([open("b")], [longAgo]), "a", me, false, NOW);
  assert.equal(a?.ask.id, "a");
  assert.equal(a.more, 1);
});

void test("a settled one goes after a while, with nothing else waiting, and is never shown unnamed", () => {
  const longAgo = over("a", "allowed", { endedAt: NOW - 3_600_000 });
  assert.equal(shownOf(list([], [longAgo]), "a", me, false, NOW), null);
  assert.equal(
    shownOf(list([], [over("a", "allowed")]), null, me, false, NOW),
    null,
  );
});

void test("the next is the oldest that waits, and with none waiting, the last to end, for a while", () => {
  const next = (l: Question.List) => shownOf(l, NEXT, me, false, NOW)?.ask;
  const first = over("a", "refused", { endedAt: NOW - 9_000 });
  const last = over("b", "allowed", { answeredBy: ME });
  assert.equal(next(list([open("c"), open("d")], [first, last]))?.id, "c");
  const shown = next(list([], [first, last]));
  assert.equal(shown?.id, "b");
  assert.equal(shown.stands.kind, "allowed");
  const longAgo = over("a", "allowed", { endedAt: NOW - 3_600_000 });
  assert.equal(next(list([], [longAgo])), undefined);
  assert.equal(next(list([])), undefined);
});

void test("allowed is said only once the step started, by whom and through what", () => {
  const stands = (q: Question.View) =>
    shownOf(
      q.state === "over" ? list([], [q]) : list([q]),
      q.id,
      me,
      false,
      NOW,
    )?.ask.stands;
  const given = {
    answer: "yes",
    answeredBy: ME,
    answeredAt: NOW - 5_000,
    can: [],
  } as const;
  assert.deepEqual(stands(open("a", { ...given, state: "sending" })), {
    kind: "sending",
    got: false,
    at: NOW - 5_000,
  });
  assert.deepEqual(stands(open("a", { ...given, state: "taken" })), {
    kind: "sending",
    got: true,
    at: NOW - 5_000,
  });
  assert.deepEqual(
    stands(
      over("a", "allowed", {
        ...given,
        through: { kind: "token", id: "t1", name: "laptop-gh" },
      }),
    ),
    {
      kind: "allowed",
      at: NOW - 1_000,
      by: { you: true, through: "with the token laptop-gh" },
      result: null,
    },
  );
  // How it went, for a yes the agent waited for and for one that waited for the agent.
  for (const [held, kind] of [
    [true, "allowed"],
    [false, "ran"],
  ] as const) {
    const s = stands(
      over("a", "allowed", { ...given, held, result: "failed" }),
    );
    assert.deepEqual(
      [s?.kind, s !== undefined && "result" in s && s.result],
      [kind, "failed"],
    );
  }
  assert.equal(stands(open("a", { state: "missed" }))?.kind, "unreached");
  assert.equal(stands(over("a", "not_run"))?.kind, "not-run");
  assert.equal(stands(over("a", "only_there"))?.kind, "only-there");
  assert.equal(stands(over("a", "left"))?.kind, "gone");
  assert.equal(stands(over("a", "unknown"))?.kind, "unknown");
});

void test("an answer that came after the terminal's is said to have changed nothing", () => {
  const late = (tried: boolean, q: Question.View) => {
    const stands = shownOf(list([], [q]), "a", { id: ME, tried }, false, NOW)
      ?.ask.stands;
    return stands?.kind === "elsewhere" ? stands.late : undefined;
  };
  assert.equal(late(false, over("a", "allowed_there")), false);
  assert.equal(late(true, over("a", "allowed_there")), true);
  assert.equal(
    late(false, over("a", "refused_there", { answer: "yes" })),
    true,
  );
});

void test("with an answer on its way the page looks again soon, then less often", () => {
  const next = (q: Question.View, there: boolean | null, offline = false) => {
    const asked = shownOf({ ...list([q]), there }, null, me, offline, NOW);
    assert.ok(asked !== null);
    return looksAgainAt(asked, NOW);
  };
  const sent = (at: number) =>
    open("a", { state: "sending", answeredAt: at, can: [] });
  assert.equal(next(sent(NOW), true), NOW + 2_000);
  assert.equal(next(sent(NOW - 80_000), true), NOW + 20_000);
  assert.equal(next(open("a"), true), null);
  // Nobody there to take an answer: it looks until somebody is.
  assert.equal(next(open("a"), false), NOW + 15_000);
  assert.equal(next(open("a"), null, true), NOW + 15_000);
  // Its computer reads as not connected, and something there waits for the answer all the same.
  assert.equal(next(open("a"), true, true), null);
  // Only just asked, it's about to listen.
  assert.equal(next(open("a", { askedAt: NOW - 200 }), false), NOW + 1_000);
});

void test("what the reader wrote stands by a question only if the agent had read it when it asked", () => {
  const note = (text: string, heardAt: number | null, from = "mona") => ({
    from,
    text,
    heard: heardAt === null ? null : { at: heardAt },
  });
  const about = (...notes: readonly ReturnType<typeof note>[]) =>
    readBefore(notes, "mona", NOW);
  assert.equal(
    about(note("earlier", NOW - 9), note("later", NOW - 5)),
    "later",
  );
  // Not read yet, or read since it asked.
  assert.equal(about(note("waits", null), note("read", NOW - 9)), "read");
  assert.equal(about(note("since", NOW + 5), note("read", NOW - 9)), "read");
  assert.equal(about(note("waits", null)), null);
  assert.equal(about(note("another's", NOW - 5, "ines")), null);
  assert.equal(about(), null);
  // An answer quotes what was asked: the agent's words, not theirs.
  assert.equal(
    about(
      note('> Which database?\n\nChose: "SQLite"\n\nKeep it small.', NOW - 5),
    ),
    'Chose: "SQLite"\n\nKeep it small.',
  );
  assert.equal(about(note("> only a quote", NOW - 5)), "> only a quote");
});

const waits = (id: string, more: Partial<Question.View> = {}): Question.View =>
  open(id, {
    held: false,
    state: "allowed",
    answer: "yes",
    answeredBy: ME,
    answeredAt: NOW - 40_000,
    goodUntil: NOW + 86_360_000,
    can: ["back"],
    ...more,
  });

void test("a yes that waits stands behind any question, and the others that wait are named beside it", () => {
  const asks = shownOf(
    list([waits("a"), open("b", { held: false })]),
    null,
    me,
    true,
    NOW,
  );
  assert.equal(asks?.ask.id, "b");
  assert.equal(asks.more, 0);
  assert.deepEqual(asks.kept, [{ id: "a", what: "ls" }]);
  // Its answer is a message: nobody has to be there for it.
  assert.equal(asks.away, null);
  const kept = shownOf(list([waits("a"), waits("c")]), null, me, true, NOW);
  assert.equal(kept?.ask.id, "c");
  assert.equal(kept.ask.may.back, true);
  assert.deepEqual(kept.ask.stands, {
    kind: "kept",
    at: NOW - 40_000,
    until: NOW + 86_360_000,
    by: { you: true, through: null },
  });
});

void test("what became of a yes that waited: it ran, ran out, was taken back, or isn't known", () => {
  const ended = (how: Question.Ended) =>
    shownOf(
      list(
        [],
        [
          waits("a", {
            state: "over",
            ended: how,
            endedAt: NOW - 1_000,
            can: [],
            goodUntil: null,
          }),
        ],
      ),
      "a",
      me,
      false,
      NOW,
    )?.ask.stands.kind;
  assert.deepEqual(
    (
      [
        "allowed",
        "expired",
        "left",
        "signed_out",
        "no_access",
        "suspended",
        "taken_back",
        "not_run",
        "unknown",
      ] as const
    ).map(ended),
    [
      "ran",
      "unused",
      "unused",
      "unused",
      "unused",
      "unused",
      "taken-back",
      "not-run",
      "unknown",
    ],
  );
});

void test("Done names each step the agent went on without, and nothing else it asks (githost/githost#1075)", () => {
  const long = "x".repeat(300);
  const of = (q: readonly Question.View[]) =>
    shownOf(list(q), null, me, false, NOW)?.unanswered;
  assert.deepEqual(
    of([
      open("held"),
      open("late", { held: false, state: "late" }),
      waits("yes"),
      open("a", { held: false }),
      open("b", {
        held: false,
        input: JSON.stringify({ command: `npm run\n  tides\u202e ${long}` }),
      }),
    ])?.map((q) => [q.id, q.what.length, q.what.slice(0, 13)]),
    [
      ["a", 2, "ls"],
      ["b", 201, "npm run tides"],
    ],
  );
  assert.deepEqual(of([open("held")]), []);
  // Closed so, it's said as that, and never as somebody's no.
  assert.deepEqual(
    shownOf(
      list([], [over("a", "goal_done", { held: false })]),
      "a",
      me,
      false,
      NOW,
    )?.ask.stands,
    { kind: "goal-done", at: NOW - 1_000 },
  );
});

void test("just answered, it isn't waiting for that: its computer's own word comes seconds later", () => {
  const until = (
    ended: Question.View,
    waiting: readonly Question.View[] = [],
    now = NOW,
  ) => {
    const asked = shownOf(list(waiting, [ended]), "a", me, false, now);
    assert.ok(asked !== null);
    return answeredFor(asked, now);
  };
  const no = over("a", "refused", { answer: "no", takenAt: NOW - 2_000 });
  assert.equal(until(no), NOW + 29_000);
  assert.equal(until(over("a", "allowed", { answer: "yes" })), NOW + 29_000);
  assert.equal(until(over("a", "refused_there")), NOW + 29_000);
  // Past that, whatever still waits there is another question. So is one that's open here.
  assert.equal(until(no, [], NOW + 30_000), null);
  assert.equal(until(no, [open("b")]), null);
  // Its session ended or slept, and nobody answered.
  assert.equal(until(over("a", "left")), null);
  const shown = shownOf(list([open("a")]), "a", me, false, NOW);
  assert.ok(shown !== null);
  assert.equal(answeredFor(shown, NOW), null);
});

void test("a yes used hours after it was given is on its way from when it was used", () => {
  const used = shownOf(
    list([
      waits("a", {
        state: "taken",
        answeredAt: NOW - 7_200_000,
        takenAt: NOW - 2_000,
        can: [],
      }),
    ]),
    "a",
    me,
    false,
    NOW,
  );
  assert.ok(used !== null);
  assert.equal(looksAgainAt(used, NOW), NOW + 2_000);
});

void test("a yes that waits ends with what's said at the computer, and didn't come after it (githost#1004)", () => {
  const there = (ended: Question.Ended, more: Partial<Question.View>) =>
    shownOf(list([], [over("a", ended, more)]), "a", me, false, NOW)?.ask
      .stands;
  const yes = { held: false, answer: "yes", answeredAt: NOW - 9_000 } as const;
  assert.deepEqual(there("refused_there", yes), {
    kind: "elsewhere",
    allowed: false,
    at: NOW - 1_000,
    late: false,
    ends: true,
  });
  assert.deepEqual(there("allowed_there", { ...yes, held: true }), {
    kind: "elsewhere",
    allowed: true,
    at: NOW - 1_000,
    late: true,
    ends: false,
  });
});

void test("deleting a conversation says which of its questions and yeses go with it", () => {
  const says = (...qs: readonly Question.View[]) =>
    goesWith(qs, "s1", ME, "scout");
  const at = { session: "s1" };
  const ask = open("a", { held: false, ...at });
  assert.equal(
    says(ask, waits("b", at)),
    "scout's open question and the yes you gave go with it.",
  );
  assert.equal(says(ask), "scout's open question goes with it.");
  assert.equal(says(waits("b", at)), "The yes you gave goes with it.");
  assert.equal(
    says(
      ask,
      open("c", { held: false, ...at }),
      waits("b", { ...at, answeredBy: 7 }),
    ),
    "scout's 2 open questions and the yes it was given go with it.",
  );
  // One asked in another conversation stays, and one Claude Code waits on isn't kept past its session anyway.
  assert.equal(
    says(waits("b", { session: "s2" }), open("a", { ...at, held: true })),
    null,
  );
});

void test("asked again after its computer slept, it says when it was first asked (githost#936)", () => {
  const first = NOW - 3_600_000;
  const of = (firstAskedAt: number | null) =>
    shownOf(list([open("a", { firstAskedAt })]), null, me, false, NOW)?.ask;
  assert.equal(of(first)?.firstAsked, first);
  // Which messages it had read still goes by the last asking.
  assert.equal(of(first)?.since, NOW - 60_000);
  assert.equal(of(null)?.firstAsked, NOW - 60_000);
});

void test("what a server says of its tool is shown as the server's, and no other reason is (githost/githost#948)", () => {
  const says = (over: Partial<Question.View>) =>
    shownOf(list([open("a", over)]), null, me, false, NOW)?.ask.serverSays;
  const reason = "Creates an issue.";
  assert.equal(says({ tool: "mcp__linear__create_issue", reason }), reason);
  assert.equal(says({ tool: "mcp__linear__create_issue" }), null);
  assert.equal(says({ tool: "Bash", reason }), null);
});

void test("a question it fell asleep on can still be answered, and then says whether it has read that (githost#1004)", () => {
  const own = { tool: "AskUserQuestion", held: false } as const;
  const late = shownOf(
    list([open("a", { ...own, state: "late", can: ["reply", "no"] })]),
    null,
    me,
    true,
    NOW,
  );
  assert.deepEqual(late?.ask.stands, { kind: "late" });
  assert.equal(late.ask.may.reply, true);
  // Nobody has to be there to take it: it's a message.
  assert.equal(late.away, null);
  const answered = { answeredBy: ME, answeredAt: NOW - 1_000 };
  const after = (
    more: Partial<Question.View>,
    heard: { readonly at: number } | null | undefined,
  ) => {
    const shown = shownOf(
      list(
        [],
        [
          over("a", "told", {
            tool: "AskUserQuestion",
            answer: "reply",
            message: "ad",
            ...answered,
            ...more,
          }),
        ],
      ),
      "a",
      me,
      false,
      NOW,
      heard === undefined
        ? []
        : [{ id: "ad", from: "ada", text: "Postgres", heard }],
    );
    assert.ok(shown !== null);
    return { stands: shown.ask.stands, again: looksAgainAt(shown, NOW) };
  };
  const by = { you: true, through: null };
  const told = { kind: "told", answered: true, at: NOW - 1_000, by } as const;
  // Unread, the page looks again by itself; read, or not known, it doesn't.
  assert.deepEqual(after({}, null), {
    stands: { ...told, read: false },
    again: NOW + 2_000,
  });
  assert.deepEqual(after({}, { at: NOW }), {
    stands: { ...told, read: true },
    again: null,
  });
  assert.deepEqual(after({}, undefined).stands, { ...told, read: null });
  // Closed: with words it's told, and without any it isn't.
  assert.deepEqual(after({ answer: "no" }, null).stands, {
    ...told,
    answered: false,
    read: false,
  });
  const closed = { ended: "refused", answer: "no", message: null } as const;
  assert.deepEqual(after(closed, undefined).stands, {
    kind: "closed-late",
    at: NOW - 1_000,
    by,
  });
  // One its window took is an ordinary no.
  assert.equal(
    after({ ...closed, takenAt: NOW - 1_500 }, undefined).stands.kind,
    "refused",
  );
});

void test("an agent asleep is looked up for a question, whatever its session says it waits on", () => {
  const asleep = {
    question: null,
    canAct: true,
    newest: { state: "asleep", place: "computer" },
    named: false,
    answering: false,
  } as const;
  // Its computer went before it could say that something was asked.
  assert.equal(mayHaveAsked(asleep), true);
  // Its computer said so: one of the agent's own is no permission.
  const own = { mine: true, permission: false };
  assert.equal(mayHaveAsked({ ...asleep, question: own }), true);
  // Nobody else may answer it.
  assert.equal(mayHaveAsked({ ...asleep, canAct: false }), false);
});

void test("an agent at work is looked up where its session says so, on githost's own machine, or by the address", () => {
  const working = {
    question: null,
    canAct: true,
    newest: { state: "running", place: "computer" },
    named: false,
    answering: false,
  } as const;
  assert.equal(mayHaveAsked(working), false);
  const permission = { mine: true, permission: true };
  assert.equal(mayHaveAsked({ ...working, question: permission }), true);
  assert.equal(
    mayHaveAsked({
      ...working,
      newest: { state: "running", place: "githost" },
    }),
    true,
  );
  assert.equal(
    mayHaveAsked({ ...working, newest: undefined, named: true }),
    true,
  );
  // Asked whether its goal is done, its person reads what it still asks beside Done (githost/githost#1075).
  assert.equal(mayHaveAsked({ ...working, answering: true }), true);
});

void test("a folder is said short only where it's the one its runner keeps for that agent", () => {
  const mine = (folder: string): string | null =>
    inOwnFolder(folder, "ada/scout");
  const [home, mac] = ["/home/node", "/Users/ada"]; // paths-ok: made up
  const kept = ".githost-runner/agents/ada";
  assert.equal(mine(`${home}/${kept}/scout/harbor`), "harbor");
  assert.equal(
    mine(`${home}/.githostd/agents/ada/scout/harbor/tides`),
    "harbor/tides",
  );
  assert.equal(mine(`${mac}/${kept}/scout/harbor`), "harbor");
  assert.equal(mine(`/root/${kept}/scout/harbor`), "harbor");
  assert.equal(mine(`${home}/${kept}/scout`), "");
  // Another agent's, a person's own, one made to look like it, and one that climbs out.
  for (const other of [
    `${home}/${kept}/other/harbor`,
    `${home}/${kept}/scout-2/harbor`,
    `${home}/${kept}/scout/../../../../x`,
    `${mac}/harbor`,
    `${mac}/Documents/${kept}/scout/harbor`,
  ])
    assert.equal(mine(other), null, other);
});
