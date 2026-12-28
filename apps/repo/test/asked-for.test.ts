// Who finds an agent by the words of what it was asked for (src/tenant/asked-for/, githost#1126): only whoever may
// read that goal, and to anybody else it's as if it weren't there, in what's found, in what order, and in whether
// goals with only some of the words are answered.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { beforeAll, expect, it } from "vitest";
import tables from "../migrations/asked-for/0001-tables.sql";
import jobs from "../migrations/asked-for/0002-jobs.sql";
import oldGone from "../migrations/asked-for/0003-old-gone.sql";
import doneBySetter from "../migrations/asked-for-done/0001-index.sql";
import leftBySetter from "../migrations/asked-for-left/0001-index.sql";
import openBySetter from "../migrations/asked-for-open/0001-index.sql";
import type * as AskedFor from "../src/tenant/asked-for/asked-for.ts";
import * as AskedForOps from "../src/tenant/asked-for/asked-for-ops.ts";
import * as AskedForSql from "../src/tenant/asked-for/asked-for-sql.ts";
import type * as Listing from "../src/tenant/listing/listing.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { addRepo } from "./directory.ts";
import { ACCOUNTS as A } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const FIRST = 2 ** 40 + 9_000;
/** Two members, each with agents of their own, beside the organization's owner. */
const MINE = A.member;
const THEIRS = 9_301;
const SHUT = 9_311;
const HELD = 9_312;
const org = env.TenantDomain.getByName("t" + String(A.org));

const service = (purpose: string): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

const person = (
  id: number,
  token: Principal["token"] = null,
): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id,
      login: "u" + String(id),
      owner: null,
      chain: [],
      token,
      credential: { kind: "signed-in" },
      session: null,
      grantVersion: null,
    },
  });

async function answer(
  method: string,
  path: string,
  seal: string,
  body: unknown = null,
): Promise<{ readonly status: number; readonly text: string }> {
  const res = await org.fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, text: await res.text() };
}

async function send(
  method: string,
  path: string,
  seal: string,
  body: unknown,
): Promise<void> {
  const { status, text } = await answer(method, path, seal, body);
  expect(status, path + " " + text).toBeLessThan(300);
}

let replication = "";
const seqs = new Map<string, number>();
/** Deliver `events` on `kind`/`id`'s stream, each with the next number. */
async function deliver(
  kind: "account" | "repo",
  id: number,
  ...events: readonly Readonly<Record<string, unknown>>[]
): Promise<void> {
  const key = kind + String(id);
  await send("POST", "/replication/deliver", replication, {
    stream: { kind, id },
    events: events.map((e) => {
      const seq = (seqs.get(key) ?? 0) + 1;
      seqs.set(key, seq);
      return { seq, at: seq, ...e };
    }),
  });
}

let agents = 0;
let asked = 100;
const goalOf = (
  accountId: number,
  sentence: string,
  state = "working",
): Readonly<Record<string, unknown>> => ({
  type: "account/goal",
  accountId,
  state,
  sentence,
  setBy: A.person,
  setAt: ++asked,
  claim: null,
  lastCall: null,
  version: asked,
});

