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
import type * as AskedFor from "../src/tenant/asked-for/asked-for.ts";
import * as AskedForSql from "../src/tenant/asked-for/asked-for-sql.ts";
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

const pathOf = (q: string, limit = 30): string =>
  "/agents/asked-for?" +
  new URLSearchParams({ q, limit: String(limit) }).toString();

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
  expect(foundIn(nothing)).toEqual({ agents: [], more: false });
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
    expect(held("SELECT 1 FROM asked_for WHERE asked")).toBe(0);
    expect(held("SELECT 1 FROM asked_for_issue WHERE title")).toBe(0);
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
      .exec("SELECT rowid AS id, asked, chain FROM asked_for ORDER BY rowid")
      .toArray(),
    issues: sql
      .exec("SELECT * FROM asked_for_issue ORDER BY account_id")
      .toArray(),
  });
  await inOrg((sql) => {
    const written = kept(sql);
    expect(written.entries.length).toBeGreaterThan(10);
    sql.exec("DROP TABLE asked_for");
    sql.exec("DROP TABLE asked_for_issue");
    sql.exec(tables);
    expect(kept(sql)).toEqual(written);
  });
});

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
