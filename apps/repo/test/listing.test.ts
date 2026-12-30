// The owner's listing row in its Tenant (docs/contributing/agents.md#the-row-every-list-reads): kept from the
// agent's account stream (created, chain, run, spend, its standing, retired) and the Tenant's
// own statuses; read a page at a time by GET /agents/listing, one index range whose rows read follow
// the page and stay flat as the team grows, and by id for auth's lists (GET /agents/listing/rows).
// A spend tick writes the row alone.
import * as DirectoryOps from "../src/tenant/directory/directory-ops.ts";
import * as MadeSql from "../src/tenant/reach/made-sql.ts";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  SqlStorage,
  SqlStorageCursor,
} from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type { Principal } from "@githost/lib/claims";
import { AGENT_IDS } from "@githost/directory/read";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as CreatorPath from "@githost/lib/creator-path";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type * as Feed from "../src/tenant/feed/feed.ts";
import * as Listing from "../src/tenant/listing/listing.ts";
import * as DirectorySql from "../src/tenant/directory/directory-sql.ts";
import * as StatusSql from "../src/tenant/status/status-sql.ts";
import * as IncidentSql from "../src/tenant/listing/incident-sql.ts";
import * as ListingOps from "../src/tenant/listing/listing-ops.ts";
import listingMachineEnded0001 from "../migrations/listing-machine-ended/0001-index.sql";
import listingMachineOff0001 from "../migrations/listing-machine-off/0001-index.sql";
import * as ListingSql from "../src/tenant/listing/listing-sql.ts";
import * as RetiredSql from "../src/tenant/listing/retired-sql.ts";
import * as SpendOps from "../src/tenant/listing/spend-ops.ts";
import * as SpendSql from "../src/tenant/listing/spend-sql.ts";
import * as TimelineSql from "../src/tenant/timeline/timeline-sql.ts";
import { applyDirectory } from "./directory.ts";
import { ACCOUNTS } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, rowsOf as routeRows } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const A = ACCOUNTS;
const T = "t" + String(A.person);
const AGENT = A.agent;
/** A second agent of person's, made by the first. */
const CHILD = 2 ** 40 + 900;

function personSeal(token: Principal["token"] = null): Promise<string> {
  const sub: Principal = {
    kind: "user",
    id: A.person,
    login: "mona",
    owner: null,
    chain: [],
    token,
    credential:
      token === null
        ? { kind: "signed-in" }
        : { kind: "token", id: token.id, expiresAt: null },
    session: null,
    grantVersion: null,
  };
  return testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
}

function serviceSeal(purpose: string, forId: number | null): Promise<string> {
  return testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "service",
      purpose,
      ...(forId === null ? { anonymous: true as const } : { for: forId }),
    },
  });
}

async function call(
  method: string,
  path: string,
  seal: string,
  body: unknown = null,
): Promise<Response> {
  return env.TenantDomain.getByName(T).fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(
  method: string,
  path: string,
  seal: string,
  body: unknown = null,
): Promise<unknown> {
  const res = await call(method, path, seal, body);
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      method + " " + path + " → " + String(res.status) + " " + text,
    );
  return text === "" ? null : JSON.parse(text);
}

async function deliver(
  id: number,
  events: readonly Ingest.StreamEvent[],
  epoch?: number,
): Promise<void> {
  await ok(
    "POST",
    "/replication/deliver",
    await serviceSeal("replication", null),
    { stream: { kind: "account", id, epoch }, events },
  );
}

function within<R>(run: (sql: SqlStorage) => R): Promise<R> {
  return runInDurableObject(
    env.TenantDomain.getByName(T),
    (_i: TenantDomain, state: DurableObjectState) => run(state.storage.sql),
  );
}

/** `sql`, counting the rows each statement read and wrote once consumed. */
function metered(sql: SqlStorage): {
  readonly sql: SqlStorage;
  readonly rows: () => { readonly read: number; readonly written: number };
} {
  const cursors: SqlStorageCursor<Record<string, SqlValue>>[] = [];
  const proxy = new Proxy(sql, {
    get(target, key, receiver) {
      if (key !== "exec") return Reflect.get(target, key, receiver) as unknown;
      return (query: string, ...bindings: unknown[]) => {
        const cursor = target.exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      };
    },
  });
  return {
    sql: proxy,
    rows: () => ({
      read: cursors.reduce((n, c) => n + c.rowsRead, 0),
      written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
    }),
  };
}
type SqlValue = ArrayBuffer | string | number | null;

/** person's Tenant, constructed fresh, with person's account and its agent created. */
async function freshTenant(): Promise<void> {
  await applyDirectory(env.directory);
  await ok("DELETE", "/", await serviceSeal("delete", null));
  await ok("POST", "/", await serviceSeal("construct", null), {
    tenantId: A.person,
    kind: "User",
    firstOwner: null,
  });
  await deliver(A.person, [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: A.person,
      login: "mona",
      kind: "User",
      ownerId: null,
      name: "Mona",
    },
  ]);
}

/** The table a Tenant kept session moments in, which timeline/0009 drops once its rows are carried. */
const momentsTable = (sql: SqlStorage): void => {
  sql.exec(
    "CREATE TABLE timeline_session (seq INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, " +
      "session TEXT NOT NULL, moment TEXT NOT NULL, why TEXT, until INTEGER, detail TEXT, " +
      "at INTEGER NOT NULL, by_id INTEGER)",
  );
};

