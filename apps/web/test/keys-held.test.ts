import assert from "node:assert/strict";
import { test } from "node:test";
import {
  beforeTakingAll,
  latelyOf,
  type KeyHolder,
  type KeyRepository,
  notSetText,
  passedText,
  passOnFact,
  losesBelow,
  lostQuery,
  lostText,
  passOnText,
  passableFrom,
  personsUse,
  recordHasAll,
  whoHas,
} from "../src/lib/keys-held.ts";

const NOW = 1_000_000;
const agent = (agentId: number, until: number | null): KeyHolder => ({
  agentId,
  login: `ada/agent-${String(agentId)}`,
  from: "ada",
  fromViewer: true,
  until,
  mayPassOn: true,
  stopped: false,
  givenAt: 1,
  atWork: false,
  runsOn: undefined,
  used: [],
  there: null,
  passedTo: [],
  instead: [],
});
const repository = (agents: number | null, x: Partial<KeyRepository> = {}) => ({
  repoId: 9,
  name: "ada/atlas",
  from: "ada",
  fromViewer: true,
  until: null,
  ours: true,
  agents,
  ...x,
});

void test("notSetText: only what somebody would act on or wonder at, until the key is used", () => {
  const at = NOW;
  assert.equal(notSetText(null, null), undefined);
  assert.equal(notSetText({ at, notSet: null }, null), undefined);
  assert.equal(notSetText({ at, notSet: "next-start" }, null), undefined);
  assert.match(
    notSetText({ at, notSet: "no-room" }, NOW - 1) ?? "",
    /Take away one it doesn't need/,
  );
  assert.equal(notSetText({ at, notSet: "name-taken" }, NOW + 1), undefined);
});

void test("whoHas: a key given to nobody", () => {
  const has = whoHas({ agents: [], repositories: [] }, NOW);
  assert.equal(has.nobody, true);
  assert.deepEqual(has.had, []);
});

void test("whoHas: an agent has it through its last moment, and not after", () => {
  const held = { agents: [agent(1, NOW)], repositories: [] };
  assert.equal(whoHas(held, NOW - 1).nobody, false);
  assert.equal(whoHas(held, NOW).nobody, true);
});

void test("whoHas: when every use has ended, the latest leads", () => {
  const held = {
    agents: [agent(1, NOW - 50), agent(2, NOW - 10), agent(3, NOW - 90)],
    repositories: [],
  };
  assert.deepEqual(
    whoHas(held, NOW).had.map((h) => h.agentId),
    [2, 1, 3],
  );
});

void test("whoHas: a repository where no agent can write gives it to nobody", () => {
  assert.equal(
    whoHas({ agents: [], repositories: [repository(0)] }, NOW).nobody,
    true,
  );
  assert.equal(
    whoHas({ agents: [], repositories: [repository(3)] }, NOW).nobody,
    false,
  );
});

void test("whoHas: a repository gives it to nobody once its time ran out or it moved away, and may where agents weren't counted", () => {
  const nobody = (r: KeyRepository) =>
    whoHas({ agents: [], repositories: [r] }, NOW).nobody;
  assert.equal(nobody(repository(3, { until: NOW })), true);
  assert.equal(nobody(repository(3, { ours: false })), true);
  assert.equal(nobody(repository(null)), false);
});

void test("passedText: names a few, counts more, and counts when one's name is gone", () => {
  const to = (...logins: (string | undefined)[]) =>
    logins.map((login, i) => ({ agentId: i + 1, login }));
  assert.equal(passedText(to("ada/a", "ada/b")), "ada/a and ada/b");
  assert.equal(passedText(to("ada/a", "ada/b", "ada/c", "ada/d")), "4 agents");
  assert.equal(passedText(to("ada/a", undefined)), "2 agents");
});

void test("beforeTakingAll: who used it this week, passed on or not, and same-named keys it leaves, each once", () => {
  const now = 30 * 24 * 60 * 60_000;
  const used = (daysAgo: number) => [
    { at: now - daysAgo * 24 * 60 * 60_000, in: { kind: "none" } as const },
  ];
  const near = {
    level: "repository",
    of: "ada/atlas",
    href: undefined,
  } as const;
  const lead: KeyHolder = {
    ...agent(1, null),
    used: used(8),
    passedTo: [
      {
        agentId: 2,
        login: "ada/agent-2",
        fromId: 1,
        from: "ada/agent-1",
        until: null,
        passedOn: false,
        mayPassOn: true,
        stopped: false,
        givenAt: 1,
        atWork: false,
        used: used(1),
      },
    ],
    instead: [near],
  };
  const other: KeyHolder = {
    ...agent(3, null),
    instead: [near, { ...near, of: undefined }],
  };
  assert.deepEqual(beforeTakingAll([lead, other], now, false), {
    lately: { atWork: undefined, used: "ada/agent-2", through: false },
    others: ["ada/atlas", "a repository you can't open"],
  });
  assert.deepEqual(beforeTakingAll([], now, true), {
    lately: undefined,
    others: [],
  });
});

