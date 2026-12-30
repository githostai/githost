// How a person's agents stand (githost#157): the Tenant that lists an agent works out whose move it is and tells
// that person's own Tenant, whole, however many organizations they have agents in. So Home can say "none of your
// agents is stuck" and mean all of them.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { CAUSES, causeRow } from "@githost/lib/causes";
import type { Principal } from "@githost/lib/claims";
import { creatorPath } from "@githost/lib/creator-path";
import { goalMessageId } from "@githost/lib/inbound";
import { UNHEARD_LATE_MS } from "@githost/lib/unheard";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as InboxClient from "../src/inbox/inbox-client.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import * as ListingSql from "../src/tenant/listing/listing-sql.ts";
import { policies } from "../src/tenant/needs/needs-actor.ts";
import * as NeedsOps from "../src/tenant/needs/needs-ops.ts";
import * as Needs from "../src/tenant/needs/needs.ts";
import * as Listing from "../src/tenant/listing/listing.ts";
import type * as Reviews from "../src/tenant/reviews/reviews.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { applyDirectory } from "./directory.ts";
import { ACCOUNTS } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const { person: ADA, stranger: BO, org: ORG } = ACCOUNTS;
const LEAD = 2 ** 40 + 10;
const WORKER = 2 ** 40 + 11;
const OTHER = 2 ** 40 + 12;

const stub = (tenant: number) =>
  env.TenantDomain.getByName("t" + String(tenant));

const service = (purpose: string): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