describe("the owner's listing row", () => {
  beforeEach(freshTenant);

  it("is kept from the agent's stream and answered in tree order, newest change first and by id", async () => {
    // The repository its goal is in: what it's on shows to those who read it.
    await ok(
      "POST",
      "/replication/deliver",
      await serviceSeal("replication", null),
      {
        stream: { kind: "repo", id: 9000 },
        events: [
          {
            type: "repo/created",
            seq: 1,
            at: 1,
            repoId: 9000,
            name: "kiosk",
            ownerId: A.person,
            visibility: "private",
          },
        ],
      },
    );
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "Mona's bot",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 11,
        accountId: AGENT,
        chain: [A.person],
      },
      {
        type: "account/run",
        seq: 3,
        at: 12,
        accountId: AGENT,
        state: "running",
        since: 12,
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
        goal: "mona/kiosk#3",
        stopped: null,
        offline: null,
      },
      {
        type: "account/spend",
        seq: 4,
        at: 13,
        accountId: AGENT,
        spent: 1_500_000,
        budget: 5_000_000,
        allotted: 1_000_000,
        exhaustedAt: null,
        own: 1_500_000,
        ownSince: null,
        on: [],
      },
    ]);
    await deliver(CHILD, [
      {
        type: "account/created",
        seq: 1,
        at: 20,
        accountId: CHILD,
        login: "mona/helper",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 21,
        accountId: CHILD,
        chain: [AGENT, A.person],
      },
      {
        type: "account/standing",
        seq: 3,
        at: 22,
        accountId: CHILD,
        version: 1,
        state: "live",
        stopped: {
          at: 22,
          by: "mona",
          why: "wait for review",
          top: "mona/mona-bot",
        },
        given: null,
      },
    ]);
    const seal = await personSeal();
    const tree = await ok("GET", "/agents/listing?sort=tree&limit=10", seal);
    expect(tree).toMatchObject({
      agents: [
        {
          accountId: AGENT,
          login: "mona-bot",
          name: "Mona's bot",
          createdAt: 10,
          depth: 0,
          created: 1,
          run: { state: "running", since: 12, session: "s1" },
          goal: "mona/kiosk#3",
          spend: {
            spent: 1_500_000,
            budget: 5_000_000,
            allotted: 1_000_000,
            exhaustedAt: null,
          },
          stop: null,
          readyForYou: false,
          statusWithheld: false,
          creatorLeft: false,
        },
        {
          accountId: CHILD,
          login: "helper",
          depth: 1,
          creatorId: AGENT,
          stop: {
            at: 22,
            by: "mona",
            why: "wait for review",
            top: "mona/mona-bot",
          },
          readyForYou: true,
        },
      ],
      next: null,
    });
    // Below the agent, by name: its subtree without it.
    expect(
      await ok("GET", "/agents/listing?sort=tree&below=mona-bot", seal),
    ).toMatchObject({ agents: [{ accountId: CHILD }] });
    // Newest change first; only those ready for their owner.
    expect(await ok("GET", "/agents/listing?sort=changed", seal)).toMatchObject(
      { agents: [{ accountId: CHILD }, { accountId: AGENT }] },
    );
    expect(
      await ok("GET", "/agents/listing?sort=changed&ready=1", seal),
    ).toMatchObject({ agents: [{ accountId: CHILD }] });
    // Combinations no index serves are refused.
    expect(
      (await call("GET", "/agents/listing?sort=tree&ready=1", seal)).status,
    ).toBe(422);
    expect(
      (await call("GET", "/agents/listing?sort=changed&below=1", seal)).status,
    ).toBe(422);
    // By id, for auth's lists: in the order asked, one it lacks left out, statuses withheld.
    expect(
      await ok(
        "GET",
        "/agents/listing/rows?ids=" + [CHILD, 12345, AGENT].join(","),
        await serviceSeal("listing", A.person),
      ),
    ).toMatchObject({
      agents: [
        { accountId: CHILD, statusWithheld: true },
        { accountId: AGENT, statusWithheld: true },
      ],
    });
    // A spend alone keeps its place in the changed order; its budget spent moves it and makes it ready.
    await deliver(AGENT, [
      {
        type: "account/spend",
        seq: 5,
        at: 30,
        accountId: AGENT,
        spent: 1_600_000,
        budget: 5_000_000,
        allotted: 1_000_000,
        exhaustedAt: null,
        own: 1_600_000,
        ownSince: null,
        on: [],
      },
    ]);
    expect(await ok("GET", "/agents/listing?sort=changed", seal)).toMatchObject(
      {
        agents: [
          { accountId: CHILD },
          { accountId: AGENT, spend: { spent: 1_600_000 } },
        ],
      },
    );
    await deliver(AGENT, [
      {
        type: "account/spend",
        seq: 6,
        at: 40,
        accountId: AGENT,
        spent: 4_000_000,
        budget: 5_000_000,
        allotted: 1_000_000,
        exhaustedAt: 40,
        own: 4_000_000,
        ownSince: null,
        on: [],
      },
    ]);
    expect(
      await ok("GET", "/agents/listing?sort=changed&ready=1", seal),
    ).toMatchObject({
      agents: [{ accountId: AGENT, readyForYou: true }, { accountId: CHILD }],
    });
    // Retired: its row goes, and its creator counts one fewer.
    await deliver(CHILD, [
      { type: "account/retired", seq: 4, at: 50, accountId: CHILD },
    ]);
    expect(await ok("GET", "/agents/listing?sort=tree", seal)).toMatchObject({
      agents: [{ accountId: AGENT, created: 0 }],
    });
  });

  it("reads a page in one index range, flat as the team grows; a spend tick writes the row and its places among those to add up and those with no budget", async () => {
    const pagesAt = (size: number) =>
      within((raw) => {
        raw.exec("DELETE FROM agent_listing");
        const owner = CreatorPath.segment(A.person);
        for (let i = 0; i < size; i++) {
          const id = 2 ** 40 + 10_000 + i;
          // A root every 21 (1 + 4 + 16), each making four, three levels down.
          const offset = i % 21;
          const root = id - offset;
          const parent =
            offset === 0
              ? null
              : offset <= 4
                ? root
                : root + 1 + Math.floor((offset - 5) / 4);
          const path =
            owner +
            (parent === null
              ? ""
              : (parent === root ? "" : CreatorPath.segment(root)) +
                CreatorPath.segment(parent)) +
            CreatorPath.segment(id);
          raw.exec(
            "INSERT INTO agent_listing (account_id, login, name, created_at, path, creator_id, " +
              "changed_at, said_at, ready, stopped_at, stopped_by) VALUES (?, ?, '', 0, ?, ?, ?, ?, ?, ?, ?)",
            id,
            "a" + String(id),
            path,
            parent ?? A.person,
            1_000 + i,
            1_000 + i,
            i % 7 === 0 ? 1 : 0,
            i % 7 === 0 ? 1_000 + i : null,
            i % 7 === 0 ? "mona" : null,
          );
        }
        const read = (q: Parameters<typeof ListingSql.page>[1]): number => {
          const m = metered(raw);
          ListingSql.page(m.sql, q);
          return m.rows().read;
        };
        const base = {
          below: null,
          ready: false,
          creator: null,
          repo: null,
          after: null,
          limit: 100,
          incident: null,
        } as const;
        return {
          tree: read({ ...base, sort: "tree" }),
          below: read({
            ...base,
            sort: "tree",
            below: owner + CreatorPath.segment(2 ** 40 + 10_000 + 21),
          }),
          changed: read({ ...base, sort: "changed" }),
          ready: read({ ...base, sort: "changed", ready: true }),
          status: read({ ...base, sort: "status" }),
          creator: read({
            ...base,
            sort: "status",
            creator: 2 ** 40 + 10_000 + 21,
          }),
          stopped: read({ ...base, sort: "stopped" }),
          stoppedMade: read({
            ...base,
            sort: "stopped",
            creator: 2 ** 40 + 10_000 + 21,
          }),
        };
      });
    const small = await pagesAt(1_000);
    const large = await pagesAt(3_000);
    expect(large).toEqual(small);
    for (const [kind, n] of Object.entries(large))
      expect(n, kind).toBeLessThanOrEqual(kind === "below" ? 21 : 110);
    const writes = await within((raw) => {
      const id = 2 ** 40 + 10_001;
      const spent = (n: number) => ({
        spent: n,
        budget: null,
        allotted: 0,
        exhaustedAt: null,
        own: n,
        ownSince: null,
        on: [],
      });
      // The first starts its count, once; every one after it is a tick.
      ListingSql.setSpend(raw, id, spent(1), 4);
      const tick = metered(raw);
      ListingSql.setSpend(tick.sql, id, spent(2), 5);
      const run = metered(raw);
      ListingSql.setRun(
        run.sql,
        id,
        {
          state: "running",
          since: 6,
          session: "s9",
          resting: null,
          cause: null,
          last: null,
        },
        null,
        {
          account: null,
          at: null,
          on: null,
          repoId: null,
          thing: null,
          machine: null,
          machineName: null,
          lasts: false,
          words: null,
        },
        null,
        null,
        null,
        null,
        null,
        6,
      );
      const status = metered(raw);
      ListingSql.setStatus(
        status.sql,
        id,
        { id: 1, text: "on it", issue: null, at: 7 },
        7,
      );
      return {
        spendTick: tick.rows().written,
        runTransition: run.rows().written,
        statusSet: status.rows().written,
      };
    });
    console.log("LISTING WRITES", JSON.stringify(writes));
    // The row (1); for a spend, its entry among those with some to add up (1), and among those with no budget that are
    // up (1); for a change the page orders by,
    // its entry in the changed index out and in (2);
    // for a session that starts, its entry among those with one up, too (1);
    // for a status, its entries among the team's and among its maker's (4).
    expect(writes.spendTick).toBe(3);
    expect(writes.runTransition).toBeLessThanOrEqual(4);
    expect(writes.statusSet).toBeLessThanOrEqual(5);
  });

  it("counts the agents stopped by one cause nobody chose as one incident, flat as the team grows", async () => {
    const agents = [AGENT, AGENT + 1, AGENT + 2];
    const budget = { kind: "account" as const, id: String(AGENT) };
    const runOf = (
      accountId: number,
      seq: number,
      stopped: Ingest.AgentStopped | null,
      live = true,
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: seq,
      accountId,
      state: !live ? "none" : stopped === null ? "running" : "asleep",
      since: seq,
      session: live ? "s" + String(accountId) : null,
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
      stopped,
      offline: null,
    });
    for (const [i, id] of agents.entries())
      await deliver(id, [
        {
          type: "account/created",
          seq: 1,
          at: 1,
          accountId: id,
          login: "mona/bot-" + String(i),
          kind: "Bot",
          ownerId: A.person,
          name: "Bot " + String(i),
        },
        runOf(id, 2, {
          cause: "budget",
          about: budget,
          since: 100 + i,
          until: null,
        }),
      ]);
    // One on a usage limit, which its next word moves later.
    await deliver(AGENT + 3, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: AGENT + 3,
        login: "mona/bot-3",
        kind: "Bot",
        ownerId: A.person,
        name: "Bot 3",
      },
      runOf(AGENT + 3, 2, {
        cause: "limit",
        about: { kind: "runner", id: "r1", of: null },
        since: 50,
        until: 1_000,
      }),
      runOf(AGENT + 3, 3, {
        cause: "limit",
        about: { kind: "runner", id: "r1", of: null },
        since: 50,
        until: 2_000,
      }),
    ]);
    const seal = await personSeal();
    const read = () => ok("GET", "/agents/incidents", seal);
    expect(await read()).toEqual({
      incidents: [
        {
          cause: "budget",
          about: "account:" + String(AGENT),
          since: 100,
          until: null,
          agents: 3,
          login: "mona/bot-0",
          // Named only where it stopped one.
          agent: null,
          asleep: true,
        },
        {
          cause: "limit",
          about: "runner:r1",
          since: 50,
          until: 2_000,
          agents: 1,
          login: null,
          agent: "bot-3",
          asleep: true,
        },
      ],
      total: { incidents: 2, agents: 4 },
    });
    // One of them ended, for someone to start again, while the others are asleep: some of each. Counted
    // from its rows as a deploy's migration does, it says the same.
    const ended = runOf(
      AGENT + 1,
      3,
      { cause: "budget", about: budget, since: 101, until: null },
      false,
    );
    await deliver(AGENT + 1, [ended]);
    const some = {
      incidents: [{ cause: "budget", agents: 3, asleep: null }, {}],
    };
    expect(await read()).toMatchObject(some);
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      async (_domain, state) => {
        const { sql } = state.storage;
        const counts = () =>
          sql
            .exec(
              "SELECT cause, agents, asleep FROM agent_incident ORDER BY cause",
            )
            .toArray();
        const was = counts();
        expect(was).toEqual([
          { cause: "budget", agents: 3, asleep: 2 },
          { cause: "limit", agents: 1, asleep: 1 },
        ]);
        sql.exec("ALTER TABLE agent_incident DROP COLUMN asleep");
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'listing-incident' AND version = 2",
        );
        applyAspectMigrations(state.storage, ListingSql.migrations);
        expect(counts()).toEqual(was);
      },
    );
    // Which agents: one incident's, a page at a time.
    const page = await ok(
      "GET",
      "/agents/listing?sort=incident&cause=budget&about=account%3A" +
        String(AGENT) +
        "&limit=2",
      seal,
    );
    expect(page).toMatchObject({
      agents: [{ accountId: AGENT }, { accountId: AGENT + 1 }],
      next: String(AGENT + 1),
    });
    // Someone's stop, a revocation, going back to work and retiring each take one out; the last
    // takes the incident with it.
    await deliver(AGENT, [
      {
        type: "account/standing",
        seq: 3,
        at: 3,
        accountId: AGENT,
        version: 1,
        state: "live",
        stopped: { at: 3, by: "mona", why: "" },
        given: null,
      },
    ]);
    // A stop with no reason is kept as "", and read as none: there's one form for "no reason".
    const stop = await within((sql) => ListingSql.select(sql, AGENT)?.stop);
    expect(stop).toStrictEqual({
      at: 3,
      by: "mona",
      why: undefined,
      top: undefined,
    });
    await deliver(AGENT + 1, [
      { type: "account/revoked", seq: 4, at: 4, accountId: AGENT + 1 },
      runOf(AGENT + 1, 5, {
        cause: "budget",
        about: budget,
        since: 101,
        until: null,
      }),
    ]);
    await deliver(AGENT + 3, [runOf(AGENT + 3, 4, null)]);
    expect(await read()).toMatchObject({
      incidents: [{ cause: "budget", agents: 1 }],
      total: { incidents: 1, agents: 1 },
    });
    expect(
      await within((sql) => ListingSql.select(sql, AGENT)?.incident),
    ).toMatchObject({ cause: "budget" });
    await deliver(AGENT + 2, [
      { type: "account/retired", seq: 3, at: 3, accountId: AGENT + 2 },
    ]);
    // A stop lifted counts it again.
    await deliver(AGENT, [
      {
        type: "account/standing",
        seq: 4,
        at: 4,
        accountId: AGENT,
        version: 2,
        state: "live",
        stopped: null,
        given: null,
      },
    ]);
    expect(await read()).toMatchObject({
      incidents: [{ cause: "budget", agents: 1, since: 100 }],
      total: { incidents: 1, agents: 1 },
    });
    // The answer reads the same rows however many agents are stopped: the incident and the total,
    // and its one agent's listing row, which names it.
    const rows = await within((raw) => {
      const m = metered(raw);
      IncidentSql.most(m.sql, 20);
      IncidentSql.total(m.sql);
      return m.rows().read;
    });
    expect(rows).toBeLessThanOrEqual(3);
  });

  it("adds what each agent spent itself to it, those above it and the team, its first spend included", async () => {
    const lead = AGENT;
    const below = AGENT + 1;
    const spendOf = (
      accountId: number,
      seq: number,
      own: number,
      budget: number | null = null,
    ): Ingest.StreamEvent => ({
      type: "account/spend",
      seq,
      at: seq,
      accountId,
      spent: own,
      budget,
      allotted: 0,
      exhaustedAt: null,
      own,
      ownSince: null,
      on: [],
    });
    await deliver(lead, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: lead,
        login: "mona/lead",
        kind: "Bot",
        ownerId: A.person,
        name: "Lead",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 2,
        accountId: lead,
        chain: [A.person],
      },
      spendOf(lead, 3, 400_000, 10_000_000),
      spendOf(lead, 4, 1_000_000, 10_000_000),
    ]);
    await deliver(below, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: below,
        login: "mona/below",
        kind: "Bot",
        ownerId: A.person,
        name: "Below",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 2,
        accountId: below,
        chain: [lead, A.person],
      },
      spendOf(below, 3, 2_000_000),
    ]);
    const now = Date.now();
    const quarter = 15 * 60_000;
    const day = 86_400_000;
    const at = [
      Math.floor(now / day) * day - day,
      Math.floor(now / day) * day,
      Math.floor(now / day) * day + day,
    ];
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        const context = instance.initContext(reads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        SpendOps.step(context, now);
      },
    );
    const seal = await personSeal();
    const read = await ok("GET", "/agents/spend?at=" + at.join(","), seal);
    expect(read).toMatchObject({
      days: [0, 3_000_000],
      lastHour: 3_000_000,
      left: 9_000_000,
      noLimit: { agents: 0, more: false, who: [] },
      // One made by a person spent today: the leads are those right below it.
      leads: [{ accountId: below, login: "below", days: [0, 2_000_000] }],
    });
    // Revoked, the lead can spend none of what it has left, so the team has none; given back, it does.
    await within((sql) => ListingSql.setRevoked(sql, lead, 5));
    expect(
      await ok("GET", "/agents/spend?at=" + at.join(","), seal),
    ).toMatchObject({ left: null });
    await within((sql) => ListingSql.setRevoked(sql, lead, null));
    expect(
      await ok("GET", "/agents/spend?at=" + at.join(","), seal),
    ).toMatchObject({ left: 9_000_000 });
    // The lead's own row has its own and everyone's below it.
    const rows = await within((sql) =>
      sql
        .exec<{ id: number; total: number }>(
          "SELECT account_id AS id, spend_total AS total FROM agent_listing WHERE spend_total > 0 ORDER BY account_id",
        )
        .toArray(),
    );
    expect(rows).toEqual([
      { id: lead, total: 3_000_000 },
      { id: below, total: 2_000_000 },
    ]);
    // A second step with nothing new adds nothing.
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        const context = instance.initContext(reads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        SpendOps.step(context, now + quarter);
      },
    );
    expect(
      await ok("GET", "/agents/spend?at=" + at.join(","), seal),
    ).toMatchObject({ days: [0, 3_000_000] });
    // Home asks for it with what a merge got done (githost#218), as its own route answers it.
    const both = "?at=" + at.join(",") + "&month=" + at.join(",");
    expect(await ok("GET", "/agents/home" + both, seal)).toEqual({
      month: [0, 3_000_000],
      spend: await ok("GET", "/agents/spend?at=" + at.join(","), seal),
      done: { closed: [], more: false },
      askedFor: { jobs: [], more: false },
      toTry: { offers: [], more: false },
      machines: {
        period: new Date().toISOString().slice(0, 7),
        usedMicros: 0,
      },
      failing: [],
    });
    // Its repositories that fail their checks, whoever has said so: the latest pushed first, and none that's archived,
    // passes, or has had no push for weeks (githost#157).
    const failing = await runInDurableObject(
      env.TenantDomain.getByName(T),
      (_, state) => {
        const { sql } = state.storage;
        const add = (
          id: number,
          checks: string,
          days: number,
          archived = 0,
        ): void => {
          sql.exec(
            "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at, archived, checks) " +
              "VALUES (?, ?, ?, 'public', 1, 1, ?, ?, ?)",
            id,
            "failing-" + String(id),
            1,
            now - days * 86_400_000,
            archived,
            JSON.stringify({ state: checks }),
          );
        };
        add(901, "failing", 2);
        add(902, "failing", 1);
        add(903, "failing", 1, 1);
        add(904, "passing", 1);
        add(905, "failing", 20);
        // An organization with checks that aren't JSON still gets the index, which passes that repository over.
        add(906, "failing", 1);
        sql.exec("UPDATE repos SET checks = 'failing' WHERE repo_id = 906");
        sql.exec("DROP INDEX repos_failing_by_pushed");
        const index = DirectorySql.migrations.find(
          (m) => m.name === "failing-by-pushed",
        );
        if (index === undefined || !("sql" in index))
          throw new Error("no index");
        sql.exec(index.sql);
        const plan = sql
          .exec<{ detail: string }>(
            "EXPLAIN QUERY PLAN SELECT repo_id AS id FROM repos " +
              "WHERE archived = 0 AND CASE WHEN json_valid(checks) THEN json_extract(checks, '$.state') END = 'failing' " +
              "AND pushed_at > ? " +
              "ORDER BY pushed_at DESC, repo_id DESC LIMIT ?",
            1,
            1,
          )
          .toArray()
          .map((r) => r.detail)
          .join();
        const found = DirectorySql.selectFailing(
          sql,
          now - 14 * 86_400_000,
          10,
        );
        const first = DirectorySql.selectFailing(sql, now - 14 * 86_400_000, 1);
        return { plan, found, first };
      },
    );
    expect(failing.found).toEqual([902, 901]);
    expect(failing.first).toEqual([902]);
    expect(failing.plan).toContain("repos_failing_by_pushed");
    expect(failing.plan).not.toContain("TEMP B-TREE");
    expect(await ok("GET", "/agents/home" + both, seal)).toMatchObject({
      failing: [902, 901],
    });
    // Within the rows it declares.
    const used = await routeRows(env.TenantDomain.getByName(T), () =>
      ok("GET", "/agents/home" + both, seal),
    );
    const most = declared(TENANT_ROUTES, "GET", "/agents/home");
    expect(used.read).toBeLessThanOrEqual(most.read);
    expect(used.written).toBeLessThanOrEqual(most.written);
    expect(
      (await call("GET", "/agents/spend?at=" + String(at[0] ?? 0), seal))
        .status,
    ).toBe(422);
  });

  it("adds up the team's first spend in a quarter hour at once, and later ones every five minutes", async () => {
    const quarter = 15 * 60_000;
    const start = Math.ceil(Date.now() / quarter) * quarter + quarter;
    const due = await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        const context = instance.initContext(reads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        ListingSql.insert(sql, A.person, {
          accountId: AGENT,
          login: "mona/first",
          name: "",
          at: 1,
        });
        /** It has spent `own` in all: when that's added up. */
        const spends = (own: number, at: number): number => {
          sql
            .exec("DELETE FROM actor_queue WHERE type = 'listing/spend'")
            .toArray();
          ListingSql.setSpend(
            sql,
            AGENT,
            {
              spent: own,
              budget: null,
              allotted: 0,
              exhaustedAt: null,
              own,
              ownSince: null,
              on: [],
            },
            at,
          );
          SpendOps.heard(context, at);
          const [row] = sql
            .exec<{ at: number }>(
              "SELECT scheduled AS at FROM actor_queue WHERE type = 'listing/spend'",
            )
            .toArray();
          SpendOps.step(context, at);
          return (row?.at ?? Infinity) - start;
        };
        return [
          spends(1_000, start + 1_000),
          spends(2_000, start + 2_000),
          spends(3_000, start + quarter + 1_000),
        ];
      },
    );
    expect(due).toEqual([1_000, 5 * 60_000, quarter + 1_000]);
  });

  it("keeps nine days a row: added to its quarter, rolled forward as the days turn", () => {
    const day = 86_400_000;
    const empty = { through: 10, quarters: new Array<number>(9 * 96).fill(0) };
    const sum = (w: SpendSql.Window) => w.quarters.reduce((a, b) => a + b, 0);
    const w = SpendSql.added(
      SpendSql.added(empty, 5, 10 * day + 60_000),
      7,
      12 * day + 15 * 60_000,
    );
    expect(w.through).toBe(12);
    // Day 10's first quarter, two days back, and day 12's second.
    expect(w.quarters[6 * 96]).toBe(5);
    expect(w.quarters[8 * 96 + 1]).toBe(7);
    // Day 10 is kept until day 19 ends the nine; day 12 until day 21 does.
    expect(sum(SpendSql.rolled(w, 18))).toBe(12);
    expect(sum(SpendSql.rolled(w, 19))).toBe(7);
    expect(sum(SpendSql.rolled(w, 21))).toBe(0);
    // Told of a quarter older than the days kept: as it was.
    expect(SpendSql.added(w, 9, 3 * day)).toEqual(w);
    expect(SpendSql.daysOf(w).map((d) => [d.day, d.quarters.length])).toEqual(
      Array.from({ length: 9 }, (_, k) => [4 + k, 96]),
    );
  });

  it("judges the leads by the nine days, and once the day turns rolls the rows that stopped spending", async () => {
    const day = 86_400_000;
    const d0 = Math.floor(Date.now() / day) - 20;
    const [x, y] = [AGENT, AGENT + 1];
    const result = await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        const context = instance.initContext(reads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        for (const [i, id] of [x, y].entries())
          ListingSql.insert(sql, A.person, {
            accountId: id,
            login: "mona/s" + String(i),
            name: "",
            at: 1,
          });
        const spend = (id: number, own: number, at: number) =>
          ListingSql.setSpend(
            sql,
            id,
            {
              spent: 0,
              budget: null,
              allotted: 0,
              exhaustedAt: null,
              own,
              ownSince: null,
              on: [],
            },
            at,
          );
        const leads = () => SpendSql.leads(sql, 0, 15).map((l) => l.accountId);
        const due = () =>
          sql
            .exec<{ at: number }>(
              "SELECT scheduled AS at FROM actor_queue WHERE type = 'listing/spend'",
            )
            .toArray()
            .map((r) => r.at);
        spend(x, 10_000, d0 * day);
        SpendOps.step(context, d0 * day + 3_600_000);
        const queued = due();
        spend(y, 6_000, (d0 + 5) * day);
        SpendOps.step(context, (d0 + 5) * day + 3_600_000);
        const before = leads();
        // Nine days on, nothing new: x's spending has left its days, y's hasn't.
        SpendOps.step(context, (d0 + 9) * day + 60_000);
        return {
          before,
          after: leads(),
          queued,
          totals: sql
            .exec<{ id: number; total: number; through: number }>(
              "SELECT account_id AS id, spend_total AS total, spend_through AS through FROM agent_listing WHERE account_id IN (?, ?) ORDER BY account_id",
              x,
              y,
            )
            .toArray(),
        };
      },
    );
    expect(result.before).toEqual([x, y]);
    expect(result.after).toEqual([y]);
    expect(result.totals).toEqual([
      { id: x, total: 0, through: d0 + 9 },
      { id: y, total: 6_000, through: d0 + 9 },
    ]);
    // Something spent stays in the days kept, so the step comes back once the next day turns.
    expect(result.queued).toContain((d0 + 1) * day + 60_000);
  });

  it("starts counting at a total begun long before its row first hears it", async () => {
    const spend = (own: number, ownSince: number) => ({
      spent: own,
      budget: null,
      allotted: 0,
      exhaustedAt: null,
      own,
      ownSince,
      on: [],
    });
    const at = 100 * 3_600_000;
    const pending = await within((sql) => {
      const read = (id: number) =>
        sql
          .exec<{ n: number }>(
            "SELECT spend_pending AS n FROM agent_listing WHERE account_id = ?",
            id,
          )
          .one().n;
      for (const [i, id] of [AGENT, AGENT + 1].entries())
        ListingSql.insert(sql, A.person, {
          accountId: id,
          login: "mona/a" + String(i),
          name: "",
          at: 1,
        });
      // Rebuilt: an hour of spend is in the first total it hears.
      ListingSql.setSpend(sql, AGENT, spend(9_000, at - 3_600_000), at);
      const rebuilt = read(AGENT);
      ListingSql.setSpend(sql, AGENT, spend(9_500, at - 3_600_000), at + 1);
      // New: its first spend, told a moment later.
      ListingSql.setSpend(sql, AGENT + 1, spend(700, at - 1_000), at);
      return { rebuilt, after: read(AGENT), fresh: read(AGENT + 1) };
    });
    expect(pending).toEqual({ rebuilt: 0, after: 500, fresh: 700 });
  });

  it("keeps Home's reads, its step and a stop's in and out within their rows, however many agents", async () => {
    // A team githost's own size: a few hundred agents, each a lead with spend on all nine days.
    const n = 300;
    const now = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 43_200_000;
    const stop = (i: number): Ingest.AgentStopped => ({
      cause: "turn-refused",
      about: { kind: "account", id: String(AGENT + (i % 30)) },
      since: i,
      until: null,
    });
    const measured = await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        const context = instance.initContext(reads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        const rowsOf = (run: (sql: SqlStorage) => void) => {
          const m = metered(sql);
          run(m.sql);
          return m.rows();
        };
        const run = (
          on: SqlStorage,
          id: number,
          s: Ingest.AgentStopped | null,
        ) =>
          ListingSql.setRun(
            on,
            id,
            {
              state: "asleep",
              since: 5,
              session: "s",
              resting: null,
              cause: null,
              last: null,
            },
            null,
            {
              account: null,
              at: null,
              on: null,
              repoId: null,
              thing: null,
              machine: null,
              machineName: null,
              lasts: false,
              words: null,
            },
            null,
            s,
            null,
            null,
            null,
            5,
          );
        for (let i = 0; i < n; i++) {
          const id = AGENT + i;
          ListingSql.insert(sql, A.person, {
            accountId: id,
            login: "mona/a" + String(i),
            name: "",
            at: 1,
          });
          run(sql, id, stop(i));
        }
        // Every lead with a row on each of the nine days read, and everyone with spend to add.
        for (let d = 8; d >= 0; d--) {
          for (let i = 0; i < n; i++)
            ListingSql.setSpend(
              sql,
              AGENT + i,
              {
                spent: 0,
                budget: 1_000_000,
                allotted: 0,
                exhaustedAt: null,
                own: (9 - d) * 1_000,
                ownSince: null,
                on: [],
              },
              5,
            );
          if (d > 0) SpendOps.step(context, now - d * 86_400_000);
        }
        const step = rowsOf((on) =>
          SpendOps.step({ ...context, sql: on }, now),
        );
        const bounds = Array.from(
          { length: 9 },
          (_, i) => now + (i - 7.5) * 86_400_000 + 3_600_000,
        );
        return {
          bounds,
          step: { read: step.read / n, written: step.written / n },
          spend: rowsOf((on) => void SpendOps.spendOf(on, bounds, now)),
          stops: rowsOf((on) => void ListingOps.incidentsOf(on)),
          out: rowsOf((on) => run(on, AGENT + 31, null)),
          in: rowsOf((on) => run(on, AGENT + 31, stop(31))),
        };
      },
    );
    // And the routes Home calls, whole: what they read besides the ops (the people, the access).
    const seal = await personSeal();
    const at = measured.bounds.join(",");
    const routes = {
      home: await routeRows(env.TenantDomain.getByName(T), () =>
        ok("GET", "/agents/home?at=" + at + "&month=" + at, seal),
      ),
      spend: await routeRows(env.TenantDomain.getByName(T), () =>
        ok("GET", "/agents/spend?at=" + at, seal),
      ),
      incidents: await routeRows(env.TenantDomain.getByName(T), () =>
        ok("GET", "/agents/incidents", seal),
      ),
    };
    console.log(
      "HOME ROWS",
      JSON.stringify({ ...measured, bounds: undefined, routes }),
    );
    for (const [name, used] of Object.entries(routes)) {
      const most = declared(TENANT_ROUTES, "GET", "/agents/" + name);
      expect(used.read).toBeLessThanOrEqual(most.read);
      expect(used.written).toBeLessThanOrEqual(most.written);
    }
    // The wiki's What-the-main-pages-read: Home's budgets.
    // A step takes 100 of these 300, so each agent that spent writes about 12 rows: 4 to add it to Home's days, and 8 for
    // where its money went, by agent, by what for and when it last did (githost#388; 1.34 here without them).
    expect(measured.step.written).toBeLessThanOrEqual(4.1);
    for (const move of [measured.in, measured.out]) {
      expect(move.read).toBeLessThanOrEqual(10);
      // Into agent_listing_stopped (sort=stopped) is one of them: 5 without it, 6 with (githost#675).
      // And into or out of agent_listing_stuck_made (githost#1178), as it can't go on or can again.
      // Into agent_listing_needs, what its person is told from, is another (githost#157).
      expect(move.written).toBeLessThanOrEqual(8);
    }
    expect(measured.spend.read).toBeLessThanOrEqual(20);
    expect(measured.spend.written).toBe(0);
    expect(measured.stops.read).toBeLessThanOrEqual(45);
    expect(measured.stops.written).toBe(0);
  });

  /** Two agents of one name, both listed. */
  function twoOfOneName(sql: SqlStorage): void {
    for (const [accountId, login] of [
      [AGENT, "mona/Bot"],
      [CHILD, "mona/bot"],
    ] as const)
      ListingSql.insert(sql, A.person, { accountId, login, name: "", at: 1 });
  }

  it("holds two agents with one name: it answers with both, and by name with the newer", async () => {
    await within(twoOfOneName);
    expect(
      await ok("GET", "/agents/listing?sort=tree", await personSeal()),
    ).toMatchObject({
      agents: [
        { accountId: AGENT, login: "Bot" },
        { accountId: CHILD, login: "bot" },
      ],
    });
    await within((sql) => {
      expect(ListingSql.selectByLogin(sql, "mona/BOT")?.accountId).toBe(
        Math.max(AGENT, CHILD),
      );
    });
  });

  it("hears again that an agent retired in a few rows, however many the owner has retired", async () => {
    const first = 2 ** 40 + 20_000;
    const rowsAt = async (
      retired: number,
      id: number,
    ): Promise<{ readonly read: number; readonly written: number }> => {
      await within((sql) => {
        sql.exec(
          "WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?) " +
            "INSERT OR REPLACE INTO accounts (account_id, login, kind, name, owner_id, chain, retired_at) " +
            "SELECT ? + i, 'mona/old' || i, 'Bot', '', ?, json_array(?), 2 FROM n",
          retired,
          first,
          A.person,
          A.person,
        );
      });
      const seal = await serviceSeal("replication", null);
      return runInDurableObject(
        env.TenantDomain.getByName(T),
        async (instance: TenantDomain) => {
          const context = instance.initContext(reads(env.directory));
          if (context === undefined) throw new Error("no Tenant");
          const m = metered(context.sql);
          instance.context = { ...context, sql: m.sql };
          const answer = await instance.fetch(
            new Request("https://tenant.local/replication/deliver", {
              method: "POST",
              headers: {
                Authorization: "Bearer " + seal,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                stream: { kind: "account", id },
                events: [
                  { type: "account/retired", seq: 1, at: 1, accountId: id },
                ],
              }),
            }),
          );
          expect(answer.status).toBe(200);
          const rows = m.rows();
          instance.context = undefined;
          return rows;
        },
      );
    };
    // Not the first: a statement's first run can be counted a row differently.
    await rowsAt(10, first);
    const few = await rowsAt(10, first + 1);
    const many = await rowsAt(300, first + 2);
    console.log("rows to hear of one again", few, many);
    expect(many).toEqual(few);
    expect(many.read).toBeLessThanOrEqual(60);
    expect(many.written).toBeLessThanOrEqual(15);
  });

  it("goes by what an account says it is as its stream starts over, whatever was said since", async () => {
    const chain = [A.person];
    const base = (at: number): Ingest.StreamEvent[] => [
      {
        type: "account/created",
        seq: 1,
        at,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "Mona's bot",
      },
      { type: "account/chain", seq: 2, at, accountId: AGENT, chain },
    ];
    const stands = (
      seq: number,
      version: number,
      stopped: { readonly at: number; readonly by: string } | null,
    ): Ingest.StreamEvent => ({
      type: "account/standing",
      seq,
      at: 20 + seq,
      accountId: AGENT,
      version,
      state: "live",
      stopped,
      given: null,
    });
    const held = (): Promise<{
      readonly standing: ReturnType<typeof ReachSql.selectStanding>;
      readonly row: ReturnType<typeof ListingSql.select>;
      readonly retiredAt: number | null;
    }> =>
      within((sql) => ({
        standing: ReachSql.selectStanding(sql, AGENT),
        row: ListingSql.select(sql, AGENT),
        retiredAt: sql
          .exec<{ retiredAt: number | null }>(
            "SELECT retired_at AS retiredAt FROM accounts WHERE account_id = ?",
            AGENT,
          )
          .one().retiredAt,
      }));
    await deliver(AGENT, [...base(10), stands(3, 1, null)]);
    // Since the moment it goes back to: a goal, then stopped, then retired.
    await deliver(AGENT, [
      {
        type: "account/goal",
        seq: 4,
        at: 14,
        accountId: AGENT,
        state: "working",
        sentence: "Ship it.",
        setBy: A.person,
        setAt: 14,
        claim: null,
        lastCall: null,
        version: 1,
      },
      stands(5, 2, { at: 25, by: "mona" }),
    ]);
    expect((await held()).row).toMatchObject({
      held: { sentence: "Ship it." },
      stop: { by: "mona" },
    });

    // Back to before the stop and the goal, at a version past the one held.
    await deliver(AGENT, [...base(10), stands(3, 3, null)], 1_000);
    let now = await held();
    expect(now.standing).toMatchObject({ version: 3, stopped: null });
    // What was under way when it was stopped doesn't come back with it.
    expect(now.standing?.resumedAt).toEqual(expect.any(Number));
    expect(now.row).toMatchObject({ held: null, stop: null, created: 0 });
    // A stop after that is heard, and what the old run of the stream still sends is refused.
    await deliver(AGENT, [stands(4, 4, { at: 30, by: "mona" })], 1_000);
    expect((await held()).standing).toMatchObject({
      version: 4,
      stopped: { by: "mona" },
    });
    const late = await call(
      "POST",
      "/replication/deliver",
      await serviceSeal("replication", null),
      { stream: { kind: "account", id: AGENT }, events: [stands(9, 9, null)] },
    );
    await late.text();
    expect(late.status).toBe(410);

    // Retired, then back to before it was: listed again, under whoever made it.
    await deliver(
      AGENT,
      [{ type: "account/retired", seq: 5, at: 40, accountId: AGENT }],
      1_000,
    );
    now = await held();
    expect([now.row, now.retiredAt]).toEqual([undefined, 40]);
    await deliver(AGENT, [...base(10), stands(3, 5, null)], 2_000);
    now = await held();
    expect(now.retiredAt).toBeNull();
    expect(now.row).toMatchObject({ accountId: AGENT, stop: null });
    // Still retired as it starts over: it stays so, since when it was.
    await deliver(
      AGENT,
      [
        ...base(10),
        { type: "account/retired", seq: 3, at: 50, accountId: AGENT },
        stands(4, 6, null),
      ],
      3_000,
    );
    await deliver(
      AGENT,
      [
        ...base(10),
        { type: "account/retired", seq: 3, at: 50, accountId: AGENT },
        stands(4, 7, null),
      ],
      4_000,
    );
    now = await held();
    expect([now.row, now.retiredAt]).toEqual([undefined, 50]);
  });

  it("shows an agent revoked since as not revoked once its account starts over from before", async () => {
    const stands = (
      seq: number,
      version: number,
      state: "live" | "ended",
    ): Ingest.StreamEvent => ({
      type: "account/standing",
      seq,
      at: 10 + seq,
      accountId: AGENT,
      version,
      state,
      stopped: null,
      given: null,
    });
    const base: readonly Ingest.StreamEvent[] = [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "Mona's bot",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 1,
        accountId: AGENT,
        chain: [A.person],
      },
    ];
    const held = (): Promise<unknown> =>
      within((sql) => {
        const g = ReachSql.selectStanding(sql, AGENT);
        return {
          version: g?.version,
          state: g?.state,
          listed: ListingSql.select(sql, AGENT)?.revokedAt,
          directory: sql
            .exec<{ revokedAt: number | null }>(
              "SELECT revoked_at AS revokedAt FROM accounts WHERE account_id = ?",
              AGENT,
            )
            .one().revokedAt,
        };
      });
    await deliver(AGENT, [...base, stands(3, 1, "live")]);
    await deliver(AGENT, [
      { type: "account/revoked", seq: 4, at: 14, accountId: AGENT },
      stands(5, 2, "ended"),
    ]);
    const revoked = await held();
    expect(revoked).toMatchObject({
      version: 2,
      listed: expect.any(Number) as number,
      directory: expect.any(Number) as number,
    });

    // Its account read version 1 before the revoke arrived: refused whole, so it asks again.
    const raced = await call(
      "POST",
      "/replication/deliver",
      await serviceSeal("replication", null),
      {
        stream: { kind: "account", id: AGENT, epoch: 1_000 },
        events: [...base, stands(3, 2, "live")],
      },
    );
    expect(raced.status).toBe(409);
    expect(await raced.json()).toMatchObject({ type: "grant-held" });
    expect(await held()).toEqual(revoked);

    await deliver(AGENT, [...base, stands(3, 3, "live")], 2_000);
    expect(await held()).toEqual({
      version: 3,
      state: "live",
      listed: null,
      directory: null,
    });
  });

  it("refuses an end older than the standing held, from an account gone back before it, until it starts over", async () => {
    const stands = (
      seq: number,
      version: number,
      state: "live" | "ended",
    ): Ingest.StreamEvent => ({
      type: "account/standing",
      seq,
      at: 10 + seq,
      accountId: AGENT,
      version,
      state,
      stopped: null,
      given: null,
    });
    const base: readonly Ingest.StreamEvent[] = [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "Mona's bot",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 1,
        accountId: AGENT,
        chain: [A.person],
      },
    ];
    const held = (): Promise<unknown> =>
      within((sql) => {
        const g = ReachSql.selectStanding(sql, AGENT);
        return { version: g?.version, state: g?.state };
      });
    await deliver(AGENT, [...base, stands(3, 1, "live"), stands(4, 3, "live")]);
    const before = await held();
    expect(before).toMatchObject({ version: 3 });

    // Its account went back to seq 3 (version 1), then ended it: the revoke's seq is one the home has,
    // and its standing is older than the one held.
    const behind = await call(
      "POST",
      "/replication/deliver",
      await serviceSeal("replication", null),
      {
        stream: { kind: "account", id: AGENT },
        events: [
          { type: "account/revoked", seq: 4, at: 20, accountId: AGENT },
          stands(5, 2, "ended"),
        ],
      },
    );
    expect(behind.status).toBe(409);
    expect(await behind.json()).toMatchObject({ type: "grant-held" });
    expect(await held()).toEqual(before);

    // It starts over past the held version, saying it's revoked.
    await deliver(
      AGENT,
      [
        ...base,
        { type: "account/revoked", seq: 3, at: 20, accountId: AGENT },
        stands(4, 4, "ended"),
      ],
      1_000,
    );
    expect(await held()).toEqual({ version: 4, state: "ended" });
  });

  it("lets an agent denied here act as its account says as it starts over, whatever its version", async () => {
    const stands = (
      seq: number,
      version: number,
      state: "live" | "denied",
    ): Ingest.StreamEvent => ({
      type: "account/standing",
      seq,
      at: 1,
      accountId: AGENT,
      version,
      state,
      stopped: null,
      given: null,
    });
    await deliver(AGENT, [stands(1, 40, "denied")]);
    await deliver(AGENT, [stands(1, 1, "live")], 1_000);
    expect(
      await within((sql) => ReachSql.selectStanding(sql, AGENT)),
    ).toMatchObject({ version: 1, state: "live" });
  });

  it("says since when an agent is revoked, until it's restored", async () => {
    const stands = (
      seq: number,
      state: "live" | "ended",
    ): Ingest.StreamEvent => ({
      type: "account/standing",
      seq,
      at: seq,
      accountId: AGENT,
      version: seq,
      state,
      stopped: null,
      given: null,
    });
    const revokedAt = () =>
      within((sql) => ListingSql.select(sql, AGENT)?.revokedAt);
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "Mona's bot",
      },
      { type: "account/revoked", seq: 2, at: 2, accountId: AGENT },
      stands(3, "ended"),
    ]);
    expect(await revokedAt()).toBe(2);
    await deliver(AGENT, [stands(4, "live")]);
    expect(await revokedAt()).toBeNull();
  });

  it("lists the agents that ran and aren't at work, newest change first, and no other (#675)", async () => {
    const made = (i: number): number => AGENT + 1 + i;
    const asks = {
      account: null,
      at: null,
      on: null,
      repoId: null,
      thing: null,
      machine: null,
      machineName: null,
      lasts: false,
      words: null,
    };
    const run = (
      sql: SqlStorage,
      id: number,
      state: "running" | "asleep" | "none",
      at: number,
      more: {
        readonly last?: string;
        readonly crashed?: boolean;
      } = {},
    ): void => {
      ListingSql.setRun(
        sql,
        id,
        {
          state,
          since: at,
          session: state === "none" ? null : "s" + String(id),
          resting: null,
          cause: null,
          last: more.last ?? null,
        },
        null,
        asks,
        null,
        more.crashed === true
          ? {
              cause: "harness-failed",
              about: { kind: "account", id: String(A.person) },
              since: at,
              until: null,
            }
          : null,
        null,
        null,
        null,
        at,
      );
    };
    await within((sql) => {
      for (const id of [AGENT, ...[0, 1, 2, 3, 4, 5].map(made)])
        ListingSql.insert(sql, A.person, {
          accountId: id,
          login: "mona/a" + String(id),
          name: "",
          at: 1,
        });
      ListingSql.setChain(sql, A.person, AGENT, [A.person]);
      for (const i of [0, 1, 2, 3, 4, 5])
        ListingSql.setChain(sql, A.person, made(i), [AGENT, A.person]);
      // At work, and asleep between turns: neither has stopped. made(0) never ran here.
      run(sql, AGENT, "running", 90);
      run(sql, made(1), "asleep", 80);
      // Its session ended; someone stopped it while it worked; something nobody chose stopped it.
      run(sql, made(2), "none", 40, { last: "s" });
      run(sql, made(3), "running", 10);
      ListingSql.setStop(sql, made(3), { at: 60, by: "mona" }, 60);
      run(sql, made(4), "asleep", 50, { crashed: true });
      // Stopped, then revoked: not here to restart.
      ListingSql.setStop(sql, made(5), { at: 70, by: "mona" }, 70);
      ListingSql.setRevoked(sql, made(5), 71);
    });
    const ask = async (more = ""): Promise<Listing.Page> => {
      const res = await call(
        "GET",
        "/agents/listing?sort=stopped" + more,
        await personSeal(),
      );
      expect(res.status, await res.clone().text()).toBe(200);
      return await res.json<Listing.Page>();
    };
    const ids = (p: Listing.Page) => p.agents.map((a) => a.accountId);
    const all = [made(3), made(4), made(2)];
    expect(ids(await ask())).toEqual(all);
    expect(ids(await ask("&creator=" + String(AGENT)))).toEqual(all);
    const first = await ask("&limit=2");
    expect(ids(first)).toEqual(all.slice(0, 2));
    expect(ids(await ask("&limit=2&after=" + String(first.next)))).toEqual(
      all.slice(2),
    );
    // Started again, it's gone from it.
    await within((sql) => {
      run(sql, made(2), "running", 100);
    });
    expect(ids(await ask())).toEqual(all.slice(0, 2));
  });

  it("lists the live agents by when each last spoke, the team's or those one agent made, with how many it made", async () => {
    const made = (i: number): number => AGENT + 1 + i;
    const ask = async (more = ""): Promise<Listing.Page> => {
      const res = await call(
        "GET",
        "/agents/listing?sort=status&creator=" + String(AGENT) + more,
        await personSeal(),
      );
      expect(res.status).toBe(200);
      return await res.json<Listing.Page>();
    };
    await within((sql) => {
      for (const id of [AGENT, made(0), made(1), made(2), made(3)])
        ListingSql.insert(sql, A.person, {
          accountId: id,
          login: "mona/a" + String(id),
          name: "",
          at: 1,
        });
      ListingSql.setChain(sql, A.person, AGENT, [A.person]);
      for (const i of [0, 1, 2])
        ListingSql.setChain(sql, A.person, made(i), [AGENT, A.person]);
      // One below another: that one's, not this agent's.
      ListingSql.setChain(sql, A.person, made(3), [made(0), AGENT, A.person]);
      for (const [i, at] of [
        [0, 30],
        [1, 10],
        [2, 20],
        [3, 40],
      ] as const)
        ListingSql.setStatus(
          sql,
          made(i),
          { id: i, text: "on it", issue: null, at },
          at,
        );
    });
    const ids = (p: Listing.Page) => p.agents.map((a) => a.accountId);
    expect(ids(await ask())).toEqual([made(0), made(2), made(1)]);
    expect(await ask()).toMatchObject({ next: null, total: 3 });
    // The whole team the same way: the one that hasn't spoken stands where it was made.
    const team = async () =>
      (
        await (
          await call("GET", "/agents/listing?sort=status", await personSeal())
        ).json<Listing.Page>()
      ).agents.map((a) => a.accountId);
    expect(await team()).toEqual([made(3), made(0), made(2), made(1), AGENT]);
    // Its run changing moves it nowhere; what it said taken back, it stands where it was made.
    await within((sql) => {
      ListingSql.setRun(
        sql,
        made(1),
        {
          state: "running",
          since: 90,
          session: "s",
          resting: null,
          cause: null,
          last: null,
        },
        null,
        {
          account: null,
          at: null,
          on: null,
          repoId: null,
          thing: null,
          machine: null,
          machineName: null,
          lasts: false,
          words: null,
        },
        null,
        null,
        null,
        null,
        null,
        90,
      );
      ListingSql.setStatus(sql, made(3), null, 95);
    });
    expect(await team()).toEqual([made(0), made(2), made(1), made(3), AGENT]);
    const first = await ask("&limit=2");
    expect(ids(first)).toEqual([made(0), made(2)]);
    const rest = await ask("&limit=2&after=" + String(first.next));
    expect(ids(rest)).toEqual([made(1)]);
    expect(rest.total).toBe(3);
    // Revoked, it's in neither the list nor the total, and moved or removed then it isn't counted again.
    await within((sql) => {
      ListingSql.setRevoked(sql, made(0), 50);
      ListingSql.setRevoked(sql, made(0), 60);
    });
    expect(ids(await ask())).toEqual([made(2), made(1)]);
    expect((await ask()).total).toBe(2);
    await within((sql) => {
      ListingSql.setRevoked(sql, made(0), null);
    });
    expect((await ask()).total).toBe(3);
    await within((sql) => {
      ListingSql.setRevoked(sql, made(0), 70);
      ListingSql.remove(sql, made(0));
    });
    expect(await ask()).toMatchObject({ total: 2 });
    await within((sql) => {
      ListingSql.setRevoked(sql, made(1), 80);
      ListingSql.recount(sql);
    });
    expect((await ask()).total).toBe(1);
    expect(
      await ok(
        "GET",
        "/agents/listing?sort=status&creator=nobody",
        await personSeal(),
      ),
    ).toEqual({ agents: [], next: null, total: 0 });
  });

  it("answers who the caller leads beside everyone's newest words, and follows a handoff, in rows that don't grow with the team", async () => {
    const id = (i: number): number => AGENT + 1 + i;
    const chained = (i: number, seq: number, chain: readonly number[]) =>
      deliver(id(i), [
        { type: "account/chain", seq, at: seq, accountId: id(i), chain },
      ]);
    // lead-6 was made long ago and has never run: still a day and more, it's counted, not shown.
    const recent = Date.now();
    for (const i of [0, 1, 2, 3, 4, 5, 6, 7]) {
      await deliver(id(i), [
        {
          type: "account/created",
          seq: 1,
          at: i === 6 ? 1 : recent,
          accountId: id(i),
          login: i === 7 ? "mona/below" : "mona/lead-" + String(i),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
      ]);
      await chained(i, 2, i === 7 ? [id(0), A.person] : [A.person]);
    }
    const ask = async (): Promise<Listing.Said> => {
      const res = await call("GET", "/agents/said?limit=3", await personSeal());
      expect(res.status).toBe(200);
      return await res.json<Listing.Said>();
    };
    const spoke = async (i: number, text: string): Promise<void> => {
      await within((sql) => {
        const seq = 100 + Number(text);
        DirectorySql.setSaid(sql, id(i), seq);
        ListingSql.setStatus(
          sql,
          id(i),
          { id: seq, text, issue: null, at: seq },
          seq,
        );
      });
    };
    await spoke(3, "1");
    await spoke(7, "2");
    const first = await ask();
    // The words are everyone's, and the one below a lead spoke last; only the leads are led.
    expect(first.said.agents.map((a) => a.agentId).slice(0, 2)).toEqual([
      id(7),
      id(3),
    ]);
    expect(first.led.agents).toHaveLength(6);
    expect(first.led.agents[0]).toMatchObject({
      accountId: id(3),
      status: { text: "1" },
      statusWithheld: false,
    });
    expect(first.led.agents.map((a) => a.accountId)).not.toContain(id(7));
    expect(first.led.agents.map((a) => a.accountId)).not.toContain(id(6));
    expect(first.led.quiet).toBe(1);
    expect(first.led.more).toBe(true);
    // Shown or still, those are all it leads: Home counts who works only then (githost#157).
    expect(first.led.quietIds).toEqual([id(6)]);
    expect(first.led.whole).toBe(true);
    // Of the one with agents of its own, whether any of those is at work: not between turns, nor with a question open.
    const team = async (
      state: Listing.RunState,
      resting: number | null,
      on: string | null,
      machine: "Queued" | null = null,
      rests: Listing.Rests | null = null,
    ) => {
      await within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET run_state = ?, run_resting = ?, run_asks_on = ?, machine_state = ?, run_rests = ? WHERE account_id = ?",
          state,
          resting,
          on,
          machine,
          rests === null ? null : JSON.stringify(rests),
          id(7),
        );
      });
      const { teams } = (await ask()).led;
      const told = teams[0];
      if (told === undefined) return teams;
      // A page that has the rows says the same of each (Listing.atWork).
      expect(
        Listing.atWork(
          {
            run: {
              state,
              resting,
              ...(rests === null ? {} : { rests }),
            },
            asks: on === null ? null : { on },
            machine: machine === null ? null : { state: machine },
          },
          Date.now(),
        ),
      ).toBe(told.working);
      return teams;
    };
    const works = (working: boolean) => [{ accountId: id(0), working }];
    expect(first.led.teams).toEqual(works(false));
    expect(await team("running", null, null)).toEqual(works(true));
    expect(await team("running", null, "session")).toEqual(works(false));
    expect(await team("running", 5, null)).toEqual(works(false));
    // Between turns, a command or a helper it started still works for it (githost#1130), and a watch only waits.
    const left = (
      kind: "command" | "helper" | "watch" | null,
      on: string | null = null,
      over = 60_000,
    ) =>
      team("running", Date.now() - over, on, null, {
        on: [],
        until: null,
        started: { count: 1, kind, since: null },
      });
    expect(await left("command")).toEqual(works(true));
    expect(await left("helper")).toEqual(works(true));
    expect(await left(null)).toEqual(works(true));
    expect(await left("watch")).toEqual(works(false));
    expect(await left("command", "session")).toEqual(works(false));
    // One left up for longer may be a web server, and its lead mustn't read as busy all night.
    const over = Listing.LEFT_RUNNING_MS;
    expect(await left("command", null, over - 60_000)).toEqual(works(true));
    expect(await left("command", null, over + 60_000)).toEqual(works(false));
    expect(
      await team("running", 5, null, null, {
        on: ["review"],
        until: null,
        started: null,
      }),
    ).toEqual(works(false));
    expect(await team("starting", null, null)).toEqual(works(true));
    // Nor one whose start is held on a machine, or waits for a place.
    expect(await team("starting", null, "codespace")).toEqual(works(false));
    expect(await team("starting", null, "computer")).toEqual(works(false));
    expect(await team("starting", null, null, "Queued")).toEqual(works(false));
    expect(await team("none", null, null)).toEqual(works(false));
    // The list says so of one stopped with its goal not done, and only beside the reader's own conversation (githost#1130).
    const idles = async (more: string) => {
      const res = await call(
        "GET",
        "/agents/listing?sort=status" + more,
        await personSeal(),
      );
      expect(res.status).toBe(200);
      const { agents } = await res.json<Listing.Page>();
      return agents.flatMap((a) =>
        "teamWorks" in a ? [[a.accountId, a.teamWorks]] : [],
      );
    };
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET needs = 'idle', goal_state = 'idle', goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = 1, goal_idle_since = 5 WHERE account_id = ?",
        A.person,
        id(0),
      );
    });
    expect(await idles("&with_me=1")).toEqual([[id(0), false]]);
    await team("running", null, null);
    expect(await idles("&with_me=1")).toEqual([[id(0), true]]);
    // Whoever asks how it stands, a lead by a tool too, hears the same: it needs nobody meanwhile (githost#1178).
    const stands = async () => {
      const res = await call(
        "GET",
        "/feed/agents/now?ids=" + String(id(0)),
        await personSeal(),
      );
      return (await res.json<Feed.AgentsNowAnswer>()).agents[0]?.stands;
    };
    expect(await stands()).toMatchObject({
      is: "goal-not-done",
      need: null,
      teamWorks: true,
      forYou: true,
    });
    await team("none", null, null);
    expect(await stands()).toMatchObject({ need: "idle", teamWorks: false });
    await team("running", null, null);
    expect(await idles("")).toEqual([]);
    // Of one with nobody under it, nobody there works.
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET needs = 'idle', goal_state = 'idle', goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = 1, goal_idle_since = 5 WHERE account_id = ?",
        A.person,
        id(1),
      );
    });
    expect(await idles("&with_me=1")).toContainEqual([id(1), false]);
    await team("none", null, null);
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET needs = NULL, goal_state = NULL, goal_sentence = NULL, goal_set_by = NULL, goal_set_at = NULL, goal_idle_since = NULL WHERE account_id IN (?, ?)",
        id(0),
        id(1),
      );
    });
    // One that has never said anything: what it opened, its open pull request before a newer issue, where the caller
    // reads the repository (githost/program#474). One that has spoken says that.
    expect(first.led.opened).toEqual([]);
    const TIDES = 70_474;
    await within((sql) => {
      sql.exec(
        "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at) VALUES (?, 'tides', ?, 'private', 1, 1, 1)",
        TIDES,
        A.person,
      );
      const open = (
        repoId: number,
        n: number,
        kind: "issue" | "pull",
        state: string,
        author: number,
      ) =>
        sql.exec(
          "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)",
          repoId,
          n,
          kind,
          state,
          "Work " + String(n),
          author,
          n,
          n,
        );
      open(TIDES, 1, "pull", "open", id(1));
      open(TIDES, 2, "issue", "open", id(1));
      open(TIDES, 3, "pull", "open", id(3));
      open(TIDES, 4, "pull", "merged", id(2));
      open(TIDES + 1, 5, "pull", "open", id(4));
    });
    const its = (await ask()).led.opened.toSorted(
      (a, b) => a.number - b.number,
    );
    expect(its).toEqual([
      {
        accountId: id(1),
        repoId: TIDES,
        number: 1,
        kind: "pull",
        title: "Work 1",
        at: 1,
      },
      {
        accountId: id(2),
        repoId: TIDES,
        number: 4,
        kind: "pull",
        title: "Work 4",
        at: 4,
      },
    ]);
    // Handed to the person, it's theirs to lead; handed away, it isn't.
    await chained(7, 3, [A.person]);
    await chained(3, 3, [id(0), A.person]);
    const after = (await ask()).led.agents.map((a) => a.accountId);
    expect(after[0]).toBe(id(7));
    expect(after).not.toContain(id(3));
    // One that says its goal is done waits for the person's word however long ago it said so, and comes first (githost#388).
    const goal = (seq: number, state: "says_done" | "done" | "working") =>
      deliver(id(6), [
        {
          type: "account/goal",
          seq,
          at: seq,
          accountId: id(6),
          state,
          sentence: "Keep main green",
          setBy: A.person,
          setAt: 3,
          claim: state === "says_done" ? { at: seq, evidence: [] } : null,
          lastCall: null,
          version: 1,
        },
      ]);
    await goal(3, "says_done");
    const waits = (await ask()).led;
    expect(waits.agents[0]?.accountId).toBe(id(6));
    expect(waits.quiet).toBe(0);
    await goal(4, "done");
    const answered = (await ask()).led;
    expect(answered.agents.map((a) => a.accountId)).not.toContain(id(6));
    expect(answered.quiet).toBe(1);
    expect(answered.away).toEqual([]);
    // Asleep on a computer that's been offline a day, it's said where something of the person's waits there: a goal
    // still open, or a message unread (githost#944).
    const offline = (since: number, whose: number = A.person) =>
      within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET run_state = 'asleep', run_offline = 'laptop', run_offline_of = ?, run_offline_since = ? WHERE account_id = ?",
          whose,
          since,
          id(6),
        );
      });
    const away = async () => (await ask()).led.away;
    await offline(5);
    expect(await away()).toEqual([]);
    await within((sql) => {
      TimelineSql.insertMessage(sql, {
        id: "for-lead-6",
        at: 6,
        accountId: id(6),
        direction: "received",
        fromId: A.person,
        fromKind: "user",
        toId: id(6),
        toKind: "agent",
        text: "Can you look at main?",
        session: null,
        via: null,
        steering: true,
      });
    });
    const gone = {
      accountId: id(6),
      account: A.person,
      computer: "laptop",
      since: 5,
    };
    expect(await away()).toEqual([gone]);
    const heardYou = async () =>
      (await ask()).led.agents.find((a) => a.accountId === id(6))?.heardYou;
    expect(await heardYou()).toBeUndefined();
    await within((sql) => {
      TimelineSql.hear(sql, {
        id: "for-lead-6",
        accountId: id(6),
        at: 7,
        session: "s1",
      });
    });
    expect(await away()).toEqual([]);
    // It has read what the person wrote, and Home says so, and whether it has written back since (githost#981).
    expect(await heardYou()).toEqual({ at: 7, wroteAt: null });
    await within((sql) => {
      TimelineSql.insertMessage(sql, {
        id: "from-lead-6",
        at: 8,
        accountId: id(6),
        direction: "sent",
        fromId: id(6),
        fromKind: "agent",
        toId: A.person,
        toKind: "user",
        text: "It's green again.",
        session: null,
        via: null,
        steering: false,
      });
    });
    expect(await heardYou()).toEqual({ at: 7, wroteAt: 8 });
    await goal(5, "working");
    expect(await away()).toEqual([gone]);
    // It wrote to the person and stopped with its goal open: only they can get it going, so it comes before those at
    // work, whoever spoke last (githost#1041).
    const rests = (on: readonly string[] | null) =>
      within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET run_state = 'asleep', run_since = 5, run_rests = ?, run_offline = NULL, run_offline_of = NULL, run_offline_since = NULL WHERE account_id = ?",
          on === null
            ? null
            : JSON.stringify({ on, until: null, started: null, who: A.person }),
          id(6),
        );
      });
    const firstLed = async () => (await ask()).led.agents[0]?.accountId;
    await team("running", null, null);
    await rests(["review"]);
    expect(await firstLed()).toBe(id(7));
    await rests(["message"]);
    expect(await firstLed()).toBe(id(6));
    await rests(null);
    // One the person wrote to today comes before those at work, read or not: they're waiting to hear from it.
    expect(await firstLed()).toBe(id(7));
    const writeTo6 = (at: number) =>
      within((sql) => {
        TimelineSql.insertMessage(sql, {
          id: `later-${String(at)}`,
          at,
          accountId: id(6),
          direction: "received",
          fromId: A.person,
          fromKind: "user",
          toId: id(6),
          toKind: "agent",
          text: "And now?",
          session: null,
          via: null,
          steering: true,
        });
      });
    await writeTo6(Date.now() - 25 * 3_600_000);
    expect(await firstLed()).toBe(id(7));
    await writeTo6(Date.now());
    expect(await firstLed()).toBe(id(6));
    await within((sql) => {
      sql.exec("DELETE FROM timeline_message WHERE text = 'And now?'");
    });
    // One that rests on their word with its goal not done keeps its place for a week (githost#1067).
    const restsOn = (days: number) =>
      within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET goal_state = 'idle', goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = 1, goal_answered_at = ? WHERE account_id = ?",
          A.person,
          Date.now() - days * 24 * 3_600_000,
          id(6),
        );
      });
    await restsOn(6);
    expect(await firstLed()).toBe(id(6));
    await restsOn(8);
    expect(await firstLed()).toBe(id(7));
    await team("none", null, null);
    // Somebody else's own: whose it is, and not its name (githost#994).
    await offline(5, A.stranger);
    expect(await away()).toEqual([
      { ...gone, account: A.stranger, computer: null },
    ]);
    // Closed this morning, nobody needs to hear.
    await offline(Date.now() - 3_600_000);
    expect(await away()).toEqual([]);
    await offline(5);
    // One whose goal a merge made done is there for a week, however long ago it spoke, for what the merge left (githost#1084).
    const done = (
      of: readonly number[],
      days: number,
      {
        pull = true,
        state = "done",
        by = A.person,
      }: { pull?: boolean; state?: string; by?: number } = {},
    ) =>
      within((sql) => {
        for (const i of of) {
          const at = Date.now() - days * 24 * 3_600_000;
          sql.exec(
            "UPDATE agent_listing SET changed_at = 5, run_state = 'none', goal_state = ?, goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = 1, called_at = ?, goal_said = ? WHERE account_id = ?",
            state,
            by,
            at,
            JSON.stringify({
              claimed: null,
              call: {
                verdict: "done",
                by,
                at,
                reason: "Merged acme/web#7.",
                evidence: [],
                ...(pull ? { pull: { repo: "acme/web", number: 7 } } : {}),
              },
            }),
            id(i),
          );
        }
      });
    const finished = async () =>
      (await ask()).led.finished.map((a) => a.accountId);
    expect(await finished()).toEqual([]);
    await done([6], 6);
    expect(await finished()).toEqual([id(6)]);
    // Whoever leads it, where the caller set the goal or merged it. Not where neither was theirs, nor where no merge did it, nor once the goal is open again, nor past the week.
    const leads = (who: number) =>
      within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET creator_id = ? WHERE account_id = ?",
          who,
          id(6),
        );
      });
    await leads(A.stranger);
    expect(await finished()).toEqual([id(6)]);
    await done([6], 6, { by: A.stranger });
    expect(await finished()).toEqual([]);
    await leads(A.person);
    await done([6], 6, { pull: false });
    expect(await finished()).toEqual([]);
    await done([6], 6, { state: "working" });
    expect(await finished()).toEqual([]);
    await done([6], 8);
    expect(await finished()).toEqual([]);
    // One the caller sent back is there too, whoever leads it, until it says again that it's done (githost#1142).
    const back = async () =>
      ((await ask()).led.sentBack ?? []).map((a) => a.accountId);
    const sends = (state: string, by: number, days = 1) =>
      within((sql) => {
        const at = Date.now() - days * 24 * 3_600_000;
        sql.exec(
          "UPDATE agent_listing SET goal_state = ?, goal_set_at = 1, called_at = ?, goal_said = ? WHERE account_id = ?",
          state,
          at,
          JSON.stringify({
            claimed: null,
            call: {
              verdict: "not_yet",
              by,
              at,
              reason: "One rule is gone.",
              evidence: [],
            },
          }),
          id(6),
        );
      });
    await leads(A.stranger);
    await sends("working", A.person);
    expect(await back()).toEqual([id(6)]);
    expect(await finished()).toEqual([]);
    await sends("says_done", A.person);
    expect(await back()).toEqual([]);
    await sends("working", A.stranger);
    expect(await back()).toEqual([]);
    // However long ago: nothing else says of one that never read it.
    await sends("idle", A.person, 80);
    expect(await back()).toEqual([id(6)]);
    // What the caller asked for has a row while it isn't done, whoever leads its agent (githost#1130): the one sent back has it already.
    const asked = async () =>
      ((await ask()).led.asked ?? []).map((a) => a.accountId);
    const asksFor = (state: string, by: number, days = 1) =>
      within((sql) => {
        // A minute past the day: at exactly a day it's still on its way, or not, by the millisecond.
        const then = Date.now() - days * 24 * 3_600_000 - 60_000;
        sql.exec(
          "UPDATE agent_listing SET goal_state = ?, goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = ?, called_at = NULL, goal_said = NULL, changed_at = ? WHERE account_id = ?",
          state,
          by,
          then,
          then,
          id(6),
        );
      });
    expect(await asked()).toEqual([]);
    await asksFor("working", A.person);
    expect(await asked()).toEqual([id(6)]);
    await asksFor("idle", A.person, 6);
    expect(await asked()).toEqual([id(6)]);
    // One of a lead's that asked them something says so until it reads the answer: left out, it was nowhere once they'd answered.
    const asksThem = (state: string | null, who: number | null) =>
      within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET goal_state = ?, goal_sentence = 'Draw it', goal_set_by = ?, goal_set_at = 1, run_asks = ?, run_asks_at = ? WHERE account_id = ?",
          state,
          who,
          who,
          who === null ? null : Date.now(),
          id(3),
        );
      });
    await asksThem("working", A.person);
    expect(await asked()).toEqual([id(6), id(3)]);
    await asksThem(null, null);
    // Stopped for longer, it's what's gone wrong that has it.
    await asksFor("idle", A.person, 8);
    expect(await asked()).toEqual([]);
    await asksFor("done", A.person);
    expect(await asked()).toEqual([]);
    await asksFor("working", A.stranger);
    expect(await asked()).toEqual([]);
    // Given another goal, what was said of the one before isn't said of it, though its account still tells it.
    const sent: Listing.Goal = {
      state: "working",
      sentence: "Name it",
      setBy: A.person,
      setAt: Date.now() - 9_000,
      claim: null,
      lastCall: {
        verdict: "not_yet",
        by: A.person,
        at: Date.now() - 6_000,
        reason: "One rule is gone.",
        evidence: [],
      },
      version: 1,
    };
    const given = (goal: Listing.Goal) =>
      within((sql) => {
        ListingSql.setGoal(sql, id(6), goal, 5);
      });
    await given(sent);
    expect(await back()).toEqual([id(6)]);
    await given({
      ...sent,
      sentence: "Paint it",
      setAt: Date.now() - 3_000,
      version: 2,
    });
    expect(await back()).toEqual([]);
    // Sent back and said done by turns, each a row in and out of the index on that, within what a delivery declares.
    const turns = 20;
    const told = await routeRows(env.TenantDomain.getByName(T), () =>
      deliver(
        id(6),
        Array.from({ length: turns }, (_, i) => ({
          ...sent,
          type: "account/goal" as const,
          seq: 100 + i,
          at: 100 + i,
          accountId: id(6),
          state: i % 2 === 0 ? ("says_done" as const) : ("working" as const),
        })),
      ),
    );
    // Nine each: one of them is the index on what its asker has that isn't done, which a change of state writes again
    // (githost#1169). The route declares more for so many events.
    expect(told.written).toBeLessThanOrEqual(turns * 9);
    await sends("done", A.person);
    expect(await back()).toEqual([]);
    await leads(A.person);
    await done([1, 2, 4, 5, 6], 1);
    await offline(5);
    await team("none", null, null);
    // Within the rows it declares.
    const used = await routeRows(env.TenantDomain.getByName(T), ask);
    const most = declared(TENANT_ROUTES, "GET", "/agents/said");
    console.log("SAID ROWS", JSON.stringify(used));
    expect(used.read).toBeLessThanOrEqual(most.read);
    expect(used.written).toBe(0);
    // A lead whose large team has all stopped costs no more to read, and past TEAM_LOOK between turns it can't tell.
    const lots = Listing.TEAM_LOOK + 1;
    await within((sql) => {
      sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) " +
          "INSERT INTO agent_listing (account_id, login, name, created_at, path, creator_id, head_id, created, changed_at, run_state) " +
          "SELECT account_id + 100000 + i, login || i, name || i, created_at, path || (account_id + 100000 + i) || '/', account_id, head_id, created, changed_at, 'none' " +
          "FROM agent_listing, n WHERE account_id = ?",
        id(7),
      );
    });
    const large = await routeRows(env.TenantDomain.getByName(T), ask);
    console.log("SAID ROWS, 400 STOPPED", JSON.stringify(large));
    expect(large.read).toBeLessThanOrEqual(used.read + 5);
    // Of one left out for being still a day, too.
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET changed_at = 5, run_state = 'none', run_offline = NULL, run_offline_of = NULL, run_offline_since = NULL WHERE account_id = ?",
        id(7),
      );
    });
    expect((await ask()).led.quietIds).toContain(id(7));
    expect((await ask()).led.teams).toContainEqual({
      accountId: id(7),
      working: false,
    });
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET run_state = 'running', run_resting = 5 WHERE account_id > ? AND account_id <= ?",
        id(7) + 100000,
        id(7) + 100000 + lots,
      );
    });
    expect((await ask()).led.teams).toContainEqual({
      accountId: id(7),
      working: null,
    });
    const up = await routeRows(env.TenantDomain.getByName(T), ask);
    console.log("SAID ROWS, MANY BETWEEN TURNS", JSON.stringify(up));
    expect(up.read).toBeLessThanOrEqual(most.read);
  });

  it("says what an agent left open with nobody asked to look at it, however old, past the places of the rest (githost#1113)", async () => {
    const now = Date.now();
    const id = (i: number): number => AGENT + 1 + i;
    const REPO = 71_113;
    const LEADS = 2 * Listing.MAX_LED + 1;
    for (let i = 0; i < LEADS; i++)
      await deliver(id(i), [
        {
          type: "account/created",
          seq: 1,
          at: now,
          accountId: id(i),
          login: "mona/left-" + String(i),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
        {
          type: "account/chain",
          seq: 2,
          at: 2,
          accountId: id(i),
          chain: [A.person],
        },
      ]);
    const waits = (kind: string, accounts: number[] = [], teams?: number) =>
      JSON.stringify({ waitingOn: { kind, accounts, teams } });
    const opens = (i: number, number: number, pull: string, repo = REPO) =>
      within((sql) => {
        sql.exec(
          "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at, created_at, pull, waiting_since) VALUES (?, ?, 'pull', 'open', ?, ?, '[]', ?, 1, ?, 4)",
          repo,
          number,
          "Work " + String(number),
          id(i),
          number,
          pull,
        );
      });
    const stands = (
      i: number,
      state: string,
      rests: object | null = null,
      resting: number | null = null,
    ) =>
      within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET changed_at = 5, run_state = ?, run_since = 5, run_last = 's1', run_resting = ?, run_rests = ? WHERE account_id = ?",
          state,
          resting,
          rests === null ? null : JSON.stringify(rests),
          id(i),
        );
      });
    const on = (...what: string[]) => ({
      on: what,
      until: null,
      started: null,
      who: null,
    });
    const ask = async (): Promise<Listing.Said> => {
      const res = await call("GET", "/agents/said?limit=3", await personSeal());
      expect(res.status).toBe(200);
      return await res.json<Listing.Said>();
    };
    const left = async () =>
      ((await ask()).led.unasked ?? []).map((u) => u.accountId - id(0));
    await within((sql) => {
      sql.exec(
        "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at) VALUES (?, 'left', ?, 'private', 1, 1, 1)",
        REPO,
        A.person,
      );
    });
    await opens(0, 1, waits("reviewers"));
    await stands(0, "asleep", on("watch"));
    expect((await ask()).led.unasked).toEqual([
      {
        accountId: id(0),
        repoId: REPO,
        number: 1,
        title: "Work 1",
        since: 4,
      },
    ]);
    // Still for longer than a day, it's shown all the same, and isn't counted as quiet.
    expect((await ask()).led.quietIds).not.toContain(id(0));
    // At work, or waiting for something that isn't its person, it isn't left to them.
    for (const rests of [
      on("check"),
      on("review"),
      { ...on(), until: now + 60_000 },
      { ...on(), who: A.stranger, on: ["message"] },
    ]) {
      await stands(0, "asleep", rests);
      expect(await left()).toEqual([]);
    }
    await stands(0, "running");
    expect(await left()).toEqual([]);
    await stands(0, "ended");
    expect(await left()).toEqual([0]);
    // Somebody was asked, a team was, it's its author's, or it's queued; or the caller can't read where it is.
    await opens(1, 2, waits("reviewers", [A.stranger]));
    await opens(2, 3, waits("reviewers", [], 1));
    await opens(3, 4, waits("author", [id(3)]));
    await opens(4, 5, waits("reviewers"));
    await within((sql) => {
      sql.exec(
        "INSERT INTO review_queue (repo_id, number, base, seq, state, enqueued_at) VALUES (?, 5, 'main', 1, 'queued', 1)",
        REPO,
      );
    });
    await opens(5, 6, waits("reviewers"), REPO + 1);
    for (let i = 1; i < 6; i++) await stands(i, "ended");
    expect(await left()).toEqual([0]);
    // Its goal called done since: whoever did has judged it.
    const called = (at: number) =>
      within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET goal_state = 'done', goal_sentence = 'Tides', goal_set_by = ?1, goal_set_at = 1, called_at = ?2, goal_said = ?3 WHERE account_id = ?4",
          A.person,
          at,
          JSON.stringify({
            claimed: null,
            call: {
              verdict: "done",
              by: A.person,
              at,
              reason: "",
              evidence: [],
            },
          }),
          id(0),
        );
      });
    await called(6);
    expect(await left()).toEqual([]);
    await called(3);
    expect(await left()).toEqual([0]);
    // As many as can be, none in the place of one at work.
    for (let i = 0; i < Listing.MAX_LED; i++) {
      await opens(i, 20 + i, waits("reviewers"));
      await stands(i, "ended");
    }
    for (let i = Listing.MAX_LED; i < LEADS; i++) await stands(i, "running");
    const both = (await ask()).led;
    expect(both.unasked).toHaveLength(Listing.MAX_LED);
    expect(both.agents).toHaveLength(2 * Listing.MAX_LED);
    expect(both.whole).toBe(false);
    const used = await routeRows(env.TenantDomain.getByName(T), ask);
    console.log("SAID ROWS, LEFT OPEN", JSON.stringify(used));
    expect(used.read).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/agents/said").read,
    );
  });

  it("says which agents' pull requests in a person's own repositories only wait for their Merge, whoever's agents those are (githost#1197)", async () => {
    const now = Date.now();
    const REPO = 71_197;
    const own = [AGENT + 1, AGENT + 2] as const;
    // Somebody else's: this account knows nothing of them.
    const theirs = [AGENT + 901, AGENT + 902] as const;
    for (const accountId of own)
      await deliver(accountId, [
        {
          type: "account/created",
          seq: 1,
          at: now,
          accountId,
          login: "mona/merges-" + String(accountId),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
        {
          type: "account/chain",
          seq: 2,
          at: 2,
          accountId,
          chain: [A.person],
        },
      ]);
    await within((sql) => {
      sql.exec(
        "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at) VALUES (?, 'merges', ?, 'private', 1, 1, 1)",
        REPO,
        A.person,
      );
    });
    const opens = (
      number: number,
      author: number,
      waitingOn: object,
      since: number,
      repo = REPO,
    ) =>
      within((sql) => {
        sql.exec(
          "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at, created_at, pull, waiting_since) VALUES (?, ?, 'pull', 'open', ?, ?, '[]', 1, 1, ?, ?)",
          repo,
          number,
          "Work " + String(number),
          author,
          JSON.stringify({ waitingOn }),
          since,
        );
      });
    const ask = async (seal?: string): Promise<Listing.Said> => {
      const res = await call(
        "GET",
        "/agents/said?limit=3",
        seal ?? (await personSeal()),
      );
      expect(res.status).toBe(200);
      return await res.json<Listing.Said>();
    };
    const waiting = async () =>
      ((await ask()).toMerge ?? []).map((p) => p.number);
    const merger = (...accounts: number[]) => ({ kind: "merger", accounts });
    const long = now - Listing.TO_MERGE_MS - 60_000;
    const lately = now - Listing.TO_MERGE_AT_REST_MS - 60_000;
    await opens(1, theirs[0], merger(theirs[1]), long);
    expect((await ask()).toMerge).toEqual([
      {
        accountId: theirs[0],
        approvers: [theirs[1]],
        repoId: REPO,
        number: 1,
        title: "Work 1",
        since: long,
      },
    ]);
    // Approved by nobody with a role there, a stranger's stays off their Home. Approved a moment ago, it may be merged by
    // whoever approved it; a person's own isn't an agent's; it waits on
    // somebody else, or in a queue; or the reader can't open where it is.
    await opens(9, theirs[0], merger(), long);
    await opens(2, theirs[0], merger(theirs[1]), lately);
    await opens(3, A.stranger, merger(theirs[1]), long);
    await opens(4, theirs[0], { kind: "author", accounts: [] }, long);
    await opens(5, theirs[0], { kind: "reviewers", accounts: [] }, long);
    await opens(6, theirs[0], merger(theirs[1]), long);
    await within((sql) => {
      sql.exec(
        "INSERT INTO review_queue (repo_id, number, base, seq, state, enqueued_at) VALUES (?, 6, 'main', 1, 'queued', 1)",
        REPO,
      );
    });
    await opens(7, theirs[0], merger(theirs[1]), long, REPO + 1);
    expect(await waiting()).toEqual([1]);
    // Approved, and in conflict since with what was merged: finished work that nobody would hear of again. One nobody
    // approved, or a draft, is its author's to finish.
    const conflicts = (number: number, over: object = {}) =>
      within((sql) => {
        sql.exec(
          "UPDATE reviews SET pull = ? WHERE repo_id = ? AND number = ?",
          JSON.stringify({
            waitingOn: { kind: "author", accounts: [theirs[0]] },
            draft: false,
            reviewState: "approved",
            mergeable: "conflicting",
            ...over,
          }),
          REPO,
          number,
        );
      });
    await conflicts(4);
    expect((await ask()).toMerge).toContainEqual({
      accountId: theirs[0],
      approvers: [],
      repoId: REPO,
      number: 4,
      title: "Work 4",
      since: long,
      conflicts: "approved",
    });
    for (const over of [
      { reviewState: "none" },
      { draft: true },
      { mergeable: "clean" },
    ]) {
      await conflicts(4, over);
      expect(await waiting()).toEqual([1]);
    }
    // Nobody approved it, and the owner was asked to review it: handed over all the same, until they send it back.
    const asked = (id: number) =>
      within((sql) => {
        sql.exec(
          "INSERT INTO review_people (repo_id, number, account_id, roles, waiting_since) VALUES (?, 4, ?, 2, ?)",
          REPO,
          id,
          long,
        );
      });
    await conflicts(4, { reviewState: "none" });
    await asked(A.stranger);
    expect(await waiting()).toEqual([1]);
    await asked(A.person);
    expect((await ask()).toMerge?.find((p) => p.number === 4)?.conflicts).toBe(
      "asked",
    );
    await conflicts(4, { reviewState: "changes_requested" });
    expect(await waiting()).toEqual([1]);
    await conflicts(4, { reviewState: "none", mergeable: "clean" });
    expect(await waiting()).toEqual([1]);
    // Their own agents: as soon as both have stopped, and after the same while where one works on.
    const stands = (id: number, state: string) =>
      within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET changed_at = 5, run_state = ?, run_since = 5, run_last = 's1' WHERE account_id = ?",
          state,
          id,
        );
      });
    await opens(8, own[0], merger(own[1]), lately);
    await stands(own[0], "ended");
    await stands(own[1], "running");
    expect(await waiting()).toEqual([1]);
    await stands(own[1], "ended");
    expect(await waiting()).toEqual([8, 1]);
    const waitsSince = (at: number) =>
      within((sql) => {
        sql.exec(
          "UPDATE reviews SET waiting_since = ? WHERE repo_id = ? AND number = 8",
          at,
          REPO,
        );
      });
    // In conflict, it's its agent's for longer: githost wakes it to mend that.
    await conflicts(8);
    expect(await waiting()).toEqual([1]);
    await waitsSince(now - Listing.TO_MEND_MS - 1000);
    expect(await waiting()).toEqual([8, 1]);
    await within((sql) => {
      sql.exec(
        "UPDATE reviews SET pull = ? WHERE repo_id = ? AND number = 8",
        JSON.stringify({ waitingOn: merger(own[1]) }),
        REPO,
      );
    });
    await stands(own[1], "running");
    await waitsSince(long + 1);
    expect(await waiting()).toEqual([8, 1]);
    // What nobody has moved for an hour, whoever it waits for (githost#1197): not one that waits for a person, for the owner,
    // for an agent at work here or for a Merge; nor a draft, one that conflicts after a review, or one somebody just wrote on.
    const hour = now - Listing.STILL_MS - 1000;
    const stands4 = async (
      waitingOn: object,
      over: object = {},
      updated = 1,
    ): Promise<string | undefined> => {
      await within((sql) => {
        sql.exec(
          "UPDATE reviews SET pull = ?, waiting_since = ?, updated_at = ? WHERE repo_id = ? AND number = 4",
          JSON.stringify({
            waitingOn,
            draft: false,
            reviewState: "none",
            mergeable: "clean",
            ...over,
          }),
          hour,
          updated,
          REPO,
        );
      });
      const it = (await ask()).still?.pulls.find((p) => p.number === 4);
      return it === undefined
        ? undefined
        : `${it.waits} ${it.on.map((id) => id - AGENT).join()}` +
            (it.inConflict === true ? "in conflict" : "") +
            (it.sentBack === true ? ", sent back" : "");
    };
    const by = (...accounts: number[]) => ({ kind: "reviewers", accounts });
    expect(await stands4(by(theirs[1]))).toBe("review 902");
    expect(await stands4(by())).toBe("review ");
    expect(await stands4({ kind: "author", accounts: [theirs[0]] })).toBe(
      "author ",
    );
    expect(await stands4(merger())).toBe("merge ");
    for (const [waitingOn, over, updated] of [
      [by(A.stranger)],
      [by(A.person)],
      [by(own[1])],
      [merger(theirs[1])],
      [by(theirs[1]), { draft: true }],
      [{ kind: "author", accounts: [theirs[0]] }, { mergeable: "conflicting" }],
      [by(theirs[1]), {}, now - 60_000],
    ] as const)
      expect(await stands4(waitingOn, over, updated)).toBeUndefined();
    // In conflict it's among those to merge, as the owner was asked to review it; sent back, or with nobody asked, it
    // stands still like any other: its agent sleeps on.
    const inConflict4 = (reviewState: string, mergeable = "conflicting") =>
      stands4(
        { kind: "author", accounts: [theirs[0]] },
        { mergeable, reviewState },
      );
    expect(await inConflict4("approved")).toBeUndefined();
    expect(await inConflict4("changes_requested")).toBe(
      "author in conflict, sent back",
    );
    expect(await inConflict4("changes_requested", "clean")).toBe(
      "author , sent back",
    );
    await within((sql) => {
      sql.exec(
        "DELETE FROM review_people WHERE repo_id = ? AND number = 4",
        REPO,
      );
    });
    expect(await inConflict4("none")).toBe("author in conflict");
    expect(await waiting()).not.toContain(4);
    await stands(own[1], "ended");
    expect(await stands4(by(own[1]))).toBe("review 2");
    await stands(own[1], "running");
    // As many as can be, among as many as are looked at.
    for (let n = 20; n < 70; n++)
      await opens(n, theirs[0], merger(...own), long + n);
    expect(await waiting()).toHaveLength(Listing.MAX_TO_MERGE);
    const used = await routeRows(env.TenantDomain.getByName(T), ask);
    console.log("SAID ROWS, TO MERGE", JSON.stringify(used));
    expect(used.read).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/agents/said").read,
    );
    // And all of them in conflict, with the owner asked to review each.
    await within((sql) => {
      sql.exec(
        "INSERT INTO review_people (repo_id, number, account_id, roles, waiting_since) " +
          "SELECT repo_id, number, ?, 2, waiting_since FROM reviews WHERE repo_id = ? AND number >= 20",
        A.person,
        REPO,
      );
    });
    for (let n = 20; n < 70; n++) await conflicts(n, { reviewState: "none" });
    expect(await waiting()).toHaveLength(Listing.MAX_TO_MERGE);
    const inConflict = await routeRows(env.TenantDomain.getByName(T), ask);
    console.log("SAID ROWS, IN CONFLICT", JSON.stringify(inConflict));
    expect(inConflict.read).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/agents/said").read,
    );
  });

  it("leads whoever may call a goal done to what the agent last pushed since it was asked, where it gave nothing that shows it (githost#1114)", async () => {
    const now = Date.now();
    const id = (i: number): number => AGENT + 1 + i;
    const REPO = 71_114;
    for (let i = 0; i < Listing.MAX_LED; i++)
      await deliver(id(i), [
        {
          type: "account/created",
          seq: 1,
          at: now,
          accountId: id(i),
          login: "mona/pushed-" + String(i),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
        {
          type: "account/chain",
          seq: 2,
          at: 2,
          accountId: id(i),
          chain: [A.person],
        },
      ]);
    const said = (i: number, evidence: object[], asked = 100, call = 0) =>
      within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET goal_state = 'says_done', goal_sentence = 'Tides', goal_set_by = ?, goal_set_at = ?, claimed_at = 900, goal_said = ? WHERE account_id = ?",
          A.person,
          asked,
          JSON.stringify({
            claimed: evidence,
            call:
              call === 0
                ? null
                : {
                    verdict: "not_yet",
                    by: A.person,
                    at: call,
                    reason: "",
                    evidence: [],
                  },
          }),
          id(i),
        );
      });
    let seq = 0;
    const pushes = (
      i: number,
      at: number,
      over: {
        ref?: string;
        new?: string;
        reason?: string;
        repo?: number;
        tenant?: number;
      } = {},
    ) =>
      within((sql) => {
        seq += 1;
        const ref = over.ref ?? "refs/heads/main";
        sql.exec(
          "INSERT INTO actor_feed (account_id, tenant_id, seq, at, repo_id, kind, payload, subject_kind, subject_id, title) VALUES (?, ?, ?, ?, ?, 'refs.pushed', ?, 'ref', ?, ?)",
          id(i),
          over.tenant ?? A.person,
          seq,
          at,
          over.repo ?? REPO,
          JSON.stringify({
            ref,
            old: "b".repeat(40),
            new: over.new ?? "a".repeat(40),
            reason: over.reason ?? "push",
          }),
          ref,
          "Push " + String(seq),
        );
        return seq;
      });
    const ask = async (): Promise<Listing.Said> => {
      const res = await call("GET", "/agents/said?limit=3", await personSeal());
      expect(res.status).toBe(200);
      return await res.json<Listing.Said>();
    };
    const pushed = async () => (await ask()).led.pushed ?? [];
    await within((sql) => {
      sql.exec(
        "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at) VALUES (?, 'pushed', ?, 'private', 1, 1, 1)",
        REPO,
        A.person,
      );
    });
    // What it pushed before it was asked is no part of this.
    await pushes(0, 50);
    await said(0, []);
    expect(await pushed()).toEqual([]);
    await pushes(0, 200);
    const mine = {
      accountId: id(0),
      repoId: REPO,
      on: { branch: "main", oid: "a".repeat(40) },
      title: "Push 2",
      at: 200,
    };
    expect(await pushed()).toEqual([mine]);
    // A tag, a deletion, a merge and another owner's are passed over.
    await pushes(0, 210, { ref: "refs/tags/v1" });
    await pushes(0, 220, { new: "0".repeat(40), ref: "refs/heads/old" });
    await pushes(0, 230, { reason: "pr_merge" });
    expect(await pushed()).toEqual([mine]);
    await pushes(1, 200, { tenant: A.person + 1 });
    await said(1, []);
    // Nor is one said where the caller can't read it, or where it gave something.
    await pushes(2, 200, { repo: REPO + 1 });
    await said(2, []);
    await pushes(3, 200);
    await said(3, [{ kind: "commit", ref: "mona/pushed@aaaaaaa" }]);
    expect(await pushed()).toEqual([mine]);
    // One it merged itself goes before what it pushed, even later.
    await within((sql) => {
      sql.exec(
        "INSERT INTO actor_feed (account_id, tenant_id, seq, at, repo_id, kind, payload, subject_kind, subject_id, title) VALUES (?, ?, 900, 150, ?, 'pulls.merged', '{}', 'pull', '7', 'Tides')",
        id(0),
        A.person,
        REPO,
      );
    });
    expect(await pushed()).toEqual([
      {
        accountId: id(0),
        repoId: REPO,
        on: { pull: 7 },
        title: "Tides",
        at: 150,
      },
    ]);
    await within((sql) => {
      sql.exec("DELETE FROM actor_feed WHERE kind = 'pulls.merged'");
    });
    // Told not yet, what counts is what it did after that.
    await said(0, [], 100, 205);
    expect(await pushed()).toEqual([]);
    await said(0, []);
    // Nor does it wait for it to say that it's done again: who sent it back sees what it has made since, also once it has been still a while (githost#1142).
    const sentBack = async (
      at: number,
      by: number = A.person,
      changed = now,
    ) => {
      await said(0, [], 100, at);
      await within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET goal_state = 'working', called_at = ?, changed_at = ?, goal_said = json_set(goal_said, '$.claimed', NULL, '$.call.by', ?) WHERE account_id = ?",
          at,
          changed,
          by,
          id(0),
        );
      });
    };
    await sentBack(195);
    expect(await pushed()).toEqual([mine]);
    await sentBack(195, A.person, 5);
    const { led } = await ask();
    expect(led.sentBack?.map((a) => a.accountId)).toEqual([id(0)]);
    expect(led.pushed).toEqual([mine]);
    await sentBack(205);
    expect(await pushed()).toEqual([]);
    await sentBack(195, A.stranger);
    expect(await pushed()).toEqual([]);
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET called_at = NULL WHERE account_id = ?",
        id(0),
      );
    });
    await said(0, []);
    // Taken back since, it isn't there to look at.
    await within((sql) => {
      sql.exec(
        "INSERT INTO feed_replaced (repo_id, ref, seq) VALUES (?, 'refs/heads/main', 1000)",
        REPO,
      );
    });
    expect(await pushed()).toEqual([]);
    await within((sql) => {
      sql.exec("DELETE FROM feed_replaced WHERE repo_id = ?", REPO);
    });
    for (let i = 0; i < Listing.MAX_LED; i++) {
      await said(i, []);
      for (let n = 0; n < 6; n++) await pushes(i, 300 + n);
    }
    expect(await pushed()).toHaveLength(Listing.MAX_LED);
    const used = await routeRows(env.TenantDomain.getByName(T), ask);
    console.log("SAID ROWS, PUSHED", JSON.stringify(used));
    expect(used.read).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/agents/said").read,
    );
  });

  it("says what each that waits past the places was asked for, to whoever reads its words (githost#1124)", async () => {
    const id = (i: number): number => AGENT + 1 + i;
    const LEADS = Listing.LED_SCAN + 2;
    for (let i = 0; i < LEADS; i++) {
      await deliver(id(i), [
        {
          type: "account/created",
          seq: 1,
          at: Date.now(),
          accountId: id(i),
          login: "mona/many-" + String(i),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
        {
          type: "account/chain",
          seq: 2,
          at: 2,
          accountId: id(i),
          chain: [A.person],
        },
      ]);
      await within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET goal_state = 'says_done', goal_sentence = ?, goal_set_by = ?, goal_set_at = 1, claimed_at = ? WHERE account_id = ?",
          "Job " + String(i),
          A.person,
          10 + i,
          id(i),
        );
      });
    }
    // Those past the scan are here from what their person was last told, one of them another agent's own.
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET creator_id = ? WHERE account_id = ?",
        id(2),
        id(1),
      );
      sql.exec(
        "INSERT INTO needs_sent (person_id, body) VALUES (?1, ?2) ON CONFLICT (person_id) DO UPDATE SET body = excluded.body",
        A.person,
        JSON.stringify({
          agents: [0, 1].map((i) => ({
            agentId: id(i),
            need: "asks",
            why: "goal",
            since: 10 + i,
            until: null,
            lead: null,
            working: false,
            startedBy: null,
            on: null,
            message: null,
          })),
          groups: [],
          more: false,
        }),
      );
    });
    const res = await call("GET", "/agents/said?limit=3", await personSeal());
    const { led } = await res.json<Listing.Said>();
    const shown = new Set(led.agents.map((a) => a.accountId));
    // Whoever has waited longest has a place, however many are newer.
    expect([...shown].map((a) => a - id(0)).toSorted((a, b) => a - b)).toEqual([
      0, 2, 3, 4, 5, 6,
    ]);
    expect(led.askedFor).toHaveLength(LEADS - Listing.MAX_LED);
    const used = await routeRows(env.TenantDomain.getByName(T), async () =>
      call("GET", "/agents/said?limit=3", await personSeal()),
    );
    expect(used.read).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/agents/said").read,
    );
    for (const { accountId, sentence } of led.askedFor ?? []) {
      expect(shown.has(accountId)).toBe(false);
      expect(sentence).toBe("Job " + String(accountId - id(0)));
    }
  });

  it("keeps a place for one that rests on the caller's word, however many newer agents they lead (githost#1088)", async () => {
    const DAY = 24 * 3_600_000;
    const now = Date.now();
    const id = (i: number): number => AGENT + 1 + i;
    // The first made is the last by when each spoke or was made.
    const LEADS = Listing.LED_SCAN + 5;
    for (let i = 0; i < LEADS; i++) {
      await deliver(id(i), [
        {
          type: "account/created",
          seq: 1,
          at: now,
          accountId: id(i),
          login: "mona/lead-" + String(i),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
        {
          type: "account/chain",
          seq: 2,
          at: 2,
          accountId: id(i),
          chain: [A.person],
        },
      ]);
    }
    const ask = async (): Promise<Listing.Said> => {
      const res = await call("GET", "/agents/said?limit=3", await personSeal());
      expect(res.status).toBe(200);
      return await res.json<Listing.Said>();
    };
    const led = async () => (await ask()).led.agents.map((a) => a.accountId);
    const wrote = (i: number, state: "idle" | "working", days: number) =>
      within((sql) => {
        sql.exec(
          "UPDATE agent_listing SET goal_state = ?, goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = 1, goal_idle_since = NULL, goal_answered_at = ? WHERE account_id = ?",
          state,
          A.person,
          now - days * DAY,
          id(i),
        );
      });
    expect(await led()).not.toContain(id(0));
    await wrote(0, "idle", 6);
    expect((await led())[0]).toBe(id(0));
    // More written to since, at work and still at it, don't hide it.
    for (let i = 1; i < LEADS; i++) await wrote(i, "working", 1);
    expect((await led())[0]).toBe(id(0));
    const used = await routeRows(env.TenantDomain.getByName(T), ask);
    console.log("SAID ROWS, PAST LED_SCAN", JSON.stringify(used));
    expect(used.read).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/agents/said").read,
    );
    // With all it may list beside them, whoever leads those: six merged, six sent back, and six the caller asked for, past
    // the newest 28, which wait for the caller's answer: the last it looks at (githost#1130).
    await within((sql) => {
      const copy = (from: number, n: number, set: string) => {
        sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) " +
            "INSERT INTO agent_listing (account_id, login, name, created_at, path, creator_id, head_id, created, changed_at, run_state) " +
            "SELECT account_id + ? + i, login || '-' || (? + i), name || i, created_at, path, ?, head_id, created, ?, 'none' " +
            "FROM agent_listing, n WHERE account_id = ?",
          n,
          from,
          from,
          A.stranger,
          now,
          id(0),
        );
        sql.exec(
          "UPDATE agent_listing SET goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = ? + account_id - ?, " +
            set +
            " WHERE account_id > ? AND account_id <= ?",
          A.person,
          now - 1_000,
          id(0) + from,
          id(0) + from,
          id(0) + from + n,
        );
      };
      const call = (verdict: string) =>
        `goal_said = '${JSON.stringify({ claimed: null, call: { verdict, by: A.person, at: now, reason: "", evidence: [], pull: { repoId: 1, repo: "mona/x", number: 1, isPull: true } } })}', called_at = ${String(now)}`;
      copy(200_000, 6, `goal_state = 'done', ${call("done")}`);
      copy(300_000, 6, `goal_state = 'working', ${call("not_yet")}`);
      copy(400_000, 6, "goal_state = 'idle'");
      copy(
        500_000,
        28,
        `goal_state = 'working', goal_set_at = ${String(now + 5_000)}, run_state = 'running', run_asks = ${String(A.person)}, run_asks_at = ${String(now)}`,
      );
    });
    const all = (await ask()).led;
    expect(all.sentBack).toHaveLength(Listing.MAX_LED);
    expect(all.finished).toHaveLength(Listing.MAX_LED);
    expect(all.asked?.map((a) => a.accountId).toSorted()).toEqual(
      Array.from({ length: Listing.MAX_LED }, (_, i) => id(0) + 400_001 + i),
    );
    const full = await routeRows(env.TenantDomain.getByName(T), ask);
    console.log("SAID ROWS, EVERY LIST FULL", JSON.stringify(full));
    expect(full.read).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/agents/said").read,
    );
    await within((sql) => {
      sql.exec("DELETE FROM agent_listing WHERE account_id > ?", id(0) + 1_000);
    });
    // At work again, past the week, or somebody else's now, it has no place of its own.
    await wrote(0, "working", 1);
    expect(await led()).not.toContain(id(0));
    await wrote(0, "idle", 8);
    expect(await led()).not.toContain(id(0));
    await wrote(0, "idle", 6);
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET creator_id = ? WHERE account_id = ?",
        id(1),
        id(0),
      );
    });
    expect(await led()).not.toContain(id(0));
  });

  it("quotes what the caller wrote to each that rests on it, from a message or a comment they can read (githost#1067)", async () => {
    const now = Date.now();
    const at = now - 3_600_000;
    const id = (i: number): number => AGENT + 1 + i;
    const REPO = 70_500;
    for (let i = 0; i < Listing.MAX_LED; i++) {
      await deliver(id(i), [
        {
          type: "account/created",
          seq: 1,
          at: now,
          accountId: id(i),
          login: "mona/rests-" + String(i),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
        {
          type: "account/chain",
          seq: 2,
          at: 2,
          accountId: id(i),
          chain: [A.person],
        },
      ]);
    }
    const comment = (
      sql: SqlStorage,
      seq: number,
      repoId: number,
      when: number,
      text: string,
      kind = "issues.comment_created",
    ) =>
      sql.exec(
        "INSERT INTO feed_events (seq, at, repo_id, actor_id, kind, payload, involved, subject_kind, subject_id) VALUES (?, ?, ?, ?, ?, ?, '[]', 'issue', '4')",
        seq,
        when,
        repoId,
        A.person,
        kind,
        JSON.stringify({ excerpt: { text, truncated: seq === 900_001 } }),
      );
    await within((sql) => {
      for (let i = 0; i < Listing.MAX_LED; i++) {
        sql.exec(
          "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at) VALUES (?, ?, ?, 'private', 1, 1, 1)",
          REPO + i,
          "rests-" + String(i),
          A.person,
        );
        sql.exec(
          "UPDATE agent_listing SET goal_state = 'idle', goal_sentence = ?, goal_set_by = ?, goal_set_at = 1, goal_idle_since = NULL, goal_answered_at = ? WHERE account_id = ?",
          "mona/rests-" + String(i) + "#4",
          A.person,
          at + i,
          id(i),
        );
      }
      // 0 rests on a comment, with more done there since than is looked through for 1; 2 on a message.
      comment(sql, 900_001, REPO, at, "@mona/rests-0 I'll look tomorrow");
      comment(sql, 900_002, REPO + 1, at + 1, "Too long ago");
      for (let n = 0; n < Listing.WORDS_SCAN; n++)
        for (const i of [1, 3, 4, 5])
          comment(
            sql,
            900_100 + n * 10 + i,
            REPO + i,
            now,
            "x",
            "issues.labeled",
          );
      TimelineSql.insertMessage(sql, {
        id: "for-rests-2",
        at: at + 2,
        accountId: id(2),
        direction: "received",
        fromId: A.person,
        fromKind: "user",
        toId: id(2),
        toKind: "agent",
        text: "Not tonight.",
        session: null,
        via: null,
        steering: true,
      });
    });
    const ask = async (): Promise<Listing.Said> => {
      const res = await call("GET", "/agents/said?limit=3", await personSeal());
      expect(res.status).toBe(200);
      return await res.json<Listing.Said>();
    };
    const wrote = async () =>
      new Map(
        (await ask()).led.agents.map((a) => [a.accountId - id(0), a.youWrote]),
      );
    const said = await wrote();
    expect(said.get(0)).toEqual({
      text: "@mona/rests-0 I'll look tomorrow",
      cut: true,
    });
    expect(said.get(1)).toBeUndefined();
    expect(said.get(2)).toEqual({ text: "Not tonight.", cut: false });
    const used = await routeRows(env.TenantDomain.getByName(T), ask);
    console.log("SAID ROWS, ALL REST ON A COMMENT", JSON.stringify(used));
    expect(used.read).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/agents/said").read,
    );
    // Somebody else set it: what the caller wrote isn't what it rests on.
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET goal_set_by = ? WHERE account_id = ?",
        A.stranger,
        id(2),
      );
    });
    expect((await wrote()).get(2)).toBeUndefined();
  });

  it("quotes what each that wrote to the caller and stopped wrote, from a message or a comment that names them (githost#1129)", async () => {
    const now = Date.now();
    const at = now - 3_600_000;
    const id = (i: number): number => AGENT + 1 + i;
    const REPO = 70_600;
    for (let i = 0; i < Listing.MAX_LED; i++)
      await deliver(id(i), [
        {
          type: "account/created",
          seq: 1,
          at: now,
          accountId: id(i),
          login: "mona/wrote-" + String(i),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
        {
          type: "account/chain",
          seq: 2,
          at: 2,
          accountId: id(i),
          chain: [A.person],
        },
      ]);
    const told = (
      sql: SqlStorage,
      i: number,
      on: "message" | "mention",
      setAt: number,
    ) =>
      sql.exec(
        "UPDATE agent_listing SET run_state = 'asleep', run_since = ?, run_last = 's1', run_rests = ?, goal_state = 'working', goal_sentence = ?, goal_set_by = ?, goal_set_at = ? WHERE account_id = ?",
        now,
        JSON.stringify({
          on: [on],
          until: null,
          started: null,
          who: A.person,
        }),
        "mona/wrote-" + String(i) + "#4",
        A.person,
        setAt,
        id(i),
      );
    const comment = (
      sql: SqlStorage,
      seq: number,
      i: number,
      when: number,
      text: string,
      kind = "issues.comment_created",
    ) =>
      sql.exec(
        "INSERT INTO feed_events (seq, at, repo_id, actor_id, kind, payload, involved, subject_kind, subject_id) VALUES (?, ?, ?, ?, ?, ?, '[]', 'issue-comment', ?)",
        seq,
        when,
        REPO + i,
        id(i),
        kind,
        JSON.stringify({
          issue: 4,
          isPull: false,
          excerpt: { text, truncated: false },
        }),
        String(seq),
      );
    await within((sql) => {
      for (let i = 0; i < Listing.MAX_LED; i++) {
        sql.exec(
          "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at) VALUES (?, ?, ?, 'private', 1, 1, 1)",
          REPO + i,
          "wrote-" + String(i),
          A.person,
        );
        told(sql, i, i === 2 ? "message" : "mention", at - 60_000);
      }
      // 0 named them, then said something to somebody else; 1 only others with a name like theirs; 3 before this goal.
      comment(sql, 900_201, 0, at, "@Mona pick a host?");
      comment(sql, 900_202, 0, at + 5, "Noted for the next one.");
      comment(sql, 900_203, 1, at, "@mona-lisa and @mona/quill, a look?");
      comment(sql, 900_204, 3, at - 90_000, "@mona is this the page?");
      for (let n = 0; n < Listing.WORDS_SCAN; n++)
        for (const i of [1, 3, 4, 5])
          comment(
            sql,
            900_300 + n * 10 + i,
            i,
            at - 80_000,
            "x",
            "issues.labeled",
          );
      TimelineSql.insertMessage(sql, {
        id: "from-wrote-2",
        at: at + 2,
        accountId: id(2),
        direction: "sent",
        fromId: id(2),
        fromKind: "agent",
        toId: A.person,
        toKind: "user",
        text: "Which host?",
        session: null,
        via: null,
        steering: false,
      });
    });
    const ask = async (): Promise<Listing.Said> => {
      const res = await call("GET", "/agents/said?limit=3", await personSeal());
      expect(res.status).toBe(200);
      return await res.json<Listing.Said>();
    };
    const wrote = async () =>
      new Map(
        (await ask()).led.agents.map((a) => [a.accountId - id(0), a.wroteYou]),
      );
    const said = await wrote();
    expect(said.size).toBe(Listing.MAX_LED);
    expect(said.get(0)).toEqual({
      text: "@Mona pick a host?",
      cut: false,
      at,
      on: {
        repo: "mona/wrote-0",
        number: 4,
        isPull: false,
        comment: 900_201,
      },
    });
    expect(said.get(2)).toEqual({
      text: "Which host?",
      cut: false,
      at: at + 2,
      on: null,
    });
    for (const i of [1, 3, 4, 5]) expect(said.get(i)).toBeUndefined();
    const used = await routeRows(env.TenantDomain.getByName(T), ask);
    console.log("SAID ROWS, ALL WROTE IN A COMMENT", JSON.stringify(used));
    expect(used.read).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/agents/said").read,
    );
    // At work again, it's no longer what it stopped at.
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET run_state = 'running', run_rests = NULL, run_resting = NULL WHERE account_id = ?",
        id(0),
      );
    });
    expect((await wrote()).get(0)).toBeUndefined();
  });

  it("lists agents by when each spoke whichever range their ids are from, and an agent reads all those below it", async () => {
    // Agents' ids started at 2^40 (LEGACY_AGENT_IDS) and now start at 2^30: one team holds both.
    const NEW = AGENT_IDS + 500;
    const row = (id: number, name: string, chain: number[], at: number) =>
      within((sql) => {
        ListingSql.insert(sql, A.person, {
          accountId: id,
          login: "mona/" + name,
          name,
          at: 1,
        });
        ListingSql.setChain(sql, A.person, id, chain);
        ListingSql.setStatus(
          sql,
          id,
          { id: at, text: name + " spoke", issue: null, at },
          at,
        );
      });
    const tell = (id: number, name: string, chain: number[]) =>
      deliver(id, [
        {
          type: "account/created",
          seq: 1,
          at: 1,
          accountId: id,
          login: "mona/" + name,
          kind: "Bot",
          ownerId: A.person,
          name,
        },
        { type: "account/chain", seq: 2, at: 2, accountId: id, chain },
      ]);
    const team: [number, string, number[], number][] = [
      [AGENT, "old-lead", [A.person], 10],
      [NEW, "new-head", [AGENT, A.person], 40],
      [CHILD, "old-head", [AGENT, A.person], 30],
      [NEW + 1, "new-worker", [NEW, AGENT, A.person], 20],
      [CHILD + 1, "old-worker", [NEW, AGENT, A.person], 50],
      [NEW + 2, "new-other", [A.person], 60],
    ];
    for (const [id, name, chain] of team) await tell(id, name, chain);
    for (const [id, name, chain, at] of team) await row(id, name, chain, at);
    await deliver(AGENT, [
      {
        type: "account/standing",
        seq: 3,
        at: 3,
        accountId: AGENT,
        version: 3,
        state: "live",
        stopped: null,
        given: null,
      },
    ]);
    const page = async (more: string, seal: Promise<string>) => {
      const res = await call(
        "GET",
        "/agents/listing?sort=status" + more,
        await seal,
      );
      expect(res.status).toBe(200);
      return res.json<Listing.Page>();
    };
    const ids = (p: Listing.Page) => p.agents.map((a) => a.accountId);
    const all = [NEW + 2, CHILD + 1, NEW, CHILD, NEW + 1, AGENT];
    expect(ids(await page("", personSeal()))).toEqual(all);
    // A page at a time, across both ranges.
    const walked: number[] = [];
    for (let after = ""; ;) {
      const p = await page("&limit=1" + after, personSeal());
      walked.push(...ids(p));
      if (p.next === null) break;
      after = "&after=" + p.next;
    }
    expect(walked).toEqual(all);
    // Those one made: an old agent's, and a new one's.
    const madeBy = async (id: number) =>
      ids(await page("&creator=" + String(id), personSeal()));
    expect(await madeBy(AGENT)).toEqual([NEW, CHILD]);
    expect(await madeBy(NEW)).toEqual([CHILD + 1, NEW + 1]);
    // The lead reads the words of every agent below it, its agents' agents too; another's are withheld.
    const lead = testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "agent",
        id: AGENT,
        login: "mona/old-lead",
        owner: A.person,
        chain: [A.person],
        token: null,
        credential: { kind: "token", id: "t-agent", expiresAt: null },
        session: null,
        grantVersion: 3,
      },
    });
    // Every one of them has spent something.
    await within((sql) => {
      for (const id of all)
        ListingSql.setSpend(
          sql,
          id,
          {
            spent: 1_000,
            budget: 5_000,
            allotted: 0,
            exhaustedAt: null,
            own: 1_000,
            ownSince: null,
            on: [],
          },
          Date.now(),
        );
    });
    const led = (await page("", lead)).agents;
    expect(led.map((a) => [a.login, a.statusWithheld])).toEqual([
      ["new-other", true],
      ["old-worker", false],
      ["new-head", false],
      ["old-head", false],
      ["new-worker", false],
      ["old-lead", false],
    ]);
    // What an agent spends goes with its words: none for one whose statuses it doesn't read.
    expect(led.map((a) => [a.login, a.spend?.spent ?? null])).toEqual([
      ["new-other", null],
      ["old-worker", 1_000],
      ["new-head", 1_000],
      ["old-head", 1_000],
      ["new-worker", 1_000],
      ["old-lead", 1_000],
    ]);
    // Its owner reads every one.
    expect(
      (await page("", personSeal())).agents.every(
        (a) => a.spend?.spent === 1_000,
      ),
    ).toBe(true);
  });

  it("keeps a retired agent's last words among the others', for whoever read them before", async () => {
    const tell = (id: number, name: string, seq = 1) =>
      deliver(id, [
        {
          type: "account/created",
          seq,
          at: seq,
          accountId: id,
          login: "mona/" + name,
          kind: "Bot",
          ownerId: A.person,
          name,
        },
        {
          type: "account/chain",
          seq: seq + 1,
          at: seq + 1,
          accountId: id,
          chain: id === CHILD ? [AGENT, A.person] : [A.person],
        },
      ]);
    const QUIET = CHILD + 1;
    await tell(AGENT, "lead");
    await tell(CHILD, "helper");
    await tell(QUIET, "quiet");
    const said = await within((sql) => {
      const say = (agentId: number, text: string, at: number): number => {
        const { id } = StatusSql.insert(sql, {
          text,
          copies: [],
          shownRepos: null,
          issue: null,
          at,
          agentId,
          creatorId: A.person,
          session: null,
        });
        ListingSql.setStatus(sql, agentId, { id, text, issue: null, at }, at);
        return id;
      };
      say(CHILD, "Reading.", 100);
      const last = say(CHILD, "Done: it was the cache.", 300);
      say(AGENT, "Waiting on helper.", 200);
      return last;
    });
    for (const id of [CHILD, QUIET])
      await deliver(id, [
        { type: "account/retired", seq: 3, at: 400, accountId: id },
      ]);
    const page = async (more = "", seal = personSeal()) =>
      (
        await call("GET", "/agents/listing?sort=status" + more, await seal)
      ).json<Listing.Page>();
    const words = (p: Listing.Page) =>
      p.agents.map((a) => [a.login, a.status?.text, a.retiredAt]);
    // One that said nothing has nothing to keep.
    expect(words(await page())).toEqual([
      ["helper", "Done: it was the cache.", 400],
      ["lead", "Waiting on helper.", null],
    ]);
    expect((await page()).agents[0]).toMatchObject({
      creatorId: AGENT,
      headId: A.person,
      depth: 1,
      created: 0,
      statusWithheld: false,
    });
    // By id, only where they're asked for; one that said nothing has no row.
    const byId = async (more: string) =>
      (
        await call(
          "GET",
          "/agents/listing/rows?ids=" + [CHILD, QUIET, AGENT].join(",") + more,
          await personSeal(),
        )
      ).json<Listing.Page>();
    expect(words(await byId(""))).toEqual([
      ["lead", "Waiting on helper.", null],
    ]);
    expect(words(await byId("&retired=1"))).toEqual([
      ["helper", "Done: it was the cache.", 400],
      ["lead", "Waiting on helper.", null],
    ]);
    // The two ranges page as one.
    const first = await page("&limit=1");
    expect(words(first)).toEqual([["helper", "Done: it was the cache.", 400]]);
    const rest = await page("&limit=1&after=" + String(first.next));
    expect(words(rest)).toEqual([["lead", "Waiting on helper.", null]]);
    expect(rest.next).toBeNull();
    // Its maker's list is the live ones.
    expect((await page("&creator=" + String(AGENT))).agents).toEqual([]);
    // Its last words removed, it stands where it spoke before them.
    await within((sql) => {
      StatusSql.remove(sql, said, { by: A.person, at: 500 });
      RetiredSql.place(sql, CHILD);
    });
    expect(words(await page())).toEqual([
      ["lead", "Waiting on helper.", null],
      ["helper", "Reading.", 400],
    ]);
    await deliver(CHILD, [
      { type: "account/deleted", seq: 4, at: 600, accountId: CHILD },
    ]);
    expect(words(await page())).toEqual([["lead", "Waiting on helper.", null]]);
  });

  it("reads a page of retired agents in rows that follow the page", async () => {
    const first = 2 ** 40 + 30_000;
    const measured = await within((raw) => {
      raw.exec(
        "WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 1000) " +
          "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain, retired_at) " +
          "SELECT ? + i, 'mona/old' || i, 'Bot', '', ?, json_array(?), 2 FROM n",
        first,
        A.person,
        A.person,
      );
      raw.exec(
        "WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 3000) " +
          "INSERT INTO status (at, agent_id, creator_id, text) SELECT i, ? + i % 1000, ?, 'x' FROM n",
        first,
        A.person,
      );
      raw.exec(
        "INSERT INTO agent_retired (account_id, status_id, said_at) " +
          "SELECT agent_id, max(seq), max(at) FROM status WHERE agent_id >= ? GROUP BY agent_id",
        first,
      );
      const meter = metered(raw);
      const rows = RetiredSql.page(
        meter.sql,
        A.person,
        { at: 2500, id: first },
        11,
      );
      return {
        shown: rows.length,
        page: meter.rows(),
      };
    });
    console.log("retired agents: a page", measured);
    expect(measured.shown).toBe(11);
    // Each one's place, account and status.
    expect(measured.page.read).toBeLessThanOrEqual(3 * 12);
  });

  it("asks whether a page of agents have a role on a repository for a few rows each, however deep their chains", async () => {
    // `depth` agents above each, the lowest its maker, every one with a role, then the person.
    const ask = async (n: number, depth = 1) =>
      await runInDurableObject(
        env.TenantDomain.getByName(T),
        (instance: TenantDomain, state: DurableObjectState) => {
          const context = instance.initContext(reads(env.directory));
          if (context === undefined) throw new Error("no Tenant");
          const { sql } = context;
          const REPO = 70_000;
          sql.exec(
            "INSERT OR IGNORE INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) VALUES (?, 'web', ?, 'public', 0, 0)",
            REPO,
            A.person,
          );
          // Leads a person made, each making the next, with a role, and the agents the last made:
          // every other one given the lead's role as making gives it, the rest given nothing.
          const leads = Array.from(
            { length: depth },
            (_, i) => AGENT + 5000 + depth * 1000 + i,
          );
          const lead = leads.at(-1) ?? AGENT;
          const made = Array.from(
            { length: n },
            (_, i) => AGENT + 9000 + depth * 1000 + i,
          );
          AuditSql.act(state.storage, { actor: Audit.NOBODY, now: 1 }, () => {
            for (const id of leads)
              ReachSql.putAccess(
                sql,
                REPO,
                id,
                {
                  role: "write",
                  refs: null,
                  paths: null,
                },
                Date.now(),
              );
            for (const [i, accountId] of made.entries()) {
              MadeSql.put(sql, {
                accountId,
                anchorId: lead,
                chain: JSON.stringify([...leads.toReversed(), A.person]),
                seenAt: 1,
              });
              if (i % 2 === 0)
                ReachSql.putAccess(
                  sql,
                  REPO,
                  accountId,
                  {
                    role: "write",
                    refs: null,
                    paths: null,
                  },
                  Date.now(),
                );
            }
          });
          const meter = metered(sql);
          const { agents } = DirectoryOps.agentsWithRole(
            { ...context, sql: meter.sql },
            REPO,
            new URLSearchParams({ ids: made.join(",") }),
          );
          return { agents: agents.length, read: meter.rows().read };
        },
      );
    const measured = {
      30: await ask(30),
      100: await ask(100),
      // The deepest chain an agent may have: 7 agents above it, then its person.
      deep: await ask(100, 7),
    };
    console.log("which agents have a role on a repository", measured);
    expect(measured[30].agents).toBe(15);
    expect(measured[100].agents).toBe(50);
    expect(measured.deep.agents).toBe(50);
    // As many for each however many are asked, and however deep its chain: an agent's own rows and
    // its chain's person, 10 at most (measured 8 at one level and at the deepest).
    expect(measured[100].read).toBeLessThanOrEqual(100 * 10);
    expect(measured[30].read).toBeLessThanOrEqual(30 * 10);
    expect(measured.deep.read).toBeLessThanOrEqual(100 * 10);
  });

  it("keeps the model and effort chosen, and their caps, without moving the order", async () => {
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      {
        type: "account/model",
        seq: 2,
        at: 11,
        accountId: AGENT,
        model: "claude-opus-5-5",
        effort: "high",
        modelsAllowed: ["claude-opus-5-5", "claude-haiku-5-5"],
        effortMax: null,
      },
    ]);
    expect(await within((sql) => ListingSql.select(sql, AGENT))).toMatchObject({
      choice: {
        model: "claude-opus-5-5",
        effort: "high",
        modelsAllowed: ["claude-opus-5-5", "claude-haiku-5-5"],
        effortMax: null,
      },
      changedAt: 10,
    });
  });

  it("keeps why its run isn't working, and with none live the run that ended (#209)", async () => {
    const run = (
      seq: number,
      state: "asleep" | "none",
      cause: "no-model" | "stopped" | null,
      last: string | null,
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: seq * 10,
      accountId: AGENT,
      state,
      since: 20,
      session: state === "none" ? null : "s1",
      resting: null,
      cause,
      last,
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
    });
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      run(2, "asleep", "no-model", null),
    ]);
    const row = () => within((sql) => ListingSql.select(sql, AGENT));
    expect((await row())?.run).toMatchObject({
      state: "asleep",
      cause: "no-model",
      last: null,
    });
    await deliver(AGENT, [run(3, "none", "stopped", "s1")]);
    expect((await row())?.run).toMatchObject({
      state: "none",
      session: null,
      cause: "stopped",
      last: "s1",
    });
  });

  it("keeps each change of its run in the timeline's history once, at the run's own since (#373)", async () => {
    const run = (
      seq: number,
      state: "running" | "asleep" | "none",
      since: number,
      session: string | null,
      cause: "renewed" | null,
      last: string | null,
      asks: number | null = null,
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: 100,
      accountId: AGENT,
      state,
      since,
      session,
      resting: null,
      cause,
      last,
      asks,
      asksAt: asks === null ? null : 50,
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
    });
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      run(2, "running", 20, "s1", null, null),
      // Told again with only whom it asks changed: no change of its run.
      run(3, "running", 20, "s1", null, null, A.person),
      // A renewal, told in one pass: the end and the start after it.
      run(4, "none", 30, null, "renewed", "s1"),
      run(5, "running", 31, "s2", null, null),
    ]);
    expect(
      await within((sql) =>
        sql
          .exec(
            "SELECT session, state, cause, at FROM timeline_run WHERE account_id = ? ORDER BY at, seq",
            AGENT,
          )
          .toArray(),
      ),
    ).toEqual([
      { session: "s1", state: "running", cause: null, at: 20 },
      { session: "s1", state: "none", cause: "renewed", at: 30 },
      { session: "s2", state: "running", cause: null, at: 31 },
    ]);
  });

  it("carries the session moments kept so far into the runs' history, each as its run, links left out (#373)", async () => {
    await within((sql) => {
      sql.exec(
        "DELETE FROM _migrations WHERE aspect = 'timeline' AND version = 8",
      );
      momentsTable(sql);
      sql.exec("DROP TABLE timeline_run");
      const moment = (
        session: string,
        moment: string,
        why: string | null,
        detail: string | null,
        at: number,
      ) =>
        sql.exec(
          "INSERT INTO timeline_session (account_id, session, moment, why, detail, at) VALUES (?, ?, ?, ?, ?, ?)",
          AGENT,
          session,
          moment,
          why,
          detail,
          at,
        );
      moment("s1", "started", null, null, 1);
      moment("s1", "remote-control", null, null, 2);
      moment("s1", "waiting", "limit", null, 3);
      moment("s1", "resumed", null, null, 4);
      moment("s1", "failed", "turn", null, 5);
      moment("s1", "ended", "stopped", "stopped, not confirmed: x", 6);
      moment("s2", "failed", "start", "no machine", 7);
      moment("s3", "ended", "runner-lost", null, 8);
      moment("s4", "ended", null, "closed there", 9);
    });
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (_i: TenantDomain, state: DurableObjectState) =>
        applyAspectMigrations(state.storage, TimelineSql.migrations),
    );
    expect(
      await within((sql) =>
        sql
          .exec(
            "SELECT session, state, cause, at FROM timeline_run WHERE account_id = ? ORDER BY at, seq",
            AGENT,
          )
          .toArray(),
      ),
    ).toEqual([
      { session: "s1", state: "running", cause: null, at: 1 },
      { session: "s1", state: "asleep", cause: "limit", at: 3 },
      { session: "s1", state: "running", cause: null, at: 4 },
      { session: "s1", state: "asleep", cause: "turn-refused", at: 5 },
      { session: "s1", state: "none", cause: "stop-unconfirmed", at: 6 },
      { session: "s2", state: "none", cause: "start-failed", at: 7 },
      { session: "s3", state: "none", cause: "machine-lost", at: 8 },
      { session: "s4", state: "none", cause: "ended", at: 9 },
    ]);
  });

  it("keeps since when a running agent has been between turns without moving the order, and none for another state", async () => {
    const run = (
      seq: number,
      state: "running" | "asleep",
      resting: number | null,
      rests?: Ingest.AccountRunEvent["rests"],
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: seq * 10,
      accountId: AGENT,
      state,
      since: 20,
      session: "s1",
      resting,
      ...(rests === undefined ? {} : { rests }),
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
    });
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      run(2, "running", null),
    ]);
    const row = () => within((sql) => ListingSql.select(sql, AGENT));
    expect(await row()).toMatchObject({
      run: {
        state: "running",
        since: 20,
        session: "s1",
        resting: null,
        cause: null,
        last: null,
      },
      changedAt: 20,
    });
    const tests = {
      on: ["review"],
      until: 90,
      started: { count: 2, kind: "command", since: null },
      who: A.person,
    } as const;
    const nothing = { on: [], until: null, started: null };
    // Its turn ended at 25, told once that lasted: the row says so, and the order stays.
    await deliver(AGENT, [run(3, "running", 25)]);
    expect(await row()).toMatchObject({
      run: { state: "running", resting: 25 },
      changedAt: 20,
    });
    // What it waits on isn't known until its Account says so (githost#981).
    expect((await row())?.run).not.toHaveProperty("rests");
    await deliver(AGENT, [run(4, "running", 25, tests)]);
    expect((await row())?.run).toMatchObject({ resting: 25, rests: tests });
    await deliver(AGENT, [run(5, "running", 25, nothing)]);
    expect((await row())?.run).toMatchObject({ resting: 25, rests: nothing });
    // The next turn starts: in one again.
    await deliver(AGENT, [run(6, "running", null, tests)]);
    expect((await row())?.run.resting).toBeNull();
    expect((await row())?.run).not.toHaveProperty("rests");
    // Asleep, it isn't between turns, and what it waits on still stands.
    await deliver(AGENT, [run(7, "asleep", 45, tests)]);
    expect((await row())?.run).toMatchObject({
      state: "asleep",
      resting: null,
      rests: tests,
    });
    // Not known where its Account doesn't say, as one on the release before doesn't.
    await deliver(AGENT, [run(8, "asleep", null)]);
    expect((await row())?.run).not.toHaveProperty("rests");
  });

  it("keeps the computer it waits for while it sleeps, and none from an Account that doesn't say (githost#944)", async () => {
    const run = (
      seq: number,
      state: "running" | "asleep" | "none",
      offline: Ingest.AgentOffline | null,
      trying?: Listing.Trying,
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: seq * 10,
      accountId: AGENT,
      state,
      since: 20,
      session: state === "none" ? null : "s1",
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
      offline,
      trying,
    });
    const laptop = { account: A.person, computer: "laptop", since: 15 };
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: AGENT,
        login: "mona/scout",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      run(2, "asleep", laptop),
    ]);
    const row = () => within((sql) => ListingSql.select(sql, AGENT));
    // As the person who owns the agent reads it.
    const heard = async (): Promise<unknown> =>
      await ok(
        "GET",
        "/agents/listing/rows?ids=" + String(AGENT),
        await personSeal(),
      );
    expect(await row()).toMatchObject({ offline: laptop, incident: null });
    // Nothing somebody has to put right, so nobody is told it's stuck.
    expect(
      await within((sql) =>
        sql.exec("SELECT needs FROM agent_listing").toArray(),
      ),
    ).toEqual([{ needs: null }]);
    await deliver(AGENT, [run(3, "running", laptop)]);
    expect((await row())?.offline).toBeNull();
    await deliver(AGENT, [run(4, "asleep", laptop)]);
    expect((await row())?.offline).toEqual(laptop);
    expect(await heard()).toMatchObject({ agents: [{ offline: laptop }] });
    await ok(
      "POST",
      "/replication/deliver",
      await serviceSeal("replication", null),
      {
        stream: { kind: "account", id: AGENT },
        events: [{ ...run(5, "asleep", null), offline: undefined }],
      },
    );
    expect((await row())?.offline).toBeNull();
    // What githost tries again by itself, likewise, and nothing has stopped it (githost#981).
    const again = { cause: "secrets-unread", since: 50, until: 90 } as const;
    expect(await row()).not.toHaveProperty("trying");
    await deliver(AGENT, [run(6, "asleep", null, again)]);
    expect(await row()).toMatchObject({ trying: again, incident: null });
    await deliver(AGENT, [run(7, "running", null, again)]);
    expect(await row()).not.toHaveProperty("trying");
    await deliver(AGENT, [run(8, "asleep", null)]);
    expect(await row()).not.toHaveProperty("trying");
    // Started with nothing to run on, it has no session, and somebody has to give it a way (githost#1194).
    const noWay = { cause: "no-way-to-run", since: 95, until: null } as const;
    await deliver(AGENT, [run(9, "none", null, noWay)]);
    expect(await row()).toMatchObject({ trying: noWay, incident: null });
    const needs = () =>
      within((sql) => sql.exec("SELECT needs FROM agent_listing").toArray());
    expect(await needs()).toEqual([{ needs: "stuck" }]);
    // It has begun, or was called off: nothing says it waits any more.
    await deliver(AGENT, [run(10, "none", null)]);
    expect(await row()).not.toHaveProperty("trying");
    expect(await needs()).toEqual([{ needs: null }]);
  });

  it("finds the agents given an issue: those on it however they stand, and one started on it that waits (githost#1194)", async () => {
    // In a repository another home keeps, so it goes to whoever reads the agents' words: their person.
    const ISSUE = "elsewhere/site#7";
    const rows: [number, Record<string, string | number>][] = [];
    const row = (id: number, sets: Record<string, string | number>): void => {
      rows.push([id, { goal: ISSUE, goal_state: "working", ...sets }]);
    };
    row(CHILD + 1, { run_state: "running" });
    row(CHILD + 2, { run_state: "asleep", needs: "stuck", exhausted_at: 5 });
    row(CHILD + 3, { run_state: "asleep", stopped_at: 5 });
    // What it did before is done, and it waits to begin on this.
    row(CHILD + 4, {
      run_state: "none",
      goal_state: "done",
      run_trying: '{"cause":"no-way-to-run","since":5,"until":null}',
    });
    row(CHILD + 5, { run_state: "asleep", goal_state: "done" });
    row(CHILD + 6, { run_state: "running", goal: "elsewhere/site#70" });
    row(CHILD + 7, { run_state: "running", revoked_at: 5 });
    for (const [accountId] of rows)
      await deliver(accountId, [
        {
          type: "account/created",
          seq: 1,
          at: 1,
          accountId,
          login: "mona/a" + String(accountId - CHILD),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
      ]);
    await within((sql) => {
      for (const [id, sets] of rows)
        sql.exec(
          `UPDATE agent_listing SET ${Object.keys(sets).join(" = ?, ")} = ? WHERE account_id = ?`,
          ...Object.values(sets),
          id,
        );
    });
    const { agents } = (await ok(
      "GET",
      "/agents/listing/given?issue=" + encodeURIComponent(ISSUE),
      await personSeal(),
    )) as Listing.Rows;
    expect(agents.map((a) => a.accountId - CHILD)).toEqual([1, 2, 3, 4]);
    expect(agents[3]?.trying?.cause).toBe("no-way-to-run");
    // One that stopped with its goal not done says whether any agent below it is at work (githost#1178).
    expect(agents.some((a) => "teamWorks" in a)).toBe(false);
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET needs = 'idle', goal_state = 'idle', goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = 1, goal_idle_since = 5 WHERE account_id = ?",
        A.person,
        CHILD + 1,
      );
    });
    const again = (await ok(
      "GET",
      "/agents/listing/given?issue=" + encodeURIComponent(ISSUE),
      await personSeal(),
    )) as Listing.Rows;
    expect(again.agents.find((a) => a.accountId === CHILD + 1)?.teamWorks).toBe(
      false,
    );
    // Ten of them, each with more agents between turns under it than are looked at, stay within the rows it declares.
    const seal = await personSeal();
    const leads = Array.from(
      { length: Listing.MAX_GIVEN },
      (_, i) => CHILD + 20 + i,
    );
    for (const accountId of leads)
      await deliver(accountId, [
        {
          type: "account/created",
          seq: 1,
          at: 1,
          accountId,
          login: "mona/lead" + String(accountId - CHILD),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
      ]);
    await within((sql) => {
      for (const lead of leads) {
        sql.exec(
          "UPDATE agent_listing SET goal = 'elsewhere/site#8', run_state = 'asleep', needs = 'idle', goal_state = 'idle', goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = 1, goal_idle_since = 5 WHERE account_id = ?",
          A.person,
          lead,
        );
        sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) " +
            "INSERT INTO agent_listing (account_id, login, name, created_at, path, creator_id, head_id, created, changed_at, run_state, run_resting) " +
            "SELECT account_id * 1000 + i, login || '-' || i, name, created_at, path || (account_id * 1000 + i) || '/', account_id, head_id, created, changed_at, 'running', 5 " +
            "FROM agent_listing, n WHERE account_id = ?",
          Listing.TEAM_LOOK + 1,
          lead,
        );
      }
    });
    let teams: unknown[] = [];
    const used = await routeRows(env.TenantDomain.getByName(T), async () => {
      const busy = (await ok(
        "GET",
        "/agents/listing/given?issue=elsewhere%2Fsite%238",
        seal,
      )) as Listing.Rows;
      teams = busy.agents.map((a) => a.teamWorks);
    });
    expect(teams).toEqual(
      Array.from({ length: Listing.MAX_GIVEN }, () => null),
    );
    const most = declared(TENANT_ROUTES, "GET", "/agents/listing/given");
    console.log("GIVEN ROWS", JSON.stringify(used));
    expect(used.read).toBeLessThanOrEqual(most.read);
    expect(used.written).toBe(0);
    for (const issue of ["", "mona/site", "mona/site#0", '"mona/site#7"'])
      expect(
        (
          await call(
            "GET",
            "/agents/listing/given?issue=" + encodeURIComponent(issue),
            await personSeal(),
          )
        ).status,
        issue,
      ).toBe(422);
  });

  it("names an offline computer to whose own it is, and an organization's to everyone (githost#994)", () => {
    const mine = { account: 7, computer: "Mona's laptop", since: 15 };
    const unnamed = { ...mine, computer: null };
    expect(Listing.offlineHeardBy(mine, 7, null)).toEqual(mine);
    expect(Listing.offlineHeardBy(mine, 8, null)).toEqual(unnamed);
    expect(Listing.offlineHeardBy(mine, 8, 9)).toEqual(unnamed);
    const shared = { ...mine, account: 9, computer: "build-1" };
    expect(Listing.offlineHeardBy(shared, 8, 9)).toEqual(shared);
    // One from an Account that hasn't said whose it is: named to nobody, since it may be a person's.
    const unsaid = { account: null, computer: "laptop", since: 15 };
    expect(Listing.offlineHeardBy(unsaid, 8, null)).toEqual({
      ...unsaid,
      computer: null,
    });
    // A service judges its own readers.
    expect(Listing.offlineHeardBy(mine, null, 9)).toEqual(mine);
    expect(Listing.offlineHeardBy(null, 8, 9)).toBeNull();
  });

  it("keeps the window it's asleep in, while it sleeps, and asks nobody for anything (githost#981)", async () => {
    const run = (
      seq: number,
      state: "asleep" | "running",
      window: unknown,
    ): object => ({
      type: "account/run",
      seq,
      at: seq * 10,
      accountId: AGENT,
      state,
      since: 20,
      session: "s1",
      resting: null,
      cause: null,
      last: null,
      window,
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
    });
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: AGENT,
        login: "mona/scout",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
    ]);
    const send = async (event: object): Promise<unknown> => {
      await ok(
        "POST",
        "/replication/deliver",
        await serviceSeal("replication", null),
        { stream: { kind: "account", id: AGENT }, events: [event] },
      );
      return await within((sql) => ListingSql.select(sql, AGENT));
    };
    const laptop = { account: A.person, computer: "Mona's laptop" };
    expect(await send(run(2, "asleep", laptop))).toMatchObject({
      window: laptop,
      incident: null,
    });
    // Nobody has to put anything right: resting there with nothing to do is how most of them end a day.
    expect(
      await within((sql) =>
        sql.exec("SELECT needs FROM agent_listing").toArray(),
      ),
    ).toEqual([{ needs: null }]);
    expect(await send(run(3, "running", laptop))).not.toHaveProperty("window");
    // The name is told to whose computer it is, and to anyone else that it's theirs: it often says who they are.
    const heard = async (): Promise<unknown> =>
      await ok(
        "GET",
        "/agents/listing/rows?ids=" + String(AGENT),
        await personSeal(),
      );
    await send(run(4, "asleep", laptop));
    expect(await heard()).toMatchObject({ agents: [{ window: laptop }] });
    const theirs = { account: A.person + 1000, computer: "Hubert's laptop" };
    expect(await send(run(5, "asleep", theirs))).toMatchObject({
      window: theirs,
    });
    expect(await heard()).toMatchObject({
      agents: [{ window: { account: theirs.account, computer: null } }],
    });
    // Said in a shape this doesn't know, or by an account that doesn't say it yet, it isn't known.
    expect(
      await send(run(6, "asleep", { ...laptop, computer: "" })),
    ).not.toHaveProperty("window");
    expect(await send(run(7, "asleep", laptop))).toMatchObject({
      window: laptop,
    });
    expect(await send(run(8, "asleep", undefined))).not.toHaveProperty(
      "window",
    );
  });

  it("keeps that its last session ended before it began, until the next one (githost#981)", async () => {
    const run = (
      seq: number,
      state: "none" | "starting",
      unbegun?: true,
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: seq * 10,
      accountId: AGENT,
      state,
      since: 20,
      session: state === "none" ? null : "s2",
      resting: null,
      cause: state === "none" ? "codespace-deleted" : null,
      last: state === "none" ? "s1" : null,
      unbegun,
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
    });
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: AGENT,
        login: "mona/scout",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      run(2, "none"),
    ]);
    const ran = async () =>
      (await within((sql) => ListingSql.select(sql, AGENT)))?.run;
    expect(await ran()).toMatchObject({ state: "none", last: "s1" });
    expect(await ran()).not.toHaveProperty("unbegun");
    await deliver(AGENT, [run(3, "none", true)]);
    expect(await ran()).toMatchObject({
      state: "none",
      last: "s1",
      unbegun: true,
    });
    await deliver(AGENT, [run(4, "starting", true)]);
    expect(await ran()).not.toHaveProperty("unbegun");
  });

  it("keeps whom it asks and since when, in the middle of a turn as well (githost#653, #157)", async () => {
    const run = (
      seq: number,
      state: "running" | "asleep",
      resting: number | null,
      asks: number | null,
      wrote: {
        readonly answered: number | null;
        readonly answeredAt: number | null;
      } = { answered: null, answeredAt: null },
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: seq * 10,
      accountId: AGENT,
      state,
      since: 20,
      session: "s1",
      resting,
      cause: null,
      last: null,
      asks,
      asksAt: asks === null ? null : 22,
      asksOn: asks === null ? null : "message",
      asksRepo: null,
      asksThing: null,
      asksMachine: null,
      asksMachineName: null,
      ...wrote,
      waits: true,
      goal: null,
      stopped: null,
      offline: null,
    });
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      run(2, "running", null, A.person),
    ]);
    const row = () => within((sql) => ListingSql.select(sql, AGENT));
    // In a turn, it asked and goes on: its account names only what it has asked since that turn began.
    expect((await row())?.asks).toMatchObject({ account: A.person, at: 22 });
    // Between turns, it waits for the answer, since it asked; asleep, still.
    await deliver(AGENT, [run(3, "running", 25, A.person)]);
    expect((await row())?.asks).toEqual({
      account: A.person,
      at: 22,
      on: "message",
      repoId: null,
      thing: null,
      machine: null,
      machineName: null,
    });
    // Asking is saying something: a list by who spoke last has it at when it asked (githost#681).
    expect((await row())?.saidAt).toBe(22);
    await deliver(AGENT, [run(4, "asleep", null, A.person)]);
    expect((await row())?.asks).toEqual({
      account: A.person,
      at: 22,
      on: "message",
      repoId: null,
      thing: null,
      machine: null,
      machineName: null,
    });
    // They write back before it goes on: it waits for them no more, and the row says when (githost#666).
    await deliver(AGENT, [
      run(5, "asleep", null, null, { answered: A.person, answeredAt: 48 }),
    ]);
    expect(await row()).toMatchObject({
      asks: null,
      wroteBack: { account: A.person, at: 48 },
    });
    // In its next turn it has their words, and its rest said again without the ask leaves neither.
    await deliver(AGENT, [
      run(6, "running", null, null, { answered: A.person, answeredAt: 48 }),
    ]);
    expect((await row())?.wroteBack).toBeNull();
    await deliver(AGENT, [run(7, "asleep", null, null)]);
    expect(await row()).toMatchObject({ asks: null, wroteBack: null });
    // A run from an Account that hasn't said whom it asks reads as nobody.
    await ok(
      "POST",
      "/replication/deliver",
      await serviceSeal("replication", null),
      {
        stream: { kind: "account", id: AGENT },
        events: [
          {
            type: "account/run",
            seq: 8,
            at: 80,
            accountId: AGENT,
            state: "asleep",
            since: 20,
            session: "s1",
            resting: null,
            cause: null,
            last: null,
            goal: null,
            stopped: null,
          },
        ],
      },
    );
    expect((await row())?.asks).toBeNull();
  });

  it("says a start held on its person while it's starting, and where and why only to them (githost/program#474)", async () => {
    const held = (
      seq: number,
      state: "starting" | "running",
      reason: string | null,
      account: number = A.person,
      more: Partial<Ingest.AccountRunEvent> = {},
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: seq * 10,
      accountId: AGENT,
      state,
      since: 20,
      session: "s1",
      resting: null,
      cause: null,
      last: null,
      asks: reason === null ? null : account,
      asksAt: reason === null ? null : 24,
      asksOn: reason === null ? null : "codespace",
      asksRepo: null,
      asksThing: reason,
      asksMachine: reason === null ? null : "fuzzy-garden-7x9",
      asksMachineName: reason === null ? null : "garden",
      answered: null,
      answeredAt: null,
      waits: true,
      goal: null,
      stopped: null,
      offline: null,
      ...more,
    });
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      held(2, "starting", "sign-in"),
    ]);
    const row = () => within((sql) => ListingSql.select(sql, AGENT));
    expect((await row())?.asks).toEqual({
      account: A.person,
      at: 24,
      on: "codespace",
      repoId: null,
      thing: "sign-in",
      machine: "fuzzy-garden-7x9",
      machineName: "garden",
    });
    // Waiting on them puts it where a list by who spoke last looks first (githost#681).
    expect((await row())?.saidAt).toBe(24);
    // Their list says it to them.
    const seal = await personSeal();
    const listed = async (): Promise<unknown> => {
      const page = await ok("GET", "/agents/listing?sort=changed", seal);
      const agents: unknown = Reflect.get(Object(page), "agents");
      return Array.isArray(agents)
        ? (agents.find(
            (a) => Reflect.get(Object(a), "accountId") === AGENT,
          ) as unknown)
        : undefined;
    };
    expect(await listed()).toMatchObject({
      asks: { account: A.person, thing: "sign-in", machineName: "garden" },
    });
    // Held on someone else, the owner who reads its words is told it waits, and nothing of their machine or why.
    await deliver(AGENT, [held(3, "starting", "runner", A.person + 1)]);
    expect((await row())?.asks).toMatchObject({ account: A.person + 1 });
    expect(await listed()).toMatchObject({
      asks: {
        account: A.person + 1,
        on: "codespace",
        thing: null,
        machine: null,
        machineName: null,
      },
    });
    // For room there: that much is told, since it asks nothing of anybody (githost#763). Still not where.
    await deliver(AGENT, [held(4, "starting", "full", A.person + 1)]);
    expect(await listed()).toMatchObject({
      asks: { thing: "full", machine: null, machineName: null },
    });
    // So is that it's still being set up.
    await deliver(AGENT, [held(5, "starting", "setup", A.person + 1)]);
    expect(await listed()).toMatchObject({
      asks: { thing: "setup", machine: null, machineName: null },
    });
    // That somebody's access ended is theirs to know (githost#851).
    await deliver(AGENT, [held(6, "starting", "access-ended", A.person + 1)]);
    expect(await listed()).toMatchObject({
      asks: { thing: null, machine: null, machineName: null },
    });
    // Running, nothing holds it: a held ask is said while it's starting alone.
    await deliver(AGENT, [held(7, "running", "sign-in")]);
    expect((await row())?.asks).toBeNull();
    await deliver(AGENT, [held(8, "starting", null)]);
    expect((await row())?.asks).toBeNull();
    // Its person asked for it, so it waits for their computer however long that takes: told to them alone, and gone
    // with the ask, so that the agent's next one doesn't inherit it (githost/githost#1156).
    const lasting = { asksOn: "computer", asksLasts: true } as const;
    await deliver(AGENT, [held(20, "starting", "offline", A.person, lasting)]);
    expect((await row())?.asks).toMatchObject({
      thing: "offline",
      lasts: true,
    });
    expect(await listed()).toMatchObject({ asks: { lasts: true } });
    await deliver(AGENT, [
      held(21, "starting", "offline", A.person + 1, lasting),
    ]);
    expect(await listed()).not.toMatchObject({ asks: { lasts: true } });
    await deliver(AGENT, [held(22, "starting", null)]);
    await deliver(AGENT, [held(23, "starting", "offline")]);
    expect((await row())?.asks).toMatchObject({ thing: "offline" });
    expect((await row())?.asks).not.toHaveProperty("lasts");
    // How what they asked for begins goes with it, to them and nobody else, and leaves the row with it too.
    const worded = { ...lasting, asksWords: "Build the site tonight" };
    await deliver(AGENT, [held(24, "starting", "offline", A.person, worded)]);
    expect(await listed()).toMatchObject({
      asks: { words: "Build the site tonight" },
    });
    // Their fine-grained token hears that it waits, and none of the words, whatever it may read of issues.
    const limited = await ok(
      "GET",
      "/agents/listing?sort=changed",
      await personSeal({
        id: "t-limited",
        scopes: { metadata: "read", issues: "read", pull_requests: "read" },
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      }),
    );
    expect(JSON.stringify(limited)).toContain('"lasts":true');
    expect(JSON.stringify(limited)).not.toContain("tonight");
    await deliver(AGENT, [
      held(25, "starting", "offline", A.person + 1, worded),
    ]);
    expect((await row())?.asks).toMatchObject({
      words: "Build the site tonight",
    });
    expect(JSON.stringify(await listed())).not.toContain("tonight");
    await deliver(AGENT, [held(26, "starting", null)]);
    await deliver(AGENT, [held(27, "starting", "offline", A.person, lasting)]);
    expect((await row())?.asks).not.toHaveProperty("words");
    // Longer than its account ever sends, they aren't kept, and the rest is.
    await deliver(AGENT, [
      held(28, "starting", "offline", A.person, {
        ...lasting,
        asksWords: "x".repeat(201),
      }),
    ]);
    expect((await row())?.asks).toMatchObject({ lasts: true });
    expect((await row())?.asks).not.toHaveProperty("words");
  });

  it("counts the team's money again with revoked agents left out", async () => {
    await within((sql) => {
      sql.exec(
        "DELETE FROM _migrations WHERE aspect = 'listing-spend' AND version >= 2",
      );
      sql.exec(
        "ALTER TABLE agent_spend_total ADD COLUMN unlimited INTEGER NOT NULL DEFAULT 0",
      );
      sql.exec("DELETE FROM agent_listing");
      const insert = (
        id: number,
        path: string,
        revokedAt: number | null,
        budget: number | null,
        spent: number | null,
        allotted: number | null,
      ) =>
        sql.exec(
          "INSERT INTO agent_listing (account_id, login, name, path, changed_at, revoked_at, budget, spent, allotted) " +
            "VALUES (?, ?, '', ?, 0, ?, ?, ?, ?)",
          id,
          "mona/a" + String(id),
          path,
          revokedAt,
          budget,
          spent,
          allotted,
        );
      const top = "0".repeat(32);
      insert(AGENT, top, null, 40, 15, 10);
      insert(AGENT + 1, top + "0".repeat(16), null, 10, 0, null);
      insert(AGENT + 2, top, 5, 70, 0, null);
      insert(AGENT + 3, top, null, null, 3, null);
      insert(AGENT + 4, top, 5, null, 3, null);
      insert(AGENT + 5, top, null, 50, null, null);
      // As counted before: the revoked ones in it.
      sql.exec(
        "UPDATE agent_spend_total SET left = 95, limited = 3, unlimited = 2",
      );
    });
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (_i: TenantDomain, state: DurableObjectState) =>
        applyAspectMigrations(state.storage, ListingSql.migrations),
    );
    expect(
      await within((sql) =>
        sql
          .exec<{ left: number; limited: number }>(
            "SELECT left, limited FROM agent_spend_total",
          )
          .one(),
      ),
    ).toEqual({ left: 25, limited: 2 });
  });

  it("says when an agent last did something: a turn begun or ended, Claude used, or its words, never when that was told (githost#910)", async () => {
    let seq = 1;
    const run = (
      at: number,
      state: "running" | "asleep" | "unheard",
      since: number,
      resting: number | null = null,
      offline: Ingest.AgentOffline | null = null,
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq: ++seq,
      at,
      accountId: AGENT,
      state,
      since,
      session: "s1",
      resting,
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
      offline,
    });
    const spend = (at: number, own: number, usedAt?: number) =>
      ({
        type: "account/spend",
        seq: ++seq,
        at,
        accountId: AGENT,
        spent: own,
        budget: null,
        allotted: 0,
        exhaustedAt: null,
        own,
        ownSince: null,
        ...(usedAt === undefined ? {} : { usedAt }),
        on: [],
      }) satisfies Ingest.StreamEvent;
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
    ]);
    const seal = await personSeal();
    const now = async () => {
      const answer = (await ok(
        "GET",
        "/feed/agents/now?ids=" + String(AGENT),
        seal,
      )) as Feed.AgentsNowAnswer;
      return answer.agents[0];
    };
    const after = async (event: Ingest.StreamEvent) => {
      await deliver(AGENT, [event]);
      return (await now())?.lastActiveAt;
    };
    // Made, and it has done nothing yet: that isn't something it did.
    expect(await now()).toMatchObject({
      said: null,
      lastActiveAt: null,
      goal: null,
    });
    expect(await after(run(20, "running", 20))).toBe(20);
    // In a long turn, using Claude shows it's moving: as of when it did, not when its home heard.
    expect(await after(spend(35, 100, 32))).toBe(32);
    expect(await after(run(45, "running", 20, 40))).toBe(40);
    // What it used before its turn ended, told after: the turn's end stands.
    expect(await after(spend(90, 200, 39))).toBe(40);
    // Falling asleep isn't something it did, and an Account on the release before says no time.
    expect(await after(run(100, "asleep", 100))).toBe(40);
    expect(await after(spend(110, 300))).toBe(40);
    expect(await after(run(120, "running", 120))).toBe(120);
    // It stops taking messages in its turn, then takes them again: nothing it did.
    expect(await after(run(130, "unheard", 130))).toBe(120);
    expect(await after(run(140, "running", 140))).toBe(120);
    // Straight from work to asleep: its turn ended then.
    expect(await after(run(150, "asleep", 150))).toBe(150);
    // Its computer goes offline in a turn, and githost ends the turn later: it did nothing after that.
    expect(await after(run(152, "running", 152))).toBe(152);
    const gone = { account: A.person, computer: "MacBook", since: 154 };
    expect(await after(run(158, "asleep", 158, null, gone))).toBe(154);
    // Its words, cut to what a row of a list shows, and when they were said.
    const words = "Reading the logs. ".repeat(40);
    await within((sql) => {
      ListingSql.setStatus(
        sql,
        AGENT,
        { id: 1, text: words, issue: null, at: 160 },
        160,
      );
    });
    const said = await now();
    expect(said).toMatchObject({
      said: { at: 160, cut: true },
      lastActiveAt: 160,
    });
    expect(words.startsWith(said?.said?.text ?? "-")).toBe(true);
    expect(said?.said?.text.length).toBeLessThanOrEqual(300);
    // The list REST answers from says the same time.
    expect(
      await ok("GET", "/feed/agents?ids=" + String(AGENT), seal),
    ).toMatchObject({ agents: [{ lastAt: 160 }] });
    // Given to a session that hasn't read it: the row says which, until it has (githost#1130).
    const given = async (unreadIn?: string) => {
      await deliver(AGENT, [
        {
          type: "account/goal",
          seq: ++seq,
          at: 165,
          accountId: AGENT,
          state: "working",
          sentence: "Keep main green",
          setBy: A.person,
          setAt: 165,
          claim: null,
          lastCall: null,
          version: 1,
          ...(unreadIn === undefined ? {} : { unreadIn }),
        },
      ]);
      return within((sql) => ListingSql.select(sql, AGENT)?.held?.unreadIn);
    };
    expect(await given("s1")).toBe("s1");
    expect(await given()).toBeUndefined();
    // The goal it was given, and that it's the reader's to answer.
    await deliver(AGENT, [
      {
        type: "account/goal",
        seq: ++seq,
        at: 170,
        accountId: AGENT,
        state: "says_done",
        sentence: "Keep main green",
        setBy: A.person,
        setAt: 165,
        claim: { at: 170, evidence: [] },
        lastCall: null,
        version: 1,
      },
    ]);
    expect((await now())?.goal).toEqual({
      state: "says_done",
      sentence: "Keep main green",
      mayAnswer: true,
    });
    // An agent that waits for this one says how it stands, and that it's the reader who can move it (githost#1148).
    expect((await now())?.stands).toMatchObject({ forYou: true });
  });

  it("says that a lead's agents are at work after any number that stopped with nobody under them (githost#1178)", async () => {
    // One more than the teams an answer looks at, then the lead, then the agent it made.
    const alone = Array.from({ length: 21 }, (_, i) => AGENT + 3_000 + i);
    const lead = AGENT + 3_100;
    const made = AGENT + 3_101;
    for (const id of [...alone, lead, made])
      await deliver(id, [
        {
          type: "account/created",
          seq: 1,
          at: 10,
          accountId: id,
          login: "mona/b" + String(id),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
        {
          type: "account/chain",
          seq: 2,
          at: 10,
          accountId: id,
          chain: id === made ? [lead, A.person] : [A.person],
        },
      ]);
    await within((sql) => {
      for (const id of [...alone, lead])
        sql.exec(
          "UPDATE agent_listing SET needs = 'idle', goal_state = 'idle', goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = 1, goal_idle_since = 5 WHERE account_id = ?",
          A.person,
          id,
        );
      sql.exec(
        "UPDATE agent_listing SET run_state = 'running', run_resting = NULL WHERE account_id = ?",
        made,
      );
    });
    const seal = await personSeal();
    const { agents } = (await ok(
      "GET",
      "/feed/agents/now?ids=" + [...alone, lead].join(","),
      seal,
    )) as Feed.AgentsNowAnswer;
    const works = agents.map((a) => a.stands?.teamWorks);
    expect(works).toEqual([...alone.map(() => false), true]);
    expect(agents.at(-1)?.stands?.need).toBeNull();
    // A token that reads no words isn't told how it stands, which could say that it has a goal, or asked somebody.
    const code = await personSeal({
      id: "t-code",
      scopes: { metadata: "read", contents: "read" },
      repos: "all",
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    });
    const limited = (await ok(
      "GET",
      "/feed/agents/now?ids=" + String(lead),
      code,
    )) as Feed.AgentsNowAnswer;
    expect(limited.agents[0]).toMatchObject({ goal: null, stands: null });
    // In a list its goal is null too, and said to be withheld: of one with a goal, and the same of one with none.
    const rowsTo = async (to: string): Promise<readonly Listing.Listed[]> =>
      (
        (await ok(
          "GET",
          `/agents/listing/rows?ids=${String(lead)},${String(made)}`,
          to,
        )) as Listing.Rows
      ).agents;
    expect((await rowsTo(code)).map((a) => [a.held, a.heldWithheld])).toEqual([
      [null, true],
      [null, true],
    ]);
    const whole = await rowsTo(seal);
    expect(
      new Map(whole.map((a) => [a.accountId, a.held?.sentence ?? null])),
    ).toEqual(
      new Map([
        [lead, "Name it"],
        [made, null],
      ]),
    );
    expect(whole.some((a) => "heldWithheld" in a)).toBe(false);
    // Home's and the Agents page's list, the same.
    const page = (await ok(
      "GET",
      "/agents/listing?sort=tree&with_me=1",
      seal,
    )) as Listing.Page;
    const listed = new Map(page.agents.map((a) => [a.accountId, a.teamWorks]));
    expect([...alone, lead].map((id) => listed.get(id))).toEqual(works);
  });

  it("says who needs the reader wherever they are below, whichever agents were asked of (githost#1178)", async () => {
    const lead = AGENT + 4_000;
    const other = AGENT + 4_001;
    // Below the lead: one that says it's done, one out of budget, one at work, one that stopped while its own agent works.
    const [done, stuck, busy, idle, below] = [2, 3, 4, 5, 6].map(
      (n) => AGENT + 4_000 + n,
    ) as [number, number, number, number, number];
    // The other lead's asks the first one something, which isn't its to read.
    const aside = AGENT + 4_007;
    const chains = new Map([
      [lead, [A.person]],
      [other, [A.person]],
      [done, [lead, A.person]],
      [stuck, [lead, A.person]],
      [busy, [lead, A.person]],
      [idle, [lead, A.person]],
      [below, [idle, lead, A.person]],
      [aside, [other, A.person]],
    ]);
    for (const [id, chain] of chains)
      await deliver(id, [
        {
          type: "account/created",
          seq: 1,
          at: 10,
          accountId: id,
          login: "mona/n" + String(id),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
        { type: "account/chain", seq: 2, at: 10, accountId: id, chain },
      ]);
    await within((sql) => {
      sql.exec(
        "INSERT INTO agent_standing (account_id, version, state) VALUES (?, 0, 'live')",
        lead,
      );
      const set = (id: number, to: string) =>
        sql.exec(`UPDATE agent_listing SET ${to} WHERE account_id = ?`, id);
      for (const id of [done, aside])
        set(
          id,
          `needs = 'asks', needs_who = ${String(lead)}, goal_state = 'says_done', claimed_at = 5, goal_sentence = 'Name it', goal_set_by = ${String(lead)}, goal_set_at = 1`,
        );
      set(
        idle,
        `needs = 'idle', needs_who = ${String(lead)}, goal_state = 'idle', goal_idle_since = 5, goal_sentence = 'Name it', goal_set_by = ${String(lead)}, goal_set_at = 1`,
      );
      set(
        stuck,
        `needs = 'stuck', incident_cause = 'budget', incident_about = 'account:${String(lead)}', incident_since = 5`,
      );
      for (const id of [busy, below])
        set(id, "run_state = 'running', run_resting = NULL");
    });
    const asks = async (more: string, seal: string) =>
      (await ok(
        "GET",
        "/feed/agents/now?ids=" + String(busy) + more,
        seal,
      )) as Feed.AgentsNowAnswer;
    const sealOf = (token: Principal["token"]): Promise<string> =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "agent",
          id: lead,
          login: "mona/n" + String(lead),
          owner: A.person,
          chain: [A.person],
          token,
          credential:
            token === null
              ? { kind: "signed-in" }
              : { kind: "token", id: token.id, expiresAt: null },
          session: null,
          grantVersion: 0,
        },
      });
    const asLead = await sealOf(null);
    const { agents, needing } = await asks("&needing=" + String(lead), asLead);
    expect(agents.map((a) => a.agentId)).toEqual([busy]);
    expect(needing?.agents.map((a) => a.agentId)).toEqual([done, stuck]);
    expect(needing?.more).toBe(false);
    // Anywhere, too, the other lead's agent that asks it something isn't one it's told of.
    expect(
      (await asks("&needing=all", asLead)).needing?.agents.map(
        (a) => a.agentId,
      ),
    ).toEqual([done, stuck]);
    // A token that reads no words would learn from it who asked something.
    const few = await sealOf({
      id: "t-code",
      scopes: { metadata: "read", contents: "read" },
      repos: "all",
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    });
    expect(await asks("&needing=all", few)).not.toHaveProperty("needing");
    // Below another of its own, none of these is.
    expect(
      (await asks("&needing=" + String(idle), asLead)).needing?.agents,
    ).toEqual([]);
    // Its person made none of them, and each waits for the lead.
    const seal = await personSeal();
    expect((await asks("&needing=all", seal)).needing?.agents).toEqual([]);
    // Only where it's asked for.
    expect((await asks("", seal)).needing).toBeUndefined();
    // With more than are looked at, it says so, and stays within what the route declares.
    const many = Array.from({ length: 101 }, (_, i) => AGENT + 4_100 + i);
    for (const id of many)
      await deliver(id, [
        {
          type: "account/created",
          seq: 1,
          at: 10,
          accountId: id,
          login: "mona/n" + String(id),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
        {
          type: "account/chain",
          seq: 2,
          at: 10,
          accountId: id,
          chain: [lead, A.person],
        },
      ]);
    // As many that another lead made can't go on: it reads none of theirs.
    const reading = async (): Promise<number> =>
      (
        await routeRows(env.TenantDomain.getByName(T), async () => {
          const { needing: n } = await asks("&needing=" + String(lead), asLead);
          expect(n?.agents.map((a) => a.agentId)).toEqual([done, stuck]);
        })
      ).read;
    const before = await reading();
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET creator_id = ?, needs = 'stuck', incident_cause = 'budget', incident_about = ?, incident_since = 5 WHERE account_id >= ?",
        other,
        "account:" + String(other),
        many[0],
      );
    });
    // But for the index's entry after its own, where it stops.
    expect(await reading()).toBeLessThanOrEqual(before + 1);
    await within((sql) => {
      sql.exec(
        "UPDATE agent_listing SET creator_id = ?, incident_cause = NULL, incident_about = NULL, incident_since = NULL WHERE account_id >= ?",
        lead,
        many[0],
      );
      sql.exec(
        "UPDATE agent_listing SET needs = 'idle', needs_who = ?, goal_state = 'idle', goal_idle_since = 5, goal_sentence = 'Name it', goal_set_by = ?, goal_set_at = 1 WHERE account_id >= ?",
        lead,
        lead,
        many[0],
      );
    });
    const used = await routeRows(env.TenantDomain.getByName(T), async () => {
      const all = await asks("&needing=" + String(lead), asLead);
      expect(all.needing?.agents).toHaveLength(20);
      expect(all.needing?.more).toBe(true);
    });
    console.info("agents/now needing rows", used.read);
    expect(used.read).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/feed/agents/now").read - 1_100,
    );
  });

  it("answers where a page of agents stands, with their words, in a few rows each and one call (githost#910)", async () => {
    const ids = Array.from({ length: 50 }, (_, i) => AGENT + 2_000 + i);
    for (const id of ids)
      await deliver(id, [
        {
          type: "account/created",
          seq: 1,
          at: 10,
          accountId: id,
          login: "mona/a" + String(id),
          kind: "Bot",
          ownerId: A.person,
          name: "",
        },
      ]);
    await within((sql) => {
      for (const id of ids) {
        ListingSql.setStatus(
          sql,
          id,
          { id, text: "On it.", issue: null, at: 20 },
          20,
        );
        sql.exec(
          "INSERT INTO timeline_run (account_id, session, state, cause, at) VALUES (?, 's', 'running', NULL, 15)",
          id,
        );
        for (let i = 0; i < 20; i++)
          sql.exec(
            "INSERT INTO actor_feed (account_id, at, tenant_id, seq, repo_id, kind, payload) VALUES (?, ?, ?, ?, 1, 'refs.pushed', '{}')",
            id,
            30 + i,
            A.person,
            i,
          );
      }
    });
    const seal = await personSeal();
    const read = async (n: number): Promise<number> => {
      const used = await routeRows(env.TenantDomain.getByName(T), async () => {
        const { agents } = (await ok(
          "GET",
          "/feed/agents/now?ids=" + ids.slice(0, n).join(","),
          seal,
        )) as Feed.AgentsNowAnswer;
        expect(agents).toHaveLength(n);
        expect(agents.every((a) => a.lastActiveAt === 49)).toBe(true);
      });
      return used.read;
    };
    const three = await read(3);
    const fifty = await read(50);
    console.info("agents/now rows", { three, fifty });
    // However much each did before.
    expect(fifty - three).toBeLessThanOrEqual(47 * 5);
    expect(fifty).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/feed/agents/now").read,
    );
  });

  it("fills when an agent between turns or asleep last did something, on a listing built before that was kept (githost#910)", async () => {
    await within((sql) => {
      sql.exec("DELETE FROM _migrations WHERE aspect = 'listing-acted'");
      sql.exec("ALTER TABLE agent_listing DROP COLUMN acted_at");
      sql.exec("DELETE FROM agent_listing");
      for (const [i, run, since, resting] of [
        [1, "running", 5, null],
        [2, "running", 5, 9],
        [3, "asleep", 7, null],
        [4, "none", null, null],
      ] as const)
        sql.exec(
          "INSERT INTO agent_listing (account_id, login, name, path, changed_at, run_state, run_since, run_resting) VALUES (?, ?, '', '', 0, ?, ?, ?)",
          AGENT + i,
          "a" + String(i),
          run,
          since,
          resting,
        );
    });
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (_i: TenantDomain, state: DurableObjectState) =>
        applyAspectMigrations(state.storage, ListingSql.migrations),
    );
    expect(
      await within((sql) =>
        [1, 2, 3, 4].map(
          (i) => ListingSql.selectActed(sql, AGENT + i)?.actedAt,
        ),
      ),
    ).toEqual([null, 9, 7, null]);
  });

  it("fills the run that ended, and its cause, for an agent with none live before the run's cause was kept (#209)", async () => {
    await within((sql) => {
      sql.exec(
        "DELETE FROM _migrations WHERE aspect = 'listing-run-cause' AND version = 2",
      );
      momentsTable(sql);
      sql.exec("DELETE FROM agent_listing");
      for (const [id, run] of [
        [AGENT + 1, "none"],
        [AGENT + 2, "running"],
        [AGENT + 3, "none"],
        [AGENT + 4, "none"],
        [AGENT + 5, "none"],
        [AGENT + 6, "none"],
        [AGENT + 7, "none"],
      ] as const)
        sql.exec(
          "INSERT INTO agent_listing (account_id, login, name, path, changed_at, run_state) VALUES (?, ?, '', '', 0, ?)",
          id,
          "a" + String(id),
          run,
        );
      const moment = (
        id: number,
        session: string,
        moment: string,
        why: string | null,
        detail: string | null,
        at: number,
      ) =>
        sql.exec(
          "INSERT INTO timeline_session (account_id, session, moment, why, detail, at) VALUES (?, ?, ?, ?, ?, ?)",
          id,
          session,
          moment,
          why,
          detail,
          at,
        );
      moment(AGENT + 1, "s1", "ended", "stopped", "stopped", 5);
      moment(AGENT + 1, "s2", "started", null, null, 6);
      moment(AGENT + 1, "s2", "ended", "runner-lost", "lost: gone", 7);
      moment(AGENT + 2, "s3", "ended", "stopped", "stopped", 3);
      moment(
        AGENT + 3,
        "s4",
        "ended",
        "stopped",
        "stopped, not confirmed: x",
        2,
      );
      // Told by its Account already, between the two deploys: that stands.
      moment(AGENT + 5, "s5", "ended", "stopped", "stopped", 2);
      sql.exec(
        "UPDATE agent_listing SET run_last = 's6', run_cause = 'disk-full' WHERE account_id = ?",
        AGENT + 5,
      );
      // Its newest session failed to start, with no end after.
      moment(AGENT + 6, "s7", "ended", "stopped", "stopped", 2);
      moment(AGENT + 6, "s8", "failed", "start", "no machine", 3);
      // Its newest moment is a start, which none disagrees with: left for its Account to tell.
      moment(AGENT + 7, "s9", "ended", "stopped", "stopped", 2);
      moment(AGENT + 7, "s10", "started", null, null, 3);
    });
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (_i: TenantDomain, state: DurableObjectState) =>
        applyAspectMigrations(state.storage, ListingSql.migrations),
    );
    expect(
      await within((sql) =>
        sql
          .exec<{ id: number; cause: string | null; last: string | null }>(
            "SELECT account_id AS id, run_cause AS cause, run_last AS last FROM agent_listing ORDER BY account_id",
          )
          .toArray(),
      ),
    ).toEqual([
      // Its newest end, not an earlier one.
      { id: AGENT + 1, cause: "machine-lost", last: "s2" },
      // Live: its run is its session, and nothing ended is said of it.
      { id: AGENT + 2, cause: null, last: null },
      { id: AGENT + 3, cause: "stop-unconfirmed", last: "s4" },
      // Never ran: nothing to fill.
      { id: AGENT + 4, cause: null, last: null },
      { id: AGENT + 5, cause: "disk-full", last: "s6" },
      { id: AGENT + 6, cause: "start-failed", last: "s8" },
      { id: AGENT + 7, cause: null, last: null },
    ]);
  });

  it("counts what deleting it stops from a listing built before the counts, the revoked left out", async () => {
    await within((sql) => {
      sql.exec("DROP TABLE agent_listing_counts");
      sql.exec("DELETE FROM _migrations WHERE aspect = 'listing-counts'");
      sql.exec("DELETE FROM agent_listing");
      const insert = (
        id: number,
        run: string,
        revokedAt: number | null,
        budget: number | null,
        spent: number | null,
      ) =>
        sql.exec(
          "INSERT INTO agent_listing (account_id, login, name, path, changed_at, revoked_at, run_state, budget, spent) " +
            "VALUES (?, ?, '', '', 0, ?, ?, ?, ?)",
          id,
          "mona/a" + String(id),
          revokedAt,
          run,
          budget,
          spent,
        );
      insert(AGENT, "running", null, 40, 15);
      insert(AGENT + 1, "stopping", null, 10, null);
      insert(AGENT + 2, "asleep", 5, 70, 0);
    });
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (_i: TenantDomain, state: DurableObjectState) =>
        applyAspectMigrations(state.storage, ListingSql.migrations),
    );
    expect(await within((sql) => ListingSql.deletionCounts(sql))).toEqual({
      agents: 2,
      working: 1,
      stopping: 1,
      budgetLeft: 25,
    });
  });

  it("adds whom it asks to a listing built before it, its rows read as asking nobody until their next run", async () => {
    await within((sql) => {
      // The index on whom a start waits for came later, and holds the column.
      sql.exec("DROP INDEX agent_listing_starts");
      sql.exec(
        "DELETE FROM _migrations WHERE aspect = 'listing-lasts' AND version = 2",
      );
      sql.exec("ALTER TABLE agent_listing DROP COLUMN run_asks");
      sql.exec("ALTER TABLE agent_listing DROP COLUMN run_asks_at");
      sql.exec("ALTER TABLE agent_listing DROP COLUMN run_asks_on");
      sql.exec("ALTER TABLE agent_listing DROP COLUMN run_asks_repo");
      sql.exec("ALTER TABLE agent_listing DROP COLUMN run_asks_thing");
      sql.exec("ALTER TABLE agent_listing DROP COLUMN run_asks_machine");
      sql.exec("ALTER TABLE agent_listing DROP COLUMN run_asks_machine_name");
      sql.exec("ALTER TABLE agent_listing DROP COLUMN run_answered");
      sql.exec("ALTER TABLE agent_listing DROP COLUMN run_answered_at");
      sql.exec("DELETE FROM _migrations WHERE aspect = 'listing-asks'");
      ListingSql.insert(sql, A.person, {
        accountId: AGENT,
        login: "mona/mona-bot",
        name: "",
        at: 10,
      });
    });
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (_i: TenantDomain, state: DurableObjectState) =>
        applyAspectMigrations(state.storage, ListingSql.migrations),
    );
    expect(
      (await within((sql) => ListingSql.select(sql, AGENT)))?.asks,
    ).toBeNull();
    await within((sql) =>
      ListingSql.setRun(
        sql,
        AGENT,
        {
          state: "asleep",
          since: 20,
          session: "s1",
          resting: null,
          cause: null,
          last: null,
        },
        null,
        {
          account: A.person,
          at: 22,
          on: "mention",
          repoId: 7,
          thing: "issue/12",
          machine: null,
          machineName: null,
          lasts: false,
          words: null,
        },
        null,
        null,
        null,
        null,
        null,
        30,
      ),
    );
    expect(
      (await within((sql) => ListingSql.select(sql, AGENT)))?.asks,
    ).toEqual({
      account: A.person,
      at: 22,
      on: "mention",
      repoId: 7,
      thing: "issue/12",
      machine: null,
      machineName: null,
    });
  });

  it("keeps the goal it was set, its claim and its last call, for who reads the agent", async () => {
    const goal = {
      type: "account/goal",
      accountId: AGENT,
      state: "working",
      sentence: "Keep main green",
      setBy: A.person,
      setAt: 11,
      claim: null,
      lastCall: null,
      version: 2,
    } as const;
    // One of a kind it doesn't know would lose the whole claim (githost#1090).
    const evidence = [
      { kind: "check_run", ref: "mona/site#7" },
      { kind: "commit", ref: "mona/site@6e998f1" },
    ] as const;
    const lastCall = {
      verdict: "not_yet",
      by: A.person,
      at: 13,
      reason: "One is red.",
      evidence,
    } as const;
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      { ...goal, seq: 2, at: 11 },
      {
        ...goal,
        seq: 3,
        at: 12,
        state: "says_done",
        claim: { at: 12, evidence },
      },
    ]);
    const row = () => within((sql) => ListingSql.select(sql, AGENT));
    const { type: _t, accountId: _a, ...held } = goal;
    expect(await row()).toMatchObject({
      held: { ...held, state: "says_done", claim: { at: 12, evidence } },
      changedAt: 12,
    });
    await deliver(AGENT, [{ ...goal, seq: 4, at: 13, lastCall }]);
    expect(await row()).toMatchObject({
      held: { ...held, lastCall },
      changedAt: 13,
    });
    // A row kept before it held the goal's version reads none, so a call names none and isn't checked.
    await within((sql) =>
      sql.exec(
        "UPDATE agent_listing SET goal_said = ? WHERE account_id = ?",
        JSON.stringify({ claimed: null, call: lastCall }),
        AGENT,
      ),
    );
    expect((await row())?.held?.version).toBeNull();
  });

  it("says whether its reader may call an agent's goal, as auth judges it from the chain", async () => {
    // The person, the lead it made, and the worker the lead made.
    for (const [id, name, chain] of [
      [AGENT, "lead", [A.person]],
      [CHILD, "worker", [AGENT, A.person]],
    ] as const) {
      await deliver(id, [
        {
          type: "account/created",
          seq: 1,
          at: 1,
          accountId: id,
          login: "mona/" + name,
          kind: "Bot",
          ownerId: A.person,
          name,
        },
        {
          type: "account/chain",
          seq: 2,
          at: 2,
          accountId: id,
          chain: [...chain],
        },
      ]);
      await within((sql) => {
        ListingSql.setChain(sql, A.person, id, [...chain]);
        ListingSql.setStatus(
          sql,
          id,
          {
            id: id === AGENT ? 1 : 2,
            text: name + " spoke",
            issue: null,
            at: 5,
          },
          5,
        );
      });
    }
    await deliver(AGENT, [
      {
        type: "account/standing",
        seq: 3,
        at: 3,
        accountId: AGENT,
        version: 3,
        state: "live",
        stopped: null,
        given: null,
      },
    ]);
    const lead = testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "agent",
        id: AGENT,
        login: "mona/lead",
        owner: A.person,
        chain: [A.person],
        token: null,
        credential: { kind: "token", id: "t-agent", expiresAt: null },
        session: null,
        grantVersion: 3,
      },
    });
    let seq = 2;
    const set = async (goal: Partial<Listing.Goal>) => {
      seq += 1;
      await deliver(CHILD, [
        {
          type: "account/goal",
          seq,
          at: 10 + seq,
          accountId: CHILD,
          state: "working",
          sentence: "Keep main green",
          setBy: AGENT,
          setAt: 10,
          claim: null,
          lastCall: null,
          version: 1,
          ...goal,
        },
      ]);
    };
    const mayCall = async (seal: Promise<string>) => {
      const res = await call("GET", "/agents/listing?sort=status", await seal);
      expect(res.status).toBe(200);
      const { agents } = await res.json<Listing.Page>();
      return Object.fromEntries(agents.map((a) => [a.login, a.mayCall]));
    };
    // Set by the lead: the lead and the person above it may call it; nobody may call the lead's own, which has none.
    await set({});
    expect(await mayCall(personSeal())).toEqual({ worker: true, lead: false });
    expect(await mayCall(lead)).toEqual({ worker: true, lead: false });
    // Asked by a chat (mcp's waiting_for_me), it's the person asking: the goal's words, and whether they call it.
    const throughMcp = testSeal({
      iss: "mcp",
      key: TEST_KEYS.mcpPrivate,
      sub: { kind: "service", purpose: "status", on: await personSeal() },
    });
    expect(await mayCall(throughMcp)).toEqual({ worker: true, lead: false });
    const heard = await call(
      "GET",
      "/agents/listing?sort=changed",
      await throughMcp,
    );
    const { agents: told } = await heard.json<Listing.Page>();
    expect(told.find((a) => a.login === "worker")).toMatchObject({
      statusWithheld: false,
      held: { sentence: "Keep main green" },
      status: { text: "worker spoke" },
    });
    // Set by the person: an agent never stands over a person.
    await set({ setBy: A.person });
    expect(await mayCall(lead)).toMatchObject({ worker: false });
    expect(await mayCall(personSeal())).toMatchObject({ worker: true });
    // The lead's goal again, with the person's call standing on it: the lead may not overrule it...
    const call_ = {
      verdict: "not_yet" as const,
      by: A.person,
      at: 20,
      reason: "One is red.",
      evidence: [],
    };
    await set({ lastCall: call_ });
    expect(await mayCall(lead)).toMatchObject({ worker: false });
    // ...until the worker claims it again, or the goal is set again after the call.
    await set({
      lastCall: call_,
      state: "says_done",
      claim: { at: 21, evidence: [] },
    });
    expect(await mayCall(lead)).toMatchObject({ worker: true });
    await set({ lastCall: call_, setAt: 30 });
    expect(await mayCall(lead)).toMatchObject({ worker: true });
    // What they did in place of a Done or Not yet goes with the call (githost#1038).
    const merged = { repo: "mona/site", number: 12 };
    await set({
      state: "done",
      lastCall: { ...call_, verdict: "done", pull: merged },
    });
    const listed = await call(
      "GET",
      "/agents/listing?sort=status",
      await personSeal(),
    );
    const { agents: calledSo } = await listed.json<Listing.Page>();
    expect(
      calledSo.find((a) => a.login === "worker")?.held?.lastCall,
    ).toMatchObject({ verdict: "done", pull: merged });
    // A cleared goal is nobody's to call.
    await set({ state: "cleared" });
    expect(await mayCall(personSeal())).toMatchObject({ worker: false });
  });

  it("keeps each agent's machine without moving the order, and lists them by id, a repository's alone", async () => {
    const created = (id: number, name: string, seq: number) => ({
      type: "account/created" as const,
      seq,
      at: 10,
      accountId: id,
      login: "mona/" + name,
      kind: "Bot" as const,
      ownerId: A.person,
      name: "",
    });
    const machine = (
      id: number,
      seq: number,
      m: Listing.Machine | null,
    ): Ingest.StreamEvent => ({
      type: "account/machine",
      seq,
      at: 20,
      accountId: id,
      machine: m,
    });
    const run = (
      id: number,
      seq: number,
      state: "asleep" | "none",
      since = 20,
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: 20,
      accountId: id,
      state,
      since,
      session: state === "none" ? null : "s" + String(id),
      resting: null,
      cause: null,
      last: state === "none" ? "s" + String(id) : null,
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
    });
    const up: Listing.Machine = {
      size: "standard-2",
      state: "Available",
      since: 15,
      idleMinutes: 30,
      repoId: 77,
      loginOf: null,
    };
    // As a reader sees it: whose login it runs on only as whether they may open it.
    const seen = {
      size: "standard-2",
      state: "Available",
      since: 15,
      idleMinutes: 30,
    };
    const THIRD = CHILD + 1;
    await deliver(AGENT, [
      created(AGENT, "mona-bot", 1),
      machine(AGENT, 2, up),
    ]);
    // On someone else's Claude login: only they may open it.
    await deliver(CHILD, [
      created(CHILD, "child", 1),
      machine(CHILD, 2, { ...up, repoId: 78, loginOf: A.stranger }),
      run(CHILD, 3, "asleep"),
    ]);
    await deliver(THIRD, [created(THIRD, "third", 1)]);
    expect(await within((sql) => ListingSql.select(sql, AGENT))).toMatchObject({
      machine: up,
      changedAt: 10,
    });
    await deliver(AGENT, [run(AGENT, 3, "asleep")]);
    const page = async (query: string) =>
      (await ok(
        "GET",
        "/agents/listing?sort=machine" +
          (query.includes("limit=") ? "" : "&limit=10") +
          query,
        await personSeal(),
      )) as Listing.Page;
    const all = await page("");
    expect(all.agents.map((a) => [a.accountId, a.machine])).toEqual([
      [AGENT, { ...seen, repoId: 77, mayOpen: true }],
      [CHILD, { ...seen, repoId: 78, mayOpen: false }],
    ]);
    expect(all.next).toBeNull();
    expect((await page("&repo=77")).agents.map((a) => a.accountId)).toEqual([
      AGENT,
    ]);
    // A page that isn't the last names the next by id.
    const first = await page("&limit=1");
    expect(first.next).toBe(String(AGENT));
    expect(
      (await page("&limit=1&after=" + String(first.next))).agents.map(
        (a) => a.accountId,
      ),
    ).toEqual([CHILD]);
    // Its session ended: nobody could start its machine, so it's off both lists until it's started again (githost#1012).
    const ids = async (query: string) =>
      (await page(query)).agents.map((a) => a.accountId);
    await deliver(AGENT, [run(AGENT, 4, "none")]);
    expect([await ids(""), await ids("&repo=77")]).toEqual([[CHILD], []]);
    // It's still on, though, so somebody asking what may have a deleted secret is told of it, until it's off (githost#902).
    const HOUR = 60 * 60_000;
    const ended = async () =>
      (
        (await ok(
          "GET",
          "/agents/listing?sort=machine-ended&limit=10&ended_since=" +
            String(Date.now() - HOUR),
          await personSeal(),
        )) as Listing.Page
      ).agents.map((a) => a.accountId);
    // This one ended long ago: one whose machine never said that it's off isn't named for good.
    expect(await ended()).toEqual([]);
    let seq = 4;
    const now = Date.now();
    const tell = (m: Listing.Machine["state"]) =>
      deliver(AGENT, [machine(AGENT, ++seq, { ...up, state: m })]);
    await deliver(AGENT, [
      run(AGENT, ++seq, "asleep"),
      run(AGENT, ++seq, "none", now),
    ]);
    expect([await ids(""), await ended()]).toEqual([[CHILD], [AGENT]]);
    for (const [state, named] of [
      ["ShuttingDown", [AGENT]],
      ["Shutdown", []],
      ["Failed", [AGENT]],
      ["Queued", []],
      ["Available", [AGENT]],
    ] as const) {
      await tell(state);
      expect([state, await ended()]).toEqual([state, named]);
    }
    // Once it's off, it's named by when it went off: somebody may still ask it about files (githost#1072).
    const off = async (since: number) =>
      (
        (await ok(
          "GET",
          "/agents/listing?sort=machine-off&limit=10&off_since=" +
            String(since),
          await personSeal(),
        )) as Listing.Page
      ).agents.map((a) => a.accountId);
    expect(await off(now - HOUR)).toEqual([]);
    await deliver(AGENT, [
      machine(AGENT, ++seq, { ...up, state: "Shutdown", since: now }),
    ]);
    expect([await off(now), await off(now + 1), await ended()]).toEqual([
      [AGENT],
      [],
      [],
    ]);
    for (const query of [
      "sort=machine-off",
      "sort=machine-off&ended_since=" + String(now),
      "sort=machine-ended&off_since=" + String(now),
      "sort=machine-off&off_since=" + String(now - 26 * HOUR),
      "sort=machine-off&after=x&off_since=" + String(now),
      "sort=machine-ended",
      "sort=machine&ended_since=" + String(now),
      "sort=machine-ended&ended_since=" + String(now - 26 * HOUR),
    ])
      expect(
        (await call("GET", "/agents/listing?" + query, await personSeal()))
          .status,
        query,
      ).toBe(422);
    await deliver(AGENT, [run(AGENT, ++seq, "asleep")]);
    expect([await ended(), await off(now)]).toEqual([[], []]);
    expect([await ids(""), await ids("&repo=77")]).toEqual([
      [AGENT, CHILD],
      [AGENT],
    ]);
    // Its machine gone: off the list, the row kept.
    await deliver(AGENT, [machine(AGENT, ++seq, null)]);
    expect(await ids("")).toEqual([CHILD]);
    expect(
      (
        await call(
          "GET",
          "/agents/listing?sort=tree&repo=77",
          await personSeal(),
        )
      ).status,
    ).toBe(422);
  });

  it("reads a page of machines in rows that follow the page, however large the team", async () => {
    const rowsAt = (team: number, machines: number) =>
      within((raw) => {
        raw.exec("DELETE FROM agent_listing");
        for (let i = 0; i < team; i++)
          raw.exec(
            "INSERT INTO agent_listing (account_id, login, name, created_at, path, changed_at, said_at, " +
              "machine_size, machine_state, machine_repo_id, run_state) VALUES (?, ?, '', 0, ?, 0, 0, ?, ?, ?, ?)",
            2 ** 40 + 20_000 + i,
            "m" + String(i),
            CreatorPath.segment(A.person) +
              CreatorPath.segment(2 ** 40 + 20_000 + i),
            i % (team / machines) === 0 ? "standard-1" : null,
            i % (team / machines) === 0 ? "Available" : null,
            i % 2 === 0 ? 77 : 78,
            // Half of those with a machine have no live session: neither listed, nor read on the way (githost#1012).
            i % 4 < 2 ? "asleep" : "none",
          );
        const read = (repo: number | null) => {
          const m = metered(raw);
          expect(
            ListingSql.page(m.sql, {
              sort: "machine",
              incident: null,
              below: null,
              ready: false,
              creator: null,
              repo,
              after: null,
              limit: 10,
            }).length,
          ).toBe(11);
          return m.rows();
        };
        return { all: read(null), repo: read(77) };
      });
    const small = await rowsAt(100, 50);
    const large = await rowsAt(2_000, 1_000);
    console.info("machines page rows", { small, large });
    // docs/contributing/runners.md: a codespace page is at most 30 read and none written.
    expect(large).toEqual(small);
    expect(large.all.read).toBeLessThanOrEqual(30);
    expect(large.repo.read).toBeLessThanOrEqual(30);
    expect([large.all.written, large.repo.written]).toEqual([0, 0]);
  });

  it("finds the machines still on after their sessions, those ended before the index was made too, in rows that follow what's found", async () => {
    const now = 10_000_000;
    const rowsAt = (team: number) =>
      within((raw) => {
        raw.exec("DELETE FROM agent_listing");
        raw.exec("DROP INDEX agent_listing_machine_ended");
        for (let i = 0; i < team; i++)
          raw.exec(
            "INSERT INTO agent_listing (account_id, login, name, created_at, path, changed_at, said_at, " +
              "machine_size, machine_state, run_state, run_since) VALUES (?, ?, '', 0, ?, 0, 0, 'standard-1', ?, ?, ?)",
            2 ** 40 + 30_000 + i,
            "e" + String(i),
            CreatorPath.segment(A.person) +
              CreatorPath.segment(2 ** 40 + 30_000 + i),
            // The first three may have one still on. After them: off, at work, or ended long ago.
            i < 3 ? "Available" : i % 3 === 0 ? "Shutdown" : "Available",
            i >= 3 && i % 3 === 1 ? "running" : "none",
            i < 3 ? now + i : i % 3 === 2 ? 5 : now,
          );
        raw.exec(listingMachineEnded0001);
        const m = metered(raw);
        expect(
          ListingSql.page(m.sql, {
            sort: "machine-ended",
            incident: null,
            below: null,
            ready: false,
            creator: null,
            repo: null,
            endedSince: now,
            after: null,
            limit: 10,
          }).map((r) => r.login),
        ).toEqual(["e2", "e1", "e0"]);
        return m.rows();
      });
    const [small, large] = [await rowsAt(30), await rowsAt(1_500)];
    console.info("machines still on after their sessions, rows", large);
    expect(large).toEqual(small);
    expect(large.read).toBeLessThanOrEqual(10);
    expect(large.written).toBe(0);
  });

  it("finds the machines that went off since, those before the index was made too, in rows that follow what's found", async () => {
    const now = 10_000_000;
    const rowsAt = (team: number) =>
      within((raw) => {
        raw.exec("DELETE FROM agent_listing");
        raw.exec("DROP INDEX agent_listing_machine_off");
        for (let i = 0; i < team; i++)
          raw.exec(
            "INSERT INTO agent_listing (account_id, login, name, created_at, path, changed_at, said_at, " +
              "machine_size, machine_state, machine_since, run_state, run_since) VALUES (?, ?, '', 0, ?, 0, 0, 'standard-1', ?, ?, ?, 5)",
            2 ** 40 + 30_000 + i,
            "o" + String(i),
            CreatorPath.segment(A.person) +
              CreatorPath.segment(2 ** 40 + 30_000 + i),
            // The first three went off since. After them: still on, asleep, or off long ago.
            i < 3 || i % 3 !== 0 ? "Shutdown" : "Available",
            i < 3 ? now + i : i % 3 === 2 ? 5 : now,
            i >= 3 && i % 3 === 1 ? "asleep" : "none",
          );
        raw.exec(listingMachineOff0001);
        const m = metered(raw);
        expect(
          ListingSql.page(m.sql, {
            sort: "machine-off",
            incident: null,
            below: null,
            ready: false,
            creator: null,
            repo: null,
            offSince: now,
            after: null,
            limit: 10,
          }).map((r) => r.login),
        ).toEqual(["o2", "o1", "o0"]);
        return m.rows();
      });
    const [small, large] = [await rowsAt(30), await rowsAt(1_500)];
    console.info("machines gone off after their sessions, rows", large);
    expect(large).toEqual(small);
    expect(large.read).toBeLessThanOrEqual(10);
    expect(large.written).toBe(0);
  });

  it("says which of an organization's agents start from someone who left it", async () => {
    const org = env.TenantDomain.getByName("t" + String(A.org));
    const send = async (
      method: string,
      path: string,
      seal: string,
      body: unknown = null,
    ): Promise<unknown> => {
      const res = await org.fetch("https://tenant.local" + path, {
        method,
        headers: {
          Authorization: "Bearer " + seal,
          ...(body === null ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      expect(res.status, path + " " + text).toBeLessThan(300);
      return text === "" ? null : JSON.parse(text);
    };
    await send("DELETE", "/", await serviceSeal("delete", null));
    await send("POST", "/", await serviceSeal("construct", null), {
      tenantId: A.org,
      kind: "Organization",
      firstOwner: A.person,
    });
    // One whose chain starts from its owner, and one from someone who isn't a member.
    const heads: readonly (readonly [number, readonly number[]])[] = [
      [AGENT, [A.person]],
      [CHILD, [A.stranger]],
    ];
    for (const [id, chain] of heads)
      await send(
        "POST",
        "/replication/deliver",
        await serviceSeal("replication", null),
        {
          stream: { kind: "account", id },
          events: [
            {
              type: "account/created",
              seq: 1,
              at: 1,
              accountId: id,
              login: "octo-org/a" + String(id),
              kind: "Bot",
              ownerId: A.org,
              name: "",
            },
            { type: "account/chain", seq: 2, at: 2, accountId: id, chain },
          ],
        },
      );
    expect(
      await send(
        "GET",
        "/agents/listing/rows?ids=" + String(AGENT) + "," + String(CHILD),
        await serviceSeal("listing", A.org),
      ),
    ).toMatchObject({
      agents: [
        { accountId: AGENT, creatorLeft: false, statusWithheld: true },
        { accountId: CHILD, creatorLeft: true, statusWithheld: true },
      ],
    });
    // What each is on: only for whoever reads its repository, or reads the agent's statuses where that
    // can't be judged here. The member is in the organization and has a role on no repository.
    await send(
      "POST",
      "/replication/deliver",
      await serviceSeal("replication", null),
      {
        stream: { kind: "account", id: A.org },
        events: [
          {
            type: "account/created",
            seq: 1,
            at: 1,
            accountId: A.org,
            login: "octo-org",
            kind: "Organization",
            ownerId: null,
            name: "",
          },
        ],
      },
    );
    for (const [repoId, name, visibility] of [
      [9001, "secret", "private"],
      [9002, "open", "public"],
    ] as const)
      await send(
        "POST",
        "/replication/deliver",
        await serviceSeal("replication", null),
        {
          stream: { kind: "repo", id: repoId },
          events: [
            {
              type: "repo/created",
              seq: 1,
              at: 1,
              repoId,
              name,
              ownerId: A.org,
              visibility,
            },
          ],
        },
      );
    const inOrg = <R>(run: (sql: SqlStorage) => R): Promise<R> =>
      runInDurableObject(org, (_i: TenantDomain, state: DurableObjectState) =>
        run(state.storage.sql),
      );
    // Written directly, so inside an act: who has access changes in no other way.
    await runInDurableObject(
      org,
      (_i: TenantDomain, state: DurableObjectState) => {
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: Date.now() },
          () => {
            state.storage.sql.exec(
              "INSERT OR REPLACE INTO members (account_id, role) VALUES (?, 'member')",
              A.member,
            );
            state.storage.sql.exec("DELETE FROM base");
          },
        );
      },
    );
    const person = (id: number): Promise<string> =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "user",
          id,
          login: "u" + String(id),
          owner: null,
          chain: [],
          token: null,
          credential: { kind: "signed-in" },
          session: null,
          grantVersion: null,
        },
      });
    const seen = async (goal: string, id: number): Promise<unknown[]> => {
      await inOrg((sql) => {
        sql.exec(
          "UPDATE agent_listing SET goal = ? WHERE account_id = ?",
          goal,
          AGENT,
        );
      });
      const { agents } = (await send(
        "GET",
        "/agents/listing/rows?ids=" + String(AGENT),
        await person(id),
      )) as Listing.Rows;
      return agents.flatMap((a) => [a.goal, a.goalWithheld]);
    };
    for (const [goal, member] of [
      ["octo-org/secret#12", false],
      ["octo-org/gone#1", false],
      ["elsewhere/thing#3", false],
      ['"Tidy octo-org/secret"', false],
      ["octo-org/open#4", true],
    ] as const) {
      expect(await seen(goal, A.member), goal).toEqual(
        member ? [goal, false] : [null, true],
      );
      // The organization's owner reads every repository it has, and its agents' statuses.
      expect(await seen(goal, A.person), goal).toEqual(
        goal === "octo-org/gone#1" ? [null, true] : [goal, false],
      );
    }
    // By the issue, the same readers (githost#1194): its page tells nobody what the Agents list doesn't.
    const givenOn = async (issue: string, id: number): Promise<number[]> => {
      await seen(issue, id);
      const { agents } = (await send(
        "GET",
        // However it's written: a name finds its repository whatever its case.
        "/agents/listing/given?issue=" +
          encodeURIComponent(issue.toUpperCase()),
        await person(id),
      )) as Listing.Rows;
      return agents.map((a) => a.accountId);
    };
    expect(await givenOn("octo-org/open#4", A.member)).toEqual([AGENT]);
    expect(await givenOn("octo-org/open#4", A.person)).toEqual([AGENT]);
    expect(await givenOn("octo-org/secret#12", A.member)).toEqual([]);
    expect(await givenOn("octo-org/secret#12", A.person)).toEqual([AGENT]);
    expect(await givenOn("elsewhere/thing#3", A.member)).toEqual([]);
    const outside = await org.fetch(
      "https://tenant.local/agents/listing/given?issue=octo-org%2Fopen%234",
      { headers: { Authorization: "Bearer " + (await person(A.stranger)) } },
    );
    await outside.text();
    expect(outside.status).toBeGreaterThanOrEqual(403);
    // What holds it: the owner reads which, and a member only that it isn't available, the same
    // whatever it is.
    const row = async (id: number): Promise<Listing.Listed> => {
      const { agents } = (await send(
        "GET",
        "/agents/listing/rows?ids=" + String(AGENT),
        await person(id),
      )) as Listing.Rows;
      const [one] = agents;
      if (one === undefined) throw new Error("no row");
      return one;
    };
    const held = async (sets: string): Promise<Listing.Listed> => {
      await inOrg((sql) => {
        sql.exec(
          "UPDATE agent_listing SET " + sets + " WHERE account_id = ?",
          AGENT,
        );
      });
      return await row(A.member);
    };
    expect(await row(A.member)).toMatchObject({ unavailable: false });
    // Between turns: a member reads that it rests, and only the owner what it waits on (githost#981).
    const rests = { on: ["review"], until: null, started: null };
    const resting = await held(
      "run_state = 'running', run_resting = 5, run_rests = '" +
        JSON.stringify(rests) +
        "'",
    );
    expect(resting.run).toMatchObject({ state: "running", resting: 5 });
    expect(resting.run).not.toHaveProperty("rests");
    expect((await row(A.person)).run).toMatchObject({ resting: 5, rests });
    const spent = await held(
      "spent = 5, budget = 5, allotted = 0, exhausted_at = 7, run_state = 'asleep', run_since = 6",
    );
    expect(await row(A.person)).toMatchObject({
      unavailable: false,
      spend: { exhaustedAt: 7 },
      run: { state: "asleep" },
    });
    expect(spent).toMatchObject({
      unavailable: true,
      spend: null,
      run: { state: "none", since: null, session: null },
    });
    const stopped = await held(
      "exhausted_at = NULL, run_state = 'none', stopped_at = 8, stopped_by = 'mona', stopped_why = 'on hold'",
    );
    expect(await row(A.person)).toMatchObject({
      unavailable: false,
      stop: { by: "mona", why: "on hold" },
    });
    const faulted = await held(
      "stopped_at = NULL, stopped_by = NULL, stopped_why = NULL, incident_cause = 'limit', incident_about = 'account:1', incident_since = 9",
    );
    expect(await row(A.person)).toMatchObject({
      unavailable: false,
      incident: { cause: "limit" },
    });
    const left = await held(
      "incident_cause = NULL, incident_about = NULL, incident_since = NULL, head_id = " +
        String(A.stranger),
    );
    expect(await row(A.person)).toMatchObject({
      unavailable: false,
      incident: null,
      creatorLeft: true,
    });
    const waiting = await held(
      "head_id = NULL, run_state = 'asleep', run_offline = 'laptop', run_offline_since = 9, run_offline_of = " +
        String(A.person) +
        ', run_window = \'{"account":1,"computer":"laptop"}\'',
    );
    expect(await row(A.person)).toMatchObject({
      unavailable: false,
      offline: { account: A.person, computer: "laptop", since: 9 },
      window: { account: 1, computer: null },
    });
    expect({ ...waiting, headId: spent.headId }).toEqual(spent);
    // Whole answers, so a field added later can't tell one from another. Whose agent it is, whoever
    // that is, is on every row.
    expect(stopped).toEqual(spent);
    expect(faulted).toEqual(spent);
    expect({ ...left, headId: spent.headId }).toEqual(spent);
    // Started with nothing to run on: a member's row is the same as before anybody
    // started it, but for the issue it was started on, for whoever may read that (githost#1194).
    const before = await held(
      "run_state = 'none', run_since = NULL, run_session = NULL, run_offline = NULL, run_offline_since = NULL, run_offline_of = NULL, run_window = NULL, spent = 0, needs = NULL",
    );
    const noWay = { cause: "no-way-to-run", since: 9, until: null };
    const started = await held(
      "needs = 'stuck', run_trying = '" + JSON.stringify(noWay) + "'",
    );
    expect(await row(A.person)).toMatchObject({ trying: noWay });
    expect(before).toMatchObject({ unavailable: false });
    expect(started).toEqual(before);
    // Nor which agents one cause stopped, which would say it another way.
    for (const path of [
      "/agents/incidents",
      "/agents/listing?sort=incident&cause=budget&about=account%3A1",
    ]) {
      const ask = async (id: number): Promise<number> => {
        const res = await org.fetch("https://tenant.local" + path, {
          headers: { Authorization: "Bearer " + (await person(id)) },
        });
        await res.text();
        return res.status;
      };
      expect(await ask(A.member), path).toBe(404);
      expect(await ask(A.person), path).toBe(200);
    }
  });

  it("lists an organization's agent's own agents to it when its token names only some repositories", async () => {
    const org = env.TenantDomain.getByName("t" + String(A.org));
    const send = async (
      method: string,
      path: string,
      seal: string,
      body: unknown = null,
    ): Promise<Response> =>
      org.fetch("https://tenant.local" + path, {
        method,
        headers: {
          Authorization: "Bearer " + seal,
          ...(body === null ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
    const ok = async (res: Promise<Response>): Promise<void> => {
      const r = await res;
      expect(r.status, await r.text()).toBeLessThan(300);
    };
    await ok(send("DELETE", "/", await serviceSeal("delete", null)));
    await ok(
      send("POST", "/", await serviceSeal("construct", null), {
        tenantId: A.org,
        kind: "Organization",
        firstOwner: A.person,
      }),
    );
    const team: readonly (readonly [number, readonly number[]])[] = [
      [AGENT, [A.person]],
      [CHILD, [AGENT, A.person]],
      [CHILD + 1, [A.person]],
    ];
    for (const [id, chain] of team)
      await ok(
        send(
          "POST",
          "/replication/deliver",
          await serviceSeal("replication", null),
          {
            stream: { kind: "account", id },
            events: [
              {
                type: "account/created",
                seq: 1,
                at: 1,
                accountId: id,
                login: "octo-org/a" + String(id),
                kind: "Bot",
                ownerId: A.org,
                name: "",
              },
              { type: "account/chain", seq: 2, at: 2, accountId: id, chain },
            ],
          },
        ),
      );
    const narrowed = (id: number, chain: number[]) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "agent",
          id,
          login: "octo-org/a" + String(id),
          owner: A.org,
          chain,
          token: {
            id: "t-narrow",
            scopes: { metadata: "read" },
            repos: [9001],
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
          credential: { kind: "token", id: "t-narrow", expiresAt: null },
          session: null,
          grantVersion: 3,
        },
      });
    await ok(
      send(
        "POST",
        "/replication/deliver",
        await serviceSeal("replication", null),
        {
          stream: { kind: "account", id: AGENT },
          events: [
            {
              type: "account/standing",
              seq: 3,
              at: 3,
              accountId: AGENT,
              version: 3,
              state: "live",
              stopped: null,
              given: null,
            },
          ],
        },
      ),
    );
    const lead = await narrowed(AGENT, [A.person]);
    const listed = async (query: string): Promise<number | number[]> => {
      const res = await send("GET", "/agents/listing?" + query, lead);
      if (!res.ok) return res.status;
      return (await res.json<Listing.Page>()).agents.map((a) => a.accountId);
    };
    // Those it made, and those below it: its own, whatever its token names.
    expect(await listed("sort=status&creator=" + String(AGENT))).toEqual([
      CHILD,
    ]);
    expect(await listed("sort=tree&below=" + String(AGENT))).toEqual([CHILD]);
    // The organization's team, or another agent's, is the people's to read: outside, as before.
    expect(await listed("sort=status")).toBe(404);
    expect(await listed("sort=status&creator=" + String(CHILD + 1))).toBe(404);
    expect(await listed("sort=tree&below=" + String(CHILD))).toBe(404);
  });

  it("has the reader's own conversation with each agent when asked, and nobody else's", async () => {
    await deliver(CHILD, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: CHILD,
        login: "mona/child",
        kind: "Bot",
        ownerId: A.person,
        name: "child",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 2,
        accountId: CHILD,
        chain: [AGENT, A.person],
      },
    ]);
    let n = 0;
    const said = (
      sql: SqlStorage,
      way: "sent" | "received",
      other: number,
      at: number,
      text: string,
    ) => {
      const id = "m" + String(++n);
      TimelineSql.insertMessage(sql, {
        id,
        at,
        accountId: CHILD,
        direction: way,
        fromId: way === "sent" ? CHILD : other,
        fromKind: way === "sent" || other === AGENT ? "agent" : "user",
        toId: way === "sent" ? other : CHILD,
        toKind: way === "sent" && other !== AGENT ? "user" : "agent",
        text,
        session: null,
        via: null,
        steering: way === "received",
      });
      return id;
    };
    const seal = (sub: Partial<Principal>) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "user",
          id: A.person,
          login: "mona",
          owner: null,
          chain: [],
          token: null,
          credential: { kind: "signed-in" },
          session: null,
          grantVersion: null,
          ...sub,
        },
      });
    const child = async (by: Promise<string>, more = "&with_me=1") =>
      (
        (await ok(
          "GET",
          "/agents/listing?sort=status" + more,
          await by,
        )) as Listing.Page
      ).agents.find((a) => a.accountId === CHILD);

    expect((await child(seal({}), ""))?.withMe).toBeUndefined();
    expect((await child(seal({})))?.withMe).toEqual({
      chain: [AGENT, A.person],
      last: null,
      next: null,
      asked: null,
    });
    await within((sql) => {
      said(
        sql,
        "sent",
        A.person,
        20,
        "Written just before, in the same millisecond",
      );
      said(sql, "received", A.person, 10, "The first thing");
      said(sql, "sent", A.person, 11, "An answer to the first");
      const id = said(sql, "received", A.person, 20, "x".repeat(5_000));
      TimelineSql.hear(sql, { id, accountId: CHILD, at: 25, session: "s1" });
      // The lead's and another member's words, newer than the person's: never the person's to be shown.
      said(sql, "received", AGENT, 30, "From the lead");
      said(sql, "received", A.member, 31, "From a member");
      said(sql, "sent", A.member, 32, "To a member");
      for (let i = 0; i < 300; i++)
        said(sql, "sent", A.person, 40 + i, "Since then, " + String(i));
    });
    const mine = (await child(seal({})))?.withMe;
    expect(mine?.last).toMatchObject({ at: 20, cut: true, heardAt: 25 });
    expect(mine?.last?.text).toHaveLength(1_200);
    expect(mine?.next).toEqual({ at: 40, text: "Since then, 0", cut: false });
    // Its lead has its own words with it, not the person's.
    await deliver(AGENT, [
      {
        type: "account/standing",
        seq: 3,
        at: 3,
        accountId: AGENT,
        version: 3,
        state: "live",
        stopped: null,
        given: null,
      },
    ]);
    const lead = await child(
      seal({
        kind: "agent",
        id: AGENT,
        login: "mona/mona-bot",
        owner: A.person,
        chain: [A.person],
        credential: { kind: "token", id: "t-agent", expiresAt: null },
        grantVersion: 3,
      }),
    );
    expect(lead?.withMe).toMatchObject({
      last: { text: "From the lead", heardAt: null },
      next: null,
    });

    // By id, as an open agent's page asks for its one row (web's /-/read/agent).
    const byId = async (more: string) =>
      (
        (await ok(
          "GET",
          "/agents/listing/rows?ids=" + String(CHILD) + more,
          await seal({}),
        )) as Listing.Rows
      ).agents[0]?.withMe;
    expect(await byId("")).toBeUndefined();
    expect((await byId("&with_me=1"))?.last).toMatchObject({
      at: 20,
      heardAt: 25,
    });

    // Two seeks, whatever was sent since: one row for each of the two.
    const rows = await within((raw) => {
      const m = metered(raw);
      TimelineSql.selectLastFrom(m.sql, CHILD, A.person, 1_200);
      TimelineSql.selectFirstTo(m.sql, CHILD, A.person, [20, 0], 1_200);
      return m.rows().read;
    });
    expect(rows).toBeLessThanOrEqual(4);
  });

  it("reads the same rows for a page with conversations, however much was said since", async () => {
    const pageAt = async (since: number) => {
      return await within((sql) => {
        sql.exec("DELETE FROM timeline_message");
        for (let i = 0; i < 100; i++) {
          const id = 2 ** 40 + 30_000 + i;
          if (ListingSql.select(sql, id) === undefined) {
            ListingSql.insert(sql, A.person, {
              accountId: id,
              login: "mona/w" + String(i),
              name: "",
              at: 1,
            });
            ListingSql.setChain(sql, A.person, id, [A.person]);
          }
          for (let k = 0; k <= since; k++)
            sql.exec(
              "INSERT INTO timeline_message (message_id, account_id, direction, other_id, at, from_id, from_kind, to_id, to_kind, text, asks) VALUES (?, ?, ?, ?, ?, 1, 'user', 2, 'agent', 'words', ?)",
              String(id) + "." + String(k),
              id,
              k === 0 ? "received" : "sent",
              A.person,
              10 + k,
              k === 1 ? 1 : 0,
            );
        }
        const m = metered(sql);
        for (let i = 0; i < 100; i++) {
          const id = 2 ** 40 + 30_000 + i;
          expect(
            TimelineSql.selectLastFrom(m.sql, id, A.person, 1_200)?.at,
          ).toBe(10);
          TimelineSql.selectFirstTo(m.sql, id, A.person, [10, 0], 1_200);
          // What it asked, where it waits for the reader (githost#653), and never what it sent them since (githost#953).
          expect(
            TimelineSql.selectQuestionTo(m.sql, id, A.person, 1_200),
          ).toMatchObject({
            id: String(id) + ".1",
            at: 11,
          });
        }
        return m.rows().read;
      });
    };
    const few = await pageAt(1);
    const many = await pageAt(100);
    console.info("with_me rows, 100 agents", { few, many });
    expect(many).toBeLessThanOrEqual(few + 100);
    expect(many).toBeLessThanOrEqual(600);
  });
});