/** The same goal as `goal`, said to stand otherwise. */
const now = (
  goal: Readonly<Record<string, unknown>>,
  changed: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => ({ ...goal, ...changed });

const doneBy = (reason: string): Readonly<Record<string, unknown>> => ({
  verdict: "done",
  by: A.person,
  at: ++asked,
  reason,
  evidence: [],
});

const chainOf = (accountId: number, chain: readonly number[]) => ({
  type: "account/chain",
  accountId,
  chain,
});

/** A new agent of `chain`'s, asked `sentence`; its id. */
async function agentOf(
  chain: readonly number[],
  sentence: string,
): Promise<number> {
  const id = FIRST + ++agents;
  await deliver(
    "account",
    id,
    {
      type: "account/created",
      accountId: id,
      login: "octo-org/a" + String(id),
      kind: "Bot",
      ownerId: A.org,
      name: "",
    },
    chainOf(id, chain),
    goalOf(id, sentence),
  );
  return id;
}

let issues = 0;
const titled = (repoId: number, number: number, title: string) => ({
  type: "review/upsert",
  added: { mentioned: [], commenter: null },
  text: { body: "", comments: "" },
  entry: {
    repoId,
    number,
    kind: "issue",
    state: "open",
    title,
    authorId: A.person,
    authorRelation: "none",
    blocked: false,
    blocking: false,
    involved: [],
    assignees: [],
    requested: [],
    labelIds: [],
    parent: null,
    typeId: null,
    milestone: null,
    createdAt: 0,
    closedAt: null,
    mergedAt: null,
    queue: null,
    updatedAt: ++issues,
    comments: 0,
    pull: null,
  },
});

const pathOf = (q: string, limit = 30, earlier = 0): string =>
  "/agents/asked-for?" +
  new URLSearchParams({
    q,
    limit: String(limit),
    earlier: String(earlier),
  }).toString();

/** What `seal` is answered for `q` with earlier jobs too, as it's sent. */
async function saidAll(seal: string, q: string, earlier = 10): Promise<string> {
  const { status, text } = await answer("GET", pathOf(q, 30, earlier), seal);
  expect(status, text).toBe(200);
  return text;
}
/** The earlier jobs `q` finds: whose, and in which words. */
const earlierOf = async (
  seal: string,
  q: string,
  earlier?: number,
): Promise<(readonly [number, string])[]> =>
  (foundIn(await saidAll(seal, q, earlier)).earlier?.jobs ?? []).map(
    (j) => [j.accountId, j.title ?? j.words] as const,
  );

/** What `seal` is answered for `q`, as it's sent. */
async function said(seal: string, q: string, limit?: number): Promise<string> {
  const { status, text } = await answer("GET", pathOf(q, limit), seal);
  expect(status, text).toBe(200);
  return text;
}

const foundIn = (text: string): AskedFor.Found =>
  JSON.parse(text) as AskedFor.Found;
const ids = async (
  seal: string,
  q: string,
  limit?: number,
): Promise<number[]> =>
  foundIn(await said(seal, q, limit)).agents.map((a) => a.accountId);

const inOrg = (
  act: (sql: DurableObjectState["storage"]["sql"]) => void,
): Promise<void> =>
  runInDurableObject(org, (_i: TenantDomain, state: DurableObjectState) => {
    AuditSql.act(
      state.storage,
      { actor: Audit.NOBODY, now: Date.now() },
      () => {
        act(state.storage.sql);
      },
    );
  });

let owner = "";
let mine = "";
let theirs = "";

beforeAll(async () => {
  replication = await service("replication");
  owner = await person(A.person);
  mine = await person(MINE);
  theirs = await person(THEIRS);
  for (const [repoId, name] of [
    [SHUT, "shut"],
    [HELD, "held"],
  ] as const)
    await addRepo(env.directory, {
      ownerId: A.org,
      owner: "octo-org",
      repoId,
      name,
    });
  await answer("DELETE", "/", await service("delete"));
  await send("POST", "/", await service("construct"), {
    tenantId: A.org,
    kind: "Organization",
    firstOwner: A.person,
  });
  await deliver("account", A.org, {
    type: "account/created",
    accountId: A.org,
    login: "octo-org",
    kind: "Organization",
    ownerId: null,
    name: "",
  });
  for (const [repoId, name] of [
    [SHUT, "shut"],
    [HELD, "held"],
  ] as const)
    await deliver("repo", repoId, {
      type: "repo/created",
      repoId,
      name,
      ownerId: A.org,
      visibility: "private",
    });
  await inOrg((sql) => {
    for (const id of [MINE, THEIRS])
      sql.exec(
        "INSERT OR REPLACE INTO members (account_id, role) VALUES (?, 'member')",
        id,
      );
    sql.exec("DELETE FROM base");
    sql.exec(
      "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'read')",
      HELD,
      MINE,
    );
  });
});

it("finds an agent by any word of what it was asked, in another form of it too, and by its start", async () => {
  const id = await agentOf([MINE], "Say when the hall's last ferry leaves");
  for (const q of [
    "ferry",
    "Ferries",
    "ferr",
    "hall",
    "the hall's ferry",
    "when does the ferry leave",
  ])
    expect(await ids(mine, q), q).toEqual([id]);
  // Said to be done, called done, and still the last thing it was asked.
  for (const state of ["says_done", "done"]) {
    await deliver(
      "account",
      id,
      goalOf(id, "Say when the hall's last ferry leaves", state),
    );
    expect(await ids(mine, "ferry"), state).toEqual([id]);
  }
  // What it's written in isn't a query: neither FTS5's syntax nor the index's own words for accounts.
  for (const q of ['ferry" OR "', "NOT", "chain:", "c" + String(MINE), "***"])
    expect((await answer("GET", pathOf(q), mine)).status, q).toBe(200);
  expect(await ids(mine, "c" + String(MINE))).toEqual([]);
});

it("answers whoever may not read a goal as if nobody had it", async () => {
  await agentOf([MINE], "Polish the zephyrium lamp");
  const nothing = await said(owner, "wordnobodywrote");
  expect(foundIn(nothing)).toEqual({ agents: [], more: false, whole: {} });
  expect(await ids(mine, "zephyrium")).toHaveLength(1);
  // The organization's owner answers for every agent in it.
  expect(await ids(owner, "zephyrium")).toHaveLength(1);
  expect(await said(theirs, "zephyrium")).toBe(nothing);
  const narrow = await person(MINE, {
    id: "t1",
    repos: "all",
    scopes: { issues: "read" },
    refs: null,
    paths: null,
    expiresAt: null,
    agentsOrg: null,
  });
  expect(await said(narrow, "zephyrium")).toBe(nothing);
  // Outside the organization, neither is answered at all.
  const outside = await person(A.stranger);
  expect(await answer("GET", pathOf("zephyrium"), outside)).toEqual(
    await answer("GET", pathOf("wordnobodywrote"), outside),
  );
  expect(
    (await answer("GET", pathOf("zephyrium"), outside)).status,
  ).toBeGreaterThanOrEqual(400);
  // Nor is a service, which has no reader to judge for.
  for (const purpose of ["listing", "status"])
    expect(
      (await answer("GET", pathOf("zephyrium"), await service(purpose))).status,
    ).toBeGreaterThanOrEqual(400);
});

it("finds a goal that's an issue by its title, only for whoever reads the repository too", async () => {
  await deliver("repo", SHUT, titled(SHUT, 7, "Regild the quillon"));
  await deliver("repo", HELD, titled(HELD, 7, "Regild the ricasso"));
  const shut = await agentOf([MINE], "octo-org/shut#7");
  const held = await agentOf([MINE], "octo-org/held#7");
  expect(await ids(owner, "regild")).toEqual([held, shut]);
  expect(await ids(mine, "ricasso")).toEqual([held]);
  expect(await said(mine, "quillon")).toBe(await said(mine, "wordnobodywrote"));
  expect(await ids(mine, "regild")).toEqual([held]);
  // Nor by some of its words: "ricasso" is theirs to find, and that the other had both isn't said.
  expect(await said(mine, "quillon ricasso")).toBe(
    await said(mine, "wordnobodywrote ricasso"),
  );
  // A repository's name isn't what anybody asked for, and an issue told later has its title then.
  expect(await ids(owner, "shut")).toEqual([]);
  const early = await agentOf([MINE], "octo-org/held#8");
  await deliver("repo", HELD, titled(HELD, 8, "Mend the pommel"));
  expect(await ids(mine, "pommel")).toEqual([early]);
  await deliver("repo", HELD, titled(HELD, 8, "Mend the scabbard"));
  expect(await ids(mine, "pommel")).toEqual([]);
  expect(await ids(mine, "scabbard")).toEqual([early]);
  // An issue in somebody else's repository isn't known here.
  await agentOf([MINE], "elsewhere/thing#7");
  expect(await ids(owner, "elsewhere")).toEqual([]);
});

it("forgets a deleted issue's title, purged or not, until it's restored", async () => {
  await deliver("repo", HELD, titled(HELD, 20, "Oil the astrolabe"));
  const id = await agentOf([MINE], "octo-org/held#20");
  for (const purged of [false, true]) {
    expect(await ids(mine, "astrolabe")).toEqual([id]);
    await deliver("repo", HELD, {
      type: "review/removed",
      repoId: HELD,
      number: 20,
      purged,
    });
    for (const seal of [mine, owner])
      expect(await said(seal, "astrolabe")).toBe(
        await said(seal, "wordnobodywrote"),
      );
    // Nor does its goal being told again bring it back.
    await deliver("account", id, goalOf(id, "octo-org/held#20", "says_done"));
    expect(await ids(mine, "astrolabe")).toEqual([]);
    await deliver("repo", HELD, titled(HELD, 20, "Oil the astrolabe"));
  }
});

it("answers a token for one repository no more of another's than of a word nobody wrote", async () => {
  await deliver("repo", SHUT, titled(SHUT, 21, "Wind the clepsydra"));
  await agentOf([A.person], "octo-org/shut#21");
  expect(await ids(owner, "clepsydra")).toHaveLength(1);
  const one = await person(A.person, {
    id: "t2",
    repos: [HELD],
    scopes: { issues: "read", pull_requests: "read" },
    refs: null,
    paths: null,
    expiresAt: null,
    agentsOrg: null,
  });
  expect(await answer("GET", pathOf("clepsydra"), one)).toEqual(
    await answer("GET", pathOf("wordnobodywrote"), one),
  );
});

it("goes by the title an issue has, whatever order it's told in, and by none once its repository has gone", async () => {
  await deliver("repo", HELD, titled(HELD, 22, "Tune the theorbo"));
  const id = await agentOf([MINE], "octo-org/held#22");
  const older = titled(HELD, 22, "Tune the sackbut");
  await deliver("repo", HELD, {
    ...older,
    entry: { ...older.entry, updatedAt: 0 },
  });
  expect(await ids(mine, "theorbo")).toEqual([id]);
  expect(await ids(mine, "sackbut")).toEqual([]);
  await inOrg((sql) => {
    sql.exec("DELETE FROM reviews WHERE repo_id = ? AND number = 22", HELD);
    AskedForSql.retitle(sql, HELD, null);
    const held = (from: string): number =>
      sql.exec(from + " LIKE '%theorbo%'").toArray().length;
    expect(held("SELECT 1 FROM job_words WHERE asked")).toBe(0);
    expect(held("SELECT 1 FROM job WHERE title")).toBe(0);
  });
});

it("puts the best first before it cuts: the most words, then whoever was asked last", async () => {
  const two = await agentOf([MINE], "Weave a baldric and a gonfalon");
  const news = [];
  for (let i = 0; i < 4; i++)
    news.unshift(await agentOf([MINE], "Weave a gonfalon"));
  expect(await ids(mine, "baldric gonfalon marzipan", 3)).toEqual([
    two,
    ...news.slice(0, 2),
  ]);
  await deliver("account", two, goalOf(two, "Weave a gonfalon again"));
  expect(await ids(mine, "gonfalon", 3)).toEqual([two, ...news.slice(0, 2)]);
});

it("says that goals have only some of the words by those the reader may read, and hidden ones change no order", async () => {
  const one = await agentOf([MINE], "Count the narwhals");
  const two = await agentOf([MINE], "Count the narwhals and the obelisks");
  const three = await agentOf([MINE], "Draw a narwhal beside an obelisk");
  const some = await said(mine, "narwhal obelisk marzipan");
  expect(foundIn(some)).toMatchObject({ more: false, some: true });
  expect(foundIn(some).agents.map((a) => a.accountId)).toEqual([
    three,
    two,
    one,
  ]);
  const all = await said(mine, "narwhal obelisk");
  expect(foundIn(all).some).toBeUndefined();
  // A colleague's has all three, and then a great many have one of them.
  await agentOf([THEIRS], "A narwhal, an obelisk and marzipan");
  for (let i = 0; i < 12; i++) await agentOf([THEIRS], "One obelisk more");
  expect(await said(mine, "narwhal obelisk marzipan")).toBe(some);
  expect(await said(mine, "narwhal obelisk")).toBe(all);
  // Nor do they take the places, or say that there's more.
  const only = await said(mine, "obelisk", 2);
  expect(foundIn(only)).toMatchObject({ more: false });
  expect(foundIn(only).agents.map((a) => a.accountId)).toEqual([three, two]);
  expect(foundIn(await said(mine, "narwhal", 2))).toMatchObject({ more: true });
});

it("follows a goal that's replaced or cleared, an agent that's handed on, and one that's retired", async () => {
  const id = await agentOf([MINE], "Sort the wampum");
  await deliver("account", id, goalOf(id, "Sort the pemmican"));
  expect(await ids(mine, "wampum")).toEqual([]);
  expect(await ids(mine, "pemmican")).toEqual([id]);
  await deliver("account", id, chainOf(id, [THEIRS]));
  expect(await ids(mine, "pemmican")).toEqual([]);
  expect(await ids(theirs, "pemmican")).toEqual([id]);
  await deliver("account", id, goalOf(id, "Sort the pemmican", "cleared"));
  expect(await ids(theirs, "pemmican")).toEqual([]);
  await deliver("account", id, goalOf(id, "Sort the pemmican"));
  expect(await ids(theirs, "pemmican")).toEqual([id]);
  await deliver("account", id, { type: "account/retired", accountId: id });
  expect(await ids(theirs, "pemmican")).toEqual([]);
  expect(await ids(owner, "pemmican")).toEqual([]);
});

it("fills itself from the goals an owner's agents have as it writes them after", async () => {
  await agentOf([MINE, A.person], "Fill the cistern");
  await agentOf([MINE], "octo-org/held#99");
  await agentOf([MINE], "octo-org/held#7: only the ricasso's half");
  await agentOf([MINE], "docs/how/to#3");
  const kept = (sql: DurableObjectState["storage"]["sql"]) => ({
    entries: sql
      .exec(
        "SELECT j.account_id, w.asked, w.who FROM job_words w JOIN job j ON j.id = w.rowid WHERE j.now = 1 ORDER BY 1",
      )
      .toArray(),
    jobs: sql
      .exec(
        "SELECT account_id, set_at, set_by, words, repo_id, number, title, state, claim, called, said_id FROM job WHERE now = 1 ORDER BY account_id",
      )
      .toArray(),
  });
  await inOrg((sql) => {
    const written = kept(sql);
    expect(written.entries.length).toBeGreaterThan(10);
    for (const table of ["job", "job_words"]) sql.exec("DROP TABLE " + table);
    sql.exec(tables);
    // Left from a goal before, where a release that didn't write this ran in between.
    sql.exec(
      "INSERT INTO asked_for_issue (account_id, repo_id, number, title, named) SELECT account_id, 1, 1, 'Another goal', 'octo-org/held#1' " +
        "FROM agent_listing WHERE goal_sentence = 'Fill the cistern'",
    );
    sql.exec(jobs);
    sql.exec(doneBySetter);
    sql.exec(leftBySetter);
    sql.exec(openBySetter);
    expect(kept(sql)).toEqual(written);
    // The tables of the release before go in the one after, and leave this as it was.
    sql.exec(oldGone);
    expect(
      sql
        .exec("SELECT name FROM sqlite_master WHERE name LIKE 'asked_for%'")
        .toArray(),
    ).toEqual([]);
    expect(kept(sql)).toEqual(written);
  });
});

/** An agent asked `first`, then `then`: what stood while it had the first is `during`. */
async function movedOn(
  chain: readonly number[],
  first: string,
  then: string,
  during: Readonly<Record<string, unknown>> = {},
): Promise<{ readonly id: number; readonly setAt: number }> {
  const id = await agentOf(chain, "Stand by");
  const goal = goalOf(id, first);
  await deliver("account", id, goal, now(goal, during), goalOf(id, then));
  return { id, setAt: Number(goal["setAt"]) };
}

it("finds a job its agent has moved on from, with what came of it, and never as its present one", async () => {
  // Answered after it was asked.
  const call = { ...doneBy("Renewed until June."), at: asked + 50 };
  const { id, setAt } = await movedOn(
    [MINE],
    "Renew the insurance on the barge",
    "Paint the railings",
    { state: "done", lastCall: call },
  );
  const found = foundIn(await saidAll(mine, "insurance"));
  expect(found.agents).toEqual([]);
  expect(found.earlier).toEqual({
    more: false,
    jobs: [
      {
        accountId: id,
        setAt,
        setBy: A.person,
        words: "Renew the insurance on the barge",
        title: null,
        ended: "done",
        retired: false,
        claim: null,
        called: call,
        said: null,
      },
    ],
  });
  // Asked for only the agents' present jobs, it says nothing of those before.
  expect(foundIn(await said(mine, "insurance")).earlier).toBeUndefined();
  // Its present one leads, and the earlier one is beside it.
  const at = await agentOf([MINE], "Ask about the insurance again");
  const both = foundIn(await saidAll(mine, "insurance"));
  expect(both.agents.map((a) => a.accountId)).toEqual([at]);
  expect(both.earlier?.jobs.map((j) => j.accountId)).toEqual([id]);
});

it("says how each earlier job ended: replaced, taken away, or its agent retired first", async () => {
  const endings = async (q: string) =>
    (foundIn(await saidAll(mine, q)).earlier?.jobs ?? []).map((j) => [
      j.accountId,
      j.ended,
      j.retired,
    ]);
  const one = await movedOn([MINE], "Caulk the coracle", "Something else");
  expect(await endings("coracle")).toEqual([[one.id, "replaced", false]]);
  const two = await agentOf([MINE], "Caulk the dinghy");
  await deliver("account", two, goalOf(two, "Caulk the dinghy", "cleared"));
  expect((await endings("dinghy"))[0]).toEqual([two, "taken-away", false]);
  const three = await movedOn([MINE], "Caulk the skiff", "Caulk the punt");
  await deliver("account", three.id, {
    type: "account/retired",
    accountId: three.id,
  });
  expect(await endings("punt")).toEqual([[three.id, "retired", true]]);
  expect(await endings("skiff")).toEqual([[three.id, "replaced", true]]);
  // Nobody else learns of any of them, retired or not.
  for (const q of ["coracle", "dinghy", "punt", "skiff"])
    expect(await saidAll(theirs, q), q).toBe(
      await saidAll(theirs, "wordnobodywrote"),
    );
  expect(await earlierOf(owner, "punt")).toHaveLength(1);
});

it("says what an agent last said during each goal it had, to whoever may read what it says, and nothing of it to anybody else", async () => {
  const id = await agentOf([MINE], "Scrape the transom");
  const first = asked;
  const says = (text: string, at: number) =>
    inOrg((sql) => {
      sql.exec(
        "INSERT INTO status (at, agent_id, text) VALUES (?, ?, ?)",
        at,
        id,
        text,
      );
    });
  await says("Half of it is bare.", first);
  await says("It's bare. It needs two coats.", first);
  await deliver("account", id, goalOf(id, "Paint the transom"));
  const second = asked;
  await deliver("account", id, goalOf(id, "Rest"));
  const third = asked;
  await says("Resting.", third);
  const during = (of: number, from = first, to = third) =>
    `/agents/goals?of=${String(of)}&from=${String(from)}&to=${String(to)}`;
  const heard = async (seal: string, path = during(id)): Promise<unknown> => {
    const { status, text } = await answer("GET", path, seal);
    expect(status, text).toBe(200);
    return JSON.parse(text);
  };
  const all = {
    said: [{ setAt: first, at: first, text: "It's bare. It needs two coats." }],
  };
  // Nothing said during the second, and the goal it has now is the list's to say.
  expect(await heard(mine)).toEqual(all);
  expect(await heard(owner)).toEqual(all);
  expect(await heard(mine, during(id, second))).toEqual({ said: [] });
  // Nor through a token that doesn't read an agent's words, whoever holds it.
  for (const [repos, scopes] of [
    ["all", { issues: "read" }],
    [[HELD], { issues: "read", pull_requests: "read" }],
  ] as const) {
    const token = await person(MINE, {
      id: "t5",
      repos,
      scopes,
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    });
    expect(await heard(token)).toEqual({ said: [] });
  }
  // An agent of somebody else's answers as one that isn't here does.
  expect(await heard(theirs)).toEqual({ said: [] });
  expect(await heard(theirs, during(987_654))).toEqual({ said: [] });
  const outside = await person(A.stranger);
  expect((await answer("GET", during(id), outside)).status).toBe(404);
  expect((await answer("GET", "/agents/goals?of=1&from=x", mine)).status).toBe(
    422,
  );
  await deliver("account", id, { type: "account/retired", accountId: id });
  expect(await heard(mine)).toEqual({
    said: [{ setAt: third, at: third, text: "Resting." }, ...all.said],
  });
  await deliver("account", id, chainOf(id, [THEIRS]));
  expect(await heard(mine)).toEqual({ said: [] });
  await inOrg((sql) => {
    sql.exec("UPDATE status SET removed_at = 1 WHERE agent_id = ?", id);
  });
  expect(await heard(theirs)).toEqual({ said: [] });
});

it("finds an earlier job for whoever answers for its agent now, and no more for whoever did", async () => {
  const { id } = await movedOn([MINE], "Gild the binnacle", "Rest");
  const nothing = await saidAll(theirs, "wordnobodywrote");
  expect(await saidAll(theirs, "binnacle")).toBe(nothing);
  await deliver("account", id, chainOf(id, [THEIRS]));
  expect(await saidAll(mine, "binnacle")).toBe(
    await saidAll(mine, "wordnobodywrote"),
  );
  expect(await earlierOf(theirs, "binnacle")).toEqual([
    [id, "Gild the binnacle"],
  ]);
  const narrow = await person(THEIRS, {
    id: "t3",
    repos: "all",
    scopes: { issues: "read" },
    refs: null,
    paths: null,
    expiresAt: null,
    agentsOrg: null,
  });
  expect(await saidAll(narrow, "binnacle")).toBe(nothing);
  // Retired, it's still theirs; its account deleted, it's nobody's, and kept nowhere.
  await deliver("account", id, { type: "account/retired", accountId: id });
  expect(await earlierOf(theirs, "binnacle")).toHaveLength(1);
  await deliver("account", id, { type: "account/deleted", accountId: id });
  expect(await saidAll(owner, "binnacle")).toBe(
    await saidAll(owner, "wordnobodywrote"),
  );
  await inOrg((sql) => {
    for (const from of [
      "SELECT 1 FROM job WHERE words",
      "SELECT 1 FROM job_words WHERE asked",
    ])
      expect(sql.exec(from + " LIKE '%binnacle%'").toArray()).toEqual([]);
  });
});

it("answers a lead for the agents below it, and for no other", async () => {
  const lead = await agentOf([MINE], "Lead the refit");
  await deliver("account", lead, {
    type: "account/standing",
    accountId: lead,
    version: 1,
    state: "live",
    stopped: null,
    given: null,
  });
  // An agent of an org is inside it while an owner has made it a member (tenant-auth.ts, isInside).
  await inOrg((sql) => {
    sql.exec(
      "INSERT OR REPLACE INTO members (account_id, role) VALUES (?, 'member')",
      lead,
    );
  });
  const { id } = await movedOn([MINE, lead], "Varnish the transom", "Rest");
  await movedOn([MINE], "Varnish the taffrail", "Rest");
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "agent",
      id: lead,
      login: "octo-org/a" + String(lead),
      owner: A.org,
      chain: [MINE],
      token: null,
      credential: { kind: "signed-in" },
      session: null,
      grantVersion: 1,
    },
  });
  expect(await earlierOf(seal, "varnish")).toEqual([
    [id, "Varnish the transom"],
  ]);
  expect(await saidAll(seal, "taffrail")).toBe(
    await saidAll(seal, "wordnobodywrote"),
  );
});

