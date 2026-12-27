// Who is told of an agent by part of its name (lib/account/find-agents.ts, githost#922): whoever may open its owner's list,
// which the owner's Tenant says. Anybody else needs its whole login, and isn't told that there was more.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_IDS, reads } from "@githost/directory/read";
import { SqliteD1 } from "../../../packages/directory/test/sqlite-d1.ts";
import type { Services } from "../src/lib/services/request.ts";
import "./as-built.ts";
import { answered } from "./fake-domain.ts";

const { findAgents, nameTyped } =
  await import("../src/lib/account/find-agents.ts");
const { idleForYou } = await import("../src/lib/account/spoke-words.ts");

const INES = 3;
/** Organizations 10 to 15, `org-10`…, each with an agent called `box-<org>`. */
const ORGS = [10, 11, 12, 13, 14, 15];
const boxOf = (owner: number): number => AGENT_IDS + owner;

interface World {
  /** What ines's home says she's in. */
  readonly sources?: readonly { sourceId: number; role: string | null }[];
  /** A Tenant's answer to anything asked of it; its rows, unless said. */
  readonly refuse?: (tenant: number) => number | undefined;
  readonly viewer?: number;
  /** What a Tenant answers a search of its goals with: its agents that match, as rows. */
  readonly goals?: Readonly<Record<number, object>>;
  /** More agents of org-10's, by name. */
  readonly more?: readonly string[];
}

function world({
  sources = [],
  refuse,
  viewer = INES,
  more = [],
  goals = {},
}: World) {
  const d1 = new SqliteD1();
  d1.migrate(
    join(
      import.meta.dirname,
      "../../../packages/directory/migrations/directory",
    ),
  );
  const agent = (owner: number, name: string, retired = "NULL"): string =>
    `(${String(boxOf(owner))}, ${String(owner)}, '${name}', '${name}', ${retired}, 0, 0)`;
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
      `(${String(INES)}, 'ines', 'ines', 'User', 1)` +
      ORGS.map(
        (o) =>
          `, (${String(o)}, 'org-${String(o)}', 'org-${String(o)}', 'Organization', 1)`,
      ).join("") +
      "; INSERT INTO agents (id, owner_id, name, name_lc, retired_at, revoked, placeholder) VALUES " +
      [
        agent(INES, "my-box"),
        ...ORGS.map((o) => agent(o, `box-${String(o)}`)),
        ...more.map(
          (name, i) =>
            `(${String(AGENT_IDS + 100 + i)}, 10, '${name}', '${name}', NULL, 0, 0)`,
        ),
      ].join(", "),
  );
  const asked: string[] = [];
  const sought: string[] = [];
  let calls = 0;
  // Only what this read takes of a request's services.
  const s: Partial<Record<keyof Services, unknown>> = {
    viewerId: viewer,
    budget: {
      spend: () => {
        calls += 1;
      },
    },
    env: () =>
      Promise.resolve({
        TenantDomain: {
          getByName: (name: string) => ({
            fetch: (url: string) => {
              const tenant = Number(/\d+/.exec(name)?.[0]);
              const { pathname } = new URL(url);
              if (pathname.startsWith("/views/"))
                return Promise.resolve(
                  answered(
                    Response.json({
                      sources,
                      deleted: [],
                      total: sources.length,
                    }),
                  ),
                );
              const status = refuse?.(tenant);
              if (pathname === "/agents/asked-for") {
                sought.push(`${String(tenant)} ${url.split("?")[1] ?? ""}`);
                if (status === undefined)
                  return Promise.resolve(
                    answered(
                      Response.json({
                        agents: [],
                        more: false,
                        whole: {},
                        ...goals[tenant],
                      }),
                    ),
                  );
              }
              asked.push(`${String(tenant)} ${pathname}`);
              return Promise.resolve(
                answered(
                  status === undefined
                    ? Response.json({ agents: [] })
                    : Response.json(
                        { type: "forbidden", message: "Members only" },
                        { status },
                      ),
                ),
              );
            },
          }),
        },
      }),
    withSeal: <T>(call: (seal: string) => Promise<T>) => call("seal"),
    directory: () => Promise.resolve(reads(d1)),
  };
  return {
    asked,
    sought,
    all: (text: string, most?: number) =>
      findAgents(s as Services, text, "ines", most),
    calls: () => calls,
    /** How many are listed of how many, with at most two listed. */
    counts: async (text: string) => {
      const found = await findAgents(s as Services, text, "ines", 2);
      return [found.agents.length, found.total];
    },
    find: async (text: string) => {
      const found = await findAgents(s as Services, text, "ines");
      return {
        logins: found.agents.map((a) => a.agent.login),
        also: found.also,
        unread: found.unread,
      };
    },
  };
}
const member = (ids: readonly number[]) =>
  ids.map((sourceId) => ({ sourceId, role: "member" }));