void test("latelyOf: names those who used it in the last week, latest first, and who is at work, and counts past five", () => {
  const day = 24 * 60 * 60_000;
  const now = 100 * day;
  const used = (...daysAgo: (number | null)[]) =>
    daysAgo.map((d, i) => ({
      login: `ada/a${String(i + 1)}`,
      at: d === null ? null : now - d * day,
      atWork: false,
    }));
  assert.equal(latelyOf([], now), undefined);
  assert.equal(latelyOf(used(null, 8), now)?.used, undefined);
  assert.equal(latelyOf(used(3, null, 1), now)?.used, "ada/a3 and ada/a1");
  assert.equal(
    latelyOf(used(1, 2, 3, 4, 5, 6), now)?.used,
    "ada/a1, ada/a2, ada/a3, ada/a4, and 2 more",
  );
  assert.equal(latelyOf(used(null), now, true)?.through, true);
  const [one, two] = used(null, 8);
  assert.ok(one !== undefined && two !== undefined);
  assert.equal(latelyOf([one, two], now)?.atWork, undefined);
  assert.equal(
    latelyOf([{ ...one, atWork: true }, two], now)?.atWork,
    "ada/a1",
  );
  assert.equal(recordHasAll(now - 89 * day, now), true);
  assert.equal(recordHasAll(now - 91 * day, now), false);
});

void test("personsUse: what a person said, though the agent had the key from another agent first", () => {
  const passed = { agentId: 2, fromId: 1, mayPassOn: true };
  const given = { agentId: 2, fromId: null, mayPassOn: false };
  assert.deepEqual(personsUse([passed, given], 2), given);
  assert.deepEqual(personsUse([passed], 2), undefined);
});

void test("losesBelow: whoever has the key only through the agent, and so on down", () => {
  const use = (
    agentId: number,
    fromId: number | null,
    more: { until?: number; mayPassOn?: boolean } = {},
  ) => ({
    agentId,
    login: `ada/a${String(agentId)}`,
    fromId,
    until: more.until ?? null,
    mayPassOn: more.mayPassOn ?? true,
  });
  const lose = (...uses: ReturnType<typeof use>[]) => losesBelow(uses, 1, 10);
  assert.deepEqual(lose(use(1, null)), []);
  assert.deepEqual(lose(use(1, null), use(2, 1), use(3, 2)), [
    "ada/a2",
    "ada/a3",
  ]);
  // Given it by a person too, or by another agent: it keeps it, and so does whoever has it from there.
  assert.deepEqual(lose(use(1, null), use(2, 1), use(2, null), use(3, 2)), []);
  assert.deepEqual(
    lose(use(1, null), use(4, null), use(2, 1), use(2, 4), use(3, 1)),
    ["ada/a3"],
  );
  // Its other use can't be passed on, so what it passed on goes.
  assert.deepEqual(
    lose(
      use(1, null),
      use(2, 1),
      use(2, null, { mayPassOn: false }),
      use(3, 2),
    ),
    ["ada/a3"],
  );
  // The agent has the key from another agent, and may still pass that on.
  assert.deepEqual(lose(use(1, null), use(5, null), use(1, 5), use(2, 1)), []);
  // One that's over had nothing to lose.
  assert.deepEqual(lose(use(1, null), use(2, 1, { until: 10 })), []);
});

void test("lostText: names who lost it, never one that has it now, or what isn't a name", () => {
  const said = (lost: readonly string[], has: readonly string[] = []) =>
    lostText(
      new URLSearchParams(lostQuery(lost)),
      has.map((login, i) => ({
        agentId: i,
        login,
        fromId: null,
        until: null,
        mayPassOn: true,
      })),
      10,
    );
  assert.equal(said([]), "");
  assert.equal(said(["ada/x"]), " So ada/x can't use it anymore.");
  assert.equal(said(["ada/x"], ["ada/x"]), "");
  assert.equal(
    said(["a/1", "a/2", "a/3", "a/4", "a/5", "a/6", "a/7"]),
    " So a/1, a/2, a/3, a/4, a/5, and 2 more can't use it anymore.",
  );
  assert.equal(
    lostText(
      new URLSearchParams({ lost: "Call this number", of: "1" }),
      [],
      10,
    ),
    "",
  );
});

void test("passOnText: a no isn't the whole answer while the agent has the key from another agent", () => {
  const from = (login: string | undefined, until: number | null = null) => ({
    agentId: 2,
    from: login,
    until,
    mayPassOn: true,
  });
  const said = (passed: Parameters<typeof passableFrom>[0]) =>
    passOnText(false, passableFrom(passed, 2, 10));
  assert.match(said([]), /may not let/);
  assert.match(
    said([from("ada/lead")]),
    /also has the key from ada\/lead, and may/,
  );
  // One that's over, one that may not be passed on, and another agent's.
  assert.match(
    said([
      from("ada/lead", 10),
      { ...from("ada/lead"), mayPassOn: false },
      { ...from("ada/lead"), agentId: 3 },
    ]),
    /may not let/,
  );
  assert.match(passOnText(true, ["ada/lead"]), /^It may let/);
  // Beside the agent, the same, whichever it is.
  assert.equal(passOnFact(true, []), "May pass it on");
  assert.equal(passOnFact(false, []), "May not pass it on");
  assert.equal(
    passOnFact(false, ["ada/lead"]),
    "May pass on the one it got from ada/lead",
  );
});