it("answers a token for one repository no more of an earlier job in another", async () => {
  await deliver("repo", SHUT, titled(SHUT, 44, "Caulk the garboard"));
  await movedOn([A.person], "octo-org/shut#44", "Rest");
  expect(await earlierOf(owner, "garboard")).toHaveLength(1);
  const one = await person(A.person, {
    id: "t4",
    repos: [HELD],
    scopes: { issues: "read", pull_requests: "read" },
    refs: null,
    paths: null,
    expiresAt: null,
    agentsOrg: null,
  });
  expect(await answer("GET", pathOf("garboard", 30, 10), one)).toEqual(
    await answer("GET", pathOf("wordnobodywrote", 30, 10), one),
  );
});

it("finds a goal that begins with an issue by its own words, and its row says them", async () => {
  const id = await agentOf([MINE], "octo-org/shut#12 mend the fairlead");
  expect(foundIn(await said(mine, "fairlead")).agents).toMatchObject([
    {
      accountId: id,
      held: { sentence: "octo-org/shut#12 mend the fairlead" },
    },
  ]);
});

it("lets a hidden earlier job change nothing: not what's found, its order, how many, or whether it's only some", async () => {
  await movedOn([MINE], "Tar the gunwale", "a");
  await movedOn([MINE], "Tar the gunwale and the thwart", "b");
  const answers = () =>
    Promise.all(
      [
        ["gunwale", 1],
        ["gunwale thwart", 10],
        ["gunwale thwart zarf", 10],
        ["thwart", 1],
      ].map(([q, n]) => saidAll(mine, String(q), Number(n))),
    );
  const before = await answers();
  expect(foundIn(before[0] ?? "").earlier?.more).toBe(true);
  expect(foundIn(before[2] ?? "")).toMatchObject({ some: true });
  expect(foundIn(before[3] ?? "").earlier?.more).toBe(false);
  await movedOn([THEIRS], "A zarf for the gunwale and the thwart", "c");
  for (let i = 0; i < 5; i++)
    await movedOn([THEIRS], "One thwart more", "Another thwart");
  // On an issue of a repository this reader can't open, by their own agent.
  await deliver("repo", SHUT, titled(SHUT, 40, "Zarf, gunwale, thwart"));
  await movedOn([MINE], "octo-org/shut#40", "d");
  expect(await answers()).toEqual(before);
});