void test("a name is what's typed, however it's said", () => {
  assert.equal(nameTyped(" Box Trial 9 "), "box-trial-9");
  assert.equal(nameTyped("@Harbor/Box"), "harbor/box");
  assert.equal(nameTyped("harbor/"), "harbor/");
  for (const no of ["", "  ", "a/b/c", "is:open", "box(", "“box”"])
    assert.equal(nameTyped(no), undefined, no);
});

void test("part of a name finds the reader's own agents and those of organizations they're a member of", async () => {
  const w = world({ sources: member([10]) });
  assert.deepEqual(await w.find("box"), {
    logins: ["org-10/box-10", "ines/my-box"],
    also: [],
    unread: [],
  });
});

void test("an organization where they only collaborate is as any stranger's: nothing of it, not even its name", async () => {
  const w = world({
    sources: ORGS.map((sourceId) => ({ sourceId, role: null })),
  });
  assert.deepEqual(await w.find("box"), {
    logins: ["ines/my-box"],
    also: [],
    unread: [],
  });
  assert.deepEqual((await w.find("org-10/box")).logins, []);
  assert.deepEqual((await w.find("org-10/box-10")).logins, ["org-10/box-10"]);
});

for (const status of [401, 403, 404])
  void test(`an owner that answers ${String(status)} isn't named, and its agent needs its whole login`, async () => {
    const w = world({
      sources: member([10]),
      refuse: (t) => (t === 10 ? status : undefined),
    });
    assert.deepEqual(await w.find("box"), {
      logins: ["ines/my-box"],
      also: [],
      unread: [],
    });
    assert.deepEqual((await w.find("org-10/box-10")).logins, ["org-10/box-10"]);
  });

void test("four owners are asked at most, the reader's own among them, and the rest that have a match are named", async () => {
  const w = world({ sources: member(ORGS) });
  assert.deepEqual(await w.find("box"), {
    logins: ["org-10/box-10", "org-11/box-11", "org-12/box-12", "ines/my-box"],
    also: ["org-13", "org-14", "org-15"],
    unread: [],
  });
  assert.equal(w.asked.length, 4);
  assert.ok(w.asked.some((a) => a.startsWith(`${String(INES)} `)));
  assert.ok(w.calls() <= 15, String(w.calls()));
  // Asked for by its name, that one alone answers.
  assert.deepEqual((await w.find("org-15/box")).logins, ["org-15/box-15"]);
});

void test("how many matched is counted past what's listed, and only where the reader may open the list", async () => {
  const more = ["box-a", "box-b", "box-c"];
  const sources = member([10]);
  const open = world({ sources, more });
  assert.deepEqual(await open.counts("box"), [2, 5]);
  assert.deepEqual(await open.counts("org-10/box"), [2, 4]);
  const shut = world({
    sources,
    more,
    refuse: (t) => (t === 10 ? 403 : undefined),
  });
  assert.deepEqual(await shut.counts("box"), [1, 1]);
  assert.deepEqual(await shut.counts("org-10/box-a"), [1, 1]);
});

void test("an owner that can't be reached is said, and a whole login still finds its agent", async () => {
  const w = world({
    sources: member([10]),
    refuse: (t) => (t === 10 ? 500 : undefined),
  });
  const { logins, unread } = await w.find("org-10/box-10");
  assert.deepEqual([logins, unread], [["org-10/box-10"], ["org-10"]]);
  assert.deepEqual((await w.find("box")).logins, ["ines/my-box"]);
});