const seal = (
  id: number,
  /** With a token limited to these repositories and permissions; null: none, so all that's theirs. */
  limits: {
    readonly repos: "all" | readonly number[];
    readonly scopes: Readonly<Record<string, "read">>;
  } | null = null,
): Promise<string> => {
  const sub: Principal = {
    kind: "user",
    id,
    login: "u" + String(id),
    owner: null,
    chain: [],
    token:
      limits === null
        ? null
        : {
            id: "t1",
            repos: limits.repos,
            scopes: limits.scopes,
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: null,
  };
  return testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
};

async function call(
  tenant: number,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<unknown> {
  const res = await stub(tenant).fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} ${String(res.status)} ${text}`);
  return text === "" ? null : JSON.parse(text);
}

/** Each account's stream so far. */
const seqs = new Map<string, number>();

type Said = Ingest.StreamEvent extends infer E
  ? E extends Ingest.StreamEvent
    ? Omit<E, "seq" | "at" | "accountId"> & { readonly at?: number }
    : never
  : never;

async function say(
  tenant: number,
  id: number,
  ...said: readonly Said[]
): Promise<void> {
  const key = `${String(tenant)}/${String(id)}`;
  const events = said.map((e) => {
    const seq = (seqs.get(key) ?? 0) + 1;
    seqs.set(key, seq);
    return { ...e, seq, at: e.at ?? seq, accountId: id };
  });
  await call(
    tenant,
    "POST",
    "/replication/deliver",
    await service("replication"),
    { stream: { kind: "account", id }, events },
  );
}

const run = (over: Partial<Ingest.AccountRunEvent> = {}): Said => ({
  type: "account/run",
  state: "asleep",
  since: 5,
  session: "s1",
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
  waits: true,
  goal: null,
  stopped: null,
  offline: null,
  ...over,
});
const stoppedBy = (
  cause: string,
  about = "account:1",
  until: number | null = null,
  of: number | null = null,
  since = 7,
): Said => {
  const [kind, id = ""] = about.split(":");
  return run({
    stopped: {
      cause,
      about: kind === "runner" ? { kind, id, of } : { kind: "account", id },
      since,
      until,
    },
  });
};
let version = 0;
const stands = (by: string | null): Said => ({
  type: "account/standing",
  version: ++version,
  state: "live",
  stopped: by === null ? null : { at: 9, by, why: "" },
  given: null,
});
const chain = (...ids: number[]): Said => ({
  type: "account/chain",
  chain: ids,
});

const made = (tenant: number, id: number, ...above: number[]): Promise<void> =>
  say(
    tenant,
    id,
    {
      type: "account/created",
      login: "o/a" + String(id - 2 ** 40),
      kind: "Bot",
      ownerId: tenant,
      name: "",
    },
    chain(...above),
  );

/** Each queue run whatever its messages wait for, until none has a telling or a delivery left. */
async function drain(...tenants: number[]): Promise<void> {
  for (const tenant of tenants)
    for (let i = 0; i < 10; i++) {
      const left = await runInDurableObject(
        stub(tenant),
        async (domain: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await domain.alarm();
          return state.storage.sql
            .exec(
              "SELECT 1 FROM actor_queue WHERE type IN ('needs/tell', 'views/deliver')",
            )
            .toArray().length;
        },
      );
      if (left === 0) break;
    }
}

/** What a person's own Tenant says of their agents. */
async function told(id: number): Promise<Needs.Answer> {
  await drain(ORG, ADA, BO);
  return (await call(
    id,
    "GET",
    "/views/needs",
    await seal(id),
  )) as Needs.Answer;
}
const brief = async (id: number) =>
  (await told(id)).standings.flatMap((s) =>
    s.agents.map((a) => [s.sourceId, a.agentId, a.need, a.why, a.lead]),
  );

/** `act` within one Tenant. */
const within = <R>(
  tenant: number,
  act: (state: DurableObjectState, domain: TenantDomain) => R,
): Promise<R> =>
  runInDurableObject(stub(tenant), (domain: TenantDomain, state) =>
    act(state, domain),
  );

/** Since when a list says an agent has stopped with its goal not done; null: it doesn't. */
const idleOn = (
  tenant: number,
  agent: number,
): Promise<number | null | undefined> =>
  within(
    tenant,
    ({ storage }) => ListingSql.select(storage.sql, agent)?.held?.idleSince,
  );

/** What `act` reads, in rows. */
function rowsRead(sql: SqlStorage, act: (on: SqlStorage) => void): number {
  const cursors: { rowsRead: number }[] = [];
  act(
    new Proxy(sql, {
      get: (at, key) =>
        key === "exec"
          ? (query: string, ...bound: unknown[]) => {
              const cursor = at.exec(query, ...bound);
              cursors.push(cursor);
              return cursor;
            }
          : (Reflect.get(at, key) as unknown),
    }),
  );
  return cursors.reduce((n, c) => n + c.rowsRead, 0);
}

const ORG_ENTITY = { tenantId: ORG, kind: "Organization" } as Parameters<
  typeof NeedsOps.standing
>[1];

const REPO = 71_207;
const MINUTE = 60_000;

/** An agent's pull request in the organization's repository, as its Repo tells of it: ready, unless `over` says otherwise. */
async function pulls(
  number: number,
  author: number,
  waitingOn: Reviews.Pull["waitingOn"],
  at: number,
  over: Partial<Reviews.Pull> & {
    readonly state?: Reviews.Entry["state"];
    readonly updatedAt?: number;
  } = {},
): Promise<void> {
  const { state = "open", updatedAt = at, ...pull } = over;
  const seq = (seqs.get("repo") ?? 0) + 1;
  seqs.set("repo", seq);
  const event: Ingest.StreamEvent = {
    type: "review/upsert",
    seq,
    at,
    entry: {
      repoId: REPO,
      number,
      kind: "pull",
      state,
      title: "Work " + String(number),
      authorId: author,
      authorRelation: null,
      involved: [],
      assignees: [],
      requested: [],
      labelIds: [],
      parent: null,
      blocked: null,
      blocking: null,
      typeId: null,
      milestone: null,
      createdAt: 1,
      updatedAt,
      closedAt: state === "open" ? null : updatedAt,
      mergedAt: state === "merged" ? updatedAt : null,
      comments: 0,
      pull: {
        baseRef: "refs/heads/main",
        draft: false,
        reviewState: "none",
        mergeable: "clean",
        waitingOn,
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        revision: 1,
        verdicts: [],
        failingRequired: [],
        failingUrls: [],
        checks: null,
        ...pull,
      },
      queue: null,
    },
    text: { body: "", comments: "" },
    added: { mentioned: [], commenter: null },
  };
  await call(
    ORG,
    "POST",
    "/replication/deliver",
    await service("replication"),
    { stream: { kind: "repo", id: REPO }, events: [event] },
  );
}

/** `act` on the organization's tables, as somebody's act: the audit log's triggers want one. */
const audited = (act: (sql: SqlStorage) => void): Promise<void> =>
  within(ORG, ({ storage }) => {
    AuditSql.act(storage, { actor: Audit.NOBODY, now: 1 }, () => {
      act(storage.sql);
    });
  });

/** The organization's repository, with a role for each of `roles`. */
const repoWith = (roles: Readonly<Record<number, string>>): Promise<void> =>
  audited((sql) => {
    sql.exec(
      "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at) VALUES (?, 'changes', ?, 'private', 1, 1, 1)",
      REPO,
      ORG,
    );
    for (const [id, role] of Object.entries(roles))
      sql.exec(
        "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, ?)",
        REPO,
        Number(id),
        role,
      );
  });

/** Of the organization's changes, what `id`'s own Tenant was told waits for them: those to merge, and those that stand still. */
async function changesTold(id: number): Promise<string> {
  const { changes } =
    (await told(id)).standings.find((s) => s.sourceId === ORG) ?? {};
  return [
    ...(changes?.toMerge ?? []).map(
      (c) => String(c.number) + (c.conflicts === undefined ? "" : "!"),
    ),
    ...(changes?.still ?? []).map((c) => `${String(c.number)} ${c.waits}`),
  ].join(", ");
}

describe("how a person's agents stand", () => {
  beforeEach(async () => {
    seqs.clear();
    await applyDirectory(env.directory);
    for (const [id, kind] of [
      [ADA, "User"],
      [BO, "User"],
      [ORG, "Organization"],
    ] as const) {
      await call(id, "DELETE", "/", await service("delete"));
      await call(id, "POST", "/", await service("construct"), {
        tenantId: id,
        kind,
        firstOwner: kind === "User" ? null : BO,
      });
    }
  });

  it("tells the person at the head, in an organization they don't own, and takes it back when it's over", async () => {
    await made(ORG, WORKER, ADA);
    await say(ORG, WORKER, stoppedBy("key-refused"));
    expect(await told(ADA)).toEqual({
      standings: [
        {
          sourceId: ORG,
          agents: [
            {
              agentId: WORKER,
              need: "stuck",
              why: "key-refused",
              since: 7,
              until: null,
              lead: null,
              working: null,
              startedBy: null,
              on: null,
              message: null,
              others: 0,
            },
          ],
          groups: [
            {
              need: "stuck",
              cause: "key-refused",
              count: 1,
              since: 7,
              firstUntil: null,
              lastUntil: null,
              about: null,
              lead: null,
              runner: null,
            },
          ],
          more: false,
        },
      ],
    });
    // The organization's owner didn't make it, and doesn't hear.
    expect(await told(BO)).toEqual({ standings: [] });
    await say(ORG, WORKER, run({ state: "running" }));
    expect(await told(ADA)).toEqual({ standings: [] });
  });

  it("tells the person whose agent opened it of a finished change in an organization's repository, and takes it back once it's moved (githost#1207)", async () => {
    await made(ORG, WORKER, ADA);
    await made(ORG, LEAD, ADA);
    await made(ORG, OTHER, BO);
    await repoWith({ [ADA]: "write", [BO]: "write" });
    const approved = { reviewState: "approved" as const };
    const merger = { kind: "merger" as const, accounts: [LEAD] };
    const now = Date.now();
    await pulls(1, WORKER, merger, now - 11 * MINUTE, approved);
    // It's one person's to hear of, and by ids alone.
    expect(await changesTold(ADA)).toBe("1");
    expect(await changesTold(BO)).toBe("");
    expect((await told(ADA)).standings[0]?.changes).toEqual({
      toMerge: [
        {
          agentId: WORKER,
          repoId: REPO,
          number: 1,
          since: now - 11 * MINUTE,
          approvers: [LEAD],
        },
      ],
      still: [],
      stillMore: 0,
    });
    // It conflicts since with what went in first: its agent's for a while, and then theirs.
    const conflicting = { ...approved, mergeable: "conflicting" as const };
    const author = { kind: "author" as const, accounts: [WORKER] };
    await pulls(1, WORKER, author, now - 2 * MINUTE, conflicting);
    expect(await changesTold(ADA)).toBe("");
    await pulls(1, WORKER, merger, now - 2 * MINUTE + 1, approved);
    await pulls(1, WORKER, author, now - 11 * MINUTE, {
      ...conflicting,
      updatedAt: now,
    });
    expect(await changesTold(ADA)).toBe("1!");
    // Somebody else merged it.
    await pulls(1, WORKER, { kind: "nobody", accounts: [] }, now, {
      state: "merged",
    });
    expect(await told(ADA)).toEqual({ standings: [] });
  });

  it("says to a limited token only of what it may read (githost#1207)", async () => {
    await made(ORG, WORKER, ADA);
    await made(ORG, LEAD, ADA);
    await repoWith({ [ADA]: "write" });
    const now = Date.now();
    await pulls(
      1,
      WORKER,
      { kind: "merger", accounts: [LEAD] },
      now - 11 * MINUTE,
      { reviewState: "approved" },
    );
    for (const number of [2, 3, 4, 5])
      await pulls(
        number,
        WORKER,
        { kind: "reviewers", accounts: [LEAD] },
        now - Listing.STILL_MS - number * MINUTE,
      );
    await say(
      ORG,
      WORKER,
      run({
        asks: ADA,
        asksAt: 5,
        asksOn: "mention",
        asksRepo: REPO,
        asksThing: "issue/9",
      }),
    );
    const whole = (await told(ADA)).standings[0];
    expect(whole?.changes?.toMerge.map((c) => c.number)).toEqual([1]);
    expect(whole?.changes?.still).toHaveLength(3);
    expect(whole?.changes?.stillMore).toBe(1);
    expect(whole?.agents[0]?.on).toEqual({ repoId: REPO, thing: "issue/9" });
    const both = { issues: "read", pull_requests: "read" } as const;
    const limited = async (
      repos: "all" | readonly number[],
      scopes: Readonly<Record<string, "read">>,
    ) =>
      (
        (await call(
          ADA,
          "GET",
          "/views/needs",
          await seal(ADA, { repos, scopes }),
        )) as Needs.Answer
      ).standings[0];
    // This repository's, and all that it needs: which more there are isn't known, so none is said.
    const here = await limited([REPO], both);
    expect(here?.changes).toEqual({ ...whole?.changes, stillMore: 0 });
    expect(here?.agents).toEqual(whole?.agents);
    // Another repository's, and one that may not read pull requests: that the agent asks is still theirs to hear.
    for (const less of [
      await limited([REPO + 1], both),
      await limited("all", { issues: "read" }),
    ]) {
      expect(less?.changes).toBeUndefined();
      expect(less?.agents).toEqual([{ ...whole?.agents[0], on: null }]);
    }
  });

  it("tells of an organization's change that nobody has moved for an hour, while whoever it waits for isn't at work (githost#1207)", async () => {
    await made(ORG, WORKER, ADA);
    await made(ORG, LEAD, ADA);
    await repoWith({ [ADA]: "write" });
    await say(ORG, LEAD, run({ state: "running" }));
    const now = Date.now();
    const asked = { kind: "reviewers" as const, accounts: [LEAD] };
    await pulls(2, WORKER, asked, now - Listing.STILL_MS - MINUTE);
    await within(ORG, ({ storage: { sql } }) => {
      sql.exec(
        "INSERT INTO review_people (repo_id, number, account_id, roles, waiting_since) VALUES (?, 2, ?, 2, ?)",
        REPO,
        LEAD,
        now - Listing.STILL_MS - MINUTE,
      );
    });
    expect(await changesTold(ADA)).toBe("");
    // Nothing happens to the change: the agent it waits for stops, and later goes on.
    await say(ORG, LEAD, run({ state: "asleep" }));
    expect(await changesTold(ADA)).toBe("2 review");
    await say(ORG, LEAD, run({ state: "running" }));
    expect(await changesTold(ADA)).toBe("");
    // A word on it is something happening.
    await say(ORG, LEAD, run({ state: "asleep" }));
    await pulls(2, WORKER, asked, now - Listing.STILL_MS - MINUTE, {
      updatedAt: now,
    });
    expect(await changesTold(ADA)).toBe("");
  });

  it("wakes to tell of a change as it has waited long enough, though nothing happens, and once however many wait (githost#1207)", async () => {
    await made(ORG, WORKER, ADA);
    await repoWith({ [ADA]: "write" });
    const now = Date.now();
    const due = (at: number) =>
      within(
        ORG,
        ({ storage: { sql } }) =>
          NeedsOps.standing(sql, ORG_ENTITY, ADA, at).later,
      );
    expect(await due(now)).toBeNull();
    const merger = { kind: "merger" as const, accounts: [OTHER] };
    await pulls(1, WORKER, merger, now, { reviewState: "approved" });
    await pulls(3, WORKER, merger, now + 5, { reviewState: "approved" });
    for (const [at, next] of [
      [now + 1, now + Listing.TO_MERGE_AT_REST_MS],
      [now + 2 * MINUTE, now + Listing.TO_MEND_MS],
      [now + 6 * MINUTE, now + Listing.TO_MERGE_MS],
      [now + 11 * MINUTE, now + Listing.STILL_MS],
      [now + 61 * MINUTE, null],
    ] as const)
      expect(await due(at)).toBe(next);
    await drain(ORG);
    // Told now, nothing is theirs yet; and the next look is waiting.
    await pulls(1, WORKER, merger, now, {
      reviewState: "approved",
      updatedAt: now + 1,
    });
    await within(ORG, async (state, domain) => {
      const { sql } = state.storage;
      sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'needs/tell'",
      );
      await domain.alarm();
      const next = sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = 'needs/tell'",
        )
        .toArray();
      expect(next).toHaveLength(1);
      expect(next[0]?.scheduled).toBeCloseTo(
        now + Listing.TO_MERGE_AT_REST_MS,
        -4,
      );
    });
  });

  it("knows whom a person's own agent answers to from its role, tells nobody without one, and keeps it past a retirement (githost#1207)", async () => {
    const now = Date.now();
    const merger = { kind: "merger" as const, accounts: [LEAD] };
    const approved = { reviewState: "approved" as const };
    const long = now - 11 * MINUTE;
    await repoWith({ [ADA]: "write" });
    // Of a person's own account, which this organization keeps no chain of.
    await audited((sql) => {
      sql.exec(
        "INSERT INTO access (repo_id, account_id, role, creator_path) VALUES (?, ?, 'write', ?)",
        REPO,
        OTHER,
        creatorPath(ADA, [ADA], OTHER, (id) => id >= 2 ** 30),
      );
    });
    await pulls(1, OTHER, merger, long, approved);
    expect(await changesTold(ADA)).toBe("1");
    // Nobody knows whose this one is.
    await pulls(4, WORKER + 900, merger, long, approved);
    // And Bo has no role there, though the agent is theirs.
    await made(ORG, WORKER, BO);
    await pulls(5, WORKER, merger, long, approved);
    expect(await changesTold(BO)).toBe("");
    expect(await changesTold(ADA)).toBe("1");
    // The agent is done and retires. Its change still waits.
    await made(ORG, LEAD, ADA);
    await pulls(6, LEAD, merger, long + 1, approved);
    await within(ORG, ({ storage: { sql } }) => {
      ListingSql.remove(sql, LEAD);
      sql.exec("UPDATE accounts SET chain = NULL WHERE account_id = ?", LEAD);
    });
    await pulls(6, LEAD, merger, long + 1, { ...approved, updatedAt: now });
    expect(await changesTold(ADA)).toBe("6, 1");
    // The repository goes, and every change in it.
    await within(ORG, (state) => {
      NeedsOps.leaving({ sql: state.storage.sql }, REPO);
      state.storage.sql.exec("DELETE FROM reviews");
    });
    expect(await told(ADA)).toEqual({ standings: [] });
  });

  it("tells whoever takes an agent over of its finished changes, and no longer whoever had it (githost#1207)", async () => {
    const merger = { kind: "merger" as const, accounts: [LEAD] };
    const approved = { reviewState: "approved" as const };
    await made(ORG, WORKER, ADA);
    await repoWith({ [ADA]: "write", [BO]: "write" });
    await pulls(1, WORKER, merger, Date.now() - 11 * MINUTE, approved);
    expect(await changesTold(ADA)).toBe("1");
    expect(await changesTold(BO)).toBe("");
    // The agent above it is Bo's now, and it hears of its own chain.
    await say(ORG, WORKER, chain(LEAD, BO));
    expect(await changesTold(BO)).toBe("1");
    expect(await changesTold(ADA)).toBe("");
    // A chain that can't be read, or that names nobody, takes it from no one.
    await say(ORG, WORKER, { type: "account/chain", chain: "unreadable" });
    await say(ORG, WORKER, chain());
    expect(await changesTold(BO)).toBe("1");
  });

  it("fills in whom each open change answers to, and tells them, where it was opened before that was kept (githost#1207)", async () => {
    await made(ORG, WORKER, ADA);
    await repoWith({ [ADA]: "write" });
    const long = Date.now() - 11 * MINUTE;
    await pulls(1, WORKER, { kind: "merger", accounts: [LEAD] }, long, {
      reviewState: "approved",
    });
    await within(ORG, (state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE reviews SET author_head = NULL");
      sql.exec("DELETE FROM actor_queue");
      const fill = NeedsOps.migrations[0];
      if (fill === undefined || !("run" in fill)) throw new Error("no fill");
      fill.run(state.storage);
    });
    expect(await changesTold(ADA)).toBe("1");
    // Run again, as after going back a release: it tells somebody whose own Tenant kept nothing of it meanwhile.
    await within(ADA, ({ storage: { sql } }) => {
      sql.exec("DELETE FROM needs_told");
    });
    expect(await changesTold(ADA)).toBe("");
    await within(ORG, (state) => {
      const fill = NeedsOps.migrations[0];
      if (fill !== undefined && "run" in fill) fill.run(state.storage);
    });
    expect(await changesTold(ADA)).toBe("1");
  });

  it("reads what it was told of changes, and nothing that isn't that", () => {
    const change = { agentId: WORKER, repoId: REPO, number: 1, since: 5 };
    const word = (changes: unknown) =>
      Needs.standingOf({ agents: [], groups: [], more: false, changes });
    const good = {
      toMerge: [{ ...change, approvers: [LEAD], conflicts: "asked" }],
      still: [
        { ...change, waits: "review", on: [] },
        {
          ...change,
          waits: "author",
          on: [],
          inConflict: true,
          sentBack: true,
        },
      ],
      stillMore: 2,
    };
    expect(word(good)?.changes).toEqual(good);
    expect(word(undefined)).toEqual({ agents: [], groups: [], more: false });
    for (const bad of [
      null,
      { ...good, stillMore: -1 },
      { ...good, toMerge: [{ ...change }] },
      { ...good, still: [{ ...change, waits: "lunch", on: [] }] },
      {
        ...good,
        still: [{ ...change, waits: "author", on: [], sentBack: 1 }],
      },
      { ...good, toMerge: Array.from({ length: 11 }, () => good.toMerge[0]) },
    ])
      expect(word(bad)).toBeNull();
  });

  it("tells a person of their own agents at their own Tenant", async () => {
    await made(ADA, WORKER, ADA);
    await say(ADA, WORKER, stoppedBy("disk-full", "runner:r1"));
    expect(await brief(ADA)).toEqual([
      [ADA, WORKER, "stuck", "disk-full", null],
    ]);
  });

  it("leaves a lead's move to the lead, unless somebody stopped the lead", async () => {
    await made(ORG, LEAD, ADA);
    await made(ORG, WORKER, LEAD, ADA);
    await say(
      ORG,
      WORKER,
      stoppedBy("budget", `account:${String(LEAD)}`, null, null, Date.now()),
    );
    expect(await brief(ADA)).toEqual([]);
    await say(ORG, LEAD, stands("bo"));
    expect(await brief(ADA)).toEqual([[ORG, WORKER, "stuck", "budget", LEAD]]);
    await say(ORG, LEAD, stands(null));
    expect(await brief(ADA)).toEqual([]);
    // Stuck itself, the lead can't either: both are the person's.
    await say(ORG, LEAD, stoppedBy("no-key"));
    expect(await brief(ADA)).toEqual([
      [ORG, LEAD, "stuck", "no-key", null],
      [ORG, WORKER, "stuck", "budget", LEAD],
    ]);
  });

  it("is a person's where a budget is theirs to fund, or only they can sign in, whoever made the agent", async () => {
    await made(ORG, LEAD, ADA);
    await made(ORG, WORKER, LEAD, ADA);
    await say(ORG, WORKER, stoppedBy("budget", `account:${String(ADA)}`));
    expect(await brief(ADA)).toEqual([[ORG, WORKER, "stuck", "budget", null]]);
    await say(ORG, WORKER, stoppedBy("credential", "runner:r1"));
    expect(await brief(ADA)).toEqual([
      [ORG, WORKER, "stuck", "credential", null],
    ]);
  });

  it("is a retired lead's person's, before its agents' new chains arrive and after", async () => {
    await made(ORG, LEAD, ADA);
    await made(ORG, WORKER, LEAD, ADA);
    await say(
      ORG,
      WORKER,
      stoppedBy("machine-lost", "runner:r1", null, null, Date.now()),
    );
    expect(await brief(ADA)).toEqual([]);
    await say(ORG, LEAD, { type: "account/retired" });
    expect(await brief(ADA)).toEqual([
      [ORG, WORKER, "stuck", "machine-lost", LEAD],
    ]);
    await say(ORG, WORKER, chain(ADA));
    expect(await brief(ADA)).toEqual([
      [ORG, WORKER, "stuck", "machine-lost", null],
    ]);
  });

  it("is nobody's once the agent that asked has retired, at its person's own home", async () => {
    await made(ADA, WORKER, ADA);
    const asks = run({
      state: "running",
      asks: ADA,
      asksAt: 8,
      asksOn: "mention",
    });
    await say(ADA, WORKER, asks);
    expect(await brief(ADA)).toEqual([[ADA, WORKER, "asks", "mention", null]]);
    await say(ADA, WORKER, { type: "account/retired", by: ADA }, asks);
    expect(await brief(ADA)).toEqual([]);
  });

  it("follows an agent that's handed on while a telling is on its way", async () => {
    await made(ORG, WORKER, ADA);
    await say(ORG, WORKER, stoppedBy("no-key"));
    // Not drained: the first telling still waits.
    await say(ORG, WORKER, chain(BO));
    expect(await brief(ADA)).toEqual([]);
    expect(await brief(BO)).toEqual([[ORG, WORKER, "stuck", "no-key", null]]);
    await say(ORG, WORKER, chain(ADA));
    expect(await brief(BO)).toEqual([]);
    expect(await brief(ADA)).toEqual([[ORG, WORKER, "stuck", "no-key", null]]);
  });

  it("tells whoever was asked, though the agent isn't theirs; an organization or a stopped agent asked is the head's", async () => {
    await made(ORG, WORKER, ADA);
    const asks = (who: number): Said =>
      run({ asks: who, asksAt: 8, asksOn: "mention" });
    await say(ORG, WORKER, asks(BO));
    expect(await brief(BO)).toEqual([[ORG, WORKER, "asks", "mention", null]]);
    expect(await brief(ADA)).toEqual([]);
    await say(ORG, WORKER, asks(ORG));
    expect(await brief(BO)).toEqual([]);
    expect(await brief(ADA)).toEqual([[ORG, WORKER, "asks", "mention", null]]);
    await made(ORG, OTHER, BO);
    await say(ORG, WORKER, asks(OTHER));
    expect(await brief(ADA)).toEqual([]);
    // Stopping the one it asked, which answers to somebody else, tells this one's person.
    await say(ORG, OTHER, stands("bo"));
    expect(await brief(ADA)).toEqual([[ORG, WORKER, "asks", "mention", OTHER]]);
  });

  it("counts a goal said done as asking whoever set it", async () => {
    await made(ORG, LEAD, ADA);
    await made(ORG, WORKER, LEAD, ADA);
    const goal = (state: "says_done" | "done", setBy: number): Said => ({
      type: "account/goal",
      state,
      sentence: "Ship it",
      setBy,
      setAt: 3,
      claim: state === "done" ? null : { at: 12, evidence: [] },
      lastCall: null,
      version: 1,
    });
    await say(ORG, WORKER, goal("says_done", LEAD));
    expect(await brief(ADA)).toEqual([]);
    await say(ORG, LEAD, goal("says_done", ADA));
    expect((await told(ADA)).standings[0]?.agents).toEqual([
      {
        agentId: LEAD,
        need: "asks",
        why: Needs.GOAL,
        since: 12,
        until: null,
        lead: null,
        working: false,
        startedBy: null,
        on: null,
        // Githost's own word to her of it, in her Inbox under this id.
        message: goalMessageId(LEAD, 12),
        others: 0,
      },
    ]);
    await say(ORG, LEAD, goal("done", ADA));
    expect(await brief(ADA)).toEqual([]);
  });

  it("counts a goal said done as waiting for whoever set it, whatever its agent had asked another (githost#1152)", async () => {
    await made(ORG, WORKER, ADA);
    await made(ORG, OTHER, ADA);
    const goal = (
      state: "says_done" | "working",
      setBy: number = ADA,
    ): Said => ({
      type: "account/goal",
      state,
      sentence: "Ship it",
      setBy,
      setAt: 3,
      claim: state === "working" ? null : { at: 12, evidence: [] },
      lastCall: null,
      version: 1,
    });
    const asks = (who: number): Said =>
      run({ asks: who, asksAt: 8, asksOn: "message" });
    await say(ORG, OTHER, stands("ada"));
    await say(ORG, WORKER, goal("working"), asks(OTHER));
    expect(await brief(ADA)).toEqual([[ORG, WORKER, "asks", "message", OTHER]]);
    await say(ORG, WORKER, goal("says_done"));
    const done = [[ORG, WORKER, "asks", Needs.GOAL, null]];
    expect(await brief(ADA)).toEqual(done);
    expect((await told(ADA)).standings[0]?.agents[0]?.since).toBe(12);
    // Its next turn's end says again what it had asked.
    await say(ORG, WORKER, asks(OTHER));
    expect(await brief(ADA)).toEqual(done);
    // Nor does it matter that the one it asked set its goal: what that agent has to do is answer the claim.
    await made(ORG, LEAD, ADA);
    await say(ORG, LEAD, stands("ada"));
    await say(ORG, WORKER, goal("says_done", LEAD), asks(LEAD));
    const lead = (await told(ADA)).standings[0]?.agents[0];
    expect([lead?.why, lead?.since, lead?.lead]).toEqual([
      Needs.GOAL,
      12,
      LEAD,
    ]);
    await say(ORG, WORKER, goal("says_done"));
    // What it asked a person is still theirs to answer.
    await say(ORG, WORKER, asks(BO));
    expect(await brief(BO)).toEqual([[ORG, WORKER, "asks", "message", null]]);
    // Sent back, it waits for the other again.
    await say(ORG, WORKER, asks(OTHER), goal("working"));
    expect(await brief(ADA)).toEqual([[ORG, WORKER, "asks", "message", OTHER]]);
  });

  it("says whether one that asked goes on meanwhile, and which agent started it", async () => {
    await made(ORG, LEAD, ADA);
    await made(ORG, WORKER, LEAD, ADA);
    const asks = {
      asks: ADA,
      asksAt: 9,
      asksOn: "mention",
      asksRepo: 31,
      asksThing: "issue/4",
    };
    const stands = async () =>
      (await told(ADA)).standings[0]?.agents.map((a) => [
        a.agentId,
        a.working,
        a.startedBy,
      ]);
    await say(ORG, WORKER, run({ ...asks, state: "running" }));
    expect(await stands()).toEqual([[WORKER, true, LEAD]]);
    expect((await told(ADA)).standings[0]?.agents[0]?.on).toEqual({
      repoId: 31,
      thing: "issue/4",
    });
    // Its turn over with the question open, it has stopped for the answer.
    await say(ORG, WORKER, run({ ...asks, state: "running", resting: 11 }));
    expect(await stands()).toEqual([[WORKER, false, LEAD]]);
    await say(ORG, WORKER, run({ ...asks, state: "running" }));
    expect(await stands()).toEqual([[WORKER, true, LEAD]]);
    // A question open in its session stops it in the middle of a turn.
    await say(
      ORG,
      WORKER,
      run({ ...asks, asksOn: "session", state: "running" }),
    );
    expect(await stands()).toEqual([[WORKER, false, LEAD]]);
  });

  it("says no more that a goal waits once its row has the answer, before the person is told again (githost#1098)", async () => {
    const goal = (state: "says_done" | "done"): Said => ({
      type: "account/goal",
      state,
      sentence: "Mend the jetty",
      setBy: ADA,
      setAt: 11,
      claim: { at: 12, evidence: [] },
      lastCall: null,
      version: 1,
    });
    await made(ADA, WORKER, ADA);
    await made(ADA, LEAD, ADA);
    await say(ADA, WORKER, goal("says_done"));
    await say(ADA, LEAD, goal("says_done"));
    expect(new Set((await brief(ADA)).map(([, id]) => id))).toEqual(
      new Set([WORKER, LEAD]),
    );
    await say(ADA, WORKER, goal("done"));
    // Not told again yet: nothing has drained since.
    const now = (await call(
      ADA,
      "GET",
      "/views/needs",
      await seal(ADA),
    )) as Needs.Answer;
    const [own] = now.standings;
    expect(own?.agents.map((a) => a.agentId)).toEqual([LEAD]);
    expect(own?.groups.map((g) => [g.need, g.count])).toEqual([["asks", 1]]);
  });

  it("reads a word told before that was said, and says neither", () => {
    const old = {
      agentId: WORKER,
      need: "asks",
      why: "mention",
      since: 9,
      until: null,
      lead: null,
    };
    expect(
      Needs.standingOf({ agents: [old], groups: [], more: false })?.agents,
    ).toEqual([
      { ...old, working: null, startedBy: null, on: null, message: null },
    ]);
    // How many more it asked is read back as it was told (githost#955).
    const more = { ...old, others: 2 };
    expect(
      Needs.standingOf({ agents: [more], groups: [], more: false })?.agents[0]
        ?.others,
    ).toBe(2);
  });

  it("says a limit that lifts is nobody's move, with when, and one that doesn't say is the person's", async () => {
    await made(ORG, WORKER, ADA);
    await say(ORG, WORKER, stoppedBy("limit", "runner:r1", 9_000));
    expect((await told(ADA)).standings[0]).toMatchObject({
      agents: [{ need: "waits", why: "limit", until: 9_000 }],
      groups: [{ need: "waits", cause: "limit", count: 1, lastUntil: 9_000 }],
    });
    await say(ORG, WORKER, stoppedBy("limit", "runner:r1"));
    expect(await brief(ADA)).toEqual([[ORG, WORKER, "stuck", "limit", null]]);
    // Its machine not heard from: nobody knows, so it's said, and never as stuck.
    await say(ORG, WORKER, run({ state: "unheard" }));
    const [heard] = (await told(ADA)).standings;
    // Until when it may hear again by itself, so whoever reads this can say when that's past.
    expect(heard?.agents[0]).toMatchObject({
      need: "unheard",
      why: null,
      until: (heard?.agents[0]?.since ?? 0) + UNHEARD_LATE_MS,
    });
    expect(heard?.groups[0]?.lastUntil).toBe(heard?.agents[0]?.until);
  });

  it("tells once for a hundred that stop together, in rows that hold to its policy, and nothing when nothing changed", async () => {
    await made(ORG, LEAD, ADA);
    for (let i = 0; i < 100; i++) {
      await made(ORG, LEAD + 100 + i, LEAD, ADA);
      await say(ORG, LEAD + 100 + i, stoppedBy("no-key"));
    }
    const waiting = (type: string) =>
      within(
        ORG,
        (state) =>
          state.storage.sql
            .exec("SELECT 1 FROM actor_queue WHERE type = ?", type)
            .toArray().length,
      );
    expect(await waiting("needs/tell")).toBe(1);
    const used = await within(ORG, (state) =>
      rowsRead(state.storage.sql, (on) => {
        NeedsOps.standing(on, ORG_ENTITY, ADA, Date.now());
      }),
    );
    expect(used).toBeLessThan(220);
    expect(policies["needs/tell"].rows?.read).toBeGreaterThan(3 * 200);
    const { standings } = await told(ADA);
    expect(standings[0]?.groups).toMatchObject([
      { need: "stuck", cause: "no-key", count: 100 },
    ]);
    expect(standings[0]?.agents).toHaveLength(Needs.MAX_NAMED);
    const sent = () =>
      within(
        ORG,
        (state) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT last_seq AS n FROM views_cursor WHERE home = ?",
              ADA,
            )
            .one().n,
      );
    const before = await sent();
    // The lead stops and starts: marked twice, and nothing said, since none of these is the lead's move.
    await say(ORG, LEAD, stands("bo"));
    await say(ORG, LEAD, stands(null));
    await drain(ORG);
    expect(await sent()).toBe(before);
  });

  it("fills a listing kept before it by the same rule, and tells its people", async () => {
    await made(ORG, WORKER, ADA);
    await made(ORG, OTHER, BO);
    await say(ORG, WORKER, stoppedBy("no-key"));
    await say(ORG, OTHER, run({ state: "running" }));
    await within(ORG, (state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE agent_listing SET needs = NULL, needs_who = NULL");
      sql.exec("DELETE FROM actor_queue");
      const fill = ListingSql.migrations.find(
        (m) => m.aspect === "listing-needs" && m.version === 2,
      );
      if (fill === undefined || !("run" in fill)) throw new Error("no fill");
      fill.run(state.storage);
      expect(
        sql
          .exec("SELECT account_id AS id, needs FROM agent_listing ORDER BY 1")
          .toArray(),
      ).toEqual([
        { id: WORKER, needs: "stuck" },
        { id: OTHER, needs: null },
      ]);
    });
    expect(await brief(ADA)).toEqual([[ORG, WORKER, "stuck", "no-key", null]]);
    expect(await brief(BO)).toEqual([]);
  });

  it("fills by columns that are there when it runs, whatever later ones the listing reads", async () => {
    await made(ORG, WORKER, ADA);
    await say(ORG, WORKER, stoppedBy("no-key"));
    await within(ORG, (state) => {
      const { sql } = state.storage;
      // A later migration's column, as this one finds the table: the listing reads it, and it isn't there yet.
      sql.exec("ALTER TABLE agent_listing DROP COLUMN run_asks_machine_name");
      sql.exec("UPDATE agent_listing SET needs = NULL, needs_who = NULL");
      const fill = ListingSql.migrations.find(
        (m) => m.aspect === "listing-needs" && m.version === 2,
      );
      if (fill === undefined || !("run" in fill)) throw new Error("no fill");
      fill.run(state.storage);
      expect(sql.exec("SELECT needs FROM agent_listing").one()).toEqual({
        needs: "stuck",
      });
    });
  });

  it("reads within its policy with as many as it counts of each kind, each under a lead of its own", async () => {
    await within(ORG, (state) => {
      const { sql } = state.storage;
      const row = (id: number, head: number, who: number | null): void => {
        sql.exec(
          "INSERT INTO agent_listing (account_id, login, name, created_at, path, changed_at, said_at, creator_id, " +
            "head_id, incident_cause, incident_about, incident_since, needs, needs_who) " +
            "VALUES (?, ?, '', 1, '', 1, 1, ?, ?, 'turn-refused', 'account:1', 1, ?, ?)",
          id,
          "a" + String(id),
          id + 10_000,
          head,
          who === null ? "stuck" : "asks",
          who,
        );
      };
      for (let i = 0; i < 250; i++) {
        row(LEAD + 1_000 + i, ADA, null);
        row(LEAD + 2_000 + i, BO, ADA);
      }
      // And as many changes of theirs as are looked at, half of them approved, each in a repository of its own.
      const now = Date.now();
      AuditSql.act(state.storage, { actor: Audit.NOBODY, now: 1 }, () => {
        for (let i = 0; i < 60; i++) {
          const repo = REPO + i;
          sql.exec(
            "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at) VALUES (?, ?, ?, 'private', 1, 1, 1)",
            repo,
            "r" + String(i),
            ORG,
          );
          sql.exec(
            "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'write')",
            repo,
            ADA,
          );
          sql.exec(
            "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, author_head, involved, updated_at, pull, waiting_since) " +
              "VALUES (?, 1, 'pull', 'open', 'x', ?, ?, '[]', ?, ?, ?)",
            repo,
            LEAD + 1_000 + i,
            ADA,
            i % 3 === 0 ? now : 1,
            JSON.stringify({
              waitingOn: {
                kind: i % 2 === 0 ? "merger" : "reviewers",
                accounts: [LEAD + 1_100 + i],
              },
              draft: false,
              mergeable: "clean",
            }),
            now - Listing.STILL_MS - i,
          );
        }
      });
      const used = rowsRead(sql, (on) => {
        const { stands } = NeedsOps.standing(on, ORG_ENTITY, ADA, now);
        expect(stands.more).toBe(true);
        expect(stands.changes?.toMerge).toHaveLength(Needs.MAX_TO_MERGE);
        expect(stands.changes?.still).toHaveLength(Needs.MAX_STILL);
      });
      console.log("NEEDS ROWS", used);
      expect(used).toBeLessThanOrEqual(policies["needs/tell"].rows?.read ?? 0);
    });
  });

  it("says when the first of those that wait should have gone on, though it isn't among those named", async () => {
    await made(ORG, LEAD, ADA);
    // As many as are named, by id, and then the one that should have gone on first.
    const first = LEAD + 100 + Needs.MAX_NAMED;
    for (let id = LEAD + 100; id <= first; id++) {
      await made(ORG, id, LEAD, ADA);
      const until = id === first ? 1_234 : 5_678;
      await say(ORG, id, stoppedBy("limit", "account:1", until));
    }
    const { standings } = await told(ADA);
    expect(standings[0]?.agents.map((a) => a.agentId)).not.toContain(first);
    expect(standings[0]?.groups).toMatchObject([
      {
        need: "waits",
        count: Needs.MAX_NAMED + 1,
        firstUntil: 1_234,
        lastUntil: 5_678,
      },
    ]);
  });

  it("says a group by its cause, and counts it down as they start again, retire or are handed on", async () => {
    const at = (i: number) => LEAD + 100 + i;
    const group = async (id: number) =>
      (await told(id)).standings.flatMap((s) =>
        s.groups.map((g) => [g.need, g.cause, g.count, g.about, g.lead]),
      );
    await made(ORG, LEAD, ADA);
    await say(ORG, LEAD, stands("bo"));
    for (let i = 0; i < 30; i++) {
      await made(ORG, at(i), LEAD, ADA);
      await say(ORG, at(i), stoppedBy("budget", `account:${String(LEAD)}`));
    }
    expect(await group(ADA)).toEqual([["stuck", "budget", 30, LEAD, LEAD]]);
    // One whose money is the person's own is apart from those that wait for the lead, and still says so.
    await say(ORG, at(0), stoppedBy("budget", `account:${String(ADA)}`));
    expect(await group(ADA)).toEqual([
      ["stuck", "budget", 29, LEAD, LEAD],
      ["stuck", "budget", 1, ADA, null],
    ]);
    // Started again, retired, and handed to somebody else, who hears of theirs.
    await say(ORG, at(0), run({ state: "running" }));
    await say(ORG, at(1), { type: "account/deleted" });
    await say(ORG, at(2), chain(BO));
    expect(await group(ADA)).toEqual([["stuck", "budget", 27, LEAD, LEAD]]);
    // Whoever has it now isn't told of the agent that funds it, which isn't theirs.
    expect(await group(BO)).toEqual([["stuck", "budget", 1, null, null]]);
    for (let i = 3; i < 30; i++)
      await say(ORG, at(i), run({ state: "running" }));
    expect(await group(ADA)).toEqual([]);
  });

  it("says why one that was started can't start yet, and since when (githost#1194)", async () => {
    await made(ORG, LEAD, ADA);
    await say(
      ORG,
      LEAD,
      run({
        state: "none",
        since: null,
        session: null,
        waits: false,
        trying: { cause: "no-way-to-run", since: 70, until: null },
      }),
    );
    const { standings } = await told(ADA);
    expect(standings[0]?.groups).toMatchObject([
      {
        need: "stuck",
        cause: "no-way-to-run",
        count: 1,
        since: 70,
        lead: null,
      },
    ]);
    expect(standings[0]?.agents).toMatchObject([
      { agentId: LEAD, why: "no-way-to-run", since: 70 },
    ]);
    await say(ORG, LEAD, run({ state: "running" }));
    expect((await told(ADA)).standings.flatMap((s) => s.groups)).toEqual([]);
  });

  it("groups those that wait by their lead, and never has more groups than a telling may", () => {
    const of = (n: number, over: Partial<Needs.Group>): Needs.Group[] =>
      Array.from({ length: n }, (_, i) => ({
        need: "stuck",
        cause: "budget",
        count: 1,
        since: 1,
        firstUntil: null,
        lastUntil: null,
        about: null,
        lead: i + 1,
        runner: null,
        ...over,
      }));
    expect(Needs.groupsOf(of(3, {}))).toHaveLength(3);
    // What goes on by itself is one line, whoever made them.
    expect(Needs.groupsOf(of(3, { need: "waits" }))).toHaveLength(1);
    const most = Needs.MAX_GROUPS;
    expect(Needs.groupsOf(of(most, {}))).toHaveLength(most);
    expect(Needs.groupsOf(of(most + 1, {}))).toMatchObject([
      { count: most + 1, lead: null },
    ]);
  });

  it("says which computer has to be put right, where it's one of the person's own", async () => {
    const [one, two] = [WORKER, WORKER + 1];
    await made(ADA, one, ADA);
    await made(ADA, two, ADA);
    const on = (id: string) =>
      stoppedBy("credential", `runner:${id}`, null, ADA);
    await say(ADA, one, on("r1"));
    await say(ADA, two, on("r1"));
    const groups = async () =>
      (await told(ADA)).standings.flatMap((s) => s.groups);
    expect(await groups()).toMatchObject([
      { count: 2, runner: { id: "r1", of: ADA } },
    ]);
    // On two computers, neither is said.
    await say(ADA, two, on("r2"));
    expect(await groups()).toMatchObject([{ count: 2, runner: null }]);
  });

  it("says an organization's computer or their own of its agents, never somebody else's", async () => {
    await made(ORG, WORKER, ADA);
    const runner = async (of: number | null) => {
      await say(ORG, WORKER, stoppedBy("credential", "runner:r1", null, of));
      return (await told(ADA)).standings[0]?.groups[0]?.runner;
    };
    expect(await runner(ORG)).toEqual({ id: "r1", of: ORG });
    expect(await runner(ADA)).toEqual({ id: "r1", of: ADA });
    expect(await runner(BO)).toBeNull();
    // As it's said by an Account that doesn't tell whose yet.
    expect(await runner(null)).toBeNull();
  });

  it("names agents of every need, however many are stuck", async () => {
    await made(ORG, LEAD, ADA);
    const n = Needs.MAX_NAMED + 5;
    for (let i = 0; i < n; i++) {
      await made(ORG, LEAD + 100 + i, ADA);
      await say(ORG, LEAD + 100 + i, stoppedBy("no-key"));
    }
    await made(ORG, WORKER, ADA);
    await say(ORG, WORKER, run({ state: "unheard" }));
    const { standings } = await told(ADA);
    const named = (need: string) =>
      standings[0]?.agents.filter((a) => a.need === need).length;
    expect(named("stuck")).toBe(Needs.MAX_NAMED);
    expect(named("unheard")).toBe(1);
  });

  it("doesn't say who else funds an agent, only that its budget is spent", async () => {
    await made(ORG, WORKER, ADA);
    await say(ORG, WORKER, stoppedBy("budget", `account:${String(BO)}`));
    const { standings } = await told(ADA);
    expect(standings[0]?.groups).toMatchObject([
      { cause: "budget", count: 1, about: null },
    ]);
  });

  it("leaves it to a lead that's listed again, after a retirement that was taken back", async () => {
    await made(ORG, LEAD, ADA);
    await made(ORG, WORKER, LEAD, ADA);
    await within(ORG, (state) => {
      state.storage.sql.exec(
        "DELETE FROM agent_listing WHERE account_id = ?",
        LEAD,
      );
    });
    await say(
      ORG,
      WORKER,
      stoppedBy("machine-lost", "runner:r1", null, null, Date.now()),
    );
    expect(await brief(ADA)).toHaveLength(1);
    await within(ORG, (state) => {
      ListingSql.fill(state.storage.sql, ORG, LEAD);
    });
    expect(await brief(ADA)).toEqual([]);
  });

  it("says whose move every cause is, and none for what somebody asked for", () => {
    for (const cause of CAUSES) {
      const row = causeRow(cause);
      expect(row.move === "none", cause).toBe(row.asked);
    }
  });
});

const goal = (over: Partial<Ingest.AccountGoalEvent> = {}): Said => ({
  type: "account/goal",
  state: "working",
  sentence: "Ship it",
  setBy: LEAD,
  setAt: 5,
  claim: null,
  lastCall: null,
  version: 1,
  ...over,
});

describe("an agent that stopped with its goal not done", () => {
  const wrote = async (
    from: number,
    at: number,
    direction: "sent" | "received" = "received",
    asks?: true,
    answers?: string,
  ): Promise<string> => {
    const id = crypto.randomUUID().replaceAll("-", "");
    const theirs = direction === "received";
    await call(
      ORG,
      "POST",
      "/timeline/messages",
      await testSeal({
        iss: "repo",
        key: TEST_KEYS.repoPrivate,
        sub: { kind: "service", purpose: "timeline", anonymous: true },
      }),
      {
        messages: [
          {
            id,
            at,
            accountId: WORKER,
            direction,
            fromId: theirs ? from : WORKER,
            fromKind: theirs ? "user" : "agent",
            toId: theirs ? WORKER : from,
            toKind: theirs ? "agent" : "user",
            text: "Go on",
            session: null,
            via: null,
            steering: false,
            ...(asks === undefined ? {} : { asks }),
            ...(answers === undefined ? {} : { answers }),
          },
        ],
        heard: [],
      },
    );
    return id;
  };

  it("says which message it asked in, though that comes after the word that it asks (githost#716)", async () => {
    await say(ORG, WORKER, run({ asks: ADA, asksAt: 20, asksOn: "message" }));
    const which = async () =>
      (await told(ADA)).standings[0]?.agents.map((a) => a.message);
    expect(await which()).toEqual([null]);
    const id = await wrote(ADA, 20, "sent", true);
    expect(await which()).toEqual([id]);
  });

  it("says what an agent with no session asked in a message, until it's answered (githost#1017)", async () => {
    // One with no session, as with only a token: its account has nobody it asks to say.
    await say(
      ORG,
      WORKER,
      goal({ state: "cleared" }),
      run({ state: "none", session: null }),
    );
    const which = async () =>
      (await told(ADA)).standings.flatMap((s) =>
        s.agents.map((a) => [a.agentId, a.need, a.why, a.since, a.message]),
      );
    expect(await which()).toEqual([]);
    const first = await wrote(ADA, 20, "sent", true);
    expect(await which()).toEqual([[WORKER, "asks", "message", 20, first]]);
    const open = () =>
      within(ORG, ({ storage }) =>
        ListingSql.selectOpenAsk(storage.sql, WORKER),
      );
    expect(await open()).toEqual({ id: first, otherId: ADA, at: 20 });
    const second = await wrote(ADA, 30, "sent", true);
    // A word that asks nothing leaves both.
    await wrote(ADA, 31, "sent");
    expect(await which()).toEqual([[WORKER, "asks", "message", 20, first]]);
    await wrote(ADA, 32, "received", undefined, first);
    expect(await which()).toEqual([[WORKER, "asks", "message", 30, second]]);
    await wrote(ADA, 40);
    expect(await which()).toEqual([]);
  });

  it("goes on asking what waited as its session ended, and what it asked since, never what had left Home before (githost#1017)", async () => {
    const which = async () =>
      (await told(ADA)).standings.flatMap((s) =>
        s.agents.flatMap((a) => [a.message, a.others]),
      );
    await say(ORG, WORKER, goal({ state: "cleared" }), run());
    const ended = run({ state: "none", session: null, last: "s1", since: 50 });
    // Asked, then a later turn began: ADA may have answered it where the agent ran.
    await wrote(ADA, 20, "sent", true);
    await say(ORG, WORKER, run({ state: "running" }), ended);
    expect(await which()).toEqual([]);
    const since = await wrote(ADA, 60, "sent", true);
    expect(await which()).toEqual([since, 0]);

    // Its next session ends while the second of two waits.
    await say(ORG, WORKER, run({ state: "running", session: "s2" }));
    const waits = await wrote(ADA, 70, "sent", true);
    await say(
      ORG,
      WORKER,
      run({
        session: "s2",
        asks: ADA,
        asksAt: 71,
        asksOn: "message",
        asksThing: "message/" + waits,
      }),
      run({ state: "none", session: null, last: "s2", since: 80 }),
    );
    expect(await which()).toEqual([waits, 0]);
    expect(
      await within(ORG, ({ storage }) =>
        ListingSql.selectOpenAsk(storage.sql, WORKER),
      ),
    ).toEqual({ id: waits, otherId: ADA, at: 70 });
    // Told of its end again, or written to about another, it's still that one.
    await say(
      ORG,
      WORKER,
      run({ state: "none", session: null, last: "s2", since: 80 }),
    );
    expect(await which()).toEqual([waits, 0]);
    await wrote(ADA, 90, "received", undefined, waits);
    expect(await which()).toEqual([]);
  });

  it("leaves out a question an agent with no session asked another agent", async () => {
    await say(ORG, WORKER, run({ state: "none", session: null }));
    await wrote(LEAD, 20, "sent", true);
    expect(
      await within(ORG, ({ storage }) =>
        ListingSql.selectAsk(storage.sql, WORKER),
      ),
    ).toEqual({ asks: null, at: null });
  });

  it("leaves one that's stuck to its lead for an hour, and to nobody once its person has written to it (githost#981)", async () => {
    const stop = (since: number): Promise<void> =>
      say(
        ORG,
        WORKER,
        stoppedBy("machine-lost", "runner:r1", null, null, since),
      );
    const theirs = [[ORG, WORKER, "stuck", "machine-lost", null]];
    const HOUR = 3_600_000;
    const since = Date.now();
    await stop(since);
    expect(await brief(ADA)).toEqual([]);
    // It's told again when the hour is up, with nothing else to say so.
    expect(
      await within(ORG, ({ storage }) =>
        storage.sql
          .exec<{ at: number }>(
            "SELECT scheduled AS at FROM actor_queue WHERE type = 'needs/tell'",
          )
          .toArray()
          .every((m) => m.at === 0 || m.at >= since + HOUR),
      ),
    ).toBe(true);
    // An hour, and the lead that could act hasn't.
    await stop(Date.now() - HOUR - 1);
    expect(await brief(ADA)).toEqual(theirs);
    await say(ORG, WORKER, run());
    expect(await brief(ADA)).toEqual([]);
    // Not having heard its person, it's theirs at once: they think their words are read. Also what came before it stopped.
    const again = Date.now() - 1_000;
    await stop(again);
    expect(await brief(ADA)).toEqual([]);
    await wrote(ADA, again - 500, "received");
    expect(await brief(ADA)).toEqual(theirs);
  });

  const quiet = [[ORG, WORKER, "idle", null, null]];

  beforeEach(async () => {
    seqs.clear();
    await applyDirectory(env.directory);
    for (const [id, kind] of [
      [ADA, "User"],
      [BO, "User"],
      [ORG, "Organization"],
    ] as const) {
      await call(id, "DELETE", "/", await service("delete"));
      await call(id, "POST", "/", await service("construct"), {
        tenantId: id,
        kind,
        firstOwner: kind === "User" ? null : BO,
      });
    }
    await made(ORG, LEAD, ADA);
    await made(ORG, WORKER, LEAD, ADA);
    await say(ORG, WORKER, run(), goal({ setBy: ADA }));
  });

  it("is told to the person who set the goal, until the goal is answered, changed or taken up", async () => {
    expect(await brief(ADA)).toEqual([]);
    for (const state of ["done", "says_done", "working", "cleared"] as const) {
      await say(ORG, WORKER, goal({ setBy: ADA, state: "idle" }));
      expect(await brief(ADA)).toEqual(quiet);
      await say(ORG, WORKER, goal({ setBy: ADA, state }));
      expect(
        (await brief(ADA)).filter((b) => b[2] === "idle"),
        state,
      ).toEqual([]);
    }
  });

  it("is over once that person writes to it, and comes back only when it goes idle anew", async () => {
    const idle = goal({ setBy: ADA, state: "idle" });
    await say(ORG, WORKER, idle);
    expect(await brief(ADA)).toEqual(quiet);
    expect(await idleOn(ORG, WORKER)).toEqual(expect.any(Number));
    // Neither somebody else's words, nor its own, nor theirs from before it stopped.
    await wrote(BO, 1_000);
    await wrote(ADA, 1_001, "sent");
    await wrote(ADA, 1);
    expect(await brief(ADA)).toEqual(quiet);
    await wrote(ADA, 1_002);
    expect(await brief(ADA)).toEqual([]);
    expect(await idleOn(ORG, WORKER)).toBeNull();
    // Told again that it's idle, with nothing taken up between: they have answered that.
    await say(ORG, WORKER, idle);
    expect(await brief(ADA)).toEqual([]);
    await say(ORG, WORKER, goal({ setBy: ADA }), idle);
    expect(await brief(ADA)).toEqual(quiet);
  });

  it("needs nobody where it stops having just read a word from whom it answers to (githost#1067)", async () => {
    const begins = 1_000_000;
    const word = begins + 60_000;
    const answered = () =>
      within(
        ORG,
        ({ storage }) =>
          ListingSql.select(storage.sql, WORKER)?.held?.answeredAt,
      );
    const works = (at: number): Said => ({
      ...run({ state: "running", since: 5 }),
      at,
    });
    const goalAt = (
      at: number,
      over: Partial<Ingest.AccountGoalEvent> = {},
    ): Said => ({ ...goal({ setBy: ADA, setAt: begins - 1, ...over }), at });
    // What starts it on its goal is no answer to anything: stopping after that is said.
    await say(ORG, WORKER, goalAt(begins - 1));
    await wrote(ADA, begins - 1);
    await say(
      ORG,
      WORKER,
      works(begins),
      goalAt(begins + 1, { state: "idle" }),
    );
    await say(
      ORG,
      WORKER,
      run({ state: "running", since: 5, resting: begins + 1 }),
    );
    expect(await brief(ADA)).toEqual(quiet);
    expect(await answered()).toBeUndefined();

    // Told "tomorrow is fine" while its goal stands as being worked on, it stops for that.
    await say(ORG, WORKER, goalAt(begins + 2));
    await wrote(BO, word - 1);
    await wrote(ADA, word);
    expect(await answered()).toBeUndefined();
    await say(ORG, WORKER, goalAt(word + 30_000, { state: "idle" }));
    expect(await brief(ADA)).toEqual([]);
    expect(await idleOn(ORG, WORKER)).toBeNull();
    expect(await answered()).toBe(word);
    // A turn something else began changes nothing.
    await say(ORG, WORKER, works(word + 40_000));
    await say(
      ORG,
      WORKER,
      run({ state: "running", since: 5, resting: word + 50_000 }),
    );
    expect(await brief(ADA)).toEqual([]);
    expect(await answered()).toBe(word);

    // It took its goal up and stopped by itself.
    await say(ORG, WORKER, goalAt(word + 60_000));
    expect(await answered()).toBeUndefined();
    await say(ORG, WORKER, goalAt(word + 70_000, { state: "idle" }));
    expect(await brief(ADA)).toEqual(quiet);

    // So has one that worked on for ten minutes after the word, or was set another goal.
    await say(ORG, WORKER, goalAt(word + 80_000));
    await wrote(ADA, word + 90_000);
    await say(
      ORG,
      WORKER,
      goalAt(word + 90_000 + 10 * 60_000, { state: "idle" }),
    );
    expect(await brief(ADA)).toEqual(quiet);
    await wrote(ADA, word + 800_000);
    expect(await brief(ADA)).toEqual([]);
    await say(
      ORG,
      WORKER,
      goalAt(word + 800_001, { state: "idle", setAt: word + 800_001 }),
    );
    expect(await answered()).toBeUndefined();
  });

  it("has its person's word in their answer on an issue, mentioned or not, and as it waits for more (githost#1067)", async () => {
    const repo = 900;
    const begins = 2_000_000;
    const word = begins + 60_000;
    const answered = () =>
      within(
        ORG,
        ({ storage }) =>
          ListingSql.select(storage.sql, WORKER)?.held?.answeredAt,
      );
    const asked = () =>
      within(ORG, ({ storage }) => {
        for (const [number, asks] of [
          [4, 1],
          [5, 0],
        ] as const)
          storage.sql.exec(
            "INSERT INTO mention_asked (asker_id, repo_id, number, account_id, at, asks) VALUES (?, ?, ?, ?, ?, ?)",
            WORKER,
            repo,
            number,
            ADA,
            begins,
            asks,
          );
      });
    let seq = 0;
    const comments = async (on: number, at: number) => {
      seq++;
      await call(
        ORG,
        "POST",
        "/replication/deliver",
        await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "replication", anonymous: true },
        }),
        {
          stream: { kind: "repo", id: repo },
          events: [
            {
              type: "feed/event",
              seq,
              at,
              repoId: repo,
              actorId: ADA,
              actorHome: null,
              kind: "issues.comment_created",
              payload: {},
              involved: [],
              subject: { kind: "issue", id: String(on) },
              title: null,
            },
          ],
        },
      );
    };
    const works = (at: number): Said => ({
      ...run({ state: "running", since: 5 }),
      at,
    });
    await say(
      ORG,
      WORKER,
      { ...goal({ setBy: ADA, setAt: begins - 1 }), at: begins - 1 },
      works(begins),
    );
    await asked();
    // On an issue where it only named them, nothing was asked of them.
    await comments(5, word - 1);
    await comments(4, word);
    // At work, it has yet to stop for that.
    expect(await answered()).toBeUndefined();
    // It watches the issue now, and its goal still counts as being worked on.
    await say(ORG, WORKER, {
      ...run({ state: "running", since: 5, resting: word + 30_000 }),
      at: word + 80_000,
    });
    expect(await answered()).toBe(word);
    expect(await brief(ADA)).toEqual([]);
    // Asleep in that rest, it still waits for more.
    await say(ORG, WORKER, {
      ...run({ since: word + 900_000 }),
      at: word + 900_000,
    });
    expect(await answered()).toBe(word);
    // Another turn, much later, wasn't for that word.
    await say(ORG, WORKER, works(word + 1_000_000), {
      ...run({ state: "running", since: 5, resting: word + 1_100_000 }),
      at: word + 1_100_000,
    });
    expect(await answered()).toBeUndefined();
  });

  it("isn't said while it's at work again, whoever woke it, and is once that turn ends (githost#981)", async () => {
    const up = (over: Partial<Ingest.AccountRunEvent> = {}): Said =>
      run({ state: "running", since: 1_000, waits: false, ...over });
    await say(ORG, WORKER, goal({ setBy: ADA, state: "idle" }));
    const since = await idleOn(ORG, WORKER);
    expect(await brief(ADA)).toEqual(quiet);
    // A timer or another agent woke it: nobody it answers to has written, and its goal still stands as idle.
    await say(ORG, WORKER, up({ state: "starting" }));
    expect(await brief(ADA)).toEqual([]);
    await say(ORG, WORKER, up());
    expect(await brief(ADA)).toEqual([]);
    expect(await idleOn(ORG, WORKER)).toBeNull();
    await say(ORG, WORKER, up({ resting: 1_100 }));
    expect(await brief(ADA)).toEqual(quiet);
    expect(await idleOn(ORG, WORKER)).toBe(since);
  });

  it("isn't said while it goes on by itself, at a time it set or as its command ends (githost#1155)", async () => {
    const rested = (over: object): Said =>
      run({
        state: "running",
        since: 1_000,
        resting: 1_100,
        rests: { on: [], until: null, started: null, ...over },
      });
    await say(ORG, WORKER, goal({ setBy: ADA, state: "idle" }), rested({}));
    const since = await idleOn(ORG, WORKER);
    expect(await brief(ADA)).toEqual(quiet);
    const started = { count: 1, kind: "command", since: 1_050 } as const;
    for (const over of [{ until: 9_000 }, { started }]) {
      await say(ORG, WORKER, rested(over));
      expect(await brief(ADA)).toEqual([]);
      // What it waited for is over, and it stopped again.
      await say(ORG, WORKER, rested({}));
      expect(await brief(ADA)).toEqual(quiet);
      expect(await idleOn(ORG, WORKER)).toBe(since);
    }
  });

  it("says that it's asleep in a window githost can't open, and names the computer only to whose it is (githost#981)", async () => {
    const asleep = (over: Partial<Ingest.AccountRunEvent> = {}): Said =>
      run({ state: "asleep", since: 1_000, waits: false, ...over });
    const windows = async () =>
      (await told(ADA)).standings.flatMap((s) => s.agents.map((a) => a.window));
    await say(ORG, WORKER, goal({ setBy: ADA, state: "idle" }), asleep());
    expect(await windows()).toEqual([undefined]);
    // The window closes after the goal was left undone, so that by itself is told.
    const laptop = { account: ADA, computer: "reef-laptop" };
    await say(ORG, WORKER, asleep({ window: laptop }));
    expect(await windows()).toEqual([laptop]);
    await say(ORG, WORKER, asleep({ window: { ...laptop, account: BO } }));
    expect(await windows()).toEqual([{ account: BO, computer: null }]);
    await say(ORG, WORKER, run({ state: "running", resting: 1_100 }));
    expect(await windows()).toEqual([undefined]);
  });

  it("is its lead's where the lead set the goal, and the person's only while that lead can't act", async () => {
    await say(ORG, WORKER, goal({ state: "idle" }));
    expect(await brief(ADA)).toEqual([]);
    // Idle itself, the lead still takes a message and goes on.
    await say(ORG, LEAD, goal({ setBy: ADA, state: "idle" }));
    expect(await brief(ADA)).toEqual([[ORG, LEAD, "idle", null, null]]);
    await say(ORG, LEAD, goal({ setBy: ADA }), stands("ada"));
    expect(await brief(ADA)).toEqual([[ORG, WORKER, "idle", null, LEAD]]);
  });

  it("counts a goal idle from before this was kept only where it went idle within a week", async () => {
    await made(ORG, OTHER, ADA);
    for (const id of [WORKER, OTHER])
      await say(ORG, id, goal({ setBy: ADA, state: "idle" }));
    const now = Date.now();
    const day = 24 * 3600_000;
    await within(ORG, ({ storage: { sql } }) => {
      for (const [id, days] of [
        [WORKER, 6],
        [OTHER, 8],
      ] as const)
        sql.exec(
          "UPDATE agent_listing SET changed_at = ? WHERE account_id = ?",
          now - days * day,
          id,
        );
      const kept = ListingSql.migrations.find(
        (m) => m.aspect === "listing-needs" && m.version === 3,
      );
      if (kept === undefined || !("sql" in kept)) throw new Error("no column");
      sql.exec("ALTER TABLE agent_listing DROP COLUMN goal_idle_since");
      sql.exec(kept.sql);
      expect(
        sql
          .exec(
            "SELECT account_id AS id, goal_idle_since AS since FROM agent_listing WHERE goal_state = 'idle' ORDER BY 1",
          )
          .toArray(),
      ).toEqual([
        { id: WORKER, since: now - 6 * day },
        { id: OTHER, since: null },
      ]);
    });
  });

  it("fills those idle already, but for one that needs something else", async () => {
    await say(ORG, WORKER, goal({ setBy: ADA, state: "idle" }));
    await made(ORG, OTHER, ADA);
    await say(
      ORG,
      OTHER,
      goal({ setBy: ADA, state: "idle" }),
      stoppedBy("no-key"),
    );
    await within(ORG, ({ storage }) => {
      storage.sql.exec(
        "UPDATE agent_listing SET needs = NULL, needs_who = NULL WHERE account_id = ?",
        WORKER,
      );
      const fill = ListingSql.migrations.find(
        (m) => m.aspect === "listing-needs" && m.version === 4,
      );
      if (fill === undefined || !("run" in fill)) throw new Error("no fill");
      fill.run(storage);
      expect(
        storage.sql
          .exec(
            "SELECT account_id AS id, needs, needs_who AS who FROM agent_listing WHERE needs IS NOT NULL ORDER BY 1",
          )
          .toArray(),
      ).toEqual([
        { id: WORKER, needs: "idle", who: ADA },
        { id: OTHER, needs: "stuck", who: null },
      ]);
    });
  });

  it("mends those kept as needing an agent they had asked, though they say it's done (githost#1152)", async () => {
    await made(ORG, LEAD, ADA);
    await made(ORG, OTHER, ADA);
    const done = goal({ setBy: ADA, state: "says_done" });
    const asks = (who: number) =>
      run({ asks: who, asksAt: 8, asksOn: "message" });
    await say(ORG, WORKER, done, asks(OTHER));
    // This one hasn't said it's done: it does wait for the other.
    await say(ORG, LEAD, goal({ setBy: ADA }), asks(OTHER));
    await within(ORG, ({ storage }) => {
      storage.sql.exec(
        "UPDATE agent_listing SET needs_who = ? WHERE account_id = ?",
        OTHER,
        WORKER,
      );
      const fill = ListingSql.migrations.find(
        (m) => m.aspect === "listing-needs" && m.version === 6,
      );
      if (fill === undefined || !("run" in fill)) throw new Error("no fill");
      fill.run(storage);
      expect(
        storage.sql
          .exec(
            "SELECT account_id AS id, needs, needs_who AS who FROM agent_listing WHERE needs IS NOT NULL ORDER BY 1",
          )
          .toArray(),
      ).toEqual(
        [
          { id: WORKER, needs: "asks", who: ADA },
          { id: LEAD, needs: "asks", who: OTHER },
        ].sort((x, y) => x.id - y.id),
      );
    });
  });
});

describe("the agents at work on a goal an agent set", () => {
  const DAY = 24 * 3600_000;
  const working = (since = 0) =>
    within(ORG, ({ storage }) =>
      ListingSql.selectWorkingFor(storage.sql, LEAD, since),
    );

  /** The lead's own seal, as its goal tools send it. */
  const leads = async () =>
    testSeal({
      iss: "mcp",
      key: TEST_KEYS.mcpPrivate,
      sub: {
        kind: "service",
        purpose: "status",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: {
            kind: "agent",
            id: LEAD,
            login: "o/a10",
            owner: ORG,
            chain: [ADA],
            token: null,
            credential: { kind: "signed-in" },
            session: null,
            grantVersion: version,
          },
        }),
      },
    });

  beforeEach(async () => {
    seqs.clear();
    await applyDirectory(env.directory);
    await call(ORG, "DELETE", "/", await service("delete"));
    await call(ORG, "POST", "/", await service("construct"), {
      tenantId: ORG,
      kind: "Organization",
      firstOwner: BO,
    });
    await made(ORG, LEAD, ADA);
    await made(ORG, WORKER, LEAD, ADA);
    await say(ORG, WORKER, goal(), run());
  });

  it("counts one asleep between turns, until its goal is done, idle or somebody else's", async () => {
    expect((await working())?.accountId).toBe(WORKER);
    for (const over of [
      { state: "says_done" },
      { state: "idle" },
      { state: "done" },
      { setBy: ADA },
      { setBy: OTHER },
    ] as const) {
      await say(ORG, WORKER, goal(over));
      expect(await working(), JSON.stringify(over)).toBeUndefined();
      await say(ORG, WORKER, goal());
      expect((await working())?.accountId).toBe(WORKER);
    }
  });

  it("doesn't count one that needs the lead to act, or has no session", async () => {
    const asks = (id: number): Said =>
      run({ asks: id, asksAt: 6, asksOn: "message" });
    // Each waiting for the other, neither would go on.
    await say(ORG, WORKER, asks(LEAD));
    expect(await working()).toBeUndefined();
    // Somebody else answers that one.
    await say(ORG, WORKER, asks(ADA));
    expect((await working())?.accountId).toBe(WORKER);
    await say(ORG, WORKER, stoppedBy("key-refused"));
    expect(await working()).toBeUndefined();
    // It goes on by itself when the limit lifts.
    await say(ORG, WORKER, stoppedBy("limit", "account:1", 99));
    expect((await working())?.accountId).toBe(WORKER);
    await say(ORG, WORKER, run(), stands("ada"));
    expect(await working()).toBeUndefined();
    await say(ORG, WORKER, stands(null));
    expect((await working())?.accountId).toBe(WORKER);
    await say(ORG, WORKER, run({ state: "none", session: null }));
    expect(await working()).toBeUndefined();
  });

  it("is what the lead waits on at its turn's end, for a day at most", async () => {
    await say(ORG, LEAD, stands(null));
    const token = await leads();
    const waiting = () => call(ORG, "GET", "/waiting", token);
    // Its stream's times are long ago.
    expect(await waiting()).toMatchObject({ waiting: [] });
    const now = Date.now();
    await within(ORG, ({ storage }) => {
      storage.sql.exec(
        "UPDATE agent_listing SET changed_at = ? WHERE account_id = ?",
        now,
        WORKER,
      );
    });
    expect(await waiting()).toMatchObject({
      waiting: [
        {
          on: "agent",
          person: false,
          until: now + DAY + 1,
          what: { account: WORKER, repoId: null, thing: null },
        },
      ],
    });
    // Whatever it has reported since, to a person too, that work is still what it waits for (githost#1161).
    const wrote = (asks: 0 | 1) =>
      within(ORG, ({ storage }) => {
        storage.sql.exec(
          "INSERT INTO timeline_message (message_id, account_id, direction, other_id, at, from_id, from_kind, to_id, to_kind, text, asks) " +
            "VALUES (?, ?, 'sent', ?, ?, ?, 'agent', ?, 'user', 'All three have started.', ?)",
          "m" + String(asks),
          LEAD,
          ADA,
          now,
          LEAD,
          ADA,
          asks,
        );
      });
    await wrote(0);
    expect(await waiting()).toMatchObject({
      waiting: [{ on: "message" }, { on: "agent" }],
    });
    // A question is a wait of its own.
    await wrote(1);
    expect(await waiting()).toMatchObject({
      waiting: [{ on: "message", asks: true }],
    });
  });

  it("has the lead's answer owed while it says its goal is done, and not once the lead has given it (githost#1118)", async () => {
    const owed = () =>
      within(ORG, ({ storage }) =>
        ListingSql.selectClaimedTo(storage.sql, LEAD, 3),
      );
    expect(await owed()).toEqual([]);
    await say(
      ORG,
      WORKER,
      goal({ state: "says_done", claim: { at: 7, evidence: [] } }),
    );
    const names = await owed();
    expect(names).toHaveLength(1);
    expect(names[0]).not.toContain("/");
    await say(ORG, LEAD, stands(null));
    const token = await leads();
    expect(await call(ORG, "GET", "/waiting/answers", token)).toEqual({
      claimed: names,
    });
    // The setter alone owes it.
    expect(
      await within(ORG, ({ storage }) =>
        ListingSql.selectClaimedTo(storage.sql, WORKER, 3),
      ),
    ).toEqual([]);
    await say(ORG, WORKER, goal());
    expect(await owed()).toEqual([]);
  });

  it("counts from when something last changed, and stops at the first it finds", async () => {
    const at = (await working())?.at ?? 0;
    expect(at).toBeGreaterThan(0);
    expect((await working(at))?.at).toBe(at);
    expect(await working(at + 1)).toBeUndefined();
    expect(await working(at + DAY)).toBeUndefined();
    for (let i = 0; i < 20; i++) {
      await made(ORG, OTHER + i, LEAD, ADA);
      await say(ORG, OTHER + i, goal(), run());
    }
    expect(
      await within(ORG, ({ storage }) =>
        rowsRead(storage.sql, (sql) => {
          ListingSql.selectWorkingFor(sql, LEAD, 0);
        }),
      ),
    ).toBeLessThanOrEqual(3);
  });
});

/** Who's told that whom they asked has retired (githost#878), and what each is told. */
describe("agents that asked one that has retired", () => {
  beforeEach(async () => {
    seqs.clear();
    await applyDirectory(env.directory);
    await call(ORG, "DELETE", "/", await service("delete"));
    await call(ORG, "POST", "/", await service("construct"), {
      tenantId: ORG,
      kind: "Organization",
      firstOwner: BO,
    });
  });

  /** What each Inbox was sent since: whom to, who from, and its words. */
  const unanswered = () => {
    const sent = vi.spyOn(InboxClient, "deliver").mockResolvedValue(undefined);
    onTestFinished(() => sent.mockRestore());
    return async (timed = false): Promise<unknown[]> => {
      // An alarm makes only so many calls, so a page of tellings takes several.
      for (let i = 0; i < 40; i++) {
        const left = await within(ORG, async ({ storage }, domain) => {
          storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await domain.alarm();
          return storage.sql
            .exec(
              "SELECT 1 FROM actor_queue WHERE type IN ('waiting/asked-gone', 'waiting/unanswered')",
            )
            .toArray().length;
        });
        if (left === 0) break;
      }
      const told = sent.mock.calls.flatMap(([, to, d]) =>
        "event" in d && d.event.startsWith("unanswered:")
          ? [
              [
                to.accountId,
                d.reason,
                d.actor?.accountId,
                d.state?.now.message,
                ...(timed ? [d.at] : []),
              ],
            ]
          : [],
      );
      sent.mockClear();
      return told;
    };
  };
  const words = (id: number): string =>
    `o/a${String(id - 2 ** 40)} was retired before it answered you. If it hadn't read your question, that may have gone to whoever is above it.`;
  const asking = (who: number, at: number): Said =>
    run({ asks: who, asksAt: at, asksOn: "message" });

  it("hear so once, each of them, from the one that retired, and those that asked somebody else hear nothing", async () => {
    const told = unanswered();
    for (const id of [LEAD, WORKER, OTHER]) await made(ORG, id, ADA);
    await say(ORG, OTHER, asking(LEAD, 1));
    // More than one page of them, and one whose goal it set, which asked it nothing.
    const askers = Array.from({ length: 25 }, (_, i) => OTHER + 1 + i);
    for (const id of askers) {
      await made(ORG, id, ADA);
      await say(ORG, id, asking(WORKER, 1));
    }
    const idle = OTHER + 50;
    await made(ORG, idle, ADA);
    await say(ORG, idle, run());
    await within(ORG, ({ storage }) =>
      storage.sql
        .exec(
          "UPDATE agent_listing SET needs = 'idle', needs_who = ? WHERE account_id = ?",
          WORKER,
          idle,
        )
        .toArray(),
    );
    await say(ORG, WORKER, { type: "account/retired", by: ADA });
    const heard = await told();
    expect(heard).toHaveLength(askers.length);
    expect(heard).toEqual(
      expect.arrayContaining(
        askers.map((id) => [id, "message", WORKER, words(WORKER)]),
      ),
    );
    expect(await told()).toEqual([]);
  });

  it("don't hear of one they retired themselves", async () => {
    const told = unanswered();
    for (const id of [LEAD, WORKER, OTHER]) await made(ORG, id, ADA);
    await say(ORG, LEAD, asking(WORKER, 1));
    await say(ORG, OTHER, asking(WORKER, 1));
    await say(ORG, WORKER, { type: "account/retired", by: LEAD });
    expect(await told()).toEqual([[OTHER, "message", WORKER, words(WORKER)]]);
  });

  it("hear so where the ask is heard only once it has retired, and not again as the same ask is", async () => {
    const told = unanswered();
    for (const id of [LEAD, WORKER]) await made(ORG, id, ADA);
    await say(ORG, WORKER, { type: "account/retired", by: ADA });
    // From before it retired: the retirement's own to tell.
    await say(ORG, LEAD, asking(WORKER, 1));
    expect(await told()).toEqual([]);
    // Said no earlier than it asked, or its Account wouldn't take it for an answer.
    const asked = Date.now() + 60_000;
    await say(ORG, LEAD, asking(WORKER, asked));
    expect(await told(true)).toEqual([
      [LEAD, "message", WORKER, words(WORKER), asked],
    ]);
    await say(
      ORG,
      LEAD,
      run({
        asks: WORKER,
        asksAt: asked,
        asksOn: "message",
        state: "running",
        since: 9,
      }),
    );
    expect(await told()).toEqual([]);
  });
});