it("follows an earlier job's issue as its repository is today", async () => {
  await deliver("repo", HELD, titled(HELD, 41, "Splice the hawser"));
  const { id } = await movedOn([MINE], "octo-org/held#41", "e");
  expect(await earlierOf(mine, "hawser")).toEqual([[id, "Splice the hawser"]]);
  const role = (sql: DurableObjectState["storage"]["sql"], on: boolean) => {
    if (on)
      sql.exec(
        "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'read')",
        HELD,
        MINE,
      );
    else
      sql.exec(
        "DELETE FROM access WHERE repo_id = ? AND account_id = ?",
        HELD,
        MINE,
      );
  };
  await inOrg((sql) => {
    role(sql, false);
  });
  expect(await saidAll(mine, "hawser")).toBe(
    await saidAll(mine, "wordnobodywrote"),
  );
  await inOrg((sql) => {
    role(sql, true);
  });
  await deliver("repo", HELD, {
    type: "review/removed",
    repoId: HELD,
    number: 41,
    purged: true,
  });
  expect(await earlierOf(mine, "hawser")).toEqual([]);
});

it("finds a word past the first line, and says the goal whole", async () => {
  const whole =
    "Look after the pier.\n" + "And more. ".repeat(60) + "Order the shackles.";
  const id = await agentOf([MINE], "Stand by");
  await deliver(
    "account",
    id,
    now(goalOf(id, "Look after the pier."), { words: whole }),
  );
  const found = foundIn(await said(mine, "shackles"));
  expect(found.agents.map((a) => a.accountId)).toEqual([id]);
  expect(found.whole).toEqual({ [String(id)]: whole });
  await deliver("account", id, goalOf(id, "Rest"));
  expect(await earlierOf(mine, "shackles")).toEqual([[id, whole]]);
});

it("says a job asked again in nearly the same words once, the later one", async () => {
  const words = (day: string) =>
    "Send the harbor's newsletter to everybody who signed up by " + day;
  const { id } = await movedOn([MINE], words("Monday"), words("Friday"));
  const found = foundIn(await saidAll(mine, "newsletter"));
  expect(found.agents.map((a) => a.accountId)).toEqual([id]);
  expect(found.earlier?.jobs).toEqual([]);
  // What only the first said still finds it.
  expect(await earlierOf(mine, "newsletter monday")).toEqual([
    [id, words("Monday")],
  ]);
});

const toldAgain = (
  accountId: number,
  goals: readonly (readonly [number, string])[],
  [after, until]: readonly [number, number] = [0, 1e12],
): Promise<void> =>
  send("PUT", "/agents/goals", replication, {
    accountId,
    after,
    until,
    goals: goals.map(([setAt, words]) => ({
      setAt,
      setBy: A.person,
      words,
      state: "done",
      claim: null,
      called: null,
    })),
  });

it("takes an agent's goals told again: the ones it lacked, the same twice, and none that aren't so any more", async () => {
  const { id, setAt } = await movedOn([MINE], "Dredge the sluice", "Rest now");
  const present = asked;
  const all = [
    [present, "Rest now"],
    [setAt, "Dredge the sluice"],
    [20, "Chart the shoals"],
  ] as const;
  const rows = (): Promise<unknown> =>
    runInDurableObject(org, (_i: TenantDomain, state: DurableObjectState) =>
      state.storage.sql
        .exec("SELECT * FROM job WHERE account_id = ? ORDER BY id", id)
        .toArray(),
    );
  await toldAgain(id, all);
  expect(await earlierOf(mine, "shoals")).toEqual([[id, "Chart the shoals"]]);
  expect(await ids(mine, "rest now")).toContain(id);
  const once = await rows();
  await toldAgain(id, all);
  expect(await rows()).toEqual(once);
  // Its account went back to before the sluice: only what's in the stretch told goes.
  await toldAgain(id, [[20, "Chart the shoals"]], [0, setAt - 1]);
  expect(await earlierOf(mine, "sluice")).toHaveLength(1);
  await toldAgain(id, [[present, "Rest now"]], [setAt - 1, 1e12]);
  expect(await earlierOf(mine, "sluice")).toEqual([]);
  expect(await earlierOf(mine, "shoals")).toHaveLength(1);
  // Only its account tells it, and only of an agent that's homed here.
  const body = { accountId: id, after: 0, until: 9, goals: [] };
  expect(
    (await answer("PUT", "/agents/goals", owner, body)).status,
  ).toBeGreaterThanOrEqual(400);
  expect(
    (
      await answer("PUT", "/agents/goals", replication, {
        ...body,
        accountId: FIRST + 999_999,
      })
    ).status,
  ).toBe(404);
});

it("mends a goal's issue as it's told again, where it was cleared or its repository wasn't known", async () => {
  await deliver("repo", HELD, titled(HELD, 71, "Reseat the thole pins"));
  const id = await agentOf([MINE], "Stand by");
  const goal = goalOf(id, "octo-org/held#71", "cleared");
  await deliver("account", id, goal);
  const setAt = Number(goal["setAt"]);
  // As the migration has it, from a list that kept no issue for a goal that was cleared.
  await inOrg((sql) => {
    sql.exec(
      "UPDATE job SET repo_id = NULL, number = NULL, title = NULL WHERE account_id = ? AND set_at = ?",
      id,
      setAt,
    );
    sql.exec(
      "DELETE FROM job_words WHERE rowid = (SELECT id FROM job WHERE account_id = ? AND set_at = ?)",
      id,
      setAt,
    );
  });
  expect(await earlierOf(mine, "thole")).toEqual([]);
  await toldAgain(id, [[setAt, "octo-org/held#71"]], [setAt - 1, 1e12]);
  expect(await earlierOf(mine, "thole")).toEqual([
    [id, "Reseat the thole pins"],
  ]);
});

it("told again after a release that kept none of it, an agent has the goal it has, and each issue its title", async () => {
  await deliver("repo", HELD, titled(HELD, 72, "Reeve the topping lift"));
  const id = await agentOf([MINE], "octo-org/held#72");
  const first = asked;
  await deliver("account", id, goalOf(id, "Swig the halyard"));
  const second = asked;
  // What that release did, which wrote the list and not this: another goal, and the issue's title.
  await inOrg((sql) => {
    sql.exec(
      "DELETE FROM job_words WHERE rowid = (SELECT id FROM job WHERE account_id = ? AND set_at = ?)",
      id,
      second,
    );
    sql.exec("DELETE FROM job WHERE account_id = ? AND set_at = ?", id, second);
    sql.exec(
      "UPDATE job SET now = 1, title = 'An old title' WHERE account_id = ?",
      id,
    );
    sql.exec(
      "UPDATE job_words SET asked = 'An old title', who = 'xnow' || substr(who, 5) WHERE rowid = (SELECT id FROM job WHERE account_id = ?)",
      id,
    );
  });
  await toldAgain(id, [
    [second, "Swig the halyard"],
    [first, "octo-org/held#72"],
  ]);
  expect(await ids(mine, "halyard")).toEqual([id]);
  expect(await earlierOf(mine, "halyard")).toEqual([]);
  expect(await ids(mine, "topping lift")).toEqual([]);
  expect(await earlierOf(mine, "topping lift")).toEqual([
    [id, "Reeve the topping lift"],
  ]);
  expect(await saidAll(mine, "old title")).toBe(
    await saidAll(mine, "wordnobodywrote"),
  );
});