/** A row as an owner's Tenant has it, of its box, asked for `sentence` at `setAt`. */
const rowOf = (
  owner: number,
  sentence: string,
  {
    setAt = 5,
    setBy = INES,
    state = "working",
    idleSince = null,
    lastCall = null,
    status = null,
  }: {
    readonly setAt?: number;
    readonly setBy?: number;
    readonly state?: string;
    readonly idleSince?: number | null;
    readonly lastCall?: object | null;
    readonly status?: object | null;
  } = {},
): object => ({
  accountId: boxOf(owner),
  login: `box-${String(owner)}`,
  name: `box-${String(owner)}`,
  createdAt: 1,
  path: "",
  depth: 0,
  creatorId: INES,
  headId: INES,
  created: 0,
  revokedAt: null,
  run: {
    state: "none",
    since: null,
    session: null,
    resting: null,
    cause: null,
    last: null,
  },
  asks: null,
  wroteBack: null,
  goal: null,
  goalWithheld: false,
  held: {
    state,
    sentence,
    setBy,
    setAt,
    claim: null,
    lastCall,
    version: 1,
    idleSince,
  },
  mayCall: true,
  stop: null,
  incident: null,
  offline: null,
  spend: null,
  spendWithheld: false,
  choice: { model: null, effort: null, modelsAllowed: null, effortMax: null },
  machine: null,
  status,
  statusWithheld: false,
  statusElsewhere: false,
  changedAt: 1,
  saidAt: 1,
  readyForYou: false,
  unavailable: false,
  creatorLeft: false,
});

void test("what an agent was asked for finds it, whoever's it is, and the last asked comes first", async () => {
  const w = world({
    sources: member([10, 11]),
    goals: {
      [INES]: { agents: [rowOf(INES, "Say when the ferry goes")], more: false },
      10: {
        agents: [
          rowOf(10, "Paint the ferry", { setAt: 9, setBy: 8, state: "done" }),
        ],
        more: false,
      },
      // With only some of the words, where others have them all.
      11: { agents: [rowOf(11, "Paint")], more: false, some: true },
    },
  });
  const found = await w.all("the ferry's paint?");
  assert.deepEqual(
    found.agents.map((a) => [
      a.agent.login,
      a.asked?.words,
      a.asked?.yours,
      a.asked?.done,
    ]),
    [
      ["org-10/box-10", "Paint the ferry", false, "done"],
      ["ines/box-3", "Say when the ferry goes", true, null],
    ],
  );
  assert.deepEqual([found.some, found.total, found.more], [false, 2, false]);
  assert.equal(
    new URLSearchParams(w.sought[0]?.split(" ")[1]).get("q"),
    "the ferry's paint?",
  );
  assert.ok(w.calls() <= 15, String(w.calls()));
});

void test("one that stopped says who set its goal, though it has said something: the reader's own, and an agent's", async () => {
  const status = { text: "Fourteen mended", at: 6, issue: null };
  const w = world({
    sources: member([10]),
    goals: {
      [INES]: {
        agents: [
          rowOf(INES, "Mend the links", { setAt: 9, idleSince: 7_000, status }),
        ],
        more: false,
      },
      10: {
        agents: [
          rowOf(10, "Mend the links too", {
            setBy: boxOf(11),
            idleSince: 7_000,
            lastCall: { call: "no", by: INES, words: "Not yet", at: 6 },
            status,
          }),
        ],
        more: false,
      },
    },
  });
  const { agents } = await w.all("mend the links");
  assert.deepEqual(
    agents.map(({ agent: a }) => [
      a.goal?.setBy,
      a.goal?.lastCall?.by,
      idleForYou(a, "ines"),
    ]),
    [
      ["ines", undefined, 7_000],
      ["org-11/box-11", "ines", null],
    ],
  );
});

void test("a name is meant before a goal with only some of the words, and leaves room for one with them all", async () => {
  const goals = {
    11: { agents: [rowOf(11, "Box the herring")], more: false },
  };
  const w = world({
    sources: member([10, 11]),
    more: ["box-a", "box-b", "box-c"],
    goals,
  });
  // Its own name has it too: once.
  const found = await w.all("box", 3);
  assert.equal(found.agents.length, 3);
  assert.equal(found.total, 6);
  // However few of the names are listed, and whichever has the goal.
  for (const most of [1, 2, 5])
    for (const owner of [10, 11]) {
      const { total } = await world({
        sources: member([10, 11]),
        more: ["box-a", "box-b", "box-c"],
        goals: {
          [owner]: { agents: [rowOf(owner, "Box the herring")], more: false },
        },
      }).all("box", most);
      assert.equal(total, 6, `${String(most)} listed, ${String(owner)}'s`);
    }
  const some = world({
    sources: member([10]),
    goals: {
      [INES]: { agents: [rowOf(INES, "Box")], more: false, some: true },
    },
  });
  assert.deepEqual((await some.find("box 10")).logins, ["org-10/box-10"]);
  const only = await some.all("box marzipan");
  assert.deepEqual([only.some, only.agents.length], [true, 1]);
});