describe("POST /agents/startable", () => {
  beforeEach(freshTenant);

  /** The repository's own claim, as its mods ask. */
  const repoSeal = (): Promise<string> =>
    testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "startable", anonymous: true },
    });

  const made = (id: number, login: string, chain: readonly number[]) => [
    {
      type: "account/created" as const,
      seq: 1,
      at: 1,
      accountId: id,
      login,
      kind: "Bot" as const,
      ownerId: A.person,
      name: "",
    },
    { type: "account/chain" as const, seq: 2, at: 2, accountId: id, chain },
  ];
  const spend = (
    id: number,
    budget: number | null,
    exhaustedAt: number | null,
  ) => ({
    type: "account/spend" as const,
    seq: 3,
    at: 3,
    accountId: id,
    spent: 1_000_000,
    budget,
    allotted: 0,
    exhaustedAt,
    own: 1_000_000,
    ownSince: null,
    on: [],
  });
  const READY = AGENT;
  const STOPPED = AGENT + 10;
  const BROKE = AGENT + 11;
  const SPENT = AGENT + 12;
  const BELOW = AGENT + 13;

  async function team(): Promise<void> {
    await deliver(READY, [
      ...made(READY, "mona/ready", [A.person]),
      spend(READY, 5_000_000, null),
    ]);
    await deliver(STOPPED, [
      ...made(STOPPED, "mona/stopped", [A.person]),
      spend(STOPPED, 5_000_000, null),
      {
        type: "account/standing",
        seq: 4,
        at: 4,
        accountId: STOPPED,
        version: 1,
        state: "live",
        stopped: { at: 4, by: "mona", why: "" },
        given: null,
      },
    ]);
    await deliver(BROKE, made(BROKE, "mona/broke", [A.person]));
    await deliver(SPENT, [
      ...made(SPENT, "mona/spent", [A.person]),
      spend(SPENT, 1_000_000, 3),
    ]);
    // It has no budget of its own, and spends from READY's.
    await deliver(BELOW, made(BELOW, "mona/below", [READY, A.person]));
  }

  const ask = async (body: unknown): Promise<unknown> =>
    ok("POST", "/agents/startable", await repoSeal(), body);
  const mona = { id: A.person, kind: "user" };
  const agents = [READY, STOPPED, BROKE, SPENT, BELOW, AGENT + 99];

  it("says how a mod's start of each would go, to someone who could start it by hand", async () => {
    await team();
    expect(await ask({ lander: mona, reader: mona, agents })).toEqual({
      states: ["could", "stopped", "unbudgeted", "spent", "could", "unseen"],
    });
  });

  it("says nothing of any of them to someone who couldn't, nor to no one", async () => {
    await team();
    const stranger = { id: A.stranger, kind: "user" };
    const none = { states: agents.map(() => "unseen") };
    expect(await ask({ lander: mona, reader: stranger, agents })).toEqual(none);
    expect(await ask({ lander: mona, reader: null, agents })).toEqual(none);
  });

  it("says whoever put it in place couldn't start one by hand, and leaves an agent lander's own switch to auth", async () => {
    await team();
    // READY is above BELOW; it isn't above STOPPED.
    expect(
      await ask({
        lander: { id: READY, kind: "agent" },
        reader: mona,
        agents: [BELOW, STOPPED],
      }),
    ).toEqual({ states: ["could", "lander"] });
    // Whether READY may start agents isn't judged here, by any reader: auth decides when a hook runs (#530).
    for (const reader of [mona, { id: READY, kind: "agent" }])
      expect(
        await ask({
          lander: { id: READY, kind: "agent" },
          reader,
          agents: [BELOW],
        }),
      ).toEqual({ states: ["could"] });
  });

  it("refuses more agents than one register.ts has hooks, and a body that isn't one", async () => {
    const seal = await repoSeal();
    const many = Array.from({ length: 65 }, (_, i) => AGENT + i);
    expect(
      (
        await call("POST", "/agents/startable", seal, {
          lander: mona,
          reader: mona,
          agents: many,
        })
      ).status,
    ).toBe(422);
    expect(
      (await call("POST", "/agents/startable", seal, { agents: [] })).status,
    ).toBe(422);
  });
});