it("says what the agent last said while it had the job, until that's taken back", async () => {
  const id = await agentOf([MINE], "Stand by");
  const goal = goalOf(id, "Count the oars");
  await deliver("account", id, goal);
  const say = (at: number, text: string) =>
    inOrg((sql) => {
      sql.exec(
        "INSERT INTO status (at, agent_id, text) VALUES (?, ?, ?)",
        at,
        id,
        text,
      );
    });
  await say(Number(goal["setAt"]), "Nine oars, one cracked.");
  await deliver("account", id, goalOf(id, "Rest"));
  await say(asked + 1, "Resting.");
  const saidOf = async () =>
    foundIn(await saidAll(mine, "oars")).earlier?.jobs[0]?.said?.text;
  expect(await saidOf()).toBe("Nine oars, one cracked.");
  // The same from a copy made again.
  await inOrg((sql) => {
    sql.exec("UPDATE job SET said_id = NULL");
  });
  await toldAgain(id, [
    [asked, "Rest"],
    [Number(goal["setAt"]), "Count the oars"],
  ]);
  expect(await saidOf()).toBe("Nine oars, one cracked.");
  await inOrg((sql) => {
    sql.exec(
      "UPDATE status SET text = '', removed_at = 1, removed_by = 1 WHERE text LIKE 'Nine%'",
    );
  });
  expect(await saidOf()).toBeUndefined();
});

/** What Home is answered of what `seal`'s reader asked for themselves that was called done since `since`. */
async function homeOf(seal: string, since = 0): Promise<AskedFor.DoneJobs> {
  const quarter = Math.floor(Date.now() / 900_000) * 900_000;
  const days = [quarter - 86_400_000, quarter + 900_000].join(",");
  const { status, text } = await answer(
    "GET",
    `/agents/home?at=${days}&month=${days}&since=${String(since)}`,
    seal,
  );
  expect(status, text).toBe(200);
  return (JSON.parse(text) as Listing.Home).askedFor;
}

it("tells Home what the reader asked for themselves that's done, whichever agent had it, and nothing that somebody else asked (githost#1154)", async () => {
  const before = Date.now() - 60_000;
  const called = (
    minutes: number,
    more: Readonly<Record<string, unknown>> = {},
  ) => ({ ...doneBy(""), at: before + minutes, ...more });
  const finish = async (
    words: string,
    call: Readonly<Record<string, unknown>>,
    changed: Readonly<Record<string, unknown>> = {},
  ): Promise<number> => {
    const id = await agentOf([MINE], "Rest");
    await deliver(
      "account",
      id,
      now(goalOf(id, words, "done"), { lastCall: call, ...changed }),
    );
    return id;
  };
  const merged = await finish(
    "Put the hours on the boats page",
    called(1, { pull: { repo: "octo-org/held", number: 9 } }),
  );
  const shown = await finish(
    "Count the ropes",
    called(2, {
      evidence: [
        { kind: "comment", ref: "octo-org/held#3" },
        { kind: "commit", ref: "octo-org/held@" + "e".repeat(40) },
      ],
    }),
  );
  // Somebody else's, and one that's sent back: neither is theirs to find done.
  await finish("Paint the shed", called(3), { setBy: MINE });
  await finish("Mend the net", called(4, { verdict: "not_yet" }), {
    state: "working",
  });
  // Its agent has another job since, and has retired.
  await deliver("account", merged, goalOf(merged, "Sweep the quay"));
  await deliver("account", merged, {
    type: "account/retired",
    accountId: merged,
    at: before + 5,
  });
  const { jobs, more } = await homeOf(owner, before);
  expect(more).toBe(false);
  expect(jobs.map((j) => [j.accountId, j.words, j.at, j.shown])).toEqual([
    [
      shown,
      "Count the ropes",
      before + 2,
      { kind: "commit", ref: "octo-org/held@" + "e".repeat(40) },
    ],
    [
      merged,
      "Put the hours on the boats page",
      before + 1,
      { kind: "pull_request", ref: "octo-org/held#9" },
    ],
  ]);
  // Read again since, a week's are still there, and none from before that (githost#1130).
  expect((await homeOf(owner, Date.now())).jobs).toHaveLength(2);
  await finish("Tar the hull", {
    ...doneBy(""),
    at: Date.now() - 8 * 86_400_000,
  });
  expect((await homeOf(owner, Date.now())).jobs).toHaveLength(2);
  // One that's an issue goes by its title. A token for some of the repositories is told nothing of any of it.
  await deliver("repo", SHUT, titled(SHUT, 61, "Wind the orrery"));
  await finish("octo-org/shut#61", called(6));
  expect((await homeOf(owner, before)).jobs[0]?.issue).toEqual({
    repoId: SHUT,
    number: 61,
    title: "Wind the orrery",
  });
  const one = await person(A.person, {
    id: "t3",
    repos: [HELD],
    scopes: { issues: "read", pull_requests: "read" },
    refs: null,
    paths: null,
    expiresAt: null,
    agentsOrg: null,
  });
  const quarter = Math.floor(Date.now() / 900_000) * 900_000;
  const days = [quarter - 86_400_000, quarter].join(",");
  const { status, text } = await answer(
    "GET",
    `/agents/home?at=${days}&month=${days}&since=${String(before)}`,
    one,
  );
  expect(status, text).toBe(403);
  expect(text).not.toContain("orrery");
});