void test("four owners' goals are looked through at most, the reader's own first, and the rest are named", async () => {
  const w = world({ sources: member(ORGS) });
  const found = await w.all("say when the ferry goes");
  assert.deepEqual(
    w.sought.map((a) => a.split(" ")[0]),
    [String(INES), "10", "11", "12"],
  );
  assert.deepEqual(found.unasked, ["org-13", "org-14", "org-15"]);
  // One named asks that one alone.
  const one = world({ sources: member(ORGS) });
  assert.deepEqual((await one.all("org-15/when the ferry goes")).unasked, []);
  assert.deepEqual(one.sought, [
    "15 q=when+the+ferry+goes&limit=50&earlier=30",
  ]);
});

void test("an owner whose goals couldn't be read is said, and one that won't tell this reader isn't", async () => {
  for (const [status, unread] of [
    [500, ["org-10"]],
    [403, []],
  ] as const) {
    const w = world({
      sources: member([10]),
      refuse: (t) => (t === 10 ? status : undefined),
    });
    assert.deepEqual((await w.all("when the ferry goes")).unread, unread);
  }
});

/** A goal box-`owner` had before, as its Tenant answers it. */
const jobOf = (owner: number, setAt: number, over: object = {}) => ({
  accountId: boxOf(owner),
  setAt,
  setBy: INES,
  words: "Renew the insurance",
  title: null,
  ended: "replaced",
  retired: false,
  claim: null,
  called: null,
  said: null,
  ...over,
});

void test("earlier jobs come beside the agents that have one now, the last asked first over every owner, with what came of each", async () => {
  const w = world({
    sources: member([10]),
    goals: {
      [INES]: {
        agents: [],
        earlier: {
          jobs: [
            jobOf(INES, 7, {
              ended: "done",
              called: {
                verdict: "done",
                by: INES,
                at: 8,
                reason: "Paid.",
                evidence: [],
              },
            }),
            jobOf(INES, 2),
          ],
          more: false,
        },
      },
      10: {
        agents: [rowOf(10, "Insurance for the van")],
        earlier: {
          jobs: [jobOf(10, 5, { retired: true, ended: "retired", setBy: 8 })],
          more: true,
        },
      },
    },
  });
  const found = await w.all("insurance");
  assert.deepEqual(
    found.earlier.jobs.map((j) => [j.login, j.at, j.ended, j.retired, j.yours]),
    [
      ["ines/my-box", 7, "done", false, true],
      ["org-10/box-10", 5, "retired", true, false],
      ["ines/my-box", 2, "replaced", false, true],
    ],
  );
  assert.deepEqual(found.earlier.jobs[0]?.called, {
    verdict: "done",
    reason: "Paid.",
    at: 8,
    by: "ines",
    yours: true,
    onPull: false,
  });
  // Somebody the directory no longer names is never a number.
  assert.equal(found.earlier.jobs[1]?.by, "somebody");
  assert.equal(found.earlier.more, true);
  assert.deepEqual(
    found.agents.map((a) => a.agent.login),
    ["org-10/box-10"],
  );
  assert.ok(w.calls() <= 15, String(w.calls()));
});

void test("an earlier job with every word is found where the agents at work have only some of them", async () => {
  const w = world({
    sources: member([10]),
    goals: {
      [INES]: {
        agents: [],
        earlier: { jobs: [jobOf(INES, 3)], more: false },
      },
      10: { agents: [rowOf(10, "Renew the lease")], some: true },
    },
  });
  const found = await w.all("renew the insurance");
  assert.deepEqual(
    [found.agents.length, found.earlier.jobs.length, found.some],
    [0, 1, false],
  );
});

void test("a goal longer than its agent's row is shown whole", async () => {
  const long = `Pack the van. ${"Then the boxes. ".repeat(30)}And the insurance.`;
  const w = world({
    goals: {
      [INES]: {
        agents: [rowOf(INES, "Pack the van.…")],
        whole: { [boxOf(INES)]: long },
      },
    },
  });
  assert.equal((await w.all("insurance")).agents[0]?.asked?.words, long);
});
