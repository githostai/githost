import assert from "node:assert/strict";
import { test } from "node:test";
import {
  beforeTakingAll,
  latelyText,
  type KeyHolder,
  type KeyRepository,
  notSetText,
  passedText,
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
        from: "ada/agent-1",
        passedOn: false,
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
    lately: "ada/agent-2 used it in the last 7 days.",
    others: ["ada/atlas", "a repository you can't open"],
  });
  assert.deepEqual(beforeTakingAll([], now, true), {
    lately: undefined,
    others: [],
  });
});

void test("latelyText: names those who used it in the last week, latest first, and counts past five", () => {
  const day = 24 * 60 * 60_000;
  const now = 100 * day;
  const used = (...daysAgo: (number | null)[]) =>
    daysAgo.map((d, i) => ({
      login: `ada/a${String(i + 1)}`,
      at: d === null ? null : now - d * day,
      atWork: false,
    }));
  assert.equal(latelyText([], now), undefined);
  assert.equal(
    latelyText(used(null, 8), now),
    "No agent used it in the last 7 days.",
  );
  assert.equal(
    latelyText(used(3, null, 1), now),
    "ada/a3 and ada/a1 used it in the last 7 days.",
  );
  assert.equal(
    latelyText(used(1, 2, 3, 4, 5, 6), now),
    "ada/a1, ada/a2, ada/a3, ada/a4, and 2 more used it in the last 7 days.",
  );
  assert.equal(
    latelyText(used(null), now, true),
    "No agent used it in the last 7 days, not counting those that have it through a repository.",
  );
  const [one, two] = used(null, null);
  assert.ok(one !== undefined && two !== undefined);
  assert.equal(
    latelyText([{ ...one, atWork: true }, two], now),
    "ada/a1 is at work now. No agent used it in the last 7 days.",
  );
  assert.equal(
    latelyText(
      [one, two].map((a) => ({ ...a, atWork: true })),
      now,
    ),
    "ada/a1 and ada/a2 are at work now. No agent used it in the last 7 days.",
  );
  assert.equal(recordHasAll(now - 89 * day, now), true);
  assert.equal(recordHasAll(now - 91 * day, now), false);
});