it("tells Home what the reader asked for that ended without being done, and how, so none drops out without a word (githost#1130)", async () => {
  const at = Date.now() - 60_000;
  const by = (
    id: number,
    words: string,
    minutes: number,
    more: Readonly<Record<string, unknown>> = {},
  ) => now(goalOf(id, words), { setAt: at + minutes, ...more });
  const ended = async (
    words: string,
    then: string | null,
    during: Readonly<Record<string, unknown>> = {},
    n = 1,
  ): Promise<number> => {
    const id = await agentOf([MINE], "Rest");
    await deliver("account", id, by(id, words, n, during));
    if (then !== null) await deliver("account", id, by(id, then, n + 20));
    return id;
  };
  const other = await ended("Rig the ferry's lamps", "Coil the hawser");
  // Whoever leads its agent gave it something else, which they didn't ask for.
  const byLead = await agentOf([MINE], "Rest");
  await deliver("account", byLead, by(byLead, "Weigh the spare chain", 4));
  await deliver(
    "account",
    byLead,
    by(byLead, "Oil the capstan", 24, { setBy: MINE }),
  );
  const claimed = await ended(
    "Chart the sandbank",
    "Coil the other hawser",
    { state: "says_done" },
    2,
  );
  const gone = await ended("Splice the anchor rope", null, {}, 3);
  await deliver("account", gone, {
    type: "account/retired",
    accountId: gone,
    at: at + 10,
  });
  const mine = await ended("Tar the old hull", null, {}, 5);
  await deliver("account", mine, {
    type: "account/retired",
    accountId: mine,
    at: at + 11,
    by: A.person,
  });
  // A word mended is the same request, still at work; and somebody else's is theirs.
  await ended("Scrub the slipway steps today", "Scrub the slipway steps");
  await ended("Paint the buoy", "Oil the winch", { setBy: MINE });
  const { left } = await homeOf(owner, Date.now());
  const mineOf = (left ?? []).filter((j) =>
    [other, claimed, gone, byLead, mine].includes(j.accountId),
  );
  expect(
    mineOf.map((j) => [j.accountId, j.words, j.ended, j.claimed, j.byYou]),
  ).toEqual([
    // Retired by whoever asked, it went as they wanted (githost#1165).
    [mine, "Tar the old hull", "retired", false, true],
    [byLead, "Weigh the spare chain", "replaced", false, undefined],
    [gone, "Splice the anchor rope", "retired", false, undefined],
    [claimed, "Chart the sandbank", "replaced", true, true],
    [other, "Rig the ferry's lamps", "replaced", false, true],
  ]);
  expect((left ?? []).map((j) => j.words).join()).not.toMatch(/slipway|buoy/);
  await inOrg((sql) => {
    const plan = sql
      .exec<{ detail: string }>(
        "EXPLAIN QUERY PLAN SELECT id FROM job j INDEXED BY job_left_by WHERE set_by < 1073741824 AND now = 0 " +
          "AND state <> 'done' AND set_by = ? AND set_at > ? ORDER BY set_at DESC LIMIT ?",
        1,
        1,
        1,
      )
      .toArray()
      .map((r) => r.detail)
      .join();
    expect(plan).toContain("job_left_by");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});

it("reads a few rows for those too, however many there are (githost#1130)", async () => {
  const none = await ownRowsOf(org, () => homeOf(owner, Date.now()));
  const team = await Promise.all(
    Array.from({ length: 12 }, () => agentOf([MINE], "Rest")),
  );
  const from = Date.now() - 3_600_000;
  await inOrg((sql) => {
    sql.exec(
      "INSERT INTO job (id, account_id, set_at, set_by, words, now, state) " +
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) " +
        "SELECT (?1 + i) * 512 + 400, ?2 + (i % 12), ?1 + i, ?3, 'Task number ' || i || ' of ' || (i * 7), 0, 'idle' FROM n",
      from,
      Math.min(...team),
      A.person,
    );
  });
  const { left, more } = await homeOf(owner, Date.now());
  expect(left?.length).toBeLessThanOrEqual(10);
  expect(more).toBe(true);
  const all = await ownRowsOf(org, () => homeOf(owner, Date.now()));
  console.log("LEFT JOBS", JSON.stringify({ none, all }));
  expect(all.read - none.read).toBeLessThanOrEqual(AskedForOps.LEFT_ROWS);
  // Retired, each is asked for one row more: who retired it (githost#1165).
  for (const accountId of team)
    await deliver("account", accountId, {
      type: "account/retired",
      accountId,
      at: Date.now(),
      by: A.person,
    });
  const { left: now } = await homeOf(owner, Date.now());
  const theirs = (now ?? []).filter((j) => team.includes(j.accountId));
  expect(theirs.length).toBeGreaterThan(0);
  expect(theirs.map((j) => [j.ended, j.byYou])).toEqual(
    theirs.map(() => ["retired", true]),
  );
  const after = await ownRowsOf(org, () => homeOf(owner, Date.now()));
  console.log("LEFT JOBS, RETIRED", JSON.stringify(after));
  expect(after.read - none.read).toBeLessThanOrEqual(AskedForOps.LEFT_ROWS);
  expect(all.written).toBe(0);
});

it("reads a few rows for that, by its index, however many they've asked for (githost#1154)", async () => {
  const before = Date.now() - 30_000;
  const cost = (): Promise<{ read: number; written: number }> =>
    ownRowsOf(org, () => homeOf(owner, before));
  const none = await cost();
  const team = await Promise.all(
    Array.from({ length: 12 }, () => agentOf([MINE, THEIRS], "Rest")),
  );
  const many = 6_000;
  await inOrg((sql) => {
    sql.exec(
      "INSERT INTO job (id, account_id, set_at, set_by, words, now, state, called) " +
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1) " +
        "SELECT (3000000 + i) * 512, ?2 + (i % 12), 3000000 + i, ?3, 'Job ' || i, 0, 'done', " +
        "json_object('verdict', 'done', 'by', ?3, 'at', CAST(?4 AS INTEGER) + i, 'reason', '', 'evidence', json('[]')) FROM n",
      many,
      Math.min(...team),
      A.person,
      before,
    );
    const plan = sql
      .exec<{ detail: string }>(
        "EXPLAIN QUERY PLAN SELECT id FROM job j INDEXED BY job_done_by WHERE state = 'done' AND set_by = ? " +
          "AND json_extract(called, '$.at') > ? ORDER BY json_extract(called, '$.at') DESC LIMIT ?",
        1,
        1,
        1,
      )
      .toArray()
      .map((r) => r.detail)
      .join();
    expect(plan).toContain("job_done_by");
    expect(plan).not.toContain("TEMP B-TREE");
  });
  const { jobs, more } = await homeOf(owner, before);
  expect(jobs.map((j) => j.words)).toEqual(
    Array.from({ length: 30 }, (_, i) => "Job " + String(many - i)),
  );
  expect(more).toBe(true);
  const all = await cost();
  console.log("DONE JOBS", JSON.stringify({ none, all }));
  expect(all.read - none.read).toBeLessThanOrEqual(AskedForOps.DONE_ROWS);
  expect(all.written).toBe(0);
});

it("costs what it declares with thousands of earlier jobs, and a handover what its agent had", async () => {
  // As many as a busy organization's agents have had, all but a member's three somebody else's.
  const few = await Promise.all(
    [1, 2, 3].map(() => movedOn([MINE], "Weigh the tungsten here", "Rest")),
  );
  const busy = await agentOf([THEIRS], "Rest");
  const many = 6_000;
  await inOrg((sql) => {
    sql.exec(
      "INSERT INTO job (id, account_id, set_at, set_by, words, now, state) " +
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) " +
        "SELECT (1000000 + i) * 512, ? + (i % 6), 1000000 + i, ?, 'Weigh the tungsten, feldspar and gypsum, and list ' || i, 0, 'done' FROM n",
      many,
      busy,
      A.person,
    );
    sql.exec(
      "INSERT INTO job_words (rowid, asked, who) SELECT id, words, 'xwas c' || account_id || ' c' || ? FROM job WHERE set_at BETWEEN 1000001 AND 1000000 + ?",
      THEIRS,
      many,
    );
  });
  const most = declared(TENANT_ROUTES, "GET", "/agents/asked-for").read;
  for (const [who, seal] of [
    ["owner", owner],
    ["member", mine],
    ["colleague", theirs],
  ] as const)
    for (const q of [
      "tungsten",
      "tungsten feldspar gypsum weigh list here marzipan barge",
      "wordnobodywrote",
    ]) {
      const at = performance.now();
      const cost = await ownRowsOf(org, () => saidAll(seal, q));
      console.log(
        "EARLIER",
        who,
        q,
        JSON.stringify(cost),
        Math.round(performance.now() - at) + "ms",
      );
      expect(cost.read, who + " " + q).toBeLessThanOrEqual(most);
    }
  expect(
    new Set((await earlierOf(mine, "tungsten")).map(([id]) => id)),
  ).toEqual(new Set(few.map((f) => f.id)));
  // 1,000 jobs of one agent, handed on.
  const at = performance.now();
  const handed = await ownRowsOf(org, () =>
    deliver("account", busy, chainOf(busy, [MINE])),
  );
  console.log(
    "HANDED ON 1,000",
    JSON.stringify(handed),
    Math.round(performance.now() - at) + "ms",
  );
  expect(await earlierOf(mine, "feldspar", 100)).toHaveLength(100);
}, 60_000);

it("costs what it declares, however many agents have the words", async () => {
  for (let i = 0; i < 540; i++)
    await agentOf(
      [MINE],
      "Weigh tungsten, feldspar, gypsum, basalt, jasper, onyx and beryl",
    );
  const most = declared(TENANT_ROUTES, "GET", "/agents/asked-for").read;
  for (const [who, seal] of [
    ["owner", owner],
    ["member", mine],
    ["colleague", theirs],
  ] as const) {
    const all = await ownRowsOf(org, () => said(seal, "tungsten", 100));
    const some = await ownRowsOf(org, () =>
      said(
        seal,
        "tungsten feldspar gypsum basalt jasper onyx beryl marzipan",
        100,
      ),
    );
    const none = await ownRowsOf(org, () => said(seal, "wordnobodywrote"));
    console.log("ASKED FOR", who, JSON.stringify({ all, some, none }));
    expect(all.read).toBeLessThanOrEqual(most);
    expect(some.read).toBeLessThanOrEqual(most);
    expect(none.read).toBeLessThanOrEqual(100);
  }
}, 60_000);

it("says who's at work on what's about a failing branch, and to whoever may not know, what it says when nobody is", async () => {
  const checks = (on: number | null, assigned: readonly number[] = []) => ({
    type: "repo/checks",
    repoId: HELD,
    checks: {
      state: "failing",
      since: 5,
      commit: "a".repeat(40),
      check: { name: "test", url: null, run: 7 },
      newer: null,
      on:
        on === null
          ? null
          : {
              number: on,
              title: "It fails",
              isPull: false,
              ...(assigned.length === 0 ? {} : { assigned }),
            },
      last: {
        commit: "a".repeat(40),
        at: 5,
        url: null,
        run: 7,
        workflow: 3,
        byHand: "Nightly",
        again: "no",
      },
    },
  });
  const byName = async (seal: string): Promise<string> => {
    const { status, text } = await answer(
      "POST",
      "/directory/repos/by-name",
      seal,
      { names: ["held"] },
    );
    expect(status, text).toBe(200);
    return text;
  };
  const working = async (seal: string): Promise<unknown> =>
    (
      JSON.parse(await byName(seal)) as {
        repos: { working?: { accountId: number }[] }[];
      }
    ).repos.map((r) => r.working?.map((a) => a.accountId));
  const assignedTo = async (seal: string): Promise<unknown> =>
    (
      JSON.parse(await byName(seal)) as {
        repos: { assigned?: { accountId: number; login: string }[] }[];
      }
    ).repos.map((r) => r.assigned);
  /** Its session is up, on `issue`, or it has none. */
  const run = (accountId: number, issue: string | null) =>
    inOrg((sql) => {
      sql.exec(
        "UPDATE agent_listing SET run_state = ?, goal = ? WHERE account_id = ?",
        issue === null ? "none" : "running",
        issue,
        accountId,
      );
    });
  const token = (
    id: number,
    repos: "all" | readonly number[],
    scopes: Readonly<Record<string, "read">>,
  ) =>
    person(id, {
      id: "t9",
      repos,
      scopes: { metadata: "read", checks: "read", ...scopes },
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    });
  const lead = await agentOf([MINE], "Lead the repairs");
  const helper = await agentOf([MINE, lead], "Stand by");
  // A colleague who reads the repository and answers for none of them; and somebody outside who has a role on it.
  await inOrg((sql) => {
    for (const id of [THEIRS, A.stranger])
      sql.exec(
        "INSERT OR REPLACE INTO access (repo_id, account_id, role) VALUES (?, ?, 'read')",
        HELD,
        id,
      );
    sql.exec("UPDATE repos SET visibility = 'public' WHERE repo_id = ?", HELD);
  });
  await deliver("repo", HELD, titled(HELD, 23, "It fails"), checks(23));
  const leadSeal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "agent",
      id: lead,
      login: "octo-org/a" + String(lead),
      owner: A.org,
      chain: [MINE],
      token: null,
      credential: { kind: "signed-in" },
      session: null,
      grantVersion: 1,
    },
  });
  await deliver("account", lead, {
    type: "account/standing",
    accountId: lead,
    version: 1,
    state: "live",
    stopped: null,
    given: null,
  });
  await inOrg((sql) => {
    sql.exec(
      "INSERT OR REPLACE INTO members (account_id, role) VALUES (?, 'member')",
      lead,
    );
  });
  const words = { issues: "read", pull_requests: "read" } as const;
  const others = {
    colleague: theirs,
    outside: await person(A.stranger),
    visitor: await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "resolve", anonymous: true },
    }),
    "a token without pull requests": await token(MINE, "all", {
      issues: "read",
    }),
    "a token for one repository": await token(MINE, [HELD], words),
  };
  const before = new Map<string, string>();
  for (const [who, seal] of Object.entries(others))
    before.set(who, await byName(seal));
  expect(await working(mine)).toEqual([undefined]);

  // Its workflow can be started by hand, which is said to whoever could.
  expect(await byName(owner)).toContain('"byHand":"Nightly"');
  expect(before.get("visitor")).toContain('"byHand":null');
  // A token that can't read Actions isn't told a workflow's name by this either, whoever holds it.
  expect(await byName(await token(A.person, "all", words))).toContain(
    '"byHand":null',
  );
  expect(
    await byName(await token(A.person, "all", { ...words, actions: "read" })),
  ).toContain('"byHand":"Nightly"');

  // Given to it, whatever it's on: said to the same readers as who's at work, and nothing to any other, not an id.
  await deliver("repo", HELD, checks(23, [helper, MINE]));
  for (const [who, seal] of Object.entries({ person: mine, owner }))
    expect(await assignedTo(seal), who).toMatchObject([
      [{ accountId: helper }],
    ]);
  for (const [who, seal] of Object.entries(others))
    expect(await byName(seal), who).toBe(before.get(who));

  // In words of its own, as a lead asks: the issue is beside them.
  const goal = goalOf(helper, "Get main passing again");
  await deliver("account", helper, goal);
  // It has the goal and no session: nobody is at work on it.
  expect(await working(mine)).toEqual([undefined]);
  await run(helper, "Octo-Org/held#23");
  for (const [who, seal] of Object.entries({
    person: mine,
    owner,
    "its lead": leadSeal,
    "a token for all of it": await token(MINE, "all", words),
  }))
    expect(await working(seal), who).toEqual([[helper]]);
  // At work on it, that's said in its place.
  expect(await assignedTo(mine)).toEqual([undefined]);
  await deliver("repo", HELD, checks(23));
  for (const [who, seal] of Object.entries(others))
    expect(await byName(seal), who).toBe(before.get(who));
  expect(before.get("visitor")).toContain('"state":"failing"');

  // Whatever stops it, or ends the job, it isn't on it.
  for (const [column, value] of [
    ["stopped_at", 5],
    ["exhausted_at", 5],
    ["needs", "stuck"],
  ] as const) {
    const set = (to: string | number | null) =>
      inOrg((sql) => {
        sql.exec(
          `UPDATE agent_listing SET ${column} = ? WHERE account_id = ?`,
          to,
          helper,
        );
      });
    await set(value);
    expect(await working(mine), column).toEqual([undefined]);
    await set(null);
  }
  expect(await working(mine)).toEqual([[helper]]);
  await deliver("account", helper, now(goal, { state: "says_done" }));
  expect(await working(mine)).toEqual([undefined]);
  await deliver("account", helper, goalOf(helper, "Something else"));
  await run(helper, "octo-org/held#24");
  expect(await working(mine)).toEqual([undefined]);

  // Assigned to three, and nobody at work: within it too.
  const three = [helper];
  while (three.length < 3)
    three.push(await agentOf([MINE], "octo-org/held#24"));
  await deliver("repo", HELD, checks(23, three));
  expect(await assignedTo(mine)).toEqual([
    [expect.anything(), expect.anything(), expect.anything()],
  ]);
  const given = await ownRowsOf(org, () => byName(mine));
  await deliver("repo", HELD, checks(23));
  const nobody = await ownRowsOf(org, () => byName(mine));
  // Six rows each. With the ten looked at first, and none of them named, that's within the 100 for one branch.
  expect(given.read - nobody.read).toBeLessThanOrEqual(3 * 6);

  // Many at it, and more that were: three are named, within what the route declares.
  for (let i = 0; i < 25; i++) {
    const id = await agentOf([MINE], "octo-org/held#23");
    await run(id, "octo-org/held#23");
  }
  expect(await working(mine)).toEqual([
    [expect.any(Number), expect.any(Number), expect.any(Number)],
  ]);
  for (const seal of [mine, theirs, owner]) {
    const used = await ownRowsOf(org, () => byName(seal));
    console.log("WHO IS ON IT", JSON.stringify(used));
    // One name, and one failing branch of the three it may look at.
    expect(used.read).toBeLessThanOrEqual(10 + 14 + 100);
  }
  await inOrg((sql) => {
    sql.exec("UPDATE repos SET visibility = 'private' WHERE repo_id = ?", HELD);
    sql.exec(
      "DELETE FROM access WHERE account_id IN (?, ?)",
      THEIRS,
      A.stranger,
    );
  });
}, 30_000);

type List = AskedFor.OwnQuery["list"];

/** One page of what the owner asked for, as the page with all of it reads them. */
async function ownPage(
  seal: string,
  list: List,
  limit: number,
  before?: AskedFor.Place,
): Promise<AskedFor.OwnPage> {
  const at = before?.at ?? null;
  const { status, text } = await answer(
    "GET",
    `/agents/asked?list=${list}&limit=${String(limit)}` +
      (before === undefined ? "" : `&before=${String(before.id)}`) +
      (at === null ? "" : `&at=${String(at)}`),
    seal,
  );
  expect(status, text).toBe(200);
  return JSON.parse(text) as AskedFor.OwnPage;
}

/** Page after page, to the end. */
async function allOwn(
  seal: string,
  list: List,
  limit: number,
  pages = 40,
): Promise<readonly AskedFor.Own[]> {
  const all: AskedFor.Own[] = [];
  let next: AskedFor.Place | undefined;
  for (let i = 0; i < pages; i++) {
    const page = await ownPage(seal, list, limit, next);
    all.push(...page.jobs);
    if (page.next === null) return all;
    next = page.next;
  }
  throw new Error("it didn't end");
}

it("pages through all somebody asked for, losing none, whatever shares a moment, has none, or can't be read (githost#1169)", async () => {
  // A member who has asked for little: the owner has thousands by now.
  const mine = await person(MINE);
  const on = await agentOf([MINE], "Rest");
  const over = await agentOf([MINE], "Rest");
  const at = Date.now() - 40 * 86_400_000;
  await inOrg((sql) => {
    const put = (
      n: number,
      words: string,
      state: string,
      called: string | null,
      repo: number | null = null,
    ): void => {
      sql.exec(
        "INSERT INTO job (id, account_id, set_at, set_by, words, repo_id, number, title, now, state, called) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
        at * 512 + n,
        n % 2 === 0 ? on : over,
        at + n,
        MINE,
        words,
        repo,
        repo === null ? null : 7,
        repo === null ? null : words,
        state,
        called,
      );
    };
    for (let n = 0; n < 7; n++)
      put(n, `Open ${"abcdefg"[n] ?? ""}`, "idle", null);
    // Four done in one millisecond, and two that nobody knows the moment of.
    for (let n = 10; n < 14; n++)
      put(
        n,
        `Done ${String(n)}`,
        "done",
        JSON.stringify({
          verdict: "done",
          by: MINE,
          at,
          reason: "",
          evidence: [],
        }),
      );
    for (let n = 14; n < 16; n++) put(n, `Undated ${String(n)}`, "done", null);
  });
  const words = (jobs: readonly AskedFor.Own[], start: string) =>
    jobs.map((j) => j.words).filter((w) => w.startsWith(start));
  for (const limit of [50, 3, 1]) {
    const done = await allOwn(mine, "done", limit, 200);
    expect(words(done, "Done")).toEqual([
      "Done 13",
      "Done 12",
      "Done 11",
      "Done 10",
    ]);
    expect(words(done, "Undated")).toEqual(["Undated 15", "Undated 14"]);
    expect(new Set(done.map((j) => j.place.id)).size).toBe(done.length);
    // Without a moment, they come last.
    expect(done.slice(-2).map((j) => j.words)).toEqual([
      "Undated 15",
      "Undated 14",
    ]);
  }
  const open = await allOwn(mine, "open", 2);
  expect(words(open, "Open")).toEqual(
    ["g", "f", "e", "d", "c", "b", "a"].map((x) => `Open ${x}`),
  );
  // A page of what they may no longer read holds nothing, and says that there's more.
  await inOrg((sql) => {
    sql.exec(
      "UPDATE job SET repo_id = ?, number = 7 WHERE set_by = ? AND words IN ('Open g', 'Open f')",
      SHUT,
      MINE,
    );
  });
  const past = (await allOwn(mine, "open", 50)).findIndex(
    (j) => j.words === "Open e",
  );
  const all = await allOwn(mine, "open", 1);
  expect(all[past]?.words).toBe("Open e");
  expect(words(all, "Open")).toEqual(
    ["e", "d", "c", "b", "a"].map((x) => `Open ${x}`),
  );
  await expect(
    answer("GET", "/agents/asked?list=all", owner),
  ).resolves.toMatchObject({ status: 422 });
  await expect(
    answer("GET", "/agents/asked?list=open&limit=51", owner),
  ).resolves.toMatchObject({ status: 422 });
});

it("answers what isn't done with the agents still on it, and reads a few rows for each, however many there are (githost#1169)", async () => {
  const first = await ownPage(owner, "open", 50);
  const still = first.jobs.filter((j) => j.ended === null);
  expect(new Set(first.agents.map((a) => a.accountId))).toEqual(
    new Set(still.map((j) => j.accountId)),
  );
  expect(first.jobs.map((j) => j.place.id)).toEqual(
    first.jobs.map((j) => j.place.id).toSorted((a, b) => b - a),
  );
  expect(first.jobs.some((j) => j.ended === "done")).toBe(false);
  expect(first.next).not.toBeNull();
  const most = declared(TENANT_ROUTES, "GET", "/agents/asked").read;
  for (const list of ["open", "done"] as const) {
    const cost = await ownRowsOf(org, () => ownPage(owner, list, 50));
    expect(cost.read, JSON.stringify([list, cost])).toBeLessThanOrEqual(most);
  }
  // Nobody else hears of them: a member asks for their own, and has none.
  const theirs = await ownPage(await person(THEIRS), "open", 50);
  expect(
    theirs.jobs.every(
      (j) => !first.jobs.some((f) => f.place.id === j.place.id),
    ),
  ).toBe(true);
  // By the index, with nothing to sort.
  await inOrg((sql) => {
    const plan = JSON.stringify(
      sql
        .exec(
          "EXPLAIN QUERY PLAN SELECT id FROM job j INDEXED BY job_open_by WHERE set_by < 1073741824 AND state <> 'done' " +
            "AND set_by = 1 AND id < 5 ORDER BY id DESC LIMIT 5",
        )
        .toArray(),
    );
    expect(plan).toContain("job_open_by");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});

it("answers what somebody asked for as they started an agent that waits for their own computer, to them alone, until it begins (githost#1169)", async () => {
  const mine = await person(MINE);
  const night = await agentOf([MINE], "Rest");
  const run = (state: string, asks: Readonly<Record<string, unknown>>) =>
    deliver("account", night, {
      type: "account/run",
      accountId: night,
      state,
      since: Date.now(),
      session: "night-1",
      resting: null,
      cause: null,
      last: null,
      asks: null,
      asksAt: null,
      asksOn: null,
      asksRepo: null,
      asksThing: null,
      asksMachine: null,
      asksMachineName: null,
      answered: null,
      answeredAt: null,
      waits: false,
      goal: null,
      stopped: null,
      offline: null,
      ...asks,
    });
  await run("starting", {
    asks: MINE,
    asksAt: Date.now(),
    asksOn: "computer",
    asksThing: "offline",
    asksMachine: "laptop",
    asksMachineName: "Laptop",
    asksLasts: true,
    asksWords: "Build the site tonight",
    waits: true,
  });
  const first = await ownPage(mine, "open", 1);
  expect(first.starts).toMatchObject([
    { accountId: night, asks: { words: "Build the site tonight" } },
  ]);
  expect(first.agents.some((a) => a.accountId === night)).toBe(false);
  // Said once, before all else, and never with what's done or to anybody else.
  expect(first.next).not.toBeNull();
  expect(
    (await ownPage(mine, "open", 1, first.next ?? undefined)).starts,
  ).toEqual([]);
  expect((await ownPage(mine, "done", 1)).starts).toEqual([]);
  expect((await ownPage(owner, "open", 1)).starts).toEqual([]);
  await run("running", {});
  expect((await ownPage(mine, "open", 1)).starts).toEqual([]);
});

it("finds what somebody forgot behind all they put aside themself, on the first page, in a bounded read (githost#1169)", async () => {
  const mine = await person(MINE);
  const busy = await agentOf([MINE], "Rest");
  const quiet = await agentOf([MINE], "Rest");
  const from = Date.now() - 20 * 86_400_000;
  await inOrg((sql) => {
    sql.exec(
      "INSERT INTO job (id, account_id, set_at, set_by, words, now, state) " +
        "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 200) " +
        "SELECT (?1 + i) * 512, CASE i WHEN 0 THEN ?2 ELSE ?3 END, ?1 + i, ?4, " +
        "CASE i WHEN 0 THEN 'The one they forgot' ELSE 'Task number ' || i || ' of ' || (i * 7) END, 0, 'idle' FROM n",
      from,
      quiet,
      busy,
      MINE,
    );
  });
  // From just before the busy agent's last, which nothing took the place of.
  const before = { id: (from + 200) * 512, at: from + 200 };
  let page: AskedFor.OwnPage | undefined;
  const cost = await ownRowsOf(org, async () => {
    page = await ownPage(mine, "open", 50, before);
  });
  const forgot = page?.jobs.at(-1);
  expect(forgot?.words).toBe("The one they forgot");
  expect(forgot?.byYou).toBeUndefined();
  expect(page?.jobs.filter((j) => j.byYou === true)).toHaveLength(199);
  expect(cost.read, JSON.stringify(cost)).toBeLessThanOrEqual(
    declared(TENANT_ROUTES, "GET", "/agents/asked").read,
  );
});

it("puts aside what ended with nobody known to have ended it, and not what somebody else ended (githost#1169)", async () => {
  const mine = await person(MINE);
  const others: Record<string, number> = {};
  for (const name of ["unknown", "theirs", "revoked", "taken"])
    others[name] = await agentOf([MINE], "Rest");
  const idOf = (name: string): number => others[name] ?? 0;
  const from = Date.now() + 60_000;
  await inOrg((sql) => {
    Object.entries(others).forEach(([name, id], i) => {
      const on = name === "revoked" ? 1 : 0;
      sql.exec("DELETE FROM job WHERE account_id = ?", id);
      sql.exec(
        "INSERT INTO job (id, account_id, set_at, set_by, words, now, state) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (from + i) * 512,
        id,
        from + i,
        MINE,
        `Ended: ${name}`,
        on,
        name === "taken" ? "cleared" : on === 1 ? "working" : "idle",
      );
    });
    sql.exec(
      "UPDATE accounts SET retired_at = 5, retired_by = NULL WHERE account_id = ?",
      idOf("unknown"),
    );
    sql.exec(
      "UPDATE accounts SET retired_at = 5, retired_by = ? WHERE account_id = ?",
      THEIRS,
      idOf("theirs"),
    );
    sql.exec(
      "UPDATE accounts SET revoked_at = 5 WHERE account_id = ?",
      idOf("revoked"),
    );
  });
  const { jobs } = await ownPage(mine, "open", 50);
  expect(
    Object.fromEntries(
      jobs
        .filter((j) => j.words.startsWith("Ended: "))
        .map((j) => [j.words.slice(7), [j.ended, j.aside === true]]),
    ),
  ).toEqual({
    unknown: ["retired", true],
    theirs: ["retired", false],
    revoked: [null, true],
    taken: ["taken-away", true],
  });
});

it("reads no more than it declares where fifty are under way among all that were put aside (githost#1169)", async () => {
  const mine = await person(MINE);
  const busy = await agentOf([MINE], "Rest");
  const team = await Promise.all(
    Array.from({ length: 50 }, () => agentOf([MINE], "Rest")),
  );
  const from = Date.now() + 3_600_000;
  await inOrg((sql) => {
    // Three put aside before each that's under way.
    for (let i = 0; i < 200; i++) {
      const under = i % 4 === 0 ? team[i / 4] : undefined;
      if (under !== undefined)
        sql.exec("DELETE FROM job WHERE account_id = ?", under);
      sql.exec(
        "INSERT INTO job (id, account_id, set_at, set_by, words, now, state) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (from + i) * 512,
        under ?? busy,
        from + i,
        MINE,
        `Task number ${String(i)} of ${String(i * 7)}`,
        under === undefined ? 0 : 1,
        under === undefined ? "idle" : "working",
      );
    }
    // Which takes the place of the busy agent's last.
    sql.exec(
      "INSERT INTO job (id, account_id, set_at, set_by, words, now, state) VALUES (?, ?, ?, ?, 'And rest', 0, 'done')",
      (from + 300) * 512,
      busy,
      from + 300,
      MINE,
    );
  });
  let page: AskedFor.OwnPage | undefined;
  const cost = await ownRowsOf(org, async () => {
    page = await ownPage(mine, "open", 50);
  });
  expect(page?.agents).toHaveLength(50);
  expect(page?.jobs).toHaveLength(200);
  expect(cost.read, JSON.stringify(cost)).toBeLessThanOrEqual(
    declared(TENANT_ROUTES, "GET", "/agents/asked").read,
  );
});
