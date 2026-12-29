// The Tenant Domain itself: every contract fixture replayed against it (the callee's half of
// test/tenant-client.test.ts), the one rule cross-checked against a model written from its
// statement, and the invariants its writes keep (ingest order, membership, grant versions).
//
// Each test builds the fixtures' world through the Domain's own routes: construction, Account's
// and Repo's streams, the base role, and an invitation accepted. Nothing is written behind its back
// except in the cross-test, which writes the rule's rows directly to reach worlds no route builds
// in a few calls.
import { reasonHeader } from "@githost/lib/reason";
import * as BlocksSql from "../src/tenant/blocks/blocks-sql.ts";
import * as SteppedInOps from "../src/tenant/stepped-in/stepped-in-ops.ts";
import type { Cause } from "@githost/lib/causes";
import checkedMigration from "../migrations/audit-checked/0001-names.sql";
import feedNoTitles from "../migrations/feed/0010-no-titles.sql";
import wordsMigration from "../migrations/reviews/0018-words.sql";
import viewsNoTitles from "../migrations/views/0019-no-titles.sql";
import * as MachineTimeOps from "../src/tenant/machine-time/machine-time-ops.ts";
import * as MachineTimeSql from "../src/tenant/machine-time/machine-time-sql.ts";
import * as FactsActor from "../src/tenant/facts/facts-actor.ts";
import * as FactsOps from "../src/tenant/facts/facts-ops.ts";
import * as FactsSql from "../src/tenant/facts/facts-sql.ts";
import * as FeedSql from "../src/tenant/feed/feed-sql.ts";
import * as ViewsOps from "../src/tenant/views/views-ops.ts";
import * as RefusedReplayOps from "../src/tenant/ingest/refused-replay-ops.ts";
import * as IngestSql from "../src/tenant/ingest/ingest-sql.ts";
import * as ReachToldOps from "../src/tenant/reach/reach-told-ops.ts";
import * as Acts from "../src/acts/acts.ts";
import * as OwnersOps from "../src/tenant/reach/owners-ops.ts";
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads as directoryReads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  SqlStorage,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import type { InvitationListed } from "../src/tenant/reach/reach.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { IssuerName, Principal } from "@githost/lib/claims";
import { AGENT_IDS, BLOCK_SIZE, blockOf } from "@githost/directory/read";
import * as Audit from "@githost/lib/audit";
import * as AuditActs from "../src/tenant/audit-acts.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditNames from "../src/tenant/audit-names.ts";
import * as QueueOps from "@githost/lib/queue-ops";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { addAccount, applyDirectory } from "./directory.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import {
  declared,
  overDeclared,
  ownRowsOf,
  rowsIn,
  rowsOf,
  type Use,
} from "./rows-of.ts";
import { OBJECT_ROWS } from "../src/routes.ts";
import { POSTED_SQL } from "../src/events/excerpt.ts";
import * as InboxClient from "../src/inbox/inbox-client.ts";
import * as DirectoryCursor from "../src/tenant/directory/directory-cursor.ts";
import * as Waiting from "../src/tenant/waiting/waiting.ts";
import * as StatusSql from "../src/tenant/status/status-sql.ts";
import * as Status from "../src/tenant/status/status.ts";
import type * as Timeline from "../src/tenant/timeline/timeline.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import type * as Directory from "../src/tenant/directory/directory.ts";
import * as DirectoryOps from "../src/tenant/directory/directory-ops.ts";
import * as DirectorySql from "../src/tenant/directory/directory-sql.ts";
import * as ListingSql from "../src/tenant/listing/listing-sql.ts";
import type * as Listing from "../src/tenant/listing/listing.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as Feed from "../src/tenant/feed/feed.ts";
import type * as DefaultChecks from "../src/default-checks/default-checks.ts";
import * as UsageOps from "../src/tenant/usage/usage-ops.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import * as ReachAskersOps from "../src/tenant/reach/reach-askers-ops.ts";
import * as ReachAgentToldOps from "../src/tenant/reach/reach-agent-told-ops.ts";
import * as TenantMessages from "../src/tenant/tenant-messages.ts";
import * as ReachPersonToldOps from "../src/tenant/reach/reach-person-told-ops.ts";
import * as ReachInvitedOps from "../src/tenant/reach/reach-invited-ops.ts";
import * as ReachOps from "../src/tenant/reach/reach-ops.ts";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import * as Reach from "../src/tenant/reach/reach.ts";
import { within } from "../src/tenant/reach/within.ts";
import * as ReviewsOps from "../src/tenant/reviews/reviews-ops.ts";
import * as ReviewsSql from "../src/tenant/reviews/reviews-sql.ts";
import * as RetentionOps from "../src/tenant/retention/retention-ops.ts";
import type * as Reviews from "../src/tenant/reviews/reviews.ts";
import type * as Tenant from "../src/tenant/tenant.ts";
import * as Stops from "../src/tenant/stops/stops.ts";
import * as ViewsActor from "../src/tenant/views/views-actor.ts";
import * as FeedTitles from "../src/tenant/feed/feed-titles.ts";
import * as ViewsSql from "../src/tenant/views/views-sql.ts";
import type * as Views from "../src/tenant/views/views.ts";
import {
  ACCOUNTS,
  REPOS,
  type Account,
  type Caller,
  type Fixture,
} from "./fixtures/fixture.ts";
import { TENANT_FIXTURES } from "./fixtures/tenant.ts";
import { isAgentId } from "@githost/directory/read";
import type { Given } from "@githost/lib/agent-roles";
import { creatorPath } from "@githost/lib/creator-path";
import { expectFixtureAnswer } from "./domain-replay.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { PLAIN_FACTS } from "./fixtures/facts.ts";

const A = ACCOUNTS;

const LOGINS: Readonly<Record<Account, string>> = {
  person: "mona",
  stranger: "hubot",
  org: "octo-org",
  member: "lisa",
  newOrg: "new-org",
  agent: "mona-bot",
  orgAgent: "octo-bot",
};

const KEYS: Partial<Readonly<Record<IssuerName, string>>> = {
  auth: TEST_KEYS.authPrivate,
  repo: TEST_KEYS.repoPrivate,
  api: TEST_KEYS.apiPrivate,
  mcp: TEST_KEYS.mcpPrivate,
  web: TEST_KEYS.webPrivate,
};

/** Each agent's version, as auth seals it in the world: person's agent had something taken from it, thrice. */
const WORLD_VERSIONS: Partial<Readonly<Record<Account, number>>> = {
  agent: 3,
  orgAgent: 0,
};

/** The principal claims auth would seal for a fixture account (`grantVersion`: an agent's, as auth holds it). */
function principal(as: Account, grantVersion?: number | null): Principal {
  const id = A[as];
  const agentOwner =
    as === "agent" ? A.person : as === "orgAgent" ? A.org : null;
  return {
    kind: agentOwner === null ? "user" : "agent",
    id,
    login: LOGINS[as],
    owner: agentOwner,
    // An org's agent was made by a person who owns the org: its chain ends in them.
    chain: as === "orgAgent" ? [A.person] : [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion:
      agentOwner === null ? null : (grantVersion ?? WORLD_VERSIONS[as] ?? 0),
  };
}

async function sealFor(caller: Caller): Promise<string | null> {
  switch (caller.kind) {
    case "anonymous":
      return null;
    case "seal":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: principal(caller.as, caller.grantVersion),
      });
    case "runner":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "runner",
          runner: caller.runner,
          owner: A[caller.owner],
          queues: [],
        },
      });
    case "service": {
      const key = KEYS[caller.iss];
      if (key === undefined) throw new Error("no test key for " + caller.iss);
      return testSeal({
        iss: caller.iss,
        key,
        sub: {
          kind: "service",
          purpose: caller.purpose,
          ...(caller.on !== undefined
            ? {
                on: await testSeal({
                  iss: "auth",
                  key: TEST_KEYS.authPrivate,
                  sub: {
                    ...principal(caller.on),
                    ...(caller.chain === undefined
                      ? {}
                      : { chain: caller.chain.map((c) => A[c]) }),
                  },
                }),
              }
            : caller.for === null
              ? { anonymous: true as const }
              : { for: A[caller.for] }),
        },
      });
    }
  }
}

/** Rows written behind the routes: who has access can't change with no act in force. */
/** Whether what a removal left (a team's rows, a leaving member's places) is still queued to go. */
function going(state: DurableObjectState): boolean {
  return (
    state.storage.sql
      .exec(
        "SELECT 1 FROM actor_queue WHERE type IN ('reach/team-gone', 'reach/withdrawn') LIMIT 1",
      )
      .toArray().length > 0
  );
}

function seeded(state: DurableObjectState, write: () => void): void {
  AuditSql.act(state.storage, { actor: Audit.NOBODY, now: Date.now() }, write);
}

const tenantName = (as: Account): string => "t" + String(A[as]);

async function call(
  object: string,
  method: string,
  path: string,
  caller: Caller,
  body: unknown = null,
): Promise<Response> {
  const seal = await sealFor(caller);
  return env.TenantDomain.getByName(object).fetch(
    "https://tenant.local" + path,
    {
      method,
      headers: {
        ...(seal === null ? {} : { Authorization: "Bearer " + seal }),
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    },
  );
}

/** A call that must succeed; its JSON answer, or null for 204. */
/** One field of a JSON answer, or undefined where it isn't an object. */
function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (Reflect.get(value, key) as unknown)
    : undefined;
}

async function ok(
  object: string,
  method: string,
  path: string,
  caller: Caller,
  body: unknown = null,
): Promise<unknown> {
  const res = await call(object, method, path, caller, body);
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      method + " " + path + " → " + String(res.status) + " " + text,
    );
  return text === "" ? null : JSON.parse(text);
}

const auth = (purpose: string): Caller => ({
  kind: "service",
  iss: "auth",
  purpose,
  for: null,
});
const repoSvc = (purpose: string): Caller => ({
  kind: "service",
  iss: "repo",
  purpose,
  for: null,
});
const as = (who: Account): Caller => ({ kind: "seal", as: who });
/** api for a site administrator. */
const ADMIN: Caller = {
  kind: "service",
  iss: "api",
  purpose: "admin",
  for: "person",
};

/**
 * A person's first grant on a repository, the only way one comes: the person (who administers
 * person's and org's repositories) invites `who`, and `who` accepts.
 */
async function grantByInvitation(
  object: string,
  repoId: number,
  who: Account,
  grant: {
    readonly role: Reach.Role;
    readonly refs?: readonly string[];
    readonly paths?: readonly string[];
  },
): Promise<void> {
  const made = await ok(object, "POST", "/reach/invitations", as("person"), {
    kind: "repo",
    repoId,
    inviteeId: A[who],
    role: grant.role,
    refs: grant.refs ?? null,
    paths: grant.paths ?? null,
  });
  const id = String(Reflect.get(Object(made), "inviteId"));
  await ok(object, "POST", "/reach/invitations/" + id + "/accept", as(who));
}

/** auth's account/standing: whether the agent may act, at `version`. */
function standingEvent(
  seq: number,
  accountId: number,
  version: number,
  state: "live" | "ended" = "live",
  stopped: Reach.AgentStop | null = null,
  given: Given | null = null,
): Ingest.StreamEvent {
  return {
    type: "account/standing",
    seq,
    at: 0,
    accountId,
    version,
    state,
    stopped,
    given,
  };
}

function created(
  who: Account,
  kind: "User" | "Organization" | "Bot",
  ownerId: number | null,
): Ingest.StreamEvent {
  return {
    type: "account/created",
    seq: 1,
    at: 0,
    accountId: A[who],
    login: LOGINS[who],
    kind,
    ownerId,
    name: LOGINS[who],
  };
}

/** An event the Tenant can't read: a type it doesn't know, or one it does with fields missing. */
interface Unreadable {
  readonly type:
    | "repo/from-a-newer-deploy"
    | "repo/facts"
    | "account/standing"
    | "feed/event";
  readonly seq: number;
  readonly at: number;
  readonly accountId?: number;
}

async function deliver(
  object: string,
  stream: Ingest.StreamRef,
  events: readonly (Ingest.StreamEvent | Unreadable)[],
): Promise<unknown> {
  const caller =
    stream.kind === "repo" ? repoSvc("replication") : auth("replication");
  return ok(object, "POST", "/replication/deliver", caller, { stream, events });
}

/** An agent's owner, as the directory's id blocks say it. */
async function ownedBy(agentId: number, ownerId: number): Promise<void> {
  await env.directory
    .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
    .bind(blockOf(agentId), ownerId)
    .run();
}

/** The fixtures' world (test/fixtures/tenant.ts), built through the routes. */
async function buildWorld(): Promise<void> {
  // The directory's tables: a team's slug is checked against the org's agents' names there.
  await applyDirectory(env.directory);
  // The org's first owner is a live account there, as everywhere: whether an owner can act is read
  // from it (OwnersOps). A revoke another test left is put back.
  await addAccount(env.directory, { id: A.person, login: "mona" });
  await env.directory.prepare("UPDATE accounts SET revoked = 0").run();
  for (const who of ["person", "stranger", "org", "newOrg"] as const)
    await ok(tenantName(who), "DELETE", "/", auth("delete"));
  const t101 = tenantName("person");
  const t104 = tenantName("org");
  await ok(t101, "POST", "/", auth("construct"), {
    tenantId: A.person,
    kind: "User",
    firstOwner: null,
  });
  await ok(t104, "POST", "/", auth("construct"), {
    tenantId: A.org,
    kind: "Organization",
    firstOwner: A.person,
  });
  // person's Tenant: person (created, then the plan), its agent at version 3, given
  // nothing, personRepo.
  await deliver(t101, { kind: "account", id: A.person }, [
    created("person", "User", null),
    {
      type: "account/plan",
      seq: 2,
      at: 0,
      accountId: A.person,
      assigned: "free",
    },
  ]);
  await deliver(t101, { kind: "account", id: A.agent }, [
    created("agent", "Bot", A.person),
    standingEvent(2, A.agent, 3),
  ]);
  await deliver(t101, { kind: "repo", id: REPOS.personRepo }, [
    {
      type: "repo/created",
      seq: 1,
      at: 0,
      repoId: REPOS.personRepo,
      name: "kiosk",
      ownerId: A.person,
      visibility: "public",
    },
  ]);
  // org's Tenant: org, its agent (version 0, as auth delivers it at construction),
  // the people it knows, orgRepo; base read; member joined.
  await deliver(t104, { kind: "account", id: A.org }, [
    created("org", "Organization", null),
  ]);
  await deliver(t104, { kind: "account", id: A.orgAgent }, [
    created("orgAgent", "Bot", A.org),
    standingEvent(2, A.orgAgent, 0),
  ]);
  await deliver(t104, { kind: "repo", id: REPOS.orgRepo }, [
    {
      type: "repo/created",
      seq: 1,
      at: 0,
      repoId: REPOS.orgRepo,
      name: "vault",
      ownerId: A.org,
      visibility: "private",
    },
  ]);
  await ok(t104, "PUT", "/reach/base", as("person"), { base: "read" });
  const toStranger = await ok(
    t104,
    "POST",
    "/reach/invitations",
    as("person"),
    {
      kind: "org",
      repoId: null,
      inviteeId: A.stranger,
      role: "member",
    },
  );
  expect(toStranger).toMatchObject({ inviteId: 1 });
  const toMember = await ok(t104, "POST", "/reach/invitations", as("person"), {
    kind: "org",
    repoId: null,
    inviteeId: A.member,
    role: "member",
  });
  expect(toMember).toMatchObject({ inviteId: 2 });
  await ok(t104, "POST", "/reach/invitations/2/accept", as("member"));
  // The world's invitations go unannounced: their Inbox notices are one test's subject (which
  // queues its own), and the Tenant's alarm budget would otherwise spend a test's drain on them.
  await runInDurableObject(
    env.TenantDomain.getByName(t104),
    async (_i: TenantDomain, state: DurableObjectState) => {
      state.storage.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'told/invited'",
      );
      // The org's agent as its making leaves it (reach/made-copy): made by person, its chain known,
      // and "all of" the org's, as admin. Written here, so the stream's next seq stays 3.
      seeded(state, () => {
        state.storage.sql.exec(
          "UPDATE accounts SET chain = ? WHERE account_id = ?",
          JSON.stringify([A.person]),
          A.orgAgent,
        );
        state.storage.sql.exec(
          "INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (?, 'admin', ?, 0)",
          A.orgAgent,
          creatorPath(A.org, [A.person], A.orgAgent, isAgentId),
        );
      });
    },
  );
}

async function replayAgainstDomain(
  f: Fixture<unknown, unknown>,
): Promise<void> {
  if (f.object === null) throw new Error("a Tenant fixture names its object");
  await expectFixtureAnswer(
    f,
    await call(f.object.name, f.method, f.path, f.caller, f.body),
  );
}

/** A status's user status when the `status` tool said it. */
const PLAIN = { emoji: null, expiresAt: null, limited: false, scope: null };

describe("the Tenant against its contract fixtures", () => {
  beforeEach(buildWorld);
  for (const [key, f] of Object.entries(TENANT_FIXTURES))
    it(key + ": " + f.name, async () => {
      await replayAgainstDomain(f);
    });
});

// ---- the rule, cross-checked ----

const RANK: Readonly<Record<Reach.Role, number>> = {
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};
const ROLE_LIST: readonly Reach.Role[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];

interface ModelAccount {
  readonly id: number;
  readonly kind: "User" | "Organization" | "Bot";
  readonly ownerId: number | null;
}

interface Model {
  readonly accounts: readonly ModelAccount[];
  readonly repos: readonly {
    readonly repoId: number;
    readonly ownerId: number;
    readonly visibility: "public" | "private";
  }[];
  readonly members: ReadonlyMap<number, "owner" | "member">;
  readonly base: Reach.Role | null;
  /** team id → its members, and its grants by repo. */
  readonly teams: ReadonlyMap<
    number,
    {
      readonly members: ReadonlySet<number>;
      readonly grants: ReadonlyMap<number, Reach.Role>;
    }
  >;
  /** "repoId:accountId" → role. */
  readonly access: ReadonlyMap<string, Reach.Role>;
}

/** The rule as its statement reads, written apart from its SQL. */
function modelRank(
  m: Model,
  repoId: number,
  accountId: number,
  withPublic: boolean,
): number {
  const repo = m.repos.find((r) => r.repoId === repoId);
  if (repo === undefined) return 0;
  const account = (id: number): ModelAccount | undefined =>
    m.accounts.find((a) => a.id === id);
  const ranks: number[] = [0];
  // Owner: the owner; the person whose agent owns it. An owner's agent gets nothing from ownership:
  // only what it's granted.
  const owner = account(repo.ownerId);
  if (repo.ownerId === accountId) ranks.push(5);
  if (
    owner?.kind === "Bot" &&
    owner.ownerId === accountId &&
    account(accountId)?.kind === "User"
  )
    ranks.push(5);
  // Member: only on an organization's repository.
  if (owner?.kind === "Organization") {
    const role = m.members.get(accountId);
    if (role === "owner") ranks.push(5);
    if (role === "member" && m.base !== null) ranks.push(RANK[m.base]);
    for (const team of m.teams.values()) {
      const grant = team.grants.get(repoId);
      if (team.members.has(accountId) && grant !== undefined)
        ranks.push(RANK[grant]);
    }
  }
  const direct = m.access.get(String(repoId) + ":" + String(accountId));
  if (direct !== undefined) ranks.push(RANK[direct]);
  if (withPublic && repo.visibility === "public") ranks.push(1);
  return Math.max(...ranks);
}

/** A small deterministic generator, so a failure names the world that made it. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomModel(seed: number, orgId: number): Model {
  const rnd = prng(seed);
  const pick = <T>(xs: readonly T[]): T => {
    const x = xs[Math.floor(rnd() * xs.length)];
    if (x === undefined) throw new Error("empty pick");
    return x;
  };
  const people = [1, 2, 3, 4, 5].map((i) => orgId * 10 + i);
  const accounts: ModelAccount[] = [
    { id: orgId, kind: "Organization", ownerId: null },
    ...people.map((id): ModelAccount => ({ id, kind: "User", ownerId: null })),
    // A person's agent and the org's own agent, both able to own repositories.
    { id: orgId * 10 + 7, kind: "Bot", ownerId: pick(people) },
    { id: orgId * 10 + 8, kind: "Bot", ownerId: orgId },
  ];
  const owners = [orgId, orgId, orgId * 10 + 7, orgId * 10 + 8, pick(people)];
  const repos = [1, 2, 3, 4].map((i) => ({
    repoId: orgId * 100 + i,
    ownerId: pick(owners),
    visibility: rnd() < 0.3 ? ("public" as const) : ("private" as const),
  }));
  const members = new Map<number, "owner" | "member">();
  for (const p of people) {
    const r = rnd();
    if (r < 0.2) members.set(p, "owner");
    else if (r < 0.7) members.set(p, "member");
  }
  const memberIds = [...members.keys()];
  const teams = new Map<
    number,
    { members: Set<number>; grants: Map<number, Reach.Role> }
  >();
  for (const teamId of [1, 2]) {
    const tm = new Set(memberIds.filter(() => rnd() < 0.5));
    const grants = new Map<number, Reach.Role>();
    for (const r of repos)
      if (rnd() < 0.4) grants.set(r.repoId, pick(ROLE_LIST));
    teams.set(teamId, { members: tm, grants });
  }
  const access = new Map<string, Reach.Role>();
  for (const r of repos)
    for (const a of accounts)
      if (rnd() < 0.15)
        access.set(String(r.repoId) + ":" + String(a.id), pick(ROLE_LIST));
  return {
    accounts,
    repos,
    members,
    base: rnd() < 0.3 ? null : pick(ROLE_LIST),
    teams,
    access,
  };
}

describe("the one rule", () => {
  it("answers as its statement does, over 60 generated organizations", async () => {
    const name = "t" + String(9_000);
    await ok(name, "DELETE", "/", auth("delete"));
    await ok(name, "POST", "/", auth("construct"), {
      tenantId: 9_000,
      kind: "Organization",
      firstOwner: 1,
    });
    const stub = env.TenantDomain.getByName(name);
    const mismatches: string[] = [];
    await runInDurableObject(
      stub,
      (_instance: unknown, state: DurableObjectState) => {
        const sql = state.storage.sql;
        for (let seed = 1; seed <= 60; seed++) {
          const orgId = 9_000 + seed;
          const m = randomModel(seed, orgId);
          seeded(state, () => {
            for (const t of [
              "accounts",
              "repos",
              "members",
              "team_members",
              "team_grants",
              "teams",
              "access",
            ])
              sql.exec("DELETE FROM " + t);
            for (const a of m.accounts)
              DirectorySql.putAccount(sql, {
                accountId: a.id,
                login: "a" + String(a.id),
                kind: a.kind,
                name: "",
                ownerId: a.ownerId,
              });
            for (const r of m.repos)
              DirectorySql.putRepo(sql, {
                ...r,
                name: "r" + String(r.repoId),
                createdAt: 0,
              });
            for (const [id, role] of m.members)
              ReachSql.putMember(sql, id, role);
            ReachSql.putBase(sql, m.base);
            for (const [teamId, team] of m.teams) {
              // Organization 0's range starts at 1, the model's own numbers.
              ReachSql.insertTeam(
                sql,
                0,
                "team-" + String(teamId),
                "Team " + String(teamId),
              );
              for (const id of team.members)
                ReachSql.putTeamMember(sql, teamId, id, null, 0);
              for (const [repoId, role] of team.grants)
                ReachSql.putTeamGrant(sql, repoId, teamId, role);
            }
            for (const [k, role] of m.access) {
              const [repoId, accountId] = k.split(":").map(Number);
              if (repoId === undefined || accountId === undefined) continue;
              ReachSql.putAccess(
                sql,
                repoId,
                accountId,
                {
                  role,
                  refs: null,
                  paths: null,
                },
                Date.now(),
              );
            }
          });
          const everyone = [...m.accounts.map((a) => a.id), 424_242];
          for (const r of m.repos)
            for (const id of everyone)
              for (const withPublic of [true, false]) {
                const got = ReachSql.rankOn(sql, r.repoId, id, {
                  public: withPublic,
                  direct: true,
                });
                const want = modelRank(m, r.repoId, id, withPublic);
                if (got !== want)
                  mismatches.push(
                    `seed ${String(seed)} repo ${String(r.repoId)} (owner ${String(r.ownerId)}) ` +
                      `account ${String(id)} public=${String(withPublic)}: sql ${String(got)}, model ${String(want)}`,
                  );
              }
        }
      },
    );
    expect(mismatches).toEqual([]);
  });

  it("gives an owner's agents no role from ownership, only the floor or what they're granted, a person's and an org's alike", async () => {
    await buildWorld();
    const role = async (
      object: string,
      repoId: number,
      accountId: number,
      chain: readonly number[],
      homeId: number,
    ) =>
      ok(
        object,
        "GET",
        "/reach/role?repoId=" +
          String(repoId) +
          "&accountId=" +
          String(accountId) +
          "&chain=" +
          chain.join(",") +
          "&homeId=" +
          String(homeId),
        repoSvc("authorize"),
      );
    // person's agent on person's public repository, ungranted: nothing, alone and acting for
    // person. That it's public is the repository's own to say (can.ts).
    expect(
      await role(tenantName("person"), REPOS.personRepo, A.agent, [], A.person),
    ).toMatchObject({
      role: null,
      inside: false,
      version: 3,
    });
    expect(
      await role(
        tenantName("person"),
        REPOS.personRepo,
        A.agent,
        [A.person],
        A.person,
      ),
    ).toMatchObject({ role: null, inside: false });
    // org's agent on org's private repository: its "all of" the organization's is
    // its role there, capped by whoever is in its chain (an owner: admin; a
    // member: the base's read). With no person in its chain, nothing.
    expect(
      await role(tenantName("org"), REPOS.orgRepo, A.orgAgent, [], A.org),
    ).toMatchObject({
      role: null,
      version: 0,
    });
    expect(
      await role(
        tenantName("org"),
        REPOS.orgRepo,
        A.orgAgent,
        [A.person],
        A.org,
      ),
    ).toMatchObject({ role: "admin" });
    expect(
      await role(
        tenantName("org"),
        REPOS.orgRepo,
        A.orgAgent,
        [A.member],
        A.org,
      ),
    ).toMatchObject({ role: "read" });
    // Given admin by its owner, each agent holds exactly that.
    await ok(
      tenantName("person"),
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    expect(
      await role(tenantName("person"), REPOS.personRepo, A.agent, [], A.person),
    ).toMatchObject({
      role: "admin",
      inside: true,
      version: 3,
    });
    expect(
      await role(
        tenantName("person"),
        REPOS.personRepo,
        A.agent,
        [A.person],
        A.person,
      ),
    ).toMatchObject({ role: "admin", inside: true });
    // Someone with no role on the public repository has none here, and neither does the agent given one
    // acting for them: that they read it is the repository's own to say.
    expect(
      await ok(
        tenantName("person"),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.personRepo) +
          "&accountId=" +
          String(A.stranger) +
          "&chain=",
        repoSvc("authorize"),
      ),
    ).toMatchObject({ role: null, inside: false });
    expect(
      await role(
        tenantName("person"),
        REPOS.personRepo,
        A.agent,
        [A.stranger],
        A.person,
      ),
    ).toMatchObject({ role: null, inside: false });
    expect(
      await role(
        tenantName("org"),
        REPOS.orgRepo,
        A.orgAgent,
        [A.person],
        A.org,
      ),
    ).toMatchObject({
      role: "admin",
      version: 0,
    });
    // With an org member in its chain, it's capped at the member's base read.
    expect(
      await role(
        tenantName("org"),
        REPOS.orgRepo,
        A.orgAgent,
        [A.member],
        A.org,
      ),
    ).toMatchObject({ role: "read", inside: true });
    // person's agent has nothing on org's repository by being person's.
    expect(
      await role(tenantName("org"), REPOS.orgRepo, A.agent, [], A.person),
    ).toMatchObject({
      role: null,
      version: 3,
    });
  });

  it("lets an agent read the people of a repository it holds a role on", async () => {
    // The Overview reads this list for everyone inside, so a refusal here was a 404 page (program#392).
    await buildWorld();
    await ok(
      tenantName("person"),
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    const listed = await ok(
      tenantName("person"),
      "GET",
      "/reach/people?affiliation=direct&repoId=" + String(REPOS.personRepo),
      as("agent"),
    );
    expect(Reflect.get(Object(listed), "people")).toEqual(
      expect.arrayContaining([expect.objectContaining({ accountId: A.agent })]),
    );
  });

  it("tells whoever administers a repository who gets in, or may soon, without being added directly (githost#388)", async () => {
    await buildWorld();
    const t = tenantName("person");
    const beside = async (caller: Caller): Promise<unknown> =>
      Reflect.get(
        Object(
          await ok(
            t,
            "GET",
            "/reach/people?affiliation=direct&repoId=" +
              String(REPOS.personRepo),
            caller,
          ),
        ),
        "beside",
      );
    const before = Number(
      Reflect.get(Object(await beside(as("person"))), "invited"),
    );
    const made = await ok(t, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.personRepo,
      inviteeId: A.stranger,
      role: "write",
      refs: null,
      paths: null,
    });
    expect(await beside(as("person"))).toEqual({
      invited: before + 1,
      everywhere: false,
    });
    // One past its end isn't waiting for anybody.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      async (_i: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          state.storage.sql.exec(
            "UPDATE invitations SET expires_at = 1 WHERE invite_id = ?",
            Number(Reflect.get(Object(made), "inviteId")),
          );
          state.storage.sql.exec(
            "INSERT INTO agent_all (account_id, role, given_at) VALUES (?, 'write', 0)",
            A.agent,
          );
        });
      },
    );
    expect(await beside(as("person"))).toEqual({
      invited: before,
      everywhere: true,
    });
    // The agent has a role here and doesn't administer it: it isn't told.
    expect(await beside(as("agent"))).toBeUndefined();
  });

  it("gives an org's agent the role its own rows say, whatever the base or its membership", async () => {
    await buildWorld();
    const t = tenantName("org");
    const roleNow = async (chain: readonly number[] = [A.person]) =>
      ok(
        t,
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.orgAgent) +
          "&chain=" +
          chain.join(",") +
          "&homeId=" +
          String(A.org),
        repoSvc("authorize"),
      );
    const at =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent);
    const give = (role: Reach.Role) =>
      ok(t, "PUT", at, as("person"), { role, refs: null, paths: null });
    // "All of" the organization's, at admin.
    expect(await roleNow()).toMatchObject({ role: "admin", inside: true });
    // A row of its own here decides alone, below "all of" too.
    await give("read");
    expect(await roleNow()).toMatchObject({ role: "read" });
    // Taken off here, it has none, whatever "all of" says and the base gives a member.
    await ok(t, "DELETE", at, as("person"));
    expect(await roleNow()).toMatchObject({ role: null, inside: false });
    await give("write");
    // Whoever is in its chain still caps it, and is named: a member at the base's read.
    expect(await roleNow([A.member])).toMatchObject({
      role: "read",
      cappedBy: { accountId: A.member, role: "read" },
    });
    expect(await roleNow()).toMatchObject({ role: "write", cappedBy: null });
    // The base role moving leaves it.
    for (const base of [null, "maintain", "read"]) {
      await ok(t, "PUT", "/reach/base", as("person"), { base });
      expect(await roleNow()).toMatchObject({ role: "write" });
    }
    // The repository's people list it by its row, with the role it acts with.
    const listed = await ok(
      t,
      "GET",
      "/reach/people?repoId=" + String(REPOS.orgRepo),
      as("person"),
    );
    const people: unknown = Reflect.get(Object(listed), "people");
    expect(
      Array.isArray(people)
        ? people.find((p) => Reflect.get(Object(p), "accountId") === A.orgAgent)
        : undefined,
    ).toEqual({
      accountId: A.orgAgent,
      role: "write",
      sources: [{ kind: "direct", role: "write" }],
      refs: null,
      paths: null,
      limitedBy: null,
      maker: A.person,
      person: A.person,
    });
    // In a team whose role is above its own, the team is named apart: it doesn't reach agents.
    await ok(t, "PUT", "/reach/members/" + String(A.orgAgent), as("person"), {
      role: "member",
    });
    const ops = await ok(t, "POST", "/reach/teams", as("person"), {
      slug: "ops",
      name: "Ops",
    });
    await ok(
      t,
      "PUT",
      "/reach/teams/" +
        String(Reflect.get(Object(ops), "teamId")) +
        "/members/" +
        String(A.orgAgent),
      as("person"),
    );
    await ok(
      t,
      "PUT",
      "/reach/team-slugs/ops/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "maintain" },
    );
    const inTeam = await ok(
      t,
      "GET",
      "/reach/people?repoId=" + String(REPOS.orgRepo),
      as("person"),
    );
    const teamed: unknown = Reflect.get(Object(inTeam), "people");
    expect(
      Array.isArray(teamed)
        ? teamed.find((p) => Reflect.get(Object(p), "accountId") === A.orgAgent)
        : undefined,
    ).toMatchObject({
      role: "write",
      sources: [{ kind: "direct", role: "write" }],
      teamAbove: { team: "ops", role: "maintain" },
    });
    // Its role is a row of its own, so it's among the direct grants, as anyone's is.
    const direct = await ok(
      t,
      "GET",
      "/reach/people?affiliation=direct&repoId=" + String(REPOS.orgRepo),
      as("person"),
    );
    const directPeople: unknown = Reflect.get(Object(direct), "people");
    expect(
      Array.isArray(directPeople) &&
        directPeople.some(
          (p) => Reflect.get(Object(p), "accountId") === A.orgAgent,
        ),
    ).toBe(true);
  });
});

// ---- ingest ----

describe("ingest", () => {
  beforeEach(buildWorld);

  it("acks a resend again without applying it, and applies past a gap", async () => {
    const t = tenantName("person");
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    const renamed = (seq: number, name: string): Ingest.StreamEvent => ({
      type: "repo/renamed",
      seq,
      at: 0,
      repoId: REPOS.personRepo,
      name,
    });
    expect(
      await deliver(t, stream, [renamed(1, "ignored"), renamed(2, "kiosk-2")]),
    ).toEqual({
      acked: 2,
      refused: [],
    });
    // A Repo numbers its items by its log, so its seqs increase with gaps.
    expect(await deliver(t, stream, [renamed(4, "kiosk-4")])).toEqual({
      acked: 4,
      refused: [],
    });
    expect(await deliver(t, stream, [renamed(3, "too-late")])).toEqual({
      acked: 4,
      refused: [],
    });
    const list = await ok(
      t,
      "GET",
      "/directory/repos?after=0&limit=100",
      auth("list"),
    );
    expect(list).toMatchObject({ repos: [{ name: "kiosk-4" }] });
  });

  it("refuses an event that isn't its stream's, and acks past it", async () => {
    const t = tenantName("person");
    expect(
      await deliver(t, { kind: "repo", id: REPOS.personRepo }, [
        { type: "repo/renamed", seq: 2, at: 0, repoId: 999, name: "elsewhere" },
      ]),
    ).toEqual({ acked: 2, refused: [2] });
  });

  it("refuses an event that throws in apply, rolled back alone, and applies the ones behind it", async () => {
    const t = tenantName("person");
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    const renamed = (seq: number, name: string): Ingest.StreamEvent => ({
      type: "repo/renamed",
      seq,
      at: 0,
      repoId: REPOS.personRepo,
      name,
    });
    // A name the directory's rows won't take, as a CHECK refuses a row: the write throws.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "CREATE TRIGGER refuse_bad BEFORE UPDATE OF name ON repos WHEN NEW.name = 'bad' " +
            "BEGIN SELECT RAISE(ABORT, 'no bad names'); END",
        );
      },
    );
    expect(
      await deliver(t, stream, [
        renamed(1, "first"),
        renamed(2, "bad"),
        renamed(3, "kiosk-3"),
      ]),
    ).toEqual({ acked: 3, refused: [2] });
    const list = await ok(
      t,
      "GET",
      "/directory/repos?after=0&limit=100",
      auth("list"),
    );
    expect(list).toMatchObject({ repos: [{ name: "kiosk-3" }] });
    // Kept whole for a site administrator, and applied again once a deploy has fixed the cause.
    const ANY_TEXT: unknown = expect.any(String);
    const SAYS_NO_BAD_NAMES: unknown = expect.stringContaining("no bad names");
    expect(await ok(t, "GET", "/ingest/refused", ADMIN)).toEqual({
      refused: [
        {
          stream,
          seq: 2,
          type: "repo/renamed",
          refused_at: ANY_TEXT,
          event: renamed(2, "bad"),
        },
      ],
      next: null,
    });
    // A newer name has applied since: replaying the old one would set it back, so it's refused.
    const stale = await call(t, "POST", "/ingest/replay", ADMIN, {
      stream,
      seq: 2,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ type: "superseded" });
    // The newest name refused: replayed while its cause stands, it's kept; once it's gone, it applies.
    expect(await deliver(t, stream, [renamed(4, "bad")])).toEqual({
      acked: 4,
      refused: [4],
    });
    const again = await ok(t, "POST", "/ingest/replay", ADMIN, {
      stream,
      seq: 4,
    });
    expect(again).toMatchObject({
      applied: false,
      why: SAYS_NO_BAD_NAMES,
    });
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("DROP TRIGGER refuse_bad");
      },
    );
    expect(
      await ok(t, "POST", "/ingest/replay", ADMIN, { stream, seq: 4 }),
    ).toEqual({
      applied: true,
      stream,
      seq: 4,
    });
    expect(await ok(t, "GET", "/ingest/refused", ADMIN)).toMatchObject({
      refused: [{ seq: 2 }],
      next: null,
    });
    expect(
      await ok(t, "GET", "/directory/repos?after=0&limit=100", auth("list")),
    ).toMatchObject({ repos: [{ name: "bad" }] });
    const none = await call(t, "POST", "/ingest/replay", ADMIN, {
      stream,
      seq: 4,
    });
    expect(none.status).toBe(404);
    await none.text();
    // Only a site administrator, through api, reads or replays them.
    const other = await call(t, "GET", "/ingest/refused", as("person"));
    expect(other.status).toBeGreaterThanOrEqual(400);
    await other.text();
  });

  it("stalls at an unreadable event, acking the readable prefix but never past it", async () => {
    const t = tenantName("person");
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    const renamed = (seq: number, name: string): Ingest.StreamEvent => ({
      type: "repo/renamed",
      seq,
      at: 0,
      repoId: REPOS.personRepo,
      name,
    });
    // A type this deploy can't classify — a newer producer's event. parseEvent returns null for it.
    // It might narrow someone's authority (an account/standing, revoke, retire or delete we can't read),
    // so the stream stops here rather than acking past it and leaving the old, wider authority standing.
    const unreadable = (seq: number): Unreadable => ({
      type: "repo/from-a-newer-deploy",
      seq,
      at: 0,
    });
    // seq 2 applies and is acked; seq 3 is unreadable, so seq 4 is never reached.
    expect(
      await deliver(t, stream, [
        renamed(2, "kiosk-2"),
        unreadable(3),
        renamed(4, "kiosk-4"),
      ]),
    ).toEqual({ acked: 2, refused: [] });
    // seq 4 didn't apply: the name is still what seq 2 set.
    expect(
      await ok(t, "GET", "/directory/repos?after=0&limit=100", auth("list")),
    ).toMatchObject({ repos: [{ name: "kiosk-2" }] });
    // The unreadable seq is held, not rejected: nothing lands in the refused list.
    expect(await ok(t, "GET", "/ingest/refused", ADMIN)).toEqual({
      refused: [],
      next: null,
    });
    // A resend resumes at the readable prefix and stalls at the same seq again: never acked past it.
    expect(
      await deliver(t, stream, [
        renamed(2, "kiosk-2"),
        unreadable(3),
        renamed(4, "kiosk-4"),
      ]),
    ).toEqual({ acked: 2, refused: [] });
    expect(
      await ok(t, "GET", "/directory/repos?after=0&limit=100", auth("list")),
    ).toMatchObject({ repos: [{ name: "kiosk-2" }] });
  });

  it("refuses a malformed non-authority event and applies the change behind it", async () => {
    const t = tenantName("person");
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    const renamed = (seq: number, name: string): Ingest.StreamEvent => ({
      type: "repo/renamed",
      seq,
      at: 0,
      repoId: REPOS.personRepo,
      name,
    });
    // A known type that isn't an authority one, but malformed (no repoId): parseEvent returns null.
    // It can't narrow anyone's authority, so it's refused and the change behind it still applies —
    // nothing (a revoke, say) waits on it.
    const badFacts = (seq: number): Unreadable => ({
      type: "repo/facts",
      seq,
      at: 0,
    });
    expect(
      await deliver(t, stream, [badFacts(2), renamed(3, "kiosk-3")]),
    ).toEqual({ acked: 3, refused: [2] });
    // seq 3 applied: the change wasn't held behind the malformed event.
    expect(
      await ok(t, "GET", "/directory/repos?after=0&limit=100", auth("list")),
    ).toMatchObject({ repos: [{ name: "kiosk-3" }] });
    // The malformed event is kept for a site administrator.
    expect(await ok(t, "GET", "/ingest/refused", ADMIN)).toMatchObject({
      refused: [{ seq: 2 }],
      next: null,
    });
  });

  it("refuses a feed event with no subject, as every repo event has one", async () => {
    const t = tenantName("person");
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    const bare = {
      type: "feed/event" as const,
      seq: 2,
      at: 0,
      repoId: REPOS.personRepo,
      actorId: null,
      actorHome: null,
      kind: "issues.opened",
      payload: {},
      involved: [],
      title: null,
    };
    const unsubjected: Unreadable = bare;
    const about: Ingest.StreamEvent = {
      ...bare,
      seq: 3,
      subject: { kind: "issue", id: "1" },
    };
    expect(await deliver(t, stream, [unsubjected, about])).toEqual({
      acked: 3,
      refused: [2],
    });
    expect(await ok(t, "GET", "/ingest/refused", ADMIN)).toMatchObject({
      refused: [{ seq: 2 }],
      next: null,
    });
  });

  it("denies an agent on an unreadable grant and carries on past it", async () => {
    const t = tenantName("person");
    const stream = { kind: "account" as const, id: A.agent };
    // A standing we can't read, but whose agent id we can (account/standing carries accountId): the agent is
    // denied (its grant reads as none until one applies) and the stream carries on, rather than stalling
    // everything behind it. buildWorld left A.agent acked at 2.
    const badGrant = (seq: number): Unreadable => ({
      type: "account/standing",
      seq,
      at: 0,
      accountId: A.agent,
    });
    const profile = (seq: number): Ingest.StreamEvent => ({
      type: "account/profile",
      seq,
      at: 0,
      accountId: A.agent,
      name: "Agent K",
    });
    // Acked past the grant (3) to the profile (4), not stalled at 3: the deny let it carry on.
    expect(await deliver(t, stream, [badGrant(3), profile(4)])).toEqual({
      acked: 4,
      refused: [3],
    });
  });

  it("replays what it refused once its code changes: only what can't widen reach, and never over a newer one", async () => {
    const t = tenantName("person");
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    const agent = { kind: "account" as const, id: A.agent };
    const checks = (seq: number, name: string): Ingest.StreamEvent => ({
      type: "repo/checks",
      seq,
      at: 0,
      repoId: REPOS.personRepo,
      checks: {
        state: "failing",
        since: seq,
        commit: "a".repeat(40),
        check: { name, url: null, run: seq },
        newer: null,
        on: null,
      },
    });
    const inTenant = <T>(
      fn: (d: TenantDomain, sql: SqlStorage) => T,
    ): Promise<T> =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (d: TenantDomain, state: DurableObjectState) =>
          fn(d, state.storage.sql),
      );
    await inTenant((_d, sql) =>
      sql.exec(
        "CREATE TRIGGER refuse_bad BEFORE UPDATE OF checks ON repos WHEN NEW.checks LIKE '%bad%' " +
          "BEGIN SELECT RAISE(ABORT, 'no bad checks'); END",
      ),
    );
    // 2 is refused and then outdated by 3; 4 is refused and stays the newest.
    expect(
      await deliver(t, stream, [
        checks(2, "bad-2"),
        checks(3, "ok-3"),
        checks(4, "bad-4"),
      ]),
    ).toEqual({ acked: 4, refused: [2, 4] });
    // Kept just now: older ones the alarm forgets (pruneRejected).
    const keptAt = Date.now();
    await inTenant((_d, sql) => {
      sql.exec("DROP TRIGGER refuse_bad");
      // Kept as an older code would have kept them: a feed entry, which may apply unattended, and
      // a visibility and a standing, which wait for an administrator whatever the code.
      IngestSql.insertRejected(sql, stream, 51, keptAt, {
        type: "feed/event",
        seq: 51,
        at: 0,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "push",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      });
      IngestSql.insertRejected(sql, stream, 52, keptAt, {
        type: "repo/visibility",
        seq: 52,
        at: 0,
        repoId: REPOS.personRepo,
        visibility: "public",
      });
      IngestSql.insertRejected(
        sql,
        agent,
        53,
        keptAt,
        standingEvent(53, A.agent, 9),
      );
    });
    const queued = (sql: SqlStorage): number =>
      sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM actor_queue WHERE type = 'ingest/replay'",
        )
        .one().n;
    // New code queues a replay, once; the same code again queues nothing.
    const first = await inTenant((d, sql) => {
      const context = d.initContext(directoryReads(env.directory));
      if (context === undefined) throw new Error("not constructed");
      sql.exec("DELETE FROM actor_queue WHERE type = 'ingest/replay'");
      RefusedReplayOps.woke(context, "v2");
      const once = queued(sql);
      RefusedReplayOps.woke(context, "v2");
      return [once, queued(sql)];
    });
    expect(first).toEqual([1, 1]);
    const before = await inTenant((_d, sql) => ({
      standing: ReachSql.selectStanding(sql, A.agent)?.version,
      visibility: sql
        .exec<{ v: string }>(
          "SELECT visibility AS v FROM repos WHERE repo_id = ?",
          REPOS.personRepo,
        )
        .one().v,
    }));
    await inTenant(async (d, sql) => {
      sql.exec("UPDATE actor_queue SET scheduled = 0");
      await d.alarm();
    });
    // 4 applied and is forgotten, as is the feed entry. 3 has applied since 2, so 2 stays kept for
    // whoever looks into it; the visibility and the standing stay kept and changed nothing.
    const after = await inTenant((_d, sql) => ({
      checks: sql
        .exec<{ c: string }>(
          "SELECT checks AS c FROM repos WHERE repo_id = ?",
          REPOS.personRepo,
        )
        .one().c,
      standing: ReachSql.selectStanding(sql, A.agent)?.version,
      visibility: sql
        .exec<{ v: string }>(
          "SELECT visibility AS v FROM repos WHERE repo_id = ?",
          REPOS.personRepo,
        )
        .one().v,
    }));
    expect(after.checks).toContain("bad-4");
    expect({ standing: after.standing, visibility: after.visibility }).toEqual(
      before,
    );
    const kept = (await ok(t, "GET", "/ingest/refused", ADMIN)) as {
      refused: readonly { stream: Ingest.StreamRef; seq: number }[];
    };
    expect(
      kept.refused.map((r) => r.stream.kind + " " + String(r.seq)).sort(),
    ).toEqual(["account 53", "repo 2", "repo 52"]);
  });

  it("refuses a batch whose seqs don't increase", async () => {
    const res = await call(
      tenantName("person"),
      "POST",
      "/replication/deliver",
      repoSvc("replication"),
      {
        stream: { kind: "repo", id: REPOS.personRepo },
        events: [
          {
            type: "repo/renamed",
            seq: 4,
            at: 0,
            repoId: REPOS.personRepo,
            name: "a",
          },
          {
            type: "repo/renamed",
            seq: 2,
            at: 0,
            repoId: REPOS.personRepo,
            name: "b",
          },
        ],
      },
    );
    expect(res.status).toBe(400);
  });

  it("restarts a repository's stream at a newer epoch, and refuses an older one with 410", async () => {
    const t = tenantName("person");
    const renamed = (seq: number, name: string): Ingest.StreamEvent => ({
      type: "repo/renamed",
      seq,
      at: 0,
      repoId: REPOS.personRepo,
      name,
    });
    const stream = { kind: "repo" as const, id: REPOS.personRepo };
    await deliver(t, stream, [renamed(1, "a"), renamed(2, "b")]);
    expect(
      await deliver(t, { ...stream, epoch: 1 }, [renamed(1, "after")]),
    ).toEqual({ acked: 1, refused: [] });
    const old = await call(
      t,
      "POST",
      "/replication/deliver",
      repoSvc("replication"),
      { stream, events: [renamed(3, "late")] },
    );
    expect(old.status).toBe(410);
    const list = await ok(
      t,
      "GET",
      "/directory/repos?after=0&limit=100",
      auth("list"),
    );
    expect(list).toMatchObject({ repos: [{ name: "after" }] });
  });

  it("bumps the epoch when a repository's visibility changes", async () => {
    const t = tenantName("person");
    const before = await ok(
      t,
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.personRepo) +
        "&accountId=" +
        String(A.stranger) +
        "&chain=",
      repoSvc("authorize"),
    );
    await deliver(t, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "repo/visibility",
        seq: 2,
        at: 0,
        repoId: REPOS.personRepo,
        visibility: "private",
      },
    ]);
    const after = await ok(
      t,
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.personRepo) +
        "&accountId=" +
        String(A.stranger) +
        "&chain=",
      repoSvc("authorize"),
    );
    // Public or not, a stranger has no role here: the repository's own row says who may read it.
    expect(before).toMatchObject({ role: null });
    expect(after).toMatchObject({ role: null });
    expect(Reflect.get(Object(after), "epoch")).toBeGreaterThan(
      Number(Reflect.get(Object(before), "epoch")),
    );
  });
});

// ---- membership ----

describe("an object nobody constructed", () => {
  beforeEach(buildWorld);

  it("answers not found, and keeps no tables there", async () => {
    const object = "t987654";
    for (const [method, path] of [
      ["POST", "/reach/invitations/2/accept"],
      ["DELETE", "/reach/invitations/2"],
    ] as const) {
      const res = await call(object, method, path, as("member"));
      expect(res.status, `${method} ${path}`).toBe(404);
      await res.text();
    }
    await runInDurableObject(
      env.TenantDomain.getByName(object),
      (_: TenantDomain, state: DurableObjectState) => {
        const tables = state.storage.sql
          .exec(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
          )
          .toArray();
        expect(tables).toEqual([]);
      },
    );
  });
});

describe("issue types", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");

  it("starts an org with GitHub's three, and only its owners make, replace and delete them", async () => {
    const seeded = (await ok(t(), "GET", "/issue-types", as("member"))) as {
      readonly name: string;
    }[];
    expect(seeded.map((x) => x.name)).toEqual(["Task", "Bug", "Feature"]);
    const byMember = await call(t(), "POST", "/issue-types", as("member"), {
      name: "Epic",
      is_enabled: true,
    });
    expect(byMember.status).toBe(403);
    await byMember.text();
    const made = (await ok(t(), "POST", "/issue-types", as("person"), {
      name: "Epic",
      is_enabled: true,
      color: "purple",
    })) as { readonly typeId: number; readonly color: string };
    expect(made.color).toBe("purple");
    const taken = await call(t(), "POST", "/issue-types", as("person"), {
      name: "epic",
      is_enabled: true,
    });
    expect(taken.status).toBe(422);
    await taken.text();
    const badColor = await call(t(), "POST", "/issue-types", as("person"), {
      name: "Spike",
      is_enabled: true,
      color: "teal",
    });
    expect(badColor.status).toBeGreaterThanOrEqual(400);
    await badColor.text();
    expect(
      await ok(
        t(),
        "PUT",
        "/issue-types/" + String(made.typeId),
        as("person"),
        { name: "Initiative", is_enabled: false },
      ),
    ).toMatchObject({ name: "Initiative", isEnabled: false, color: null });
    await ok(
      t(),
      "DELETE",
      "/issue-types/" + String(made.typeId),
      as("person"),
    );
    const after = (await ok(t(), "GET", "/issue-types", as("member"))) as {
      readonly name: string;
    }[];
    expect(after.map((x) => x.name)).toEqual(["Task", "Bug", "Feature"]);
    // A person's Tenant has none, and keeps none.
    expect(
      await ok(tenantName("person"), "GET", "/issue-types", as("person")),
    ).toEqual([]);
  });
});

describe("membership", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");

  it("judges an agent an org's owner by its people and its role on every repository as well as its row", async () => {
    const at = (id: number) => "/reach/members/" + String(id);
    // The org's agent holds an owner's row, as none of the routes writes now but older rows may.
    await ok(t(), "PUT", at(A.orgAgent), as("person"), { role: "member" });
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: TenantDomain, state: DurableObjectState) => {
        AuditActs.following({ storage: state.storage }, 0, "restored", () =>
          state.storage.sql.exec(
            "UPDATE members SET role = 'owner' WHERE account_id = ?",
            A.orgAgent,
          ),
        );
      },
    );
    const give = (role: Reach.Role) =>
      ok(
        t(),
        "PUT",
        "/reach/agents/" + String(A.orgAgent) + "/all",
        as("person"),
        { role },
      );
    const changeRole = async (chain: readonly number[]): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { ...principal("orgAgent"), chain },
      });
      const res = await env.TenantDomain.getByName(t()).fetch(
        "https://tenant.local" + at(A.member),
        {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ role: "member" }),
        },
      );
      await res.text();
      return res.status;
    };
    // Made by one who is only a member: no owner, whatever its row says.
    expect(await changeRole([A.member])).toBe(403);
    // Made by an owner, an administrator of every repository, as the leads are: an owner.
    expect(await changeRole([A.person])).toBe(200);
    // The same agent, with less on every repository: no owner.
    for (const role of ["write", "maintain"] as const) {
      await give(role);
      expect(await changeRole([A.person])).toBe(403);
    }
    // Taken out of the organization, it's outside, though its role and people would allow it: what it
    // held here went with its row, and it isn't an owner (githost#609).
    await give("admin");
    await ok(t(), "DELETE", at(A.orgAgent), as("person"));
    expect(await changeRole([A.person])).toBe(403);
  });

  it("grants, reads and withdraws a team's access by its slug, as GitHub's paths name it", async () => {
    await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "docs",
      name: "Docs",
    });
    await ok(t(), "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "member",
    });
    const at = "/reach/team-slugs/docs/grants/" + String(REPOS.orgRepo);
    const none = await call(t(), "GET", at, as("person"));
    expect(none.status).toBe(404);
    await none.text();
    // Only an owner grants; a member is refused.
    const byMember = await call(t(), "PUT", at, as("member"), {
      role: "write",
    });
    expect(byMember.status).toBe(403);
    await byMember.text();
    await ok(t(), "PUT", at, as("person"), { role: "maintain" });
    // Anyone inside the org reads it; a stranger doesn't.
    expect(await ok(t(), "GET", at, as("member"))).toMatchObject({
      team: { slug: "docs", name: "Docs" },
      role: "maintain",
    });
    const stranger = await call(t(), "GET", at, as("stranger"));
    expect(stranger.status).toBeGreaterThanOrEqual(403);
    await stranger.text();
    const noTeam = await call(
      t(),
      "PUT",
      "/reach/team-slugs/nope/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "write" },
    );
    expect(noTeam.status).toBe(404);
    await noTeam.text();
    await ok(t(), "DELETE", at, as("person"));
    const gone = await call(t(), "GET", at, as("person"));
    expect(gone.status).toBe(404);
    await gone.text();
  });

  it("ends what someone reads of the agents they made there when they leave, though they stay in the chain", async () => {
    await deliver(t(), { kind: "account", id: A.orgAgent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.orgAgent,
        chain: [A.member],
      },
    ]);
    const reads = async (who: Account): Promise<number[]> =>
      Promise.all(
        ["/views/activity", "/views/repos"].map(async (path) => {
          const answer = await call(
            t(),
            "GET",
            path + "?accountId=" + String(A.orgAgent),
            as(who),
          );
          await answer.text();
          return answer.status;
        }),
      );
    expect(await reads("member")).toEqual([200, 200]);
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("person"));
    expect(await reads("member")).toEqual([404, 404]);
    // The organization's owner and the agent itself still do.
    expect(await reads("person")).toEqual([200, 200]);
    expect(await reads("orgAgent")).toEqual([200, 200]);
  });

  it("lists a team's repositories by id with its role, to the org's members only", async () => {
    await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "docs",
      name: "Docs",
    });
    await ok(t(), "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "member",
    });
    const repos = "/reach/team-slugs/docs/repos";
    expect(await ok(t(), "GET", repos, as("member"))).toEqual({
      repos: [],
      next: null,
    });
    await ok(
      t(),
      "PUT",
      "/reach/team-slugs/docs/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "maintain" },
    );
    expect(
      await ok(t(), "GET", repos + "?limit=1", as("member")),
    ).toMatchObject({
      repos: [{ repoId: REPOS.orgRepo, role: "maintain" }],
      next: REPOS.orgRepo,
    });
    expect(
      await ok(
        t(),
        "GET",
        repos + "?after=" + String(REPOS.orgRepo),
        as("member"),
      ),
    ).toEqual({ repos: [], next: null });
    for (const [who, path] of [
      ["stranger", repos],
      ["member", "/reach/team-slugs/nope/repos"],
    ] as const) {
      const r = await call(t(), "GET", path, as(who));
      expect(r.status).toBe(404);
      await r.text();
    }
  });

  it("numbers its teams in its own range, so no other org's team has one's id", async () => {
    const made = async (slug: string): Promise<unknown> =>
      Reflect.get(
        Object(
          await ok(t(), "POST", "/reach/teams", as("person"), {
            slug,
            name: slug,
          }),
        ),
        "teamId",
      );
    const first = A.org * 1_000_000 + 1;
    expect([await made("one"), await made("two")]).toEqual([first, first + 1]);
  });

  it("keeps a team's members to the org's members, and drops them with the membership", async () => {
    const team = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = Number(Reflect.get(Object(team), "teamId"));
    const strangerIn = await call(
      t(),
      "PUT",
      "/reach/teams/" + String(teamId) + "/members/" + String(A.stranger),
      as("person"),
    );
    expect(strangerIn.status).toBe(422);
    await ok(
      t(),
      "PUT",
      "/reach/teams/" + String(teamId) + "/members/" + String(A.member),
      as("person"),
    );
    await ok(
      t(),
      "PUT",
      "/reach/teams/" + String(teamId) + "/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "write" },
    );
    const role = () =>
      ok(
        t(),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.member) +
          "&chain=",
        repoSvc("authorize"),
      );
    expect(await role()).toMatchObject({ role: "write", teams: [teamId] });
    // A team is the owners' to arrange: a member doesn't leave one alone, but may leave the org.
    const leaveTeam = await call(
      t(),
      "DELETE",
      "/reach/teams/" + String(teamId) + "/members/" + String(A.member),
      as("member"),
    );
    expect(leaveTeam.status).toBe(403);
    await leaveTeam.text();
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("member"));
    expect(await role()).toMatchObject({ role: null, teams: [] });
    expect(
      await ok(
        t(),
        "GET",
        "/reach/teams/" + String(teamId) + "/members",
        as("person"),
      ),
    ).toEqual({ accountIds: [], members: [], next: null });
  });

  it.each(["person", "stranger"] as const)(
    "cancels the invitation of somebody only invited so far, as %s",
    async (who) => {
      // buildWorld's: stranger is invited to join.
      const waiting = async () =>
        Object(await ok(t(), "GET", "/reach/invitations", as("person"))) as {
          invitations: { inviteId: number; inviteeId: number; kind: string }[];
        };
      const [invited] = (await waiting()).invitations.filter(
        (i) => i.kind === "org" && i.inviteeId === A.stranger,
      );
      expect(invited).toBeDefined();
      await ok(t(), "DELETE", "/reach/members/" + String(A.stranger), as(who));
      expect((await waiting()).invitations).not.toContainEqual(invited);
      const accept = await call(
        t(),
        "POST",
        `/reach/invitations/${String(invited?.inviteId)}/accept`,
        as("stranger"),
      );
      expect(accept.status).toBe(404);
      await accept.text();
    },
  );

  it("tells auth a member left, so the tokens the member made for the org's agents end", async () => {
    const leftQueued = () =>
      runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_i: unknown, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ payload: string }>(
              "SELECT payload FROM actor_queue WHERE type = 'reach/member-left'",
            )
            .toArray()
            .map((row): unknown => JSON.parse(row.payload)),
      );
    expect(await leftQueued()).toEqual([]);
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("member"));
    expect(await leftQueued()).toMatchObject([{ memberId: A.member }]);
    for (let i = 0; i < 4; i++)
      await runDurableObjectAlarm(env.TenantDomain.getByName(t()));
    expect(await leftQueued()).toEqual([]);
  });

  it("tells auth an owner became a member, by a change of role or a restore, and of no other change", async () => {
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    const demoted = () =>
      runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_i: unknown, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ payload: string }>(
              "SELECT payload FROM actor_queue WHERE type = 'reach/owner-demoted'",
            )
            .toArray()
            .map((row): unknown => JSON.parse(row.payload)),
      );
    const path = "/reach/members/" + String(A.member);
    const admin: Caller = {
      kind: "service",
      iss: "api",
      purpose: "admin",
      for: null,
    };
    const put = (role: string) => ok(t(), "PUT", path, as("person"), { role });
    const sent = async (): Promise<void> => {
      for (let i = 0; i < 4; i++)
        await runDurableObjectAlarm(env.TenantDomain.getByName(t()));
      expect(await demoted()).toEqual([]);
    };
    await put("member");
    await put("owner");
    await put("owner");
    expect(await demoted()).toEqual([]);
    await put("member");
    expect(await demoted()).toMatchObject([{ memberId: A.member }]);
    await sent();

    await put("owner");
    await ok(t(), "PUT", "/reach/by-admin/members/" + String(A.member), admin, {
      role: "member",
    });
    expect(await demoted()).toMatchObject([{ memberId: A.member }]);
    await sent();
  });

  it("refuses removing or demoting the last owner, and allows it once another owner exists", async () => {
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    const demote = await call(
      t(),
      "PUT",
      "/reach/members/" + String(A.person),
      as("person"),
      { role: "member" },
    );
    expect(demote.status).toBe(409);
    await ok(t(), "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "owner",
    });
    await ok(t(), "DELETE", "/reach/members/" + String(A.person), as("person"));
    expect(
      await ok(t(), "POST", "/reach/members/which", auth("members"), {
        ids: [A.person, A.member],
      }),
    ).toEqual({
      members: [A.member],
      owners: [A.member],
      caller: null,
    });
  });

  it("lets only an owner change the base role, and a member's reach follows it", async () => {
    const asMember = await call(t(), "PUT", "/reach/base", as("member"), {
      base: "admin",
    });
    expect(asMember.status).toBe(403);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    expect(
      await ok(
        t(),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.member) +
          "&chain=",
        repoSvc("authorize"),
      ),
    ).toMatchObject({ role: null });
  });

  it("lets only the org's owners create (or fork) repositories in it", async () => {
    const reserve = (creator: number): Promise<Response> =>
      call(t(), "POST", "/usage/reserve", repoSvc("admit"), {
        repoId: 999_901,
        bytes: 0,
        use: "push",
        repo: true,
        creator,
      });
    // A member, and the org's own agent: main's members_can_create_repositories is false.
    for (const who of [A.member, A.orgAgent]) {
      const refused = await reserve(who);
      expect(refused.status).toBe(403);
      await refused.text();
    }
    const owner = await reserve(A.person);
    expect(owner.status).toBe(200);
    await owner.text();
  });

  it("takes an agent the org or its owner owns as a member at once, never as an owner; it goes with its person", async () => {
    const member = (id: number) => "/reach/members/" + String(id);
    const roleOf = async (id: number, home: number, chain: number[]) =>
      ok(
        t(),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(id) +
          "&chain=" +
          chain.join(",") +
          "&homeId=" +
          String(home),
        repoSvc("authorize"),
      );
    await ownedBy(A.agent, A.person);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: "read" });
    // The org's own agent holds what it was given ("all of" the org's), a member or not; another's
    // agent is given nothing by being one.
    for (const [id, home, granted] of [
      [A.orgAgent, A.org, "admin"],
      [A.agent, A.person, null],
    ] as const) {
      expect(await roleOf(id, home, [A.person])).toMatchObject({
        role: granted,
      });
      const owner = await call(t(), "PUT", member(id), as("person"), {
        role: "owner",
      });
      expect(owner.status).toBe(422);
      await owner.text();
      expect(
        await ok(t(), "PUT", member(id), as("person"), { role: "member" }),
      ).toMatchObject({ role: "member", state: "active" });
      // No role from the base, and no more than its person holds.
      expect(await roleOf(id, home, [A.person])).toMatchObject({
        role: granted,
      });
      expect(await roleOf(id, home, [A.stranger])).toMatchObject({
        role: null,
      });
    }
    // A team takes it, and gives it no role: an agent works where it's given a repository.
    const team: unknown = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "builders",
      name: "Builders",
    });
    const at = "/reach/teams/" + String(field(team, "teamId"));
    await ok(t(), "PUT", at + "/members/" + String(A.agent), as("person"));
    await ok(
      t(),
      "PUT",
      at + "/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "write" },
    );
    expect(await roleOf(A.agent, A.person, [A.person])).toMatchObject({
      role: null,
    });
    // Renamed, it keeps its members and its grants.
    expect(
      await ok(t(), "PUT", at, as("person"), {
        slug: "makers",
        name: "Makers",
      }),
    ).toMatchObject({ slug: "makers", members: 1 });
    expect(await roleOf(A.agent, A.person, [A.person])).toMatchObject({
      role: null,
    });
    // A member isn't an owner: their own agent isn't theirs to add.
    const asMember = await call(t(), "PUT", member(A.agent), as("member"), {
      role: "member",
    });
    expect(asMember.status).toBe(403);
    await asMember.text();
    // An owner leaving takes their own agent along, and leaves the org's.
    await ok(t(), "PUT", member(A.member), as("person"), { role: "owner" });
    await ok(t(), "DELETE", member(A.person), as("member"));
    const which = await ok(
      t(),
      "POST",
      "/reach/members/which",
      repoSvc("members"),
      { ids: [A.person, A.agent, A.orgAgent] },
    );
    expect(which).toMatchObject({ members: [A.orgAgent] });
    // Added by a site administrator, an agent is a member only once its person is.
    const admin: Caller = {
      kind: "service",
      iss: "api",
      purpose: "admin",
      for: "person",
    };
    const early = await call(
      t(),
      "PUT",
      "/reach/by-admin/members/" + String(A.agent),
      admin,
      {
        role: "member",
      },
    );
    expect(early.status).toBe(422);
    await early.text();
    await ok(t(), "PUT", "/reach/by-admin/members/" + String(A.person), admin, {
      role: "owner",
    });
    await ok(t(), "PUT", "/reach/by-admin/members/" + String(A.agent), admin, {
      role: "member",
    });
    // As the world was.
    await env.directory.prepare("DELETE FROM id_blocks").run();
    await ok(t(), "DELETE", member(A.agent), as("person"));
    await ok(t(), "DELETE", member(A.orgAgent), as("person"));
    await ok(t(), "DELETE", at, as("person"));
    await ok(t(), "PUT", member(A.member), as("person"), { role: "member" });
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
  });

  it("refuses the agent of someone who isn't a member", async () => {
    const theirs = 2 ** 41 + 1;
    await ownedBy(theirs, A.stranger);
    const res = await call(
      t(),
      "PUT",
      "/reach/members/" + String(theirs),
      as("person"),
      { role: "member" },
    );
    expect(res.status).toBe(422);
    expect(await res.text()).toContain("Add the agent's owner first");
  });

  it("takes any member's agent, tells its person, and lets them take it out (githost#734)", async () => {
    const theirs = 2 ** 41 + 2;
    await ownedBy(theirs, A.member);
    const member = "/reach/members/" + String(theirs);
    const told = () =>
      runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ payload: string }>(
              "SELECT payload FROM actor_queue WHERE type = 'told/agent-member'",
            )
            .toArray()
            .map((r): unknown => JSON.parse(r.payload)),
      );
    const before = (await told()).length;
    await ok(t(), "PUT", member, as("person"), { role: "member" });
    // Again changes nothing, and tells nobody.
    await ok(t(), "PUT", member, as("person"), { role: "member" });
    expect((await told()).slice(before)).toMatchObject([
      { accountId: theirs, person: A.member, by: A.person },
    ]);
    // Nobody else's to take out: a stranger isn't told it's there.
    const stranger = await call(t(), "DELETE", member, as("stranger"));
    expect(stranger.status).toBe(404);
    await stranger.text();
    await ok(t(), "DELETE", member, as("member"));
    expect(
      await ok(t(), "POST", "/reach/members/which", repoSvc("members"), {
        ids: [theirs],
      }),
    ).toMatchObject({ members: [] });
    // Their own act: they aren't told of it. An owner adding their own agent isn't either.
    await ownedBy(A.agent, A.person);
    const own = "/reach/members/" + String(A.agent);
    const count = (await told()).length;
    await ok(t(), "PUT", own, as("person"), { role: "member" });
    expect((await told()).length).toBe(count);
    await ok(t(), "DELETE", own, as("person"));
    // As the world was.
    await env.directory.prepare("DELETE FROM id_blocks").run();
  });

  it("refuses to invite an agent to the org, since only a person's seal could accept", async () => {
    const res = await call(t(), "POST", "/reach/invitations", as("person"), {
      kind: "org",
      repoId: null,
      inviteeId: A.agent,
      role: "member",
    });
    expect(res.status).toBe(422);
    await res.text();
  });

  it("invites only someone who isn't a member: an owner keeps their role, the last of them or one of several", async () => {
    const roleOf = async (id: number): Promise<unknown> =>
      await runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ role: string }>(
              "SELECT role FROM members WHERE account_id = ?",
              id,
            )
            .toArray()[0]?.role,
      );
    const invite = async (inviteeId: number) =>
      await call(t(), "POST", "/reach/invitations", as("person"), {
        kind: "org",
        repoId: null,
        inviteeId,
        role: "member",
      });
    for (const several of [false, true]) {
      if (several)
        await ok(
          t(),
          "PUT",
          "/reach/members/" + String(A.member),
          as("person"),
          {
            role: "owner",
          },
        );
      // An owner, themselves among them, and a member are each refused.
      for (const id of [A.person, A.member]) {
        const res = await invite(id);
        expect(res.status).toBe(422);
        expect(await res.text()).toContain("already-a-member");
      }
      expect(await roleOf(A.person)).toBe("owner");
      expect(await roleOf(A.member)).toBe(several ? "owner" : "member");
      // One made before they were a member (written as an older githost could): accepting it ends
      // it, and their role stays.
      await runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_i: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            state.storage.sql.exec(
              "DELETE FROM invitations WHERE invitee_id = ? AND kind = 'org'",
              A.person,
            );
            state.storage.sql.exec(
              "INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) " +
                "VALUES (90, 'org', NULL, ?, 'member', ?, 0, ?)",
              A.person,
              A.member,
              Date.now() + 86_400_000,
            );
          });
        },
      );
      const accepted = await call(
        t(),
        "POST",
        "/reach/invitations/90/accept",
        as("person"),
      );
      expect(accepted.status).toBe(422);
      await accepted.text();
      expect(await roleOf(A.person)).toBe("owner");
      const left = await runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec("SELECT invite_id FROM invitations WHERE invite_id = 90")
            .toArray().length,
      );
      expect(left).toBe(0);
    }
    // Someone who isn't a member is invited, and joins, as before.
    expect((await invite(A.stranger)).status).toBe(201);
  });

  it("lets the person who owns an invited agent accept for it, as the directory names its owner", async () => {
    // The agent as the directory has it: person's.
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await env.directory
      .prepare(
        "INSERT OR IGNORE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
      )
      .bind(A.agent, A.person)
      .run();
    const made: unknown = await ok(
      t(),
      "POST",
      "/reach/invitations",
      as("person"),
      {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId: A.agent,
        role: "write",
      },
    );
    const id = Number(Reflect.get(Object(made), "inviteId"));
    const path = "/reach/invitations/" + String(id);
    const stranger = await call(t(), "POST", path + "/accept", as("stranger"));
    expect(stranger.status).toBe(403);
    await stranger.text();
    // Declining is for the invitee, its owner or an admin: to a stranger the private repository's
    // invitation isn't there.
    const declined = await call(t(), "DELETE", path, as("stranger"));
    expect(declined.status).toBe(404);
    await declined.text();
    const accepted = await call(t(), "POST", path + "/accept", as("person"));
    expect(accepted.status).toBe(204);
    // The grant is the agent's, not the person's who answered.
    expect(
      await ok(
        t(),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.agent) +
          "&chain=",
        repoSvc("authorize"),
      ),
    ).toMatchObject({ role: "write" });
  });

  it("checks the route's callers before anything else", async () => {
    const anon = await call(t(), "GET", "/reach/members", {
      kind: "anonymous",
    });
    expect(anon.status).toBe(401);
    const wrongPurpose = await call(
      t(),
      "GET",
      "/reach/role?repoId=1&accountId=1&chain=",
      repoSvc("list"),
    );
    expect(wrongPurpose.status).toBe(401);
    const wrongMethod = await call(
      t(),
      "PATCH",
      "/reach/members",
      as("person"),
    );
    expect(wrongMethod.status).toBe(405);
    const unknown = await call(t(), "GET", "/nowhere", as("person"));
    expect(unknown.status).toBe(404);
  });
});

// ---- agents' grants ----

describe("usage notices", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("person");
  const noticesQueued = () =>
    runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'usage/notice'",
          )
          .toArray()
          .map((row): unknown => JSON.parse(row.payload)),
    );
  const charge = (key: string, seconds: number) =>
    ok(t(), "POST", "/usage/ci/charge", repoSvc("usage"), {
      chargeKey: key,
      period: new Date().toISOString().slice(0, 7),
      seconds,
    });

  it("tells auth once when CI minutes cross 80% of the plan, so the payer's people hear it", async () => {
    // The plan's 120,000 seconds: 50% is no notice, 85% is the 80% one, once.
    await charge("run:1", 60_000);
    expect(await noticesQueued()).toEqual([]);
    await charge("run:2", 42_000);
    expect(await noticesQueued()).toMatchObject([{ level: 80 }]);
    await charge("run:3", 1_000);
    expect(await noticesQueued()).toHaveLength(1);
    // The drain sends it on githost-usage-notice.
    for (let i = 0; i < 4; i++)
      await runDurableObjectAlarm(env.TenantDomain.getByName(t()));
    expect(await noticesQueued()).toEqual([]);
  });

  it("tells auth at once when a machine limit is set at what's used, or near it, with no machine running", async () => {
    const now = Date.now();
    const period = new Date(now).toISOString().slice(0, 7);
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) => {
        MachineTimeSql.addSpent(
          state.storage.sql,
          period,
          { agentId: A.agent, size: "standard-1" },
          1_000_000,
        );
      },
    );
    const save = (limitMicros: number) =>
      ok(t(), "PUT", "/usage/machines/own", as("person"), { limitMicros });
    await save(9_000_000);
    expect(await noticesQueued()).toEqual([]);
    await save(1_200_000);
    expect(await noticesQueued()).toMatchObject([
      {
        metric: "machine",
        level: 80,
        used: 1_000_000,
        included: 1_200_000,
        agents: [{ id: A.agent, micros: 1_000_000 }],
      },
    ]);
    await save(1_200_000);
    expect(await noticesQueued()).toHaveLength(1);
    await save(500_000);
    const both = await noticesQueued();
    expect(both).toHaveLength(2);
    expect(both).toContainEqual(
      expect.objectContaining({ level: 100, included: 500_000 }),
    );
  });

  it("tells auth that a machine limit's notice is over once the limit is raised or taken off, and only where one was sent (githost#868)", async () => {
    const now = Date.now();
    const period = new Date(now).toISOString().slice(0, 7);
    const tenant = env.TenantDomain.getByName(t());
    await runInDurableObject(tenant, (_i: unknown, s: DurableObjectState) => {
      MachineTimeSql.addSpent(
        s.storage.sql,
        period,
        { agentId: A.agent, size: "standard-1" },
        1_000_000,
      );
    });
    const save = async (limitMicros: number | null) => {
      await runInDurableObject(tenant, (_i: unknown, s: DurableObjectState) => {
        s.storage.sql
          .exec("DELETE FROM actor_queue WHERE type = 'usage/notice'")
          .toArray();
      });
      await ok(t(), "PUT", "/usage/machines/own", as("person"), {
        limitMicros,
      });
      return noticesQueued();
    };
    expect(await save(9_000_000)).toEqual([]);
    expect(await save(8_000_000)).toEqual([]);
    expect(await save(1_000_000)).toMatchObject([{ level: 100 }]);
    expect(await save(5_000_000)).toMatchObject([
      {
        metric: "machine",
        period,
        level: 0,
        used: 1_000_000,
        included: 5_000_000,
      },
    ]);
    expect(await save(6_000_000)).toEqual([]);
    expect(await save(1_200_000)).toMatchObject([{ level: 80 }]);
    expect(await save(null)).toMatchObject([{ level: 0, included: null }]);
  });

  it("tells auth that a plan's notices are over once the plan has more (githost#868)", async () => {
    await charge("run:1", 120_000);
    await ok(t(), "POST", "/usage/settle", repoSvc("usage"), {
      repoId: REPOS.personRepo,
      stored: { bytes: 900_000_000, at: 1 },
    });
    expect(await noticesQueued()).toHaveLength(2);
    await deliver(t(), { kind: "account", id: A.person }, [
      {
        type: "account/plan",
        seq: 3,
        at: 0,
        accountId: A.person,
        assigned: "open",
      },
    ]);
    const queued = await noticesQueued();
    expect(queued).toHaveLength(4);
    for (const over of [
      { metric: "storage", level: 0, included: null, plan: "Open" },
      { metric: "ci", level: 0, used: 2000, included: null },
    ])
      expect(queued).toContainEqual(expect.objectContaining(over));
  });

  it("is held to the default plan as it wakes with no limits kept, as an account from before plans is", async () => {
    const stub = () => env.TenantDomain.getByName(t());
    await runInDurableObject(stub(), (_i: unknown, state: DurableObjectState) =>
      state.storage.sql.exec("DELETE FROM limits RETURNING id").toArray(),
    );
    await evictDurableObject(stub());
    expect(await ok(t(), "GET", "/usage", repoSvc("usage"))).toMatchObject({
      limits: {
        unlimited: false,
        plan: "open",
        label: "Open",
        repoCount: 100_000,
      },
    });
  });

  it("refuses in the numbers and the name its account has now, whatever it kept", async () => {
    const stub = () => env.TenantDomain.getByName(t());
    // As it was left by code that never named the account, under numbers PLANS has since raised.
    await runInDurableObject(stub(), (_i: unknown, state: DurableObjectState) =>
      state.storage.sql
        .exec(
          "UPDATE limits SET label = '', account = '', page = '', storage_bytes = 1, ci_seconds = 1 RETURNING id",
        )
        .toArray(),
    );
    await evictDurableObject(stub());
    const reserve = (bytes: number): Promise<Response> =>
      call(t(), "POST", "/usage/reserve", repoSvc("admit"), {
        repoId: REPOS.personRepo,
        bytes,
        use: "push",
      });
    const held = await reserve(1_000);
    expect(held.status).toBe(200);
    await held.text();
    const said = async (): Promise<unknown> => {
      const refused = await reserve(2_000_000_000);
      expect(refused.status).toBe(403);
      return refused.json();
    };
    const page = "http://127.0.0.1:8787/settings/billing";
    expect(await said()).toMatchObject({
      planLimit: { account: "mona", plan: "free", included: 1e9, page },
    });
    await deliver(t(), { kind: "account", id: A.person }, [
      {
        type: "account/renamed",
        seq: 3,
        at: 0,
        accountId: A.person,
        login: "mona-lisa",
      },
    ]);
    expect(await said()).toMatchObject({ planLimit: { account: "mona-lisa" } });
  });

  it("lets a push that only deletes through past the storage limit, and no other", async () => {
    await ok(t(), "POST", "/usage/settle", repoSvc("usage"), {
      repoId: REPOS.personRepo,
      stored: { bytes: 1_200_000_000, at: 1 },
    });
    const reserve = (more: Record<string, unknown>): Promise<Response> =>
      call(t(), "POST", "/usage/reserve", repoSvc("admit"), {
        repoId: REPOS.personRepo,
        bytes: 0,
        use: "push",
        ...more,
      });
    const refused = await reserve({});
    expect(refused.status).toBe(403);
    await refused.text();
    const deletes = await reserve({ deletes: true });
    expect(deletes.status).toBe(200);
    await deletes.text();
    const wrong = await reserve({ deletes: "yes" });
    expect(wrong.status).toBe(400);
    await wrong.text();
  });

  it("tells every agent that waits at the machine limit once it's lifted, however many alarms that takes", async () => {
    const limit = (limitMicros: number | null) =>
      ok(
        t(),
        "PUT",
        "/usage/machines",
        { kind: "service", iss: "api", purpose: "places", for: null },
        { limitMicros },
      );
    const tenant = env.TenantDomain.getByName(t());
    const state = () =>
      runInDurableObject(tenant, (_i: unknown, s: DurableObjectState) => ({
        waits: s.storage.sql
          .exec<{ id: string }>("SELECT runner_id AS id FROM machine_waits")
          .toArray()
          .map((r) => r.id),
        queued: s.storage.sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'machines/lifted'",
          )
          .toArray()
          .map((r) => r.scheduled),
      }));
    const drain = async () => {
      for (let i = 0; i < 8; i++) await runDurableObjectAlarm(tenant);
    };
    await limit(0);
    const runners = Array.from({ length: 9 }, (_, i) => "wait-" + String(i));
    for (const runnerId of runners) {
      const refused = await call(
        t(),
        "POST",
        "/usage/minutes/admit",
        repoSvc("admit"),
        { runnerId },
      );
      expect(refused.status).toBe(403);
      await refused.text();
    }
    // Still at it: nobody is told, and it looks again when the month turns.
    await drain();
    const held = await state();
    expect(held.waits.toSorted()).toEqual(runners);
    expect(held.queued).toHaveLength(1);
    expect(held.queued[0]).toBeGreaterThan(Date.now());
    // Lifted: all nine, over three runs of at most four.
    await limit(null);
    await drain();
    expect(await state()).toEqual({ waits: [], queued: [] });
  });

  it("holds machines past the plan's minutes, says why, and tells what waits once a plan has more", async () => {
    const tenant = env.TenantDomain.getByName(t());
    const refused = async (): Promise<unknown> =>
      Reflect.get(
        Object(await ok(t(), "GET", "/usage/machines", as("person"))),
        "refused",
      );
    const admit = async (runnerId: string): Promise<number> => {
      const res = await call(
        t(),
        "POST",
        "/usage/minutes/admit",
        repoSvc("admit"),
        { runnerId },
      );
      await res.text();
      return res.status;
    };
    expect(await refused()).toBeNull();
    expect(await admit("before")).toBe(204);
    await ok(t(), "POST", "/usage/ci/charge", repoSvc("usage"), {
      chargeKey: "run:over",
      period: new Date().toISOString().slice(0, 7),
      seconds: 200_000,
    });
    const now = new Date();
    expect(await refused()).toMatchObject({
      message: expect.stringContaining(
        "no agent or codespace starts",
      ) as unknown,
      limit: {
        code: "ci_minutes_limit",
        account: "mona",
        setBy: "plan",
        until: Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
        page: "http://127.0.0.1:8787/settings/billing",
      },
    });
    expect(await admit("held")).toBe(403);
    const waits = () =>
      runInDurableObject(tenant, (_i: unknown, s: DurableObjectState) =>
        s.storage.sql.exec("SELECT runner_id FROM machine_waits").toArray(),
      );
    expect(await waits()).toHaveLength(1);
    await deliver(t(), { kind: "account", id: A.person }, [
      {
        type: "account/plan",
        seq: 3,
        at: 0,
        accountId: A.person,
        assigned: "open",
      },
    ]);
    for (let i = 0; i < 8; i++) await runDurableObjectAlarm(tenant);
    expect(await waits()).toEqual([]);
    expect(await refused()).toBeNull();
    expect(await admit("held")).toBe(204);
  });

  it("admits a container and records engine time within their rows, the same beside few machines running and many (#220)", async () => {
    const tenant = env.TenantDomain.getByName(t());
    const limit = async (limitMicros: number | null) => {
      const res = await call(
        t(),
        "PUT",
        "/usage/machines",
        { kind: "service", iss: "api", purpose: "places", for: null },
        { limitMicros },
      );
      await res.text();
    };
    const running = (n: number) =>
      runInDurableObject(tenant, (_i: unknown, s: DurableObjectState) => {
        for (let i = 0; i < n; i++) {
          const runnerId = "runner-" + String(i);
          s.storage.sql.exec(
            "INSERT OR REPLACE INTO places (kind, holder, name, until) VALUES ('session', ?, ?, ?)",
            runnerId,
            runnerId,
            Date.now() + 3_600_000,
          );
          MachineTimeOps.hold(
            s.storage.sql,
            runnerId,
            { agentId: i + 1, size: "standard-1" },
            true,
            Date.now(),
          );
        }
      });
    const admit = declared(TENANT_ROUTES, "POST", "/usage/minutes/admit");
    const engine = declared(TENANT_ROUTES, "POST", "/usage/engine");
    let pushes = 0;
    const reads = new Map<string, number[]>();
    for (const machines of [1, 20, 60]) {
      await running(machines);
      // Refused at a limit, which reads what runs now by size and keeps the wait; and admitted with
      // none.
      for (const limitMicros of [0, null]) {
        await limit(limitMicros);
        const used = await rowsOf(tenant, async () => {
          const res = await call(
            t(),
            "POST",
            "/usage/minutes/admit",
            repoSvc("admit"),
            { runnerId: "admitted-" + String(machines) },
          );
          expect(res.status).toBe(limitMicros === null ? 204 : 403);
          await res.text();
        });
        expect(used.read, "admit " + String(machines)).toBeLessThanOrEqual(
          admit.read + 10,
        );
        const key = String(limitMicros);
        reads.set(key, [...(reads.get(key) ?? []), used.read]);
        expect(used.written, "admit " + String(machines)).toBeLessThanOrEqual(
          admit.written + 1,
        );
      }
      const used = await rowsOf(tenant, async () => {
        const res = await call(t(), "POST", "/usage/engine", repoSvc("usage"), {
          id: "push-" + String((pushes += 1)),
          seconds: 3,
        });
        expect(res.status).toBe(204);
        await res.text();
      });
      expect(used.read).toBeLessThanOrEqual(engine.read + 10);
      expect(used.written).toBeLessThanOrEqual(engine.written + 1);
    }
    // However many run, an admit reads the same: 17 rows at a limit beside 1, 20 or 60, and 13 or 14
    // with none.
    for (const [limit, counts] of reads)
      expect(
        Math.max(...counts) - Math.min(...counts),
        "admit at limit " + limit,
      ).toBeLessThanOrEqual(1);
  });

  it("answers what cloud machines cost only to the person, or an organization's owners", async () => {
    const asked = async (tenant: Account, who: Caller) => {
      const res = await call(tenantName(tenant), "GET", "/usage/machines", who);
      await res.text();
      return res.status;
    };
    expect(await asked("person", as("person"))).toBe(200);
    expect(await asked("person", as("stranger"))).toBe(404);
    expect(await asked("org", as("person"))).toBe(200);
    expect(await asked("org", as("member"))).toBe(403);
    expect(await asked("org", as("stranger"))).toBe(404);
    // Nobody sets the site's limit but whoever runs the githost: no one's own seal does.
    const set = await call(t(), "PUT", "/usage/machines", as("person"), {
      limitMicros: null,
    });
    await set.text();
    expect(set.status).toBe(401);
  });

  it("lets a person, or an organization's owners, hold themselves to a limit of their own, and never an agent", async () => {
    const asked = async (
      tenant: Account,
      who: Caller,
      limitMicros: unknown,
    ) => {
      const res = await call(
        tenantName(tenant),
        "PUT",
        "/usage/machines/own",
        who,
        { limitMicros },
      );
      const body = await res.json();
      return { status: res.status, body };
    };
    const site = (limitMicros: number | null) =>
      ok(
        t(),
        "PUT",
        "/usage/machines",
        { kind: "service", iss: "api", purpose: "places", for: null },
        { limitMicros },
      );
    await site(5_000_000);
    expect(await asked("person", as("person"), 2_000_000)).toMatchObject({
      status: 200,
      body: {
        limitMicros: 2_000_000,
        siteLimitMicros: 5_000_000,
        ownLimitMicros: 2_000_000,
      },
    });
    // It never lifts the site's.
    expect(await asked("person", as("person"), 9_000_000)).toMatchObject({
      status: 200,
      body: { limitMicros: 5_000_000 },
    });
    expect((await asked("person", as("person"), -1)).status).toBe(400);
    expect((await asked("person", as("stranger"), 1)).status).toBe(404);
    expect((await asked("org", as("person"), 1_000_000)).status).toBe(200);
    expect((await asked("org", as("member"), 1)).status).toBe(403);
    for (const [tenant, who, status] of [
      ["person", "agent", 403],
      // No member itself, though its person is: told what it takes, as they'd be.
      ["org", "agent", 403],
      ["org", "orgAgent", 403],
    ] as const)
      expect([who, (await asked(tenant, as(who), null)).status]).toEqual([
        who,
        status,
      ]);
    expect(
      await ok(tenantName("org"), "GET", "/usage/machines", as("person")),
    ).toMatchObject({ ownLimitMicros: 1_000_000 });
  });

  it("charges a machine's stretch within its rows, one across a month's turn included", async () => {
    const tenant = env.TenantDomain.getByName(t());
    const route = declared(TENANT_ROUTES, "POST", "/usage/ci/charge");
    const now = new Date();
    const turn = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const seen: { readonly what: string; readonly written: number }[] = [];
    for (const [runnerId, who] of [
      ["agent-runner", { agentId: A.agent }],
      ["space-runner", { codespace: "harbor-3-x7" }],
    ] as const)
      // The first makes each month's rows, and the second adds to them, moving each in its index.
      for (const nth of [1, 2]) {
        const used = await rowsOf(tenant, () =>
          ok(t(), "POST", "/usage/ci/charge", repoSvc("usage"), {
            chargeKey: "container:" + runnerId + ":" + String(nth),
            period: now.toISOString().slice(0, 7),
            seconds: 7200,
            machine: {
              ...who,
              runnerId,
              size: "standard-1",
              from: turn - 3_600_000,
              to: turn + 3_600_000,
              end: nth === 2,
            },
          }),
        );
        seen.push({
          what: runnerId + " " + String(nth),
          written: used.written,
        });
        expect(used.read).toBeLessThanOrEqual(route.read);
      }
    expect(
      seen.filter(({ written }) => written > route.written),
      JSON.stringify(seen),
    ).toEqual([]);
  });

  it("holds workflows to the month's machine limit: what a job cost counts, and at the limit no run or job starts while what runs keeps its place (#919)", async () => {
    const tenant = env.TenantDomain.getByName(t());
    const period = new Date().toISOString().slice(0, 7);
    const route = declared(TENANT_ROUTES, "POST", "/usage/ci/charge");
    const job = (n: number) => ({
      chargeKey: "ci:1:job:" + String(n),
      period,
      seconds: 3600,
      workflow: {
        repoId: REPOS.personRepo,
        path: ".github/workflows/push.yml",
        name: "Push",
        size: "standard-4",
        ms: 3_600_000,
      },
    });
    const tell = (n: number) =>
      ok(t(), "POST", "/usage/ci/charge", repoSvc("usage"), job(n));
    for (const n of [1, 2]) {
      const spent = await rowsOf(tenant, () => tell(n));
      expect(spent.read).toBeLessThanOrEqual(route.read);
      expect(spent.written).toBeLessThanOrEqual(route.written);
    }
    // Told again, it's charged once.
    await tell(2);
    const most: unknown = await ok(
      t(),
      "GET",
      "/usage/machines/most",
      as("person"),
    );
    const used = Number(Reflect.get(Object(most) as object, "usedMicros"));
    expect(most).toMatchObject({
      running: 0,
      most: [
        {
          repoId: REPOS.personRepo,
          repo: expect.any(String) as string,
          path: ".github/workflows/push.yml",
          name: "Push",
          jobs: 2,
          ms: 7_200_000,
          micros: used,
        },
      ],
    });
    expect(used).toBeGreaterThan(0);
    // The one workflow's, for its own page: the owner's to read, and null where it used none (#940).
    const useRoute = declared(TENANT_ROUTES, "GET", "/usage/machines/workflow");
    const usePath = (file: string) =>
      "/usage/machines/workflow?repoId=" +
      String(REPOS.personRepo) +
      "&path=" +
      encodeURIComponent(".github/workflows/" + file);
    const one = await rowsOf(tenant, async () => {
      expect(await ok(t(), "GET", usePath("push.yml"), as("person"))).toEqual({
        jobs: 2,
        ms: 7_200_000,
        micros: used,
      });
    });
    expect(one.read).toBeLessThanOrEqual(useRoute.read);
    expect(one.written).toBeLessThanOrEqual(useRoute.written);
    expect(await ok(t(), "GET", usePath("other.yml"), as("person"))).toBeNull();
    const theirs = await call(t(), "GET", usePath("push.yml"), as("stranger"));
    await theirs.text();
    expect(theirs.status).toBe(404);
    // Whoever administers an organization's repository without owning the organization is refused.
    await grantByInvitation(tenantName("org"), REPOS.orgRepo, "member", {
      role: "admin",
    });
    const administers = await call(
      tenantName("org"),
      "GET",
      "/usage/machines/workflow?repoId=" +
        String(REPOS.orgRepo) +
        "&path=push.yml",
      as("member"),
    );
    await administers.text();
    expect(administers.status).toBe(403);
    const admit = async () => {
      const res = await call(t(), "POST", "/usage/ci/admit", repoSvc("admit"), {
        repoId: REPOS.personRepo,
      });
      return [res.status, await res.json()];
    };
    const ask = (holds: string[], wants: string[]) =>
      ok(t(), "POST", "/places", repoSvc("places"), {
        kind: "job",
        holder: String(REPOS.personRepo),
        holds,
        wants,
      });
    expect((await admit())[0]).toBe(200);
    expect(await ask([], ["1"])).toMatchObject({ granted: ["1"] });
    await ok(t(), "PUT", "/usage/machines/own", as("person"), {
      limitMicros: used,
    });
    expect(await noticesQueued()).toMatchObject([
      {
        metric: "machine",
        level: 100,
        agents: [{ workflow: ".github/workflows/push.yml" }],
      },
    ]);
    expect(await admit()).toMatchObject([403, { type: "over-limit" }]);
    expect(await noticesQueued()).toHaveLength(1);
    // Where nothing told its people of the limit as it stands, the first run refused does.
    await runInDurableObject(tenant, (_i: unknown, s: DurableObjectState) =>
      s.storage.sql.exec("UPDATE machine_months SET noticed = 1"),
    );
    const admitRows = declared(TENANT_ROUTES, "POST", "/usage/ci/admit");
    const refusing = await rowsOf(tenant, admit);
    expect(refusing.read).toBeLessThanOrEqual(admitRows.read);
    expect(refusing.written).toBeLessThanOrEqual(admitRows.written);
    expect(await noticesQueued()).toHaveLength(2);
    // At $0, set on purpose, nothing is said until a run is refused, and then once.
    await ok(t(), "PUT", "/usage/machines/own", as("person"), {
      limitMicros: 0,
    });
    const zero = async () =>
      (await noticesQueued()).filter(
        (n) => Reflect.get(Object(n) as object, "included") === 0,
      );
    const before = (await zero()).filter(
      (n) => Reflect.get(Object(n) as object, "level") === 100,
    );
    expect(before).toEqual([]);
    await admit();
    await admit();
    expect(
      (await zero()).filter(
        (n) => Reflect.get(Object(n) as object, "level") === 100,
      ),
    ).toHaveLength(1);
    const refused = await ask(["1"], ["2"]);
    expect(refused).toMatchObject({
      granted: [],
      taken: 1,
      refused: { limit: { code: "machine_time_limit" } },
    });
    await ok(t(), "PUT", "/usage/machines/own", as("person"), {
      limitMicros: null,
    });
    expect(await ask(["1"], ["2"])).toMatchObject({ granted: ["2"] });
  });

  it("lists who used the most this month to the person, within its rows however many used some", async () => {
    const tenant = env.TenantDomain.getByName(t());
    const route = declared(TENANT_ROUTES, "GET", "/usage/machines/most");
    const period = new Date().toISOString().slice(0, 7);
    const fill = (n: number) =>
      runInDurableObject(tenant, (_i: unknown, s: DurableObjectState) => {
        const { sql } = s.storage;
        for (let i = 0; i < n; i++) {
          sql.exec(
            "INSERT OR REPLACE INTO machine_spend (period, agent_id, micros) VALUES (?, ?, ?)",
            period,
            i + 1,
            i + 1,
          );
          sql.exec(
            "INSERT OR REPLACE INTO machine_codespaces (period, name, micros) VALUES (?, ?, ?)",
            period,
            "space-" + String(i),
            i + 1,
          );
          sql.exec(
            "INSERT OR REPLACE INTO machine_workflows (period, repo_id, path, name, jobs, ms, micros) VALUES (?, ?, ?, 'w', 1, 1, ?)",
            period,
            REPOS.personRepo,
            String(i) + ".yml",
            i + 1_000,
          );
        }
        for (let i = 0; i < 20; i++) {
          sql.exec(
            "INSERT OR REPLACE INTO places (kind, holder, name, until) VALUES ('session', ?, ?, ?)",
            "runner-" + String(i),
            "p" + String(i),
            Date.now() + 3_600_000,
          );
          // As the Tenant holds one, so what runs now adds up (machine_running).
          MachineTimeOps.hold(
            sql,
            "runner-" + String(i),
            { agentId: i + 1, size: "standard-1" },
            true,
            Date.now(),
          );
        }
      });
    for (const n of [120, 480]) {
      await fill(n);
      const used = await rowsOf(tenant, async () => {
        const res = await call(
          t(),
          "GET",
          "/usage/machines/most",
          as("person"),
        );
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ more: true, running: 20 });
      });
      expect(used.read, String(n)).toBeLessThanOrEqual(route.read + 10);
    }
    const other = await call(
      t(),
      "GET",
      "/usage/machines/most",
      as("stranger"),
    );
    await other.text();
    expect(other.status).toBe(404);
  });

  it("tells auth when the total a repository's facts tell crosses 80% of the plan", async () => {
    await deliver(t(), { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "repo/facts",
        ...PLAIN_FACTS,
        seq: 2,
        at: 0,
        repoId: REPOS.personRepo,
        description: null,
        defaultBranch: "main",
        parentId: null,
        updatedAt: 1,
        pushedAt: 1,
        stored: { bytes: 850_000_000, at: 1 },
        lastPush: null,
        refs: 1,
        openPulls: 0,
      },
    ]);
    expect(await noticesQueued()).toMatchObject([
      { metric: "storage", level: 80 },
    ]);
  });

  it("counts its images in others' repositories, once however often told, and names them when it refuses", async () => {
    const tell = (repoId: number, bytes: number) =>
      ok(t(), "POST", "/usage/images", repoSvc("usage"), { repoId, bytes });
    const stored = async (): Promise<number> =>
      (
        (await ok(t(), "GET", "/usage", repoSvc("usage"))) as {
          readonly usage: { readonly storageBytes: number };
        }
      ).usage.storageBytes;
    const before = await stored();
    await tell(777_001, 300_000_000);
    await tell(777_001, 300_000_000);
    await tell(777_002, 900_000_000);
    expect((await stored()) - before).toBe(1_200_000_000);
    expect(await noticesQueued()).toMatchObject([
      { metric: "storage", level: 100 },
    ]);
    const refused = await call(
      t(),
      "POST",
      "/usage/reserve",
      repoSvc("admit"),
      {
        repoId: 777_001,
        bytes: 1,
        use: "image",
        counted: true,
      },
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain(
      "images you or your agents put in comments in others' public repositories (1.2 GB)",
    );
    await tell(777_002, 0);
    await tell(777_001, 0);
    expect(await stored()).toBe(before);
  });

  it("tells auth when stored bytes cross 80% of the plan", async () => {
    await ok(t(), "POST", "/usage/settle", repoSvc("usage"), {
      repoId: REPOS.personRepo,
      stored: { bytes: 850_000_000, at: 1 },
    });
    expect(await noticesQueued()).toMatchObject([
      {
        metric: "storage",
        level: 80,
        included: 1_000_000_000,
        plan: "Free",
      },
    ]);
  });
});

describe("the instance's repository cap", () => {
  beforeEach(buildWorld);

  it("refuses a repository past it whatever the plan, none here, and lets one through once it's raised", async () => {
    const t = tenantName("org");
    const caps = (seq: number, repositories: number): Ingest.StreamEvent => ({
      type: "account/caps",
      seq,
      at: 0,
      accountId: A.org,
      repositories,
    });
    await deliver(t, { kind: "account", id: A.org }, [caps(2, 2)]);
    for (const id of ["make:1", "make:2"])
      await ok(t, "POST", "/usage/settle", repoSvc("usage"), {
        repoId: REPOS.orgRepo,
        id,
        repos: 1,
      });
    const reserve = (): Promise<Response> =>
      call(t, "POST", "/usage/reserve", repoSvc("admit"), {
        repoId: REPOS.orgRepo,
        bytes: 0,
        use: "push",
        repo: true,
      });
    const refused = await reserve();
    expect(refused.status).toBe(422);
    const body: unknown = await refused.json();
    expect(body).toMatchObject({
      type: "too_many_repositories",
      code: "instance_limit",
    });
    expect(JSON.stringify(body)).toContain(
      "ask a site administrator to raise the limit",
    );
    // A push to a repository it has takes no slot, so the cap doesn't refuse it.
    const push = await call(t, "POST", "/usage/reserve", repoSvc("admit"), {
      repoId: REPOS.orgRepo,
      bytes: 10,
      use: "push",
    });
    expect(push.status).toBe(200);
    await push.text();
    await deliver(t, { kind: "account", id: A.org }, [caps(3, 3)]);
    const raised = await reserve();
    expect(raised.status).toBe(200);
    await raised.text();
    // At its cap again: one it had, which a restore puts back, isn't refused for it, and a new one
    // still is (githost/githost#197).
    expect(
      await ok(t, "POST", "/usage/reserve", repoSvc("admit"), {
        repoId: REPOS.orgRepo,
        bytes: 0,
        use: "push",
        repo: true,
        restored: true,
      }),
    ).toHaveProperty("reservationId");
    const past = await reserve();
    expect(past.status).toBe(422);
    await past.text();
  });
});

describe("agents' grants", () => {
  beforeEach(buildWorld);

  const standing = async (object: string, id: number): Promise<unknown> =>
    ok(object, "GET", "/reach/standings/" + String(id), repoSvc("authorize"));

  it("denies an agent whose end throws as it applies, never leaving it to act, and applies it replayed", async () => {
    const t = tenantName("person");
    const stream = { kind: "account" as const, id: A.agent };
    const sql = (q: string) =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (_d: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec(q);
        },
      );
    await sql(
      "CREATE TRIGGER refuse_v9 BEFORE UPDATE ON agent_standing WHEN NEW.version = 9 " +
        "BEGIN SELECT RAISE(ABORT, 'no version 9'); END",
    );
    expect(
      await deliver(t, stream, [standingEvent(3, A.agent, 9, "ended")]),
    ).toEqual({
      acked: 3,
      refused: [3],
    });
    // Refused everything here (no-grant), as one whose standing can't be read is, never left live.
    const role = await call(
      t,
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.personRepo) +
        "&accountId=" +
        String(A.agent) +
        "&chain=&homeId=" +
        String(A.person),
      repoSvc("authorize"),
    );
    expect(role.status).toBe(403);
    expect(await role.json()).toMatchObject({ type: "no-grant" });
    // Replayed once the cause is gone, it applies: the agent has ended.
    await sql("DROP TRIGGER refuse_v9");
    expect(
      await ok(t, "POST", "/ingest/replay", ADMIN, { stream, seq: 3 }),
    ).toEqual({
      applied: true,
      stream,
      seq: 3,
    });
    expect(await standing(t, A.agent)).toMatchObject({
      version: 9,
      ended: true,
    });
  });

  it("stalls the stream on an agent's chain that throws, rather than ack past it", async () => {
    const t = tenantName("person");
    const stream = { kind: "account" as const, id: A.agent };
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "CREATE TRIGGER refuse_chain BEFORE UPDATE OF chain ON accounts " +
            "BEGIN SELECT RAISE(ABORT, 'no chains'); END",
        );
      },
    );
    const chain: Ingest.StreamEvent = {
      type: "account/chain",
      seq: 3,
      at: 0,
      accountId: A.agent,
      chain: [A.person],
    };
    const res = await call(
      t,
      "POST",
      "/replication/deliver",
      auth("replication"),
      {
        stream,
        events: [chain],
      },
    );
    expect(res.status).toBeGreaterThanOrEqual(500);
    await res.text();
    // Nothing was acked: the sender sends it again, and it applies once it can.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("DROP TRIGGER refuse_chain");
      },
    );
    expect(await deliver(t, stream, [chain])).toEqual({
      acked: 3,
      refused: [],
    });
  });

  describe("a stream stuck before an agent's standing", () => {
    const stream = { kind: "account" as const, id: A.agent };
    const stop: Reach.AgentStop = { at: 5, by: "mona" };
    const unknown = (seq: number): Unreadable => ({
      type: "repo/from-a-newer-deploy",
      seq,
      at: 0,
    });
    const chain: Ingest.StreamEvent = {
      type: "account/chain",
      seq: 3,
      at: 0,
      accountId: A.agent,
      chain: [A.person],
    };
    const post = async (body: object): Promise<number> => {
      const res = await call(
        tenantName("person"),
        "POST",
        "/replication/deliver",
        auth("replication"),
        { stream, ...body },
      );
      await res.text();
      return res.status;
    };

    it("hears one carried past the batch's end, and one behind an event that throws", async () => {
      const t = tenantName("person");
      const sql = (q: string) =>
        runInDurableObject(
          env.TenantDomain.getByName(t),
          (_d: TenantDomain, state: DurableObjectState) => {
            state.storage.sql.exec(q);
          },
        );
      await sql(
        "CREATE TRIGGER refuse_chain BEFORE UPDATE OF chain ON accounts " +
          "BEGIN SELECT RAISE(ABORT, 'no chains'); END",
      );
      expect(
        await post({
          events: [chain, standingEvent(4, A.agent, 4, "live", stop)],
        }),
      ).toBeGreaterThanOrEqual(500);
      expect(await standing(t, A.agent)).toMatchObject({
        version: 4,
        stopped: stop,
      });
      // Revoked since, past what one batch takes.
      expect(
        await post({
          events: [chain],
          ahead: standingEvent(150, A.agent, 9, "ended"),
        }),
      ).toBeGreaterThanOrEqual(500);
      expect(await standing(t, A.agent)).toMatchObject({
        version: 9,
        ended: true,
      });
      await sql("DROP TRIGGER refuse_chain");
    });

    it("ends and stops for good what an end or a stop did, though a newer standing was heard before its turn", async () => {
      const t = tenantName("person");
      const repoId = REPOS.personRepo + 900;
      const row = () =>
        runInDurableObject(
          env.TenantDomain.getByName(t),
          (_d: TenantDomain, state: DurableObjectState) => ({
            held: ReachSql.selectStanding(state.storage.sql, A.agent),
            made: state.storage.sql
              .exec<{ id: number }>(
                "SELECT repo_id AS id FROM agent_made_repos WHERE agent_id = ? AND ended = 0",
                A.agent,
              )
              .toArray()
              .map((r) => r.id),
          }),
        );
      await deliver(t, stream, [standingEvent(3, A.agent, 3)]);
      await deliver(t, { kind: "repo", id: repoId }, [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name: "made",
          ownerId: A.person,
          visibility: "private",
        },
        {
          type: "repo/made",
          seq: 2,
          at: 0,
          repoId,
          makers: [A.agent, A.person],
          cause: null,
        },
      ]);
      expect((await row()).made).toEqual([repoId]);
      // Revoked, then restored: a home stuck before both hears them together.
      const revoked = { ...standingEvent(5, A.agent, 4, "ended"), at: 4_000 };
      const restored = { ...standingEvent(6, A.agent, 5), at: 5_000 };
      await deliver(t, stream, [unknown(4), revoked, restored]);
      expect((await row()).held).toMatchObject({ version: 5, endedAt: null });
      // The end's turn, with its restore still to come: what it made is gone from what it may reach.
      await deliver(t, stream, [{ ...chain, seq: 4 }, revoked]);
      expect(await row()).toMatchObject({
        held: { version: 5, endedAt: 4_000, resumedAt: 4_000 },
        made: [],
      });
      await deliver(t, stream, [restored]);
      expect(await row()).toMatchObject({
        held: { version: 5, endedAt: 4_000, resumedAt: 4_000 },
        made: [],
      });
      expect(await standing(t, A.agent)).toMatchObject({
        version: 5,
        ended: false,
        stopped: null,
      });
      // Stopped, then lifted, the same way: what it had going stays off, and what it has stays its own.
      const stopped = {
        ...standingEvent(8, A.agent, 6, "live", stop),
        at: 6_000,
      };
      const lifted = { ...standingEvent(9, A.agent, 7), at: 7_000 };
      await deliver(t, stream, [unknown(7), stopped, lifted]);
      await deliver(t, stream, [{ ...chain, seq: 7 }, stopped, lifted]);
      expect((await row()).held).toMatchObject({
        version: 7,
        stopped: null,
        stoppedBy: stop.by,
        endedAt: 4_000,
        resumedAt: 6_000,
      });
    });

    it("denies one whose later standing can't be read", async () => {
      const t = tenantName("person");
      await deliver(t, stream, [
        unknown(3),
        { type: "account/standing", seq: 4, at: 0 },
      ]);
      const refused = await call(
        t,
        "GET",
        "/reach/standings/" + String(A.agent),
        repoSvc("authorize"),
      );
      expect(refused.status).toBe(404);
      await refused.text();
    });
  });

  it("keeps the newest standing an agent's home was told, never an older one", async () => {
    const t = tenantName("person");
    await deliver(t, { kind: "account", id: A.agent }, [
      standingEvent(3, A.agent, 7, "ended"),
      standingEvent(4, A.agent, 5),
    ]);
    expect(await standing(t, A.agent)).toEqual({
      accountId: A.agent,
      version: 7,
      ended: true,
      stopped: null,
      stoppedBy: null,
      resumedAt: null,
      retiredAt: null,
    });
  });

  const ANY_NUMBER: unknown = expect.any(Number);

  it("answers a stopped agent on no route, asked by itself or by a Worker for it", async () => {
    const t = tenantName("person");
    const own = async (stopped: boolean): Promise<string> =>
      await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...principal("agent"),
          ...(stopped ? { stopped: { at: 5, by: "mona" } } : {}),
        },
      });
    const through = async (seal: string): Promise<string> =>
      await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose: "reach", on: seal },
      });
    const ask = async (
      method: string,
      path: string,
      seal: string,
    ): Promise<unknown> => {
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        { method, headers: { Authorization: "Bearer " + seal } },
      );
      const text = await res.text();
      return text.startsWith("{")
        ? field(JSON.parse(text) as unknown, "type")
        : undefined;
    };
    const stopped = await own(true);
    const seals = [stopped, await through(stopped)];
    for (const { method, path } of TENANT_ROUTES)
      for (const seal of seals)
        expect(await ask(method, path, seal), method + " " + path).toBe(
          "agent-stopped",
        );
    // Not stopped, the same agent gets past the door.
    const well = await own(false);
    for (const path of ["/reach/members/which", "/reach/teams/which"])
      expect(await ask("POST", path, well), path).not.toBe("agent-stopped");
  });

  it("keeps an agent's stop until it's started again; one it can't read refuses the agent", async () => {
    const t = tenantName("person");
    const stopped = { at: 5, by: "mona" };
    const stream = { kind: "account" as const, id: A.agent };
    await deliver(t, stream, [standingEvent(3, A.agent, 7, "live", stopped)]);
    const held = { accountId: A.agent, ended: false };
    expect(await standing(t, A.agent)).toEqual({
      ...held,
      version: 7,
      stopped,
      stoppedBy: "mona",
      resumedAt: null,
      retiredAt: null,
    });
    const before = Date.now();
    await deliver(t, stream, [standingEvent(4, A.agent, 8)]);
    const again: unknown = await standing(t, A.agent);
    expect(again).toEqual({
      ...held,
      version: 8,
      stopped: null,
      // Whose stop it was is kept: what it had arranged before then ended with it.
      stoppedBy: "mona",
      resumedAt: ANY_NUMBER,
      retiredAt: null,
    });
    // When it began again, which stays as it is while its version goes up otherwise.
    const resumedAt: unknown =
      typeof again === "object" && again !== null
        ? Reflect.get(again, "resumedAt")
        : undefined;
    expect(resumedAt).toBeGreaterThanOrEqual(before);
    const raw = (event: object): Promise<unknown> =>
      ok(t, "POST", "/replication/deliver", auth("replication"), {
        stream,
        events: [event],
      });
    // Something is taken from it, with no stop: still running since then.
    await deliver(t, stream, [standingEvent(5, A.agent, 9)]);
    expect(await standing(t, A.agent)).toEqual({
      ...held,
      version: 9,
      stopped: null,
      stoppedBy: "mona",
      resumedAt,
      retiredAt: null,
    });
    // A stop that can't be read, or that isn't there, refuses the agent.
    const refusedAt = [
      await raw({
        ...standingEvent(6, A.agent, 10),
        stopped: { at: "now" },
      }),
      await raw({ ...standingEvent(7, A.agent, 11), stopped: undefined }),
    ];
    expect(refusedAt).toEqual([
      { acked: 6, refused: [6] },
      { acked: 7, refused: [7] },
    ]);
    expect(
      (
        await call(
          t,
          "GET",
          "/reach/standings/" + String(A.agent),
          repoSvc("authorize"),
        )
      ).status,
    ).toBe(404);
  });

  it("keeps when an agent was retired, unless it was cut off already", async () => {
    const t = tenantName("person");
    const stream = { kind: "account" as const, id: A.agent };
    const retired = (seq: number) => ({
      type: "account/retired" as const,
      seq,
      at: 0,
      accountId: A.agent,
    });
    const before = Date.now();
    // Its session runs on to save its work: stopped, then ended.
    await deliver(t, stream, [
      standingEvent(3, A.agent, 7),
      retired(4),
      standingEvent(5, A.agent, 8, "live", { at: 5, by: "mona" }),
      standingEvent(6, A.agent, 9, "ended"),
    ]);
    const held: unknown = await standing(t, A.agent);
    expect(held).toMatchObject({ version: 9, retiredAt: ANY_NUMBER });
    expect(
      typeof held === "object" && held !== null
        ? Reflect.get(held, "retiredAt")
        : undefined,
    ).toBeGreaterThanOrEqual(before);
    // Revoked after: what it was left to finish is cut off.
    await deliver(t, stream, [
      { type: "account/revoked", seq: 7, at: 0, accountId: A.agent },
      standingEvent(8, A.agent, 10, "ended"),
    ]);
    expect(await standing(t, A.agent)).toMatchObject({
      version: 10,
      retiredAt: null,
    });
  });

  it("keeps a stopped agent's runs cut off when it's retired", async () => {
    const t = tenantName("person");
    await deliver(t, { kind: "account", id: A.agent }, [
      standingEvent(3, A.agent, 7, "live", { at: 5, by: "mona" }),
      { type: "account/retired", seq: 4, at: 0, accountId: A.agent },
      standingEvent(5, A.agent, 8, "ended"),
    ]);
    expect(await standing(t, A.agent)).toMatchObject({
      version: 8,
      retiredAt: null,
    });
  });

  it("changes access from what its page showed: what was left alone stays, what someone else changed is refused", async () => {
    await buildWorld();
    const t = tenantName("person");
    const at =
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent);
    const open = { role: "write", refs: null, paths: null };
    const put = (body: unknown) => call(t, "PUT", at, as("person"), body);
    await ok(t, "PUT", at, as("person"), open);
    // Someone limits it after the page opened.
    const tight = { role: "write", refs: ["refs/heads/agent/*"], paths: null };
    await ok(t, "PUT", at, as("person"), tight);
    // The old page changes only the role: the new limit stays.
    const role = await put({ ...open, role: "maintain", was: open });
    expect(await role.json()).toEqual({ ...tight, role: "maintain" });
    // The old page changes the same limit: refused, and nothing is written.
    const clash = await put({ ...open, refs: ["refs/heads/x"], was: open });
    expect(clash.status).toBe(409);
    expect(await clash.text()).toContain("access-changed");
    const now = { ...tight, role: "maintain" };
    const again = await put({ ...now, was: now });
    expect(await again.json()).toEqual(now);
    // Adding someone who is here already doesn't lift their limits.
    expect((await put({ ...open, was: null })).status).toBe(409);
    // Access taken away since isn't given back.
    await ok(t, "DELETE", at, as("person"));
    expect((await put({ ...now, was: now })).status).toBe(409);
    expect((await put({ ...now, was: null })).status).toBe(200);
  });

  it("answers 404 for an account that isn't an agent homed there", async () => {
    const res = await call(
      tenantName("person"),
      "GET",
      "/reach/standings/" + String(A.person),
      repoSvc("authorize"),
    );
    expect(res.status).toBe(404);
  });

  it("refuses an agent whose home doesn't know it may act, at home and elsewhere (fail closed)", async () => {
    const home = tenantName("person");
    const lost = 2 ** 40 + 9;
    await deliver(home, { kind: "account", id: lost }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: lost,
        login: "mona/lost",
        kind: "Bot",
        name: "lost",
        ownerId: A.person,
      },
    ]);
    const res = await call(
      home,
      "GET",
      "/reach/standings/" + String(lost),
      repoSvc("authorize"),
    );
    expect(res.status).toBe(404);
    await res.text();
    const roleRes = await call(
      tenantName("org"),
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.orgRepo) +
        "&accountId=" +
        String(lost) +
        "&chain=&homeId=" +
        String(A.person),
      repoSvc("authorize"),
    );
    expect(roleRes.status).toBe(403);
    expect(await roleRes.json()).toMatchObject({ type: "no-grant" });
  });

  it("refuses the agent when what's said of it is off its shape, until one that reads", async () => {
    const t = tenantName("person");
    let seq = 3;
    for (const bad of [
      { state: "gone" },
      { state: undefined },
      { stopped: { at: "now" } },
      { given: { role: "root", repos: "all" } },
      {
        given: {
          role: "write",
          repos: Array.from({ length: 101 }, (_, i) => i + 1),
        },
      },
    ]) {
      const answer = await ok(
        t,
        "POST",
        "/replication/deliver",
        auth("replication"),
        {
          stream: { kind: "account", id: A.agent },
          events: [{ ...standingEvent(seq, A.agent, seq + 10), ...bad }],
        },
      );
      expect(answer).toEqual({ acked: seq, refused: [seq] });
      const res = await call(
        t,
        "GET",
        "/reach/standings/" + String(A.agent),
        repoSvc("authorize"),
      );
      expect(res.status, JSON.stringify(bad).slice(0, 60)).toBe(404);
      await res.text();
      seq++;
    }
    await deliver(t, { kind: "account", id: A.agent }, [
      standingEvent(seq, A.agent, seq + 10),
    ]);
    expect(await standing(t, A.agent)).toEqual({
      accountId: A.agent,
      version: seq + 10,
      ended: false,
      stopped: null,
      stoppedBy: null,
      // It could do nothing until this one arrived.
      resumedAt: ANY_NUMBER,
      retiredAt: null,
    });
  });

  it("refuses an agent's old seal and accepts its fresh one, and none once it has ended, at home and elsewhere", async () => {
    // auth raises the version with everything taken from an agent (account/standing on its stream to its
    // home); the fresh seal it mints carries the new one.
    const home = tenantName("person");
    const stream = { kind: "account" as const, id: A.agent };
    await deliver(home, stream, [standingEvent(3, A.agent, 4)]);
    const getAs = async (
      object: string,
      version: number | null,
    ): Promise<Response> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: principal("agent", version),
      });
      return env.TenantDomain.getByName(object).fetch("https://tenant.local/", {
        headers: { Authorization: "Bearer " + seal },
      });
    };
    for (const object of [home, tenantName("org")]) {
      const old = await getAs(object, 3);
      expect(old.status, object + " old seal").toBe(401);
      expect(await old.json()).toMatchObject({ type: "grant-stale" });
      const none = await getAs(object, null);
      expect(none.status, object + " no version").toBe(401);
      await none.text();
      const fresh = await getAs(object, 4);
      expect(fresh.status, object + " fresh seal").toBe(200);
      await fresh.text();
    }
    // And Repo's can() reads the same version through /reach/role.
    const role = (): Promise<unknown> =>
      ok(
        tenantName("org"),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.agent) +
          "&chain=&homeId=" +
          String(A.person),
        repoSvc("authorize"),
      );
    expect(await role()).toMatchObject({ version: 4, ended: false });
    await deliver(home, stream, [
      { type: "account/revoked", seq: 4, at: 0, accountId: A.agent },
      standingEvent(5, A.agent, 5, "ended"),
    ]);
    expect(await role()).toMatchObject({ version: 5, ended: true });
    for (const object of [home, tenantName("org")]) {
      const ended = await getAs(object, 5);
      expect(ended.status, object + " ended").toBe(403);
      await ended.text();
    }
  });

  it("refuses the agent at once while a change auth sealed hasn't reached its home, and waits it out", async () => {
    const home = tenantName("person");
    // auth took something from the agent, at version 4, and seals it; the home still holds version 3.
    // A seal newer than the home's is refused (503, retry after), never served by what stood before, at
    // home and elsewhere alike.
    const getAs = async (object: string): Promise<Response> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: principal("agent", 4),
      });
      return env.TenantDomain.getByName(object).fetch("https://tenant.local/", {
        headers: { Authorization: "Bearer " + seal },
      });
    };
    for (const object of [home, tenantName("org")]) {
      const pending = await getAs(object);
      expect(pending.status, object + " before the delivery").toBe(503);
      expect(Number(pending.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await pending.json()).toMatchObject({ type: "grant-pending" });
    }
    await deliver(home, { kind: "account", id: A.agent }, [
      standingEvent(3, A.agent, 4),
    ]);
    for (const object of [home, tenantName("org")]) {
      const res = await getAs(object);
      expect(res.status, object + " after the delivery").toBe(200);
      await res.text();
    }
  });

  it("accepts an agent nothing was taken from, at version 0", async () => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: principal("orgAgent", 0),
    });
    const res = await env.TenantDomain.getByName(tenantName("org")).fetch(
      "https://tenant.local/",
      {
        headers: { Authorization: "Bearer " + seal },
      },
    );
    expect(res.status).toBe(200);
  });
});

// ---- lists ----

describe("lists", () => {
  beforeEach(async () => {
    await buildWorld();
    // person's Tenant gains three more: two of person's, one of its agent's, created out of
    // name order so the two sorts differ.
    const more = [
      { repoId: 601, name: "Bravo", ownerId: A.person, at: 3000, v: "private" },
      { repoId: 602, name: "alpha", ownerId: A.person, at: 1000, v: "public" },
      {
        repoId: 603,
        name: "charlie",
        ownerId: A.person,
        at: 2000,
        v: "private",
      },
    ] as const;
    for (const r of more)
      await deliver(tenantName("person"), { kind: "repo", id: r.repoId }, [
        {
          type: "repo/created",
          seq: 1,
          at: r.at,
          repoId: r.repoId,
          name: r.name,
          ownerId: r.ownerId,
          visibility: r.v,
        },
      ]);
  });

  type Listed = {
    readonly repos: readonly Record<string, unknown>[];
    readonly next: string | null;
  };

  const isListed = (v: unknown): v is Listed =>
    typeof v === "object" && v !== null && "repos" in v && "next" in v;

  async function list(caller: Caller, query: string): Promise<Listed> {
    const answer = await ok(
      tenantName("person"),
      "GET",
      "/directory/repos?" + query,
      caller,
    );
    if (!isListed(answer)) throw new Error("not a list: " + String(answer));
    return answer;
  }

  /** A list read with a seal of our own making (a chain, a grant version auth has moved to). */
  async function listSealed(sub: Principal, query: string): Promise<Response> {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub,
    });
    return env.TenantDomain.getByName(tenantName("person")).fetch(
      "https://tenant.local/directory/repos?" + query,
      { headers: { Authorization: "Bearer " + seal } },
    );
  }

  const names = (l: Listed): unknown[] => l.repos.map((r) => r["name"]);

  it("drops a deleted repository from the lists, and a restore lists it again as itself", async () => {
    await deliver(tenantName("person"), { kind: "repo", id: 601 }, [
      { type: "repo/deleted", seq: 2, at: 5000, repoId: 601 },
    ]);
    expect(names(await list(as("person"), "limit=100"))).toEqual([
      "alpha",
      "charlie",
      "kiosk",
    ]);
    await deliver(tenantName("person"), { kind: "repo", id: 601 }, [
      {
        type: "repo/created",
        seq: 3,
        at: 9000,
        repoId: 601,
        name: "Bravo",
        ownerId: A.person,
        visibility: "private",
        createdAt: 3000,
      },
    ]);
    const byCreated = await list(as("person"), "sort=created&limit=100");
    const bravo = byCreated.repos.find((r) => r["name"] === "Bravo");
    expect(bravo?.["createdAt"]).toBe(3000);
  });

  it("reads a filtered page in as many rows however many repositories the owner has", async () => {
    const out = await runInDurableObject(
      env.TenantDomain.getByName(tenantName("person")),
      async (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const add = (from: number, to: number): void => {
          for (let i = from; i < to; i++)
            DirectorySql.putRepo(context.sql, {
              repoId: 10_000 + i,
              name: "r" + String(i).padStart(5, "0"),
              ownerId: A.person,
              visibility: i % 2 === 0 ? "private" : "public",
              createdAt: 10_000 + i,
            });
        };
        const exec = context.sql.exec.bind(context.sql);
        const page = async (
          narrow: Pick<Directory.ListReposQuery, "privacy" | "fork">,
        ) => {
          const cursors: ReturnType<SqlStorage["exec"]>[] = [];
          Object.defineProperty(context.sql, "exec", {
            configurable: true,
            value: (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            },
          });
          const answer = await DirectoryOps.listRepos(
            context,
            { kind: "all" },
            {
              ownerId: A.person,
              sort: "name",
              direction: null,
              cursor: null,
              limit: 30,
              ...narrow,
            },
          );
          Reflect.deleteProperty(context.sql, "exec");
          return {
            found: answer.repos.length,
            more: answer.next !== null,
            read: cursors.reduce((n, c) => n + c.rowsRead, 0),
          };
        };
        const both = async () => ({
          // Half of them match; none does, so the scan runs to its most (MAX_SCAN) and says there's more.
          privately: await page({ privacy: "private" }),
          forks: await page({ fork: true }),
        });
        add(0, 2_100);
        const few = await both();
        add(2_100, 2_600);
        return { few, many: await both() };
      },
    );
    expect(out.few.privately).toMatchObject({ found: 30, more: true });
    expect(out.few.forks).toMatchObject({ found: 0, more: true });
    expect(out.many).toEqual(out.few);
  });

  it("orders by name case-insensitively by default, newest first by created, and nothing for an owner with none", async () => {
    expect(names(await list(as("person"), "limit=100"))).toEqual([
      "alpha",
      "Bravo",
      "charlie",
      "kiosk",
    ]);
    expect(names(await list(as("person"), "sort=created&limit=100"))).toEqual([
      "Bravo",
      "charlie",
      "alpha",
      "kiosk",
    ]);
    expect(
      names(await list(as("person"), "sort=created&direction=asc&limit=100")),
    ).toEqual(["kiosk", "alpha", "charlie", "Bravo"]);
    expect(
      names(
        await list(as("person"), "ownerId=" + String(A.person) + "&limit=100"),
      ),
    ).toEqual(["alpha", "Bravo", "charlie", "kiosk"]);
    // An agent owns none: what it makes is its owner's.
    expect(
      names(
        await list(as("person"), "ownerId=" + String(A.agent) + "&limit=100"),
      ),
    ).toEqual([]);
    const first = await list(as("person"), "sort=created&limit=1");
    expect(first.repos[0]).toMatchObject({ name: "Bravo", createdAt: 3000 });
  });

  it("pages by its cursor without repeating or skipping, and refuses a cursor from another list", async () => {
    const seen: unknown[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 4; i++) {
      const page: Listed = await list(
        as("person"),
        "limit=2" +
          (cursor === null ? "" : "&cursor=" + encodeURIComponent(cursor)),
      );
      seen.push(...names(page));
      cursor = page.next;
      if (cursor === null) break;
    }
    expect(seen).toEqual(["alpha", "Bravo", "charlie", "kiosk"]);
    expect(cursor).toBeNull();
    const byName = await list(as("person"), "limit=1");
    expect(byName.next).not.toBeNull();
    const res = await call(
      tenantName("person"),
      "GET",
      "/directory/repos?sort=created&cursor=" +
        encodeURIComponent(byName.next ?? ""),
      as("person"),
    );
    expect(res.status).toBe(400);
    await res.text();
  });

  it("seals a cursor that stops on a row the reader can't see: it resumes, for this list and reader only", async () => {
    // 2,100 private repositories a stranger can't see, after kiosk by name: the scan stops among them.
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("person")),
      (_instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100) " +
            "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) " +
            "SELECT 10000 + i, 'secret-' || printf('%0' || (i % 40 + 1) || 'd', i), ?, 'private', 0, 0 FROM n",
          A.person,
        );
      },
    );
    const first = await list(as("stranger"), "limit=100");
    expect(names(first)).toEqual(["alpha", "kiosk"]);
    const sealed = first.next ?? "";
    expect(sealed).toMatch(/^s1\./);
    // No name or id in the clear: what follows "s1." is ciphertext, where an unanchored id pattern
    // would match by chance about one run in 2,000.
    expect(sealed).not.toMatch(/secret|\.1[01]\d{3}\./);
    const rest = await list(
      as("stranger"),
      "limit=100&cursor=" + encodeURIComponent(sealed),
    );
    expect(rest).toEqual({ repos: [], next: null, count: null });
    // Not another reader's, nor another list's, nor changed.
    const replays: readonly (readonly [Caller, string])[] = [
      [as("person"), "limit=100"],
      [as("stranger"), "limit=100&direction=desc"],
      [as("stranger"), "limit=100&sort=created"],
    ];
    for (const [caller, query] of replays) {
      const res = await call(
        tenantName("person"),
        "GET",
        "/directory/repos?" + query + "&cursor=" + encodeURIComponent(sealed),
        caller,
      );
      expect(res.status).toBe(400);
      await res.text();
    }
    // One character changed, always: the swap reads the character it replaces (reading the last
    // one instead left the cursor unchanged about one run in 64).
    const at = sealed.length - 2;
    const changed =
      sealed.slice(0, at) +
      (sealed.charAt(at) === "A" ? "B" : "A") +
      sealed.slice(at + 1);
    expect(changed).not.toBe(sealed);
    const res = await call(
      tenantName("person"),
      "GET",
      "/directory/repos?limit=100&cursor=" + encodeURIComponent(changed),
      as("stranger"),
    );
    expect(res.status).toBe(400);
    await res.text();
    // One length whatever the hidden name's: a stop on a short name and on a long one.
    const binding: DirectoryCursor.CursorBinding = {
      tenantId: A.person,
      ownerId: null,
      sort: "name",
      direction: "asc",
      reader: "public",
    };
    const short = await DirectoryCursor.sealCursor(
      env.DATA_KEYS,
      binding,
      "name.asc.1.a",
    );
    const long = await DirectoryCursor.sealCursor(
      env.DATA_KEYS,
      binding,
      "name.asc.1." + "a".repeat(100),
    );
    expect(short.length).toBe(long.length);
    expect(sealed.length).toBe(short.length);
  });

  it("gives each entry the reader's role, and a signed-out reader the public ones", async () => {
    const mine = await list(as("person"), "limit=100");
    expect(mine.repos.map((r) => r["role"])).toEqual([
      "admin",
      "admin",
      "admin",
      "admin",
    ]);
    const theirs = await list(as("stranger"), "limit=100");
    expect(theirs.repos).toMatchObject([
      { name: "alpha", role: "read" },
      { name: "kiosk", role: "read" },
    ]);
    const anyone = await list({ kind: "anonymous" }, "limit=100");
    expect(anyone.repos).toMatchObject([
      { name: "alpha", role: null },
      { name: "kiosk", role: null },
    ]);
  });

  it("lists an agent the repositories it holds a role on, bounded by each link of its chain", async () => {
    // Agents hold their owner's repositories by explicit grants.
    for (const id of [601, 603])
      await ok(
        tenantName("person"),
        "PUT",
        "/reach/access/" + String(id) + "/" + String(A.agent),
        as("person"),
        { role: "admin", refs: null, paths: null },
      );
    const listed = async (chain: readonly number[]): Promise<Listed> => {
      const answer: unknown = await (
        await listSealed({ ...principal("agent"), chain }, "limit=100")
      ).json();
      if (!isListed(answer)) throw new Error("not a list");
      return answer;
    };
    expect(names(await listed([]))).toEqual(["Bravo", "charlie"]);
    expect(names(await listed([A.person]))).toEqual(["Bravo", "charlie"]);
    expect(names(await listed([A.stranger]))).toEqual([]);
  });

  it("shows a token that leaves a public repository out, or an agent with no role, at least what a visitor sees on an owner's page", async () => {
    const token = (repos: readonly number[]): Principal => ({
      ...principal("person"),
      token: {
        id: "t-narrow",
        scopes: { metadata: "read" },
        repos,
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    });
    const listed = async (sub: Principal, query: string): Promise<Listed> => {
      const answer: unknown = await (await listSealed(sub, query)).json();
      if (!isListed(answer)) throw new Error("not a list");
      return answer;
    };
    const page = "ownerId=" + String(A.person) + "&limit=100";
    const visitor = await list({ kind: "anonymous" }, page);
    expect(names(visitor)).toEqual(["alpha", "kiosk"]);
    // Bravo is private and named: its own role. The rest are the visitor's entries, no role on them.
    const owners = await listed(token([601]), page);
    expect(names(owners)).toEqual(["alpha", "Bravo", "kiosk"]);
    expect(owners.repos.filter((r) => r["name"] !== "Bravo")).toEqual(
      visitor.repos,
    );
    expect(owners.repos[1]).toMatchObject({ name: "Bravo", role: "admin" });
    // A private one it doesn't name stays out, and its own list is only what it names.
    expect(names(await listed(token([602]), page))).toEqual(["alpha", "kiosk"]);
    expect(names(await listed(token([602]), "limit=100"))).toEqual(["alpha"]);
    // Paged one at a time, the same list.
    const seen: unknown[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 4; i++) {
      const one: Listed = await listed(
        token([601]),
        "ownerId=" +
          String(A.person) +
          "&limit=1" +
          (cursor === null ? "" : "&cursor=" + encodeURIComponent(cursor)),
      );
      seen.push(...names(one));
      cursor = one.next;
      if (cursor === null) break;
    }
    expect(seen).toEqual(["alpha", "Bravo", "kiosk"]);

    // Its owner's agent, given nothing there: the same list, which it reads.
    expect((await listed(principal("agent"), page)).repos).toEqual(
      visitor.repos.map((r) => ({ ...r, role: "read" })),
    );
  });

  it("answers an org's base role with its entity, and null for a person's", async () => {
    expect(await ok(tenantName("org"), "GET", "/", as("person"))).toMatchObject(
      { kind: "Organization", base: "read" },
    );
    expect(
      await ok(tenantName("person"), "GET", "/", as("person")),
    ).toMatchObject({ kind: "User", base: null });
  });

  it("counts a team's members as they join and leave", async () => {
    const o = tenantName("org");
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    expect(team).toMatchObject({ members: 0 });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    for (const id of [A.member, A.person])
      await ok(
        o,
        "PUT",
        "/reach/teams/" + teamId + "/members/" + String(id),
        as("person"),
      );
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    expect(await ok(o, "GET", "/reach/teams", as("member"))).toMatchObject({
      teams: [{ slug: "core", members: 2 }],
    });
    await ok(o, "DELETE", "/reach/members/" + String(A.member), as("member"));
    // Their place counts until the cascade of their leaving deletes it, a page a step from the queue.
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      async (instance: TenantDomain, state: DurableObjectState) => {
        for (let i = 0; i < 20 && going(state); i++) {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        }
      },
    );
    expect(await ok(o, "GET", "/reach/teams", as("person"))).toMatchObject({
      teams: [{ slug: "core", members: 1 }],
    });
  });

  it("shows a repository's teams to its maintainers and admins, and to no one below", async () => {
    const o = tenantName("org");
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    const repo = String(REPOS.orgRepo);
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/grants/" + repo,
      as("person"),
      {
        role: "write",
      },
    );
    const teams = "/reach/repos/" + repo + "/teams";
    const status = async (who: Account): Promise<number> => {
      const r = await call(o, "GET", teams, as(who));
      await r.text();
      return r.status;
    };
    // The member reads it by the base role, then writes: neither manages its people.
    expect(await status("member")).toBe(403);
    const access = "/reach/access/" + repo + "/" + String(A.member);
    await ok(o, "PUT", access, as("person"), { role: "write" });
    expect(await status("member")).toBe(403);
    await ok(o, "PUT", access, as("person"), { role: "maintain" });
    expect(await ok(o, "GET", teams, as("member"))).toMatchObject({
      teams: [{ slug: "core", name: "Core", role: "write" }],
    });
    expect(await status("person")).toBe(200);
    expect(await status("stranger")).toBe(404);
    // Paged by team id: a second team follows the first's page.
    const second = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "docs",
      name: "Docs",
    });
    const secondId = String(Reflect.get(Object(second), "teamId"));
    await ok(
      o,
      "PUT",
      "/reach/teams/" + secondId + "/grants/" + repo,
      as("person"),
      { role: "read" },
    );
    const first = await ok(o, "GET", teams + "?limit=1", as("person"));
    expect(first).toMatchObject({
      teams: [{ slug: "core" }],
      next: Number(teamId),
    });
    expect(
      await ok(o, "GET", teams + "?limit=1&after=" + teamId, as("person")),
    ).toMatchObject({ teams: [{ slug: "docs", role: "read" }] });
  });

  it("filters members by role in the read", async () => {
    const o = tenantName("org");
    expect(
      await ok(o, "GET", "/reach/members?role=owner", as("member")),
    ).toMatchObject({ members: [{ accountId: A.person, role: "owner" }] });
    expect(
      await ok(o, "GET", "/reach/members?role=member", as("member")),
    ).toMatchObject({ members: [{ accountId: A.member, role: "member" }] });
    const bad = await call(o, "GET", "/reach/members?role=admin", as("member"));
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("pages members by login across the whole list, with a login cursor, from logins the directory gives", async () => {
    const o = tenantName("org");
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    // reach/logins fills each member's login in a queued step: run what's queued.
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
    const page = async (
      q: string,
    ): Promise<{ ids: number[]; cursor: unknown }> => {
      const v: unknown = await ok(
        o,
        "GET",
        "/reach/members?sort=login&" + q,
        as("member"),
      );
      const members: unknown = Reflect.get(Object(v), "members");
      if (!Array.isArray(members)) throw new Error("not a members answer");
      return {
        ids: members.map((m): number =>
          Number(Reflect.get(Object(m), "accountId")),
        ),
        cursor: Reflect.get(Object(v), "cursor"),
      };
    };
    // Lisa before mona, whatever their ids or case.
    expect((await page("limit=10")).ids).toEqual([A.member, A.person]);
    const first = await page("limit=1");
    expect(first.ids).toEqual([A.member]);
    expect(typeof first.cursor).toBe("string");
    const second = await page(
      "limit=1&cursor=" + encodeURIComponent(String(first.cursor)),
    );
    // The last page names no next.
    expect(second).toEqual({ ids: [A.person], cursor: null });
    expect((await page("role=owner")).ids).toEqual([A.person]);
    // The step left the next sweep a day on, not a busy loop.
    const due = await runInDurableObject(
      env.TenantDomain.getByName(o),
      (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'reach/logins' AND scheduled > ?",
            Date.now() + 3600_000,
          )
          .one().n,
    );
    expect(due).toBe(1);
    const bad = await call(
      o,
      "GET",
      "/reach/members?sort=login&cursor=nope",
      as("member"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("fills members' logins in a step that walks past none of the Tenant's own agents, however many", async () => {
    // A step's rows beside `n` more agents homed here, once every member's login is filled.
    const step = async (n: number) => {
      const o = tenantName("org");
      const stub = env.TenantDomain.getByName(o);
      await addAccount(env.directory, { id: A.person, login: "mona" });
      await addAccount(env.directory, { id: A.member, login: "Lisa" });
      const due = (agents: boolean) =>
        runInDurableObject(
          stub,
          async (instance: TenantDomain, state: DurableObjectState) => {
            const { sql } = state.storage;
            if (agents)
              for (let i = 0; i < n; i++)
                sql.exec(
                  "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, 'Bot', '', ?, ?)",
                  2 ** 41 + n * 1000 + i,
                  "mona/a" + String(n) + "-" + String(i),
                  A.person,
                  JSON.stringify([A.person]),
                );
            sql.exec("UPDATE actor_queue SET scheduled = 0");
            await instance.alarm();
          },
        );
      await due(true);
      // The next sweep, brought forward, with one member's login stale.
      const rows = await rowsOf(stub, () =>
        runInDurableObject(
          stub,
          async (instance: TenantDomain, state: DurableObjectState) => {
            state.storage.sql.exec(
              "UPDATE logins SET refreshed_at = 0 WHERE account_id = ?",
              A.member,
            );
            state.storage.sql.exec(
              "UPDATE actor_queue SET scheduled = 0 WHERE type = 'reach/logins'",
            );
            await instance.alarm();
          },
        ),
      );
      return rows;
    };
    const few = await step(2);
    const many = await step(120);
    expect(many.read - few.read).toBeLessThanOrEqual(2);
    expect(many.written - few.written).toBeLessThanOrEqual(2);
  });

  it("lists a repository's people by login, each with its sources, trimmed for a reader outside the org", async () => {
    const o = tenantName("org");
    const repo = String(REPOS.orgRepo);
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/grants/" + repo,
      as("person"),
      {
        role: "write",
      },
    );
    // A direct grant: the stranger is outside the org.
    await grantByInvitation(o, REPOS.orgRepo, "stranger", {
      role: "read",
      refs: ["refs/heads/docs/*"],
    });
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
    const people = (who: Account, q = ""): Promise<unknown> =>
      ok(o, "GET", "/reach/people?repoId=" + repo + q, as(who));
    // hubot, lisa, mona: by login, whatever the ids or case.
    expect(await people("member")).toEqual({
      people: [
        {
          accountId: A.stranger,
          role: "read",
          sources: [{ kind: "direct", role: "read" }],
          refs: ["refs/heads/docs/*"],
          paths: null,
          limitedBy: null,
        },
        {
          accountId: A.member,
          role: "write",
          sources: [
            { kind: "team", team: "core", role: "write" },
            { kind: "org", role: "read" },
          ],
          refs: null,
          paths: null,
          limitedBy: null,
        },
        {
          accountId: A.person,
          role: "admin",
          sources: [{ kind: "org", owns: true, role: "admin" }],
          refs: null,
          paths: null,
          limitedBy: null,
        },
        // The org's agent, with "all of" the org's.
        {
          accountId: A.orgAgent,
          role: "admin",
          sources: [{ kind: "all", role: "admin" }],
          refs: null,
          paths: null,
          limitedBy: null,
          maker: A.person,
          person: A.person,
        },
      ],
      shutOut: [],
      next: null,
      trimmed: false,
    });
    // A page at a time, by the cursor.
    const first = await people("member", "&limit=2");
    const next: unknown = Reflect.get(Object(first), "next");
    expect(typeof next).toBe("string");
    expect(
      await people(
        "member",
        "&limit=2&after=" + encodeURIComponent(String(next)),
      ),
    ).toMatchObject({
      people: [{ accountId: A.person }, { accountId: A.orgAgent }],
      next: null,
    });
    // Only direct grants, and only to people outside the org.
    expect(await people("member", "&affiliation=outside")).toMatchObject({
      people: [{ accountId: A.stranger }],
    });
    // The direct list leaves the reader out unless they're on it, so it says where their role comes from.
    for (const [who, you] of [
      [
        "member",
        [
          { kind: "team", team: "core", role: "write" },
          { kind: "org", role: "read" },
        ],
      ],
      ["person", [{ kind: "org", owns: true, role: "admin" }]],
      ["stranger", [{ kind: "direct", role: "read" }]],
    ] as const)
      expect(await people(who, "&affiliation=direct"), who).toMatchObject({
        people: [{ accountId: A.stranger }],
        you,
      });
    // Outside the org and only reading: direct grants alone, and no outside list.
    expect(await people("stranger")).toMatchObject({
      people: [{ accountId: A.stranger }],
      trimmed: true,
    });
    const outside = await call(
      o,
      "GET",
      "/reach/people?repoId=" + repo + "&affiliation=outside",
      as("stranger"),
    );
    expect(outside.status).toBe(403);
    await outside.text();
    const bad = await call(
      o,
      "GET",
      "/reach/people?repoId=" + repo + "&after=nope",
      as("member"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
    // Members' groups: highest role first, and within one people before agents, whatever their logins.
    const byRole = (who: Account, q = ""): Promise<unknown> =>
      ok(o, "GET", "/reach/people/by-role?repoId=" + repo + q, as(who));
    const groups = (a: unknown) =>
      (a as Reach.PeopleByRoleAnswer).groups.map((g) => ({
        role: g.role,
        ids: g.people.map((p) => p.accountId),
        next: g.next,
      }));
    expect(groups(await byRole("member"))).toEqual([
      { role: "admin", ids: [A.person, A.orgAgent], next: null },
      { role: "write", ids: [A.member], next: null },
      { role: "read", ids: [A.stranger], next: null },
    ]);
    // And where the reader's own role comes from, with a group alone too, which may not hold their row.
    expect(await byRole("stranger")).toMatchObject({
      you: [{ kind: "direct", role: "read" }],
    });
    const mine = (await byRole("member")) as Reach.PeopleByRoleAnswer;
    expect(mine.you).toEqual(
      mine.groups.flatMap((g) => g.people).find((p) => p.accountId === A.member)
        ?.sources,
    );
    expect(await byRole("member", "&role=admin")).toMatchObject({
      you: mine.you,
    });
    // A first read of everyone counts each group, shown whole or not; a page after a cursor doesn't.
    const totals = (a: unknown) =>
      (a as Reach.PeopleByRoleAnswer).groups.map((g) => g.total);
    expect(totals(await byRole("member"))).toEqual([2, 1, 1]);
    expect(totals(await byRole("member", "&role=admin&limit=1"))).toEqual([2]);
    // One group alone, a page at a time.
    expect(groups(await byRole("member", "&role=admin&limit=1"))).toMatchObject(
      [{ role: "admin", ids: [A.person] }],
    );
    const firstAdmin = groups(await byRole("member", "&role=admin&limit=1"))[0];
    const after = String(Reflect.get(Object(firstAdmin), "next"));
    expect(
      totals(
        await byRole(
          "member",
          "&role=admin&limit=1&after=" + encodeURIComponent(after),
        ),
      ),
    ).toEqual([2]);
    expect(
      groups(
        await byRole(
          "member",
          "&role=admin&limit=1&after=" + encodeURIComponent(after),
        ),
      ),
    ).toEqual([{ role: "admin", ids: [A.orgAgent], next: null }]);
    // By part of a login, in any case, each still under the role it acts with; and who has a role on everything.
    expect(await byRole("member")).toMatchObject({ everywhere: 1 });
    expect(groups(await byRole("member", "&find=IS"))).toEqual([
      { role: "write", ids: [A.member], next: null },
    ]);
    expect(await byRole("member", "&find=nobody")).toMatchObject({
      groups: [],
      everywhere: 0,
    });
    expect(groups(await byRole("member", "&everywhere=1"))).toEqual([
      { role: "admin", ids: [A.orgAgent], next: null },
    ]);
    // Trimmed as /reach/people is: direct grants alone.
    expect(groups(await byRole("stranger"))).toEqual([
      { role: "read", ids: [A.stranger], next: null },
    ]);
    const badRole = await call(
      o,
      "GET",
      "/reach/people/by-role?repoId=" + repo + "&role=owner",
      as("member"),
    );
    expect(badRole.status).toBe(400);
    await badRole.text();
  });

  it("puts people before agents in Members' order, an agent from either id range", async () => {
    const t = tenantName("org");
    const PERSON = 900_001;
    const NEW_AGENT = 2 ** 30 + 7;
    const OLD_AGENT = 2 ** 40 + 8;
    const order = await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_: TenantDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        seeded(state, () => {
          // Logins that would put either agent first, were it read as a person.
          for (const [id, login] of [
            [PERSON, "zed"],
            [NEW_AGENT, "aaa-new"],
            [OLD_AGENT, "aab-old"],
          ] as const) {
            sql.exec(
              "INSERT INTO access (repo_id, account_id, role, refs, paths) VALUES (?, ?, 'read', NULL, NULL)",
              REPOS.orgRepo,
              id,
            );
            sql.exec(
              "INSERT OR REPLACE INTO logins (account_id, login_lc, holds) VALUES (?, ?, 1)",
              id,
              login,
            );
          }
        });
        return ReachSql.peopleInOrder(
          sql,
          REPOS.orgRepo,
          "direct",
          "none",
          null,
          { find: undefined, everywhere: false },
          10,
        ).filter((k) => [PERSON, NEW_AGENT, OLD_AGENT].includes(k.accountId));
      },
    );
    expect(order).toEqual([
      { agent: 0, login: "zed", accountId: PERSON },
      { agent: 1, login: "aaa-new", accountId: NEW_AGENT },
      { agent: 1, login: "aab-old", accountId: OLD_AGENT },
    ]);
  });

  it("counts who can write to a branch, an agent held by the limits of the one that made it (githost#902)", async () => {
    const o = tenantName("org");
    const LEAD = 2 ** 40 + 21;
    const HELPER = 2 ** 40 + 22;
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        seeded(state, () => {
          for (const [id, name, chain, refs] of [
            [LEAD, "lead", [A.person], ["refs/heads/docs/*"]],
            [HELPER, "helper", [LEAD, A.person], null],
          ] as const) {
            sql.exec(
              "INSERT OR REPLACE INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, 'Bot', '', ?, ?)",
              id,
              name,
              A.org,
              JSON.stringify(chain),
            );
            sql.exec(
              "INSERT OR REPLACE INTO logins (account_id, login_lc, holds) VALUES (?, ?, 1)",
              id,
              name,
            );
            ReachSql.putAccess(
              sql,
              REPOS.orgRepo,
              id,
              { role: "write", refs, paths: null },
              Date.now(),
            );
          }
        });
      },
    );
    const asked = async (q: string): Promise<Reach.PeopleByRoleAnswer> =>
      (await ok(
        o,
        "GET",
        "/reach/people/by-role?repoId=" + String(REPOS.orgRepo) + q,
        as("person"),
      )) as Reach.PeopleByRoleAnswer;
    const ids = (a: Reach.PeopleByRoleAnswer) =>
      a.groups.flatMap((g) => g.people.map((p) => p.accountId));
    const main = "&ref=refs/heads/main";
    const all = await asked("");
    expect(all.writers).toBeUndefined();
    expect(ids(all)).toEqual(expect.arrayContaining([LEAD, HELPER]));
    // helper has no limit of its own: its pushes to main are refused all the same, by lead's.
    const there = await asked(main);
    expect(there.writers?.elsewhere).toBe(2);
    expect(ids(there)).toEqual(ids(all));
    const only = await asked(main + "&writesRef=1");
    expect(only.writers).toEqual(there.writers);
    expect(ids(only)).toHaveLength(there.writers?.ref ?? -1);
    expect(ids(only)).not.toEqual(expect.arrayContaining([LEAD]));
    expect(ids(only)).not.toEqual(expect.arrayContaining([HELPER]));
    expect((await asked("&ref=refs/heads/docs/tides")).writers).toEqual({
      ref: (there.writers?.ref ?? 0) + 2,
      elsewhere: 0,
    });
    // Asked for a name, it wasn't everyone, so nothing is counted.
    expect((await asked(main + "&find=lead")).writers).toBeUndefined();
    // Nor does looking for helper alone hide lead's limit, which still holds it.
    expect(ids(await asked(main + "&writesRef=1&find=helper"))).toEqual([]);
    expect(ids(await asked(main + "&find=helper"))).toEqual([HELPER]);
    // One that's blocked can write nowhere.
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      (_: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          BlocksSql.insert(state.storage.sql, HELPER, A.person, Date.now());
        });
      },
    );
    expect((await asked(main)).writers).toEqual({
      ref: there.writers?.ref,
      elsewhere: 1,
    });
  });

  it("lists the Users by login: where each stands, and the repositories a grant gives more on, filtered for a non-owner", async () => {
    const o = tenantName("org");
    // A second private repository, 503.
    await deliver(o, { kind: "repo", id: 503 }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId: 503,
        name: "annex",
        ownerId: A.org,
        visibility: "private",
      },
    ]);
    // The member writes orgRepo through a team, with no direct grant (design-head's case).
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "write" },
    );
    await grantByInvitation(o, REPOS.orgRepo, "stranger", { role: "read" });
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    // Mona's agent, named as an agent is (mona/…): never among the accounts.
    await env.directory
      .prepare(
        "INSERT OR IGNORE INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, 'bot', 'bot', NULL)",
      )
      .bind(A.agent, A.person)
      .run();
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      async (instance: TenantDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const grant = (repoId: number, who: number, role: Reach.Role): void => {
          seeded(state, () => {
            ReachSql.putAccess(
              sql,
              repoId,
              who,
              {
                role,
                refs: null,
                paths: null,
              },
              Date.now(),
            );
          });
        };
        // The stranger maintains 503, and reads four more (ids this Tenant has no row for).
        grant(503, A.stranger, "maintain");
        for (const repoId of [504, 505, 506, 507])
          grant(repoId, A.stranger, "read");
        // person's agent writes 503 only.
        grant(503, A.agent, "write");
        sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
    const agentRow = {
      accountId: A.agent,
      standing: null,
      all: null,
      repos: [{ repoId: 503, role: "write" }],
      more: false,
    };
    const strangerRow = {
      accountId: A.stranger,
      standing: null,
      all: null,
      repos: [
        { repoId: 503, role: "maintain" },
        { repoId: REPOS.orgRepo, role: "read" },
        { repoId: 504, role: "read" },
        { repoId: 505, role: "read" },
        { repoId: 506, role: "read" },
      ],
      more: true,
    };
    const memberRow = {
      accountId: A.member,
      standing: "member",
      all: "read",
      repos: [{ repoId: REPOS.orgRepo, role: "write" }],
      more: false,
    };
    const ownerRow = {
      accountId: A.person,
      standing: "owner",
      all: "admin",
      repos: [],
      more: false,
    };
    const orgAgentRow = {
      accountId: A.orgAgent,
      standing: "agent",
      all: "admin",
      repos: [],
      more: false,
    };
    // By login: hubot, lisa, mona, the foreign agent (mona's, named as an agent: an account lookup
    // left it unnamed, and first), and the org's own agent, whose login is the Tenant's own copy.
    const whole = [strangerRow, memberRow, ownerRow, agentRow, orgAgentRow];
    expect(await ok(o, "GET", "/reach/users", as("person"))).toEqual({
      users: whole,
      next: null,
    });
    // A page at a time.
    const seen: unknown[] = [];
    let after = "";
    for (let i = 0; i < 10; i++) {
      const page = await ok(
        o,
        "GET",
        "/reach/users?limit=1" +
          (after === "" ? "" : "&after=" + encodeURIComponent(after)),
        as("person"),
      );
      const users: unknown = Reflect.get(Object(page), "users");
      const count = Array.isArray(users) ? users.length : 0;
      for (let k = 0; k < count; k++) seen.push(Reflect.get(Object(users), k));
      const next: unknown = Reflect.get(Object(page), "next");
      if (typeof next !== "string") break;
      after = next;
    }
    expect(seen).toEqual(whole);
    // A member, not an owner, sees only the repositories they can. With no base role, that's
    // orgRepo through the team: 503 and those with no row here go, and so does the agent, whose
    // only one is 503. The member stands with no role on every repository now, and the team's
    // write shows.
    await ok(o, "PUT", "/reach/base", as("person"), { base: null });
    expect(await ok(o, "GET", "/reach/users", as("member"))).toEqual({
      users: [
        {
          ...strangerRow,
          repos: [{ repoId: REPOS.orgRepo, role: "read" }],
          more: false,
        },
        { ...memberRow, all: null },
        ownerRow,
        orgAgentRow,
      ],
      next: null,
    });
    // Owned by the organization, an agent still has only what it was given: without "all of" its
    // repositories, its own row's role and nothing from who owns it.
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      (_: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          state.storage.sql
            .exec(
              "DELETE FROM agent_all WHERE account_id = ? RETURNING account_id",
              A.orgAgent,
            )
            .one();
          ReachSql.putAccess(
            state.storage.sql,
            503,
            A.orgAgent,
            {
              role: "triage",
              refs: null,
              paths: null,
            },
            Date.now(),
          );
        });
      },
    );
    const given = await ok(o, "GET", "/reach/users", as("person"));
    expect(
      (given as Reach.UsersAnswer).users.find(
        (u) => u.accountId === A.orgAgent,
      ),
    ).toEqual({
      ...orgAgentRow,
      all: null,
      repos: [{ repoId: 503, role: "triage" }],
    });
    // The org's own agent is inside too; someone outside isn't, and the list isn't there.
    const byAgent = await call(o, "GET", "/reach/users", as("orgAgent"));
    expect(byAgent.status).toBe(200);
    await byAgent.text();
    const refused = await call(o, "GET", "/reach/users", as("stranger"));
    expect(refused.status).toBe(404);
    await refused.text();
    // A member's own agent is, once an owner makes it a member too (#64).
    await ownedBy(A.agent, A.person);
    onTestFinished(async () => {
      await env.directory.prepare("DELETE FROM id_blocks").run();
    });
    await ok(o, "PUT", "/reach/members/" + String(A.agent), as("person"), {
      role: "member",
    });
    const membersAgent = await call(o, "GET", "/reach/users", as("agent"));
    expect(membersAgent.status).toBe(200);
    await membersAgent.text();
    // On a token for one repository, it reads only that one, and isn't inside.
    const narrowed = await env.TenantDomain.getByName(o).fetch(
      "https://tenant.local/reach/users",
      {
        headers: {
          Authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: {
                ...principal("agent"),
                token: {
                  id: "t-one",
                  scopes: { metadata: "read" },
                  repos: [REPOS.orgRepo],
                  refs: null,
                  paths: null,
                  expiresAt: null,
                  agentsOrg: null,
                },
              },
            })),
        },
      },
    );
    expect(narrowed.status).toBe(404);
    await narrowed.text();
  });

  it("shows a person's repository's people to who reads it, and not to someone reading it only because it's public", async () => {
    const t = tenantName("person");
    const repo = String(REPOS.personRepo);
    expect(
      await ok(t, "GET", "/reach/people?repoId=" + repo, as("person")),
    ).toMatchObject({
      people: [
        { accountId: A.person, role: "admin", sources: [{ kind: "owner" }] },
      ],
      trimmed: false,
    });
    const publicOnly = await call(
      t,
      "GET",
      "/reach/people?repoId=" + repo,
      as("stranger"),
    );
    expect(publicOnly.status).toBe(403);
    await publicOnly.text();
  });

  it("grants a person only by invitation; an existing grant, an org member and the caller's own agent go direct", async () => {
    const o = tenantName("org");
    const access = (id: number) =>
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(id);
    const refused = await call(o, "PUT", access(A.stranger), as("person"), {
      role: "read",
    });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ type: "invite-them" });
    await grantByInvitation(o, REPOS.orgRepo, "stranger", { role: "read" });
    // Theirs now: a change is direct.
    await ok(o, "PUT", access(A.stranger), as("person"), { role: "write" });
    await ok(o, "PUT", access(A.member), as("person"), { role: "maintain" });
    // An agent goes direct only when it's the caller's or the repository owner's: until the
    // directory names person as its owner, it's invited.
    await applyDirectory(env.directory);
    const unknown = await call(o, "PUT", access(A.agent), as("person"), {
      role: "write",
    });
    expect(unknown.status).toBe(422);
    expect(await unknown.json()).toMatchObject({ type: "invite-them" });
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    await ok(o, "PUT", access(A.agent), as("person"), { role: "write" });
    // Withdrawn, the next grant is a new one again.
    await ok(o, "DELETE", access(A.stranger), as("person"));
    const again = await call(o, "PUT", access(A.stranger), as("person"), {
      role: "read",
    });
    expect(again.status).toBe(422);
    await again.text();
  });

  it("carries a repository invitation's ref and path limits to the invitee's home and to the grant", async () => {
    const o = tenantName("org");
    const home = tenantName("stranger");
    const repo = REPOS.orgRepo;
    await ok(home, "POST", "/", auth("construct"), {
      tenantId: A.stranger,
      kind: "User",
      firstOwner: null,
    });
    const invite = (limits: object) =>
      call(o, "POST", "/reach/invitations", as("person"), {
        kind: "repo",
        repoId: repo,
        inviteeId: A.stranger,
        role: "write",
        ...limits,
      });
    // main's limits: a non-empty list of ref patterns; folders or files, no wildcards.
    for (const bad of [
      { refs: [] },
      { refs: ["has space"] },
      { paths: ["docs/*"] },
    ]) {
      const refused = await invite(bad);
      expect(refused.status).toBe(400);
      await refused.text();
    }
    const made = await invite({ refs: ["docs/*"], paths: ["docs/"] });
    expect(made.status).toBe(201);
    const invitation: unknown = await made.json();
    expect(invitation).toMatchObject({
      refs: ["refs/heads/docs/*"],
      paths: ["docs/"],
    });
    const drain = async (name: string): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName(name),
        async (instance: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        },
      );
    };
    await drain(o);
    // The invitee's home holds the limits as sent.
    const held: unknown = Reflect.get(
      Object(await ok(home, "GET", "/views/invitations", as("stranger"))),
      "invitations",
    );
    expect(
      Array.isArray(held)
        ? held.find((i) => Reflect.get(Object(i), "kind") === "repo")
        : undefined,
    ).toMatchObject({
      repoId: repo,
      refs: ["refs/heads/docs/*"],
      paths: ["docs/"],
    });
    // Accepted, the grant takes them on.
    const id = String(Reflect.get(Object(invitation), "inviteId"));
    await ok(o, "POST", "/reach/invitations/" + id + "/accept", as("stranger"));
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await drain(o);
    const people: unknown = Reflect.get(
      Object(
        await ok(
          o,
          "GET",
          "/reach/people?repoId=" + String(repo),
          as("person"),
        ),
      ),
      "people",
    );
    expect(
      Array.isArray(people)
        ? people.find((p) => Reflect.get(Object(p), "accountId") === A.stranger)
        : undefined,
    ).toMatchObject({
      role: "write",
      refs: ["refs/heads/docs/*"],
      paths: ["docs/"],
      limitedBy: null,
    });
  });

  it("says what an agent's owner takes away, as GET /reach/role caps it, with the owner from the directory", async () => {
    const o = tenantName("org");
    const repo = String(REPOS.orgRepo);
    // person's agent, as the directory has it, but owned by the stranger here: outside the org,
    // so this Tenant holds no row for it and asks the directory's id blocks.
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await env.directory.batch([
      env.directory
        .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
        .bind(blockOf(A.agent), A.stranger),
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
        )
        .bind(A.agent, A.stranger),
    ]);
    // Another owner's agent: person invites it, and its owner answers for it.
    const direct = await call(
      o,
      "PUT",
      "/reach/access/" + repo + "/" + String(A.agent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    expect(direct.status).toBe(422);
    expect(await direct.json()).toMatchObject({ type: "invite-them" });
    const made = await ok(o, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.agent,
      role: "write",
    });
    await ok(
      o,
      "POST",
      "/reach/invitations/" +
        String(Reflect.get(Object(made), "inviteId")) +
        "/accept",
      as("stranger"),
    );
    const agentRow = async (): Promise<unknown> => {
      await runInDurableObject(
        env.TenantDomain.getByName(o),
        async (instance: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        },
      );
      const answer = await ok(
        o,
        "GET",
        "/reach/people?repoId=" + repo,
        as("person"),
      );
      const people: unknown = Reflect.get(Object(answer), "people");
      return Array.isArray(people)
        ? people.find((p) => Reflect.get(Object(p), "accountId") === A.agent)
        : undefined;
    };
    // Its owner holds nothing on the private repository: the agent acts with nothing, and the
    // list says so as GET /reach/role and a write do, with who takes it away.
    expect(await agentRow()).toMatchObject({
      role: null,
      sources: [{ kind: "direct", role: "write" }],
      limitedBy: { accountId: A.stranger, role: null },
    });
    // On a public one too, which its owner may read as anybody may: that's no role, and the agent's own is refused.
    const show = (is: "public" | "private") =>
      runInDurableObject(env.TenantDomain.getByName(o), (_i, state) => {
        state.storage.sql.exec(
          "UPDATE repos SET visibility = ? WHERE repo_id = ?",
          is,
          REPOS.orgRepo,
        );
      });
    await show("public");
    expect(await agentRow()).toMatchObject({
      role: null,
      limitedBy: { accountId: A.stranger, role: null },
    });
    await show("private");
    await grantByInvitation(o, REPOS.orgRepo, "stranger", { role: "read" });
    expect(await agentRow()).toMatchObject({
      role: "read",
      limitedBy: { accountId: A.stranger, role: "read" },
    });
    // Its owner as high as its grant: nothing taken away.
    await ok(
      o,
      "PUT",
      "/reach/access/" + repo + "/" + String(A.stranger),
      as("person"),
      {
        role: "maintain",
        refs: null,
        paths: null,
      },
    );
    expect(await agentRow()).toMatchObject({ limitedBy: null });
  });

  it("holds an organization's agent to the member who started it, as GET /reach/role does, and to no one where nobody did (githost#694, #698)", async () => {
    const o = tenantName("org");
    const repo = String(REPOS.orgRepo);
    // An agent of another organization, as the directory has it: this Tenant holds no row for it, nor its chain.
    await addAccount(env.directory, { id: A.stranger, login: "elsewhere" });
    // The directory is the file's: the stranger is a person again for the tests after this one.
    onTestFinished(async () => {
      await env.directory
        .prepare("UPDATE accounts SET type = 'User' WHERE id = ?")
        .bind(A.stranger)
        .run();
    });
    await env.directory.batch([
      env.directory
        .prepare("UPDATE accounts SET type = 'Organization' WHERE id = ?")
        .bind(A.stranger),
      env.directory
        .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
        .bind(blockOf(A.agent), A.stranger),
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
        )
        .bind(A.agent, A.stranger),
    ]);
    const made = await ok(o, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.agent,
      role: "write",
    });
    await ok(
      o,
      "POST",
      "/reach/invitations/" +
        String(Reflect.get(Object(made), "inviteId")) +
        "/accept",
      as("stranger"),
    );
    const row = async (): Promise<unknown> => {
      const answer = await ok(
        o,
        "GET",
        "/reach/people?repoId=" + repo,
        as("person"),
      );
      const people: unknown = Reflect.get(Object(answer), "people");
      return Array.isArray(people)
        ? people.find((p) => Reflect.get(Object(p), "accountId") === A.agent)
        : undefined;
    };
    // The organization has no role here, and takes nothing away: the agent writes, as its requests do.
    expect(await row()).toMatchObject({
      role: "write",
      sources: [{ kind: "direct", role: "write" }],
      limitedBy: null,
    });
    // One a member of that organization started is held to them, though nothing in this Tenant names them: with no
    // role on a private repository they leave it none, as its own requests find (githost#698).
    const STARTER = 88_123;
    await addAccount(env.directory, { id: STARTER, login: "starter" });
    onTestFinished(async () => {
      await env.directory
        .prepare("UPDATE agents SET maker_id = NULL WHERE id = ?")
        .bind(A.agent)
        .run();
    });
    await env.directory
      .prepare("UPDATE agents SET maker_id = ? WHERE id = ?")
      .bind(STARTER, A.agent)
      .run();
    expect(await row()).toMatchObject({
      role: null,
      sources: [{ kind: "direct", role: "write" }],
      person: STARTER,
      limitedBy: { accountId: STARTER, role: null },
    });
  });

  it("tells an agent its own role changed, waking it only when someone above it gave it, and its person when somebody else did (githost#674)", async () => {
    const o = tenantName("org");
    // Kept from the drain, so each change's message is read as it was queued.
    const told = vi.spyOn(ReachAgentToldOps, "tell").mockResolvedValue();
    try {
      const access =
        "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent);
      const put = (role: string) =>
        ok(o, "PUT", access, as("person"), { role, refs: null, paths: null });
      const sent = () =>
        runInDurableObject(
          env.TenantDomain.getByName(o),
          async (instance: TenantDomain, state: DurableObjectState) => {
            const { sql } = state.storage;
            const messages = sql
              .exec<{ payload: string }>(
                "SELECT payload FROM actor_queue WHERE type = 'told/agent-role'",
              )
              .toArray()
              .map(
                (r) =>
                  JSON.parse(r.payload) as ReachAgentToldOps.AgentRoleMessage,
              );
            sql.exec("DELETE FROM actor_queue WHERE type = 'told/agent-role'");
            const context = instance.context;
            if (context === undefined) throw new Error("no context");
            return messages.map((m) => ({
              m,
              lines: ReachAgentToldOps.deliveriesOf(context, m).map((l) => ({
                to: l.to,
                title: l.delivery.subject.title,
                reach: l.delivery.reach ?? null,
                repo: l.delivery.repo?.repoId ?? null,
                reason: l.delivery.reason,
                yours: l.delivery.yours === true,
              })),
            }));
          },
        );
      await sent();
      // Given by its own person, who is above it: it's asked to look now, and nobody else is told.
      await put("write");
      const given = await sent();
      expect(given).toHaveLength(1);
      expect(given[0]?.m).toMatchObject({
        repoId: REPOS.orgRepo,
        accountId: A.orgAgent,
        from: null,
        to: "write",
        by: A.person,
      });
      expect(given[0]?.lines.map((l) => [l.to, l.reach])).toEqual([
        [A.orgAgent, "now"],
      ]);
      // It names the repository, so the Inbox shows it only to a reader who may read there (githost#674).
      expect(given[0]?.lines[0]?.repo).toBe(REPOS.orgRepo);
      // Its own role: the Inbox lets it through without asking whether it reads there (githost#686).
      expect(given[0]?.lines[0]?.reason).toBe("role");
      // A role somewhere new isn't news of what it has: from somebody its person blocks, it doesn't arrive (githost#1176).
      expect(given[0]?.lines[0]?.yours).toBe(false);
      expect(given[0]?.lines[0]?.title).toMatch(
        / gave you Write in [^/]+\/[^/]+, so you can now push and merge pull requests there\.$/,
      );
      // The same role again is no change: nobody hears it.
      await put("write");
      expect(await sent()).toEqual([]);
      // Lowered, even by its person: it reads of it at its next turn, and nothing wakes.
      await put("read");
      const lowered = await sent();
      expect(lowered[0]?.lines.map((l) => [l.to, l.reach])).toEqual([
        [A.orgAgent, "send"],
      ]);
      // Its own role changed: it hears, whoever did it.
      expect(lowered[0]?.lines[0]?.yours).toBe(true);
      expect(lowered[0]?.lines[0]?.title).toMatch(
        / lowered you to Read in .+, so you can now only read and comment there\.$/,
      );
      // Taken away: the same.
      await ok(o, "DELETE", access, as("person"));
      const taken = await sent();
      expect(taken[0]?.m).toMatchObject({ from: "read", to: null });
      expect(taken[0]?.lines.map((l) => [l.to, l.reach])).toEqual([
        [A.orgAgent, "send"],
      ]);
      expect(taken[0]?.lines[0]?.title).toMatch(
        / removed your role in [^ ]+, so you can't change anything there anymore\.$/,
      );
      // Still named, and still its own role's, so it reaches an agent that no longer reads there.
      expect(taken[0]?.lines[0]).toMatchObject({
        repo: REPOS.orgRepo,
        reason: "role",
      });
      // "All of" the owner's repositories taken is one line, with no repository.
      await ok(
        o,
        "DELETE",
        "/reach/agents/" + String(A.orgAgent) + "/all",
        as("person"),
      );
      const all = await sent();
      expect(all).toHaveLength(1);
      expect(all[0]?.m).toMatchObject({
        repoId: null,
        from: "admin",
        to: null,
      });
      expect(all[0]?.lines[0]?.repo).toBeNull();
      expect(all[0]?.lines[0]?.title).toMatch(
        / removed your role in all of .+'s repositories, so you can't change anything there anymore\.$/,
      );
      // Given by somebody else (an administrator who isn't above it): it waits for its next turn, and its
      // person is told, by the agent's name.
      await runInDurableObject(
        env.TenantDomain.getByName(o),
        async (instance: TenantDomain) => {
          const context = instance.context;
          if (context === undefined) throw new Error("no context");
          const lines = ReachAgentToldOps.deliveriesOf(context, {
            type: "told/agent-role",
            repoId: REPOS.orgRepo,
            accountId: A.orgAgent,
            from: null,
            to: "write",
            by: A.member,
            at: 1,
          });
          expect(lines.map((l) => [l.to, l.delivery.reach ?? null])).toEqual([
            [A.orgAgent, "send"],
            [A.person, null],
          ]);
          expect(lines[1]?.delivery.subject.title).toMatch(
            / gave [^ ]+ Write in .+, so it can now push and merge pull requests there\.$/,
          );
          expect(lines[1]?.delivery.subject.title).not.toMatch(/ you /);
          // The person's is held from them where they can't read the repository; the agent's isn't.
          expect(lines.map((l) => l.delivery.reason)).toEqual([
            "role",
            "account",
          ]);
        },
      );
      expect(told).not.toHaveBeenCalled();
    } finally {
      told.mockRestore();
    }
  });

  it("names who changed an agent's role when the organization keeps no name of them, and tells another owner's agent and its person (githost#674)", async () => {
    // A member, and another owner's agent: the organization's own table has neither.
    const GUEST = 2 ** 40 + 77;
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?1, ?2, 'guest', 'guest', ?2)",
      )
      .bind(GUEST, A.stranger)
      .run();
    const delivered = vi.spyOn(InboxClient, "deliver").mockResolvedValue();
    try {
      const told = async (accountId: number, by: number) => {
        delivered.mockClear();
        await runInDurableObject(
          env.TenantDomain.getByName(tenantName("org")),
          async (instance: TenantDomain) => {
            const context = instance.initContext(directoryReads(env.directory));
            if (context === undefined) throw new Error("no context");
            await ReachAgentToldOps.tell(context, {
              type: "told/agent-role",
              repoId: REPOS.orgRepo,
              accountId,
              from: null,
              to: "write",
              by,
              at: 1,
            });
          },
        );
        return delivered.mock.calls.map(([, to, line]) => ({
          to: to.accountId,
          title: line.subject.title,
          reach: line.reach ?? null,
        }));
      };
      const own = await told(A.orgAgent, A.member);
      expect(own.map((l) => l.to)).toEqual([A.orgAgent, A.person]);
      for (const line of own) expect(line.title).toMatch(/^Lisa gave /);
      // Another owner's agent: its person hears of it too, by the agent's name.
      const guest = await told(GUEST, A.member);
      expect(guest.map((l) => [l.to, l.reach])).toEqual([
        [GUEST, "send"],
        [A.stranger, null],
      ]);
      expect(guest[0]?.title).toMatch(/^Lisa gave you Write in /);
      expect(guest[1]?.title).toMatch(/^Lisa gave guest Write in /);
      // Given by its own person, who is above it: it looks now, and nobody else is told.
      const byItsOwn = await told(GUEST, A.stranger);
      expect(byItsOwn.map((l) => [l.to, l.reach])).toEqual([[GUEST, "now"]]);
      expect(byItsOwn[0]?.title).toMatch(/^hubot gave you Write in /);
    } finally {
      delivered.mockRestore();
    }
  });

  it("says who gets access back with a deleted repository, to its owners alone, as the grants hold now", async () => {
    const o = tenantName("org");
    const repo = String(REPOS.orgRepo);
    const at = "/reach/repos/" + repo + "/returning";
    const access = "/reach/access/" + repo + "/";
    await grantByInvitation(o, REPOS.orgRepo, "stranger", { role: "maintain" });
    await ok(o, "PUT", access + String(A.orgAgent), as("person"), {
      role: "write",
      refs: null,
      paths: null,
    });
    // One that's there has nothing to come back: its People page says who has access.
    expect((await call(o, "GET", at, as("person"))).status).toBe(404);
    await deliver(o, { kind: "repo", id: REPOS.orgRepo }, [
      { type: "repo/deleted", seq: 2, at: 1, repoId: REPOS.orgRepo },
    ]);
    const answer = await ok(o, "GET", at, as("person"));
    expect(answer).toMatchObject({
      accounts: [
        { accountId: A.stranger, role: "maintain" },
        { accountId: A.orgAgent, role: "write" },
      ],
      more: false,
    });
    expect(Reflect.get(Object(answer), "base")).toBe("read");
    // Whoever had a role there still hears nothing of it while it's deleted, nor does another member.
    expect((await call(o, "GET", at, as("stranger"))).status).toBe(404);
    expect((await call(o, "GET", at, as("member"))).status).toBe(403);
    // What was taken away since isn't said to come back.
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      (_i: unknown, state: DurableObjectState) =>
        seeded(state, () => {
          state.storage.sql.exec(
            "DELETE FROM access WHERE account_id = ?",
            A.orgAgent,
          );
        }),
    );
    expect(await ok(o, "GET", at, as("person"))).toMatchObject({
      accounts: [{ accountId: A.stranger, role: "maintain" }],
    });
  });

  it("says a returning agent's role as its person's holds it, and never less where its person isn't known", async () => {
    const o = tenantName("org");
    const at = "/reach/repos/" + String(REPOS.orgRepo) + "/returning";
    const STARTER = 88_124;
    const run = (query: string, ...bindings: (string | number)[]) =>
      runInDurableObject(
        env.TenantDomain.getByName(o),
        (_i: unknown, state: DurableObjectState) =>
          seeded(state, () => {
            state.storage.sql.exec(query, ...bindings);
          }),
      );
    // Another person's organization's agent, which a member of that organization started.
    await addAccount(env.directory, { id: A.stranger, login: "elsewhere" });
    await addAccount(env.directory, { id: STARTER, login: "starter-two" });
    onTestFinished(async () => {
      await env.directory.batch([
        env.directory
          .prepare("UPDATE accounts SET type = 'User' WHERE id = ?")
          .bind(A.stranger),
        env.directory.prepare("DELETE FROM agents WHERE id = ?").bind(A.agent),
      ]);
    });
    await env.directory.batch([
      env.directory
        .prepare("UPDATE accounts SET type = 'Organization' WHERE id = ?")
        .bind(A.stranger),
      env.directory
        .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
        .bind(blockOf(A.agent), A.stranger),
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, 'scout', 'scout', ?)",
        )
        .bind(A.agent, A.stranger, STARTER),
    ]);
    const invite = (inviteeId: number, role: string) =>
      ok(o, "POST", "/reach/invitations", as("person"), {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId,
        role,
      });
    const accept = (made: unknown, who: Account) =>
      ok(
        o,
        "POST",
        "/reach/invitations/" +
          String(Reflect.get(Object(made), "inviteId")) +
          "/accept",
        as(who),
      );
    await accept(await invite(A.agent, "write"), "stranger");
    const waiting = await invite(STARTER, "read");
    await deliver(o, { kind: "repo", id: REPOS.orgRepo }, [
      { type: "repo/deleted", seq: 2, at: 1, repoId: REPOS.orgRepo },
    ]);
    const roleOf = async (): Promise<unknown> => {
      const answer = await ok(o, "GET", at, as("person"));
      const accounts: unknown = Reflect.get(Object(answer), "accounts");
      const row: unknown = Array.isArray(accounts)
        ? accounts.find((a) => Reflect.get(Object(a), "accountId") === A.agent)
        : undefined;
      return Reflect.get(Object(row), "role");
    };
    // Its person has no role there, only an invitation still open, which is counted: so it has none.
    expect(await roleOf()).toBeUndefined();
    expect(await ok(o, "GET", at, as("person"))).toMatchObject({ invited: 1 });
    // With Read, its person holds it to Read.
    await run(
      "UPDATE invitations SET expires_at = 1 WHERE invite_id = ?",
      Number(Reflect.get(Object(waiting), "inviteId")),
    );
    await run(
      "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'read')",
      REPOS.orgRepo,
      STARTER,
    );
    expect(await roleOf()).toBe("read");
    expect(await ok(o, "GET", at, as("person"))).toMatchObject({ invited: 0 });
    // Before the directory has the agent, nobody here can say whom it acts for: it's said at its own role.
    await env.directory
      .prepare("DELETE FROM agents WHERE id = ?")
      .bind(A.agent)
      .run();
    expect(await roleOf()).toBe("write");
  });

  describe("tells a person what somebody else changed of what they may do (githost#1175)", () => {
    /**
     * What `object`'s people are told next, each as its line now says it: the news, and what it settles. Kept from the
     * drain by `held`.
     */
    const sent = async (object: string) =>
      await runInDurableObject(
        env.TenantDomain.getByName(object),
        async (instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const messages = sql
            .exec<{ payload: string }>(
              "SELECT payload FROM actor_queue WHERE type = 'told/person'",
            )
            .toArray()
            .map(
              (r) => JSON.parse(r.payload) as ReachPersonToldOps.PersonMessage,
            );
          sql.exec("DELETE FROM actor_queue WHERE type = 'told/person'");
          const context = instance.initContext(directoryReads(env.directory));
          if (context === undefined) throw new Error("no context");
          const out = [];
          for (const m of messages) {
            const by = await ReachAgentToldOps.doerOf(context, m.by);
            for (const d of ReachPersonToldOps.deliveriesOf(context, m, by))
              out.push({
                to: m.accountId,
                title: d.subject.title,
                path: new URL(d.subject.url).pathname,
                id: d.subject.id,
                repo: d.repo?.repoId ?? null,
                reason: d.reason,
                reach: d.reach,
                settled: d.settled === true,
                yours: d.yours === true,
                actor: d.actor?.accountId ?? null,
              });
          }
          return out;
        },
      );
    const lines = async (object: string) =>
      (await sent(object)).filter((l) => !l.settled);
    const held = async (test: () => Promise<void>): Promise<void> => {
      const told = vi.spyOn(ReachPersonToldOps, "tell").mockResolvedValue();
      try {
        await test();
      } finally {
        told.mockRestore();
      }
    };

    it("of a role on a repository, and names a private one only to somebody who can still read it", () =>
      held(async () => {
        const o = tenantName("person");
        const repo = REPOS.personRepo;
        const visibility = (to: "public" | "private") =>
          runInDurableObject(
            env.TenantDomain.getByName(o),
            (_: TenantDomain, { storage }: DurableObjectState) => {
              const was = storage.sql
                .exec<{ readonly visibility: "public" | "private" }>(
                  "SELECT visibility FROM repos WHERE repo_id = ?",
                  repo,
                )
                .one().visibility;
              storage.sql.exec(
                "UPDATE repos SET visibility = ? WHERE repo_id = ?",
                to,
                repo,
              );
              return was;
            },
          );
        const was = await visibility("private");
        await grantByInvitation(o, repo, "stranger", { role: "read" });
        // They accepted it themselves.
        expect(await lines(o)).toEqual([]);
        const at = "/reach/access/" + String(repo) + "/" + String(A.stranger);
        const put = (role: string) =>
          ok(o, "PUT", at, as("person"), { role, refs: null, paths: null });
        await put("write");
        const raised = await lines(o);
        expect(raised).toMatchObject([
          {
            to: A.stranger,
            id: "access",
            repo,
            reason: "access",
            reach: "list",
            // They had a role there, so they hear of it whoever changed it (githost#1176).
            yours: true,
          },
        ]);
        expect(raised[0]?.title).toMatch(
          /^\S+ gave you Write in \S+\/\S+, so you can now push and merge pull requests there\.$/,
        );
        await put("write");
        expect(await lines(o)).toEqual([]);
        await put("read");
        expect((await lines(o))[0]?.title).toMatch(
          / lowered you to Read in \S+, so you can now only read and comment there\.$/,
        );
        // Given and taken back before it's sent is never announced as given.
        await put("write");
        await put("read");
        const net = await lines(o);
        expect(net).toHaveLength(1);
        expect(net[0]?.title).toMatch(/ lowered you to Read in /);
        const name = raised[0]?.path.split("/")[2] ?? "";
        expect(name).not.toBe("");
        await ok(o, "DELETE", at, as("person"));
        const removed = await lines(o);
        expect(removed).toMatchObject([{ to: A.stranger, repo: null }]);
        expect(removed[0]?.id).toMatch(/^access-repo-/);
        expect(removed[0]?.title).toMatch(
          /^(\S+) removed you from a private repository of \S+'s\. If you still need it, ask \1\.$/,
        );
        expect(JSON.stringify(removed)).not.toContain(name);
        // Back by accepting an invitation, which is no news to them: the line that said they were removed is settled,
        // whoever removed them, and still doesn't name it.
        await grantByInvitation(o, repo, "stranger", { role: "read" });
        const back = await sent(o);
        expect(back).toMatchObject([
          { to: A.stranger, id: removed[0]?.id, settled: true, actor: null },
        ]);
        expect(JSON.stringify(back)).not.toContain(name);
        // Anybody can read a public one, so there the line can name it.
        await visibility("public");
        await ok(o, "DELETE", at, as("person"));
        expect(await lines(o)).toMatchObject([
          { repo, title: expect.stringContaining(name) as unknown },
        ]);
        await visibility(was);
      }));

    it("of a team, without its name, and of being made an owner or removed", () =>
      held(async () => {
        const o = tenantName("org");
        const team = await ok(o, "POST", "/reach/teams", as("person"), {
          slug: "secret-merger",
          name: "Secret merger",
        });
        const teamId = String(Reflect.get(Object(team), "teamId"));
        const member = "/reach/members/" + String(A.member);
        const place = "/reach/teams/" + teamId + "/members/" + String(A.member);
        // A deleted repository keeps its team's grants, and the team opens it no more.
        await runInDurableObject(
          env.TenantDomain.getByName(o),
          (_: TenantDomain, state: DurableObjectState) => {
            seeded(state, () => {
              state.storage.sql.exec(
                "INSERT INTO team_grants (repo_id, team_id, role) VALUES (99999999, ?, 'read')",
                Number(teamId),
              );
            });
          },
        );
        // A team's own repositories tell nobody on it.
        await ok(
          o,
          "PUT",
          "/reach/teams/" + teamId + "/grants/" + String(REPOS.orgRepo),
          as("person"),
          { role: "write" },
        );
        expect(await lines(o)).toEqual([]);
        const told: { readonly title: string }[] = [];
        const next = async () => {
          const [line, ...more] = await lines(o);
          expect(more).toEqual([]);
          if (line === undefined) throw new Error("nobody was told");
          expect(line).toMatchObject({
            to: A.member,
            repo: null,
            reason: "access",
            reach: "list",
          });
          told.push(line);
          return line;
        };
        await ok(o, "PUT", place, as("person"));
        const put = await next();
        expect(put.title).toMatch(
          / put you on a team of \S+'s, which opens 1 repository\.$/,
        );
        expect(put.path).toMatch(new RegExp("/teams/id/" + teamId + "$"));
        await ok(o, "PUT", place, as("person"), { role: "maintainer" });
        expect((await next()).title).toMatch(
          / made you a maintainer of a team of \S+'s, so you can now add and remove its people\.$/,
        );
        await ok(o, "DELETE", place, as("person"));
        expect((await next()).title).toMatch(
          /^(\S+) took you off a team of \S+'s\. If you still need it, ask \1\.$/,
        );
        await ok(o, "PUT", member, as("person"), { role: "owner" });
        expect((await next()).title).toMatch(
          / made you an owner of \S+, so you can now manage its people, teams and settings\.$/,
        );
        await ok(o, "PUT", member, as("person"), { role: "member" });
        expect((await next()).title).toMatch(
          / made you a member of \S+ again, so you can no longer manage /,
        );
        await ok(o, "DELETE", member, as("person"));
        expect((await next()).title).toMatch(
          /^(\S+) removed you from \S+\. If you still need it, ask \1\.$/,
        );
        expect(JSON.stringify(told)).not.toMatch(/merger/i);
        // Invited back, and accepted: the line that said they were removed says so no more.
        const again = await ok(o, "PUT", member, as("person"), {
          role: "member",
        });
        expect(again).toMatchObject({ state: "pending" });
        const invited = await runInDurableObject(
          env.TenantDomain.getByName(o),
          (_: TenantDomain, state: DurableObjectState) =>
            state.storage.sql
              .exec<{ readonly id: number }>(
                "SELECT invite_id AS id FROM invitations WHERE kind = 'org' AND invitee_id = ?",
                A.member,
              )
              .one().id,
        );
        await ok(
          o,
          "POST",
          "/reach/invitations/" + String(invited) + "/accept",
          as("member"),
        );
        expect(await sent(o)).toMatchObject([
          { to: A.member, settled: true, id: "access-org-" + String(A.org) },
        ]);
        await ok(o, "DELETE", "/reach/teams/" + teamId, as("person"));
      }));

    it("of being made a member by an administrator, but not an owner, which every owner hears another way", () =>
      held(async () => {
        const o = tenantName("org");
        const at = "/reach/by-admin/members/" + String(A.stranger);
        await ok(o, "PUT", at, ADMIN, { role: "member" });
        const told = await lines(o);
        expect(told.map((l) => l.to)).toEqual([A.stranger]);
        expect(told[0]?.title).toMatch(/ made you a member of \S+\.$/);
        // Somewhere new to them: not from somebody they block.
        expect(told[0]?.yours).toBe(false);
        await ok(o, "PUT", at, ADMIN, { role: "owner" });
        expect(await sent(o)).toEqual([]);
        const removal = "/reach/members/" + String(A.stranger);
        await ok(o, "DELETE", removal, as("person"));
        const removed = await lines(o);
        expect(removed[0]?.title).toMatch(/ removed you from /);
        // Made an owner once they'd been removed: nothing twice, and the line that said so is settled.
        await ok(o, "PUT", at, ADMIN, { role: "owner" });
        expect(await sent(o)).toMatchObject([
          { to: A.stranger, id: removed[0]?.id, settled: true, actor: null },
        ]);
        await ok(o, "DELETE", removal, as("person"));
        await sent(o);
      }));

    it("within the rows its message declares, on a team that opens more repositories than it counts", () =>
      held(async () => {
        const o = tenantName("org");
        const team = await ok(o, "POST", "/reach/teams", as("person"), {
          slug: "many",
          name: "Many",
        });
        const teamId = Number(Reflect.get(Object(team), "teamId"));
        const place =
          "/reach/teams/" + String(teamId) + "/members/" + String(A.member);
        const FIRST = 88_000_000;
        await runInDurableObject(
          env.TenantDomain.getByName(o),
          (_: TenantDomain, state: DurableObjectState) => {
            const { sql } = state.storage;
            seeded(state, () => {
              for (let i = 0; i < ReachPersonToldOps.COUNTED + 5; i++) {
                sql.exec(
                  "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (?1, 'many-' || ?1, ?2, 'private')",
                  FIRST + i,
                  A.org,
                );
                sql.exec(
                  "INSERT INTO team_grants (repo_id, team_id, role) VALUES (?, ?, 'read')",
                  FIRST + i,
                  teamId,
                );
              }
            });
          },
        );
        await ok(o, "PUT", place, as("person"));
        const used = { read: 0, title: "" };
        const rows = await runInDurableObject(
          env.TenantDomain.getByName(o),
          async (instance: TenantDomain, { storage }: DurableObjectState) => {
            const context = instance.initContext(directoryReads(env.directory));
            if (context === undefined) throw new Error("no context");
            const by = await ReachAgentToldOps.doerOf(context, A.person);
            return rowsIn(
              storage.sql,
              () => {
                used.title =
                  ReachPersonToldOps.deliveriesOf(
                    context,
                    {
                      type: "told/person",
                      accountId: A.member,
                      changed: { kind: "team", teamId, from: null },
                      by: A.person,
                      at: 1,
                    },
                    by,
                  )[0]?.subject.title ?? "";
                return Promise.resolve();
              },
              true,
            );
          },
        );
        expect(used.title).toMatch(
          /, which opens more than 20 repositories\.$/,
        );
        console.log("told/person, a large team: " + JSON.stringify(rows));
        // The queue's own rows and whoever did it are read besides.
        expect(rows.read).toBeLessThanOrEqual(
          (TenantMessages.policies["told/person"].rows?.read ?? 0) - 10,
        );
        await runInDurableObject(
          env.TenantDomain.getByName(o),
          (_: TenantDomain, state: DurableObjectState) => {
            const { sql } = state.storage;
            seeded(state, () => {
              sql.exec("DELETE FROM team_grants WHERE team_id = ?", teamId);
              sql.exec("DELETE FROM repos WHERE repo_id >= ?", FIRST);
            });
          },
        );
        await ok(o, "DELETE", "/reach/teams/" + String(teamId), as("person"));
        await lines(o);
      }));

    it("of nothing they did themselves, and of no block", () =>
      held(async () => {
        const o = tenantName("person");
        await grantByInvitation(o, REPOS.personRepo, "stranger", {
          role: "read",
        });
        await ok(
          o,
          "DELETE",
          "/reach/access/" +
            String(REPOS.personRepo) +
            "/" +
            String(A.stranger),
          as("stranger"),
        );
        await ok(o, "PUT", "/blocks/" + String(A.stranger), as("person"));
        expect(await lines(o)).toEqual([]);
        await ok(o, "DELETE", "/blocks/" + String(A.stranger), as("person"));
      }));
  });

  it("sends an invitation's notice in a lane of its own, and one waiting under the older name too", async () => {
    const o = tenantName("org");
    const told = vi
      .spyOn(ReachInvitedOps, "tell")
      .mockRejectedValue(new Error("no answer"));
    try {
      await ok(o, "POST", "/reach/invitations", as("person"), {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId: A.agent,
        role: "read",
        refs: null,
        paths: null,
      });
      await runInDurableObject(
        env.TenantDomain.getByName(o),
        async (instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const waiting = (type: string) =>
            sql
              .exec<{ heldUntil: number | null }>(
                "SELECT heldUntil FROM actor_queue WHERE type = ?",
                type,
              )
              .toArray();
          const held = () =>
            waiting("told/invited").some((r) => r.heldUntil !== null);
          sql.exec("UPDATE actor_queue SET scheduled = 0");
          for (let i = 0; i < 5 && !held(); i++) await instance.alarm();
          expect(held()).toBe(true);
          // It waits out its backoff, and other work still runs.
          QueueSql.enqueue(
            sql,
            { type: "reach/forget" },
            { priority: Queue.PRIORITY_FOREGROUND, scheduled: 0 },
          );
          await instance.alarm();
          expect(waiting("reach/forget")).toEqual([]);
          expect(held()).toBe(true);
        },
      );
    } finally {
      told.mockRestore();
    }
  });

  it("gives up on a queued call that doesn't answer, as a failure to try again", async () => {
    await expect(within(new Promise(() => {}), 5)).rejects.toMatchObject({
      status: 504,
    });
    await expect(within(Promise.resolve("told"), 5)).resolves.toBe("told");
  });

  it("tells the repository of each direct grant given, changed and withdrawn, and not of a limit alone", async () => {
    const o = tenantName("org");
    const path =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent);
    const told = () =>
      runInDurableObject(
        env.TenantDomain.getByName(o),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ payload: string }>(
              "DELETE FROM actor_queue WHERE type = 'told/role' RETURNING payload",
            )
            .toArray()
            .map((r): unknown => JSON.parse(r.payload)),
      );
    // Nothing runs the queue here, so each message waits to be read.
    const held = vi
      .spyOn(ReachToldOps, "tell")
      .mockRejectedValue(new Error("held"));
    try {
      await told();
      const change = async (method: string, body?: unknown) => {
        await ok(o, method, path, as("person"), body);
        return told();
      };
      const by = { accountId: A.person, ownerId: null };
      const one = (from: string | null, to: string | null) => [
        {
          type: "told/role",
          repoId: REPOS.orgRepo,
          change: {
            accountId: A.orgAgent,
            from,
            to,
            by,
            at: expect.any(Number) as number,
          },
        },
      ];
      expect(await change("PUT", { role: "read" })).toEqual(one(null, "read"));
      expect(await change("PUT", { role: "write" })).toEqual(
        one("read", "write"),
      );
      expect(await change("PUT", { role: "write", paths: ["docs/"] })).toEqual(
        [],
      );
      expect(await change("DELETE")).toEqual(one("write", null));
      // Nothing held: nothing withdrawn.
      expect(await change("DELETE")).toEqual([]);
      await grantByInvitation(o, REPOS.orgRepo, "stranger", { role: "read" });
      expect(await told()).toMatchObject([
        {
          change: {
            accountId: A.stranger,
            from: null,
            to: "read",
            by: { accountId: A.stranger },
          },
        },
      ]);
    } finally {
      held.mockRestore();
    }
  });

  it("holds up no other work while a repository can't be told of a collaborator's change", async () => {
    const o = tenantName("org");
    const path =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent);
    const failing = vi
      .spyOn(ReachToldOps, "tell")
      .mockRejectedValue(new Error("no answer"));
    try {
      await ok(o, "PUT", path, as("person"), { role: "read" });
      const left = await runInDurableObject(
        env.TenantDomain.getByName(o),
        async (instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const held = () =>
            sql
              .exec(
                "SELECT type FROM actor_queue WHERE type = 'told/role' AND heldUntil IS NOT NULL",
              )
              .toArray().length;
          sql.exec("UPDATE actor_queue SET scheduled = 0");
          for (let i = 0; i < 5 && held() === 0; i++) await instance.alarm();
          expect(held()).toBe(1);
          // The telling waits out its backoff. Other work still runs.
          QueueSql.enqueue(
            sql,
            { type: "reach/forget" },
            { priority: Queue.PRIORITY_FOREGROUND, scheduled: 0 },
          );
          await instance.alarm();
          return sql
            .exec<{ type: string }>(
              "SELECT type FROM actor_queue WHERE type IN ('reach/forget', 'told/role')",
            )
            .toArray()
            .map((r) => r.type);
        },
      );
      expect(left).toEqual(["told/role"]);
    } finally {
      failing.mockRestore();
    }
  });

  it("keeps a limit a change leaves out, on a grant, a pending invitation and a grant replaced by one; null lifts it", async () => {
    const o = tenantName("org");
    const access =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent);
    const limits = { refs: ["refs/heads/bot/**"], paths: ["docs/"] };
    expect(await ok(o, "PUT", access, as("person"), { role: "write" })).toEqual(
      { role: "write", refs: null, paths: null },
    );
    await ok(o, "PUT", access, as("person"), { role: "write", ...limits });
    // The role alone, as a GitHub client sends it.
    expect(
      await ok(o, "PUT", access, as("person"), { role: "maintain" }),
    ).toEqual({ role: "maintain", ...limits });
    // One limit said, the other kept.
    expect(
      await ok(o, "PUT", access, as("person"), { role: "write", refs: null }),
    ).toEqual({ role: "write", refs: null, paths: limits.paths });
    expect(
      await ok(o, "PUT", access, as("person"), { role: "write", paths: null }),
    ).toEqual({ role: "write", refs: null, paths: null });

    const invite = (body: object) =>
      ok(o, "POST", "/reach/invitations", as("person"), {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId: A.stranger,
        ...body,
      });
    await invite({ role: "read", ...limits });
    // Asked again while it's pending: the same limits, the new role.
    expect(await invite({ role: "write" })).toMatchObject({
      role: "write",
      ...limits,
    });
    const made = await invite({ role: "write", paths: null });
    expect(made).toMatchObject({ refs: limits.refs, paths: null });
    await ok(
      o,
      "POST",
      "/reach/invitations/" +
        String(Reflect.get(Object(made), "inviteId")) +
        "/accept",
      as("stranger"),
    );
    // Invited over a grant they hold: it starts from the grant's limits, which accepting would
    // otherwise lift.
    expect(await invite({ role: "maintain" })).toMatchObject({
      role: "maintain",
      refs: limits.refs,
      paths: null,
    });
  });

  it("a direct grant replaces a pending invitation, whose limits it starts from; a removal withdraws one", async () => {
    const o = tenantName("org");
    const limits = { refs: ["refs/heads/bot/**"], paths: ["docs/"] };
    const access =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.stranger);
    const invite = async (body: object): Promise<string> =>
      "/reach/invitations/" +
      String(
        Reflect.get(
          Object(
            await ok(o, "POST", "/reach/invitations", as("person"), {
              kind: "repo",
              repoId: REPOS.orgRepo,
              inviteeId: A.stranger,
              ...body,
            }),
          ),
          "inviteId",
        ),
      ) +
      "/accept";
    const grant = (): Promise<unknown> =>
      ok(
        o,
        "GET",
        "/reach/people?repoId=" + String(REPOS.orgRepo) + "&affiliation=direct",
        as("person"),
      ).then((v) => {
        const people: unknown = Reflect.get(Object(v), "people");
        if (!Array.isArray(people)) throw new Error("not a people answer");
        return (people as readonly unknown[]).find(
          (p): boolean => Reflect.get(Object(p), "accountId") === A.stranger,
        );
      });

    // Removed while invited, with no grant yet: the invitation can't be accepted afterwards.
    const first = await invite({ role: "write" });
    await ok(o, "DELETE", access, as("person"));
    expect((await call(o, "POST", first, as("stranger"))).status).toBe(404);

    // Invited with limits, then a member of the org: a grant is direct, and starts from them.
    const second = await invite({ role: "read", ...limits });
    await ok(o, "POST", "/reach/invitations/1/accept", as("stranger"));
    expect(await ok(o, "PUT", access, as("person"), { role: "write" })).toEqual(
      { role: "write", ...limits },
    );
    expect((await call(o, "POST", second, as("stranger"))).status).toBe(404);

    // Invited to more, then narrowed: accepting the older offer can't undo it.
    const third = await invite({ role: "maintain", refs: null, paths: null });
    await ok(o, "PUT", access, as("person"), { role: "read", ...limits });
    expect((await call(o, "POST", third, as("stranger"))).status).toBe(404);
    expect(await grant()).toMatchObject({ ...limits });

    // Removed while holding a grant and an offer: both go.
    const fourth = await invite({ role: "write" });
    await ok(o, "DELETE", access, as("person"));
    expect((await call(o, "POST", fourth, as("stranger"))).status).toBe(404);
    expect(await grant()).toBeUndefined();
  });

  it("filters invitations by kind and by repository", async () => {
    const o = tenantName("org");
    await ok(o, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.stranger,
      role: "write",
    });
    const kinds = async (q: string): Promise<unknown[]> => {
      const v: unknown = await ok(
        o,
        "GET",
        "/reach/invitations" + q,
        as("person"),
      );
      const list: unknown = Reflect.get(Object(v), "invitations");
      if (!Array.isArray(list)) throw new Error("not an invitations answer");
      return list.map((i): unknown => Reflect.get(Object(i), "kind"));
    };
    expect(await kinds("?kind=org")).toEqual(["org"]);
    expect(await kinds("?kind=repo")).toEqual(["repo"]);
    expect(await kinds("?repoId=" + String(REPOS.orgRepo))).toEqual(["repo"]);
    expect((await kinds("")).length).toBe(2);
  });

  it("answers the org's totals from counts its writes keep, through a role change and a team's removal", async () => {
    const o = tenantName("org");
    const totals = async (): Promise<number[]> =>
      Promise.all(
        [
          "/reach/members?limit=1",
          "/reach/members?role=owner&limit=1",
          "/reach/members?role=member&limit=1",
          "/reach/teams?limit=1",
        ].map(async (path) =>
          Number(
            Reflect.get(
              Object(await ok(o, "GET", path, as("person"))),
              "total",
            ),
          ),
        ),
      );
    expect(await totals()).toEqual([2, 1, 1, 0]);
    await ok(o, "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "owner",
    });
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "docs",
      name: "Docs",
    });
    expect(await totals()).toEqual([2, 2, 0, 2]);
    await ok(
      o,
      "DELETE",
      "/reach/teams/" + String(Reflect.get(Object(team), "teamId")),
      as("person"),
    );
    await ok(o, "DELETE", "/reach/members/" + String(A.member), as("member"));
    expect(await totals()).toEqual([1, 1, 0, 1]);
  });
});

describe("team slugs", () => {
  beforeEach(buildWorld);

  it("lets an owner rename a team, and no other member", async () => {
    const o = tenantName("org");
    const team = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const path = "/reach/teams/" + String(Reflect.get(Object(team), "teamId"));
    const renamed = { slug: "core", name: "Mine now" };
    expect((await call(o, "PUT", path, as("member"), renamed)).status).toBe(
      403,
    );
    expect((await call(o, "PUT", path, as("person"), renamed)).status).toBe(
      200,
    );
  });

  it("resolves slugs to the org's team ids, leaves out unknown ones, and refuses past 100", async () => {
    const o = tenantName("org");
    const core = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    expect(
      await ok(o, "POST", "/reach/teams/which", repoSvc("teams"), {
        slugs: ["core", "ghosts"],
      }),
    ).toEqual({
      teams: [
        {
          slug: "core",
          teamId: Number(Reflect.get(Object(core), "teamId")),
          name: "Core",
        },
      ],
    });
    // By id too: a pull request's requested teams, named for its readers; an unknown id left out.
    expect(
      await ok(o, "POST", "/reach/teams/which", as("person"), {
        ids: [Number(Reflect.get(Object(core), "teamId")), 999_999],
      }),
    ).toMatchObject({ teams: [{ slug: "core", name: "Core" }] });
    const many = await call(o, "POST", "/reach/teams/which", repoSvc("teams"), {
      slugs: Array.from({ length: 101 }, (_, i) => "t" + String(i)),
    });
    expect(many.status).toBe(422);
    expect(await many.json()).toMatchObject({ type: "too-many-slugs" });
    // A principal inside the org may ask too (api's org routes name teams by slug); outside, 404.
    expect(
      await ok(o, "POST", "/reach/teams/which", as("person"), {
        slugs: ["core"],
      }),
    ).toMatchObject({ teams: [{ slug: "core" }] });
    const outside = await call(
      o,
      "POST",
      "/reach/teams/which",
      as("stranger"),
      {
        slugs: ["core"],
      },
    );
    expect(outside.status).toBe(404);
    await outside.text();
  });

  it("reads one team by slug to its members, with whether an account is on it, and 404s anyone else", async () => {
    const o = tenantName("org");
    const core = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(core), "teamId"));
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    expect(
      await ok(o, "GET", "/reach/teams/by-slug/core", as("member")),
    ).toEqual({
      team: { teamId: Number(teamId), slug: "core", name: "Core", members: 1 },
      onTeam: null,
      role: null,
    });
    expect(
      await ok(
        o,
        "GET",
        "/reach/teams/by-slug/core?account=" + String(A.member),
        as("person"),
      ),
    ).toMatchObject({ onTeam: true, role: "member" });
    expect(
      await ok(
        o,
        "GET",
        "/reach/teams/by-slug/core?account=" + String(A.person),
        as("member"),
      ),
    ).toMatchObject({ onTeam: false, role: null });
    for (const [path, who] of [
      ["/reach/teams/by-slug/ghosts", as("member")],
      ["/reach/teams/by-slug/core", as("stranger")],
    ] as const) {
      const r = await call(o, "GET", path, who);
      expect(r.status).toBe(404);
      await r.text();
    }
  });
});

describe("team maintainers", () => {
  beforeEach(buildWorld);
  const o = (): string => tenantName("org");
  /** A team of the org's, made by its owner: its path. */
  const team = async (slug: string): Promise<string> =>
    "/reach/teams/" +
    String(
      field(
        await ok(o(), "POST", "/reach/teams", as("person"), {
          slug,
          name: slug,
        }),
        "teamId",
      ),
    );
  const on = (at: string, id: number): string => at + "/members/" + String(id);
  const status = async (
    method: string,
    path: string,
    who: Caller,
    body: unknown = null,
  ): Promise<number> => {
    const r = await call(o(), method, path, who, body);
    await r.text();
    return r.status;
  };
  /** The world's stranger, a member now: the invitation it holds, accepted. */
  const strangerJoins = async (): Promise<void> => {
    await ok(o(), "POST", "/reach/invitations/1/accept", as("stranger"));
  };

  it("lets a team's maintainer add and remove its members, set their roles and rename it", async () => {
    await strangerJoins();
    const core = await team("core");
    expect(
      await ok(o(), "PUT", on(core, A.member), as("person"), {
        role: "maintainer",
      }),
    ).toEqual({ role: "maintainer" });
    expect(
      await ok(
        o(),
        "GET",
        "/reach/teams/by-slug/core?account=" + String(A.member),
        as("stranger"),
      ),
    ).toMatchObject({ onTeam: true, role: "maintainer" });
    // The maintainer adds someone, as a member by default; a repeat sets the role, and one without
    // a role leaves it.
    expect(await ok(o(), "PUT", on(core, A.stranger), as("member"))).toEqual({
      role: "member",
    });
    expect(
      await ok(o(), "PUT", on(core, A.stranger), as("member"), {
        role: "maintainer",
      }),
    ).toEqual({ role: "maintainer" });
    expect(await ok(o(), "PUT", on(core, A.stranger), as("member"))).toEqual({
      role: "maintainer",
    });
    // The filter: GitHub's ?role=.
    const listed = async (role: string): Promise<unknown> =>
      ok(o(), "GET", core + "/members" + role, as("person"));
    expect(await listed("")).toMatchObject({
      accountIds: [A.member, A.stranger].sort((a, b) => a - b),
    });
    expect(await listed("?role=all")).toMatchObject({
      accountIds: [A.member, A.stranger].sort((a, b) => a - b),
    });
    await ok(o(), "PUT", on(core, A.stranger), as("member"), {
      role: "member",
    });
    expect(await listed("?role=maintainer")).toEqual({
      accountIds: [A.member],
      members: [{ accountId: A.member, role: "maintainer" }],
      next: null,
    });
    expect(await listed("?role=member")).toEqual({
      accountIds: [A.stranger],
      members: [{ accountId: A.stranger, role: "member" }],
      next: null,
    });
    expect(
      await status("GET", core + "/members?role=owner", as("person")),
    ).toBe(400);
    expect(
      await status("PUT", on(core, A.stranger), as("member"), {
        role: "owner",
      }),
    ).toBe(400);
    // Someone not the org's member still can't join, whoever adds them.
    expect(await status("PUT", on(core, A.agent), as("member"))).toBe(422);
    // The maintainer takes them off, and renames the team.
    expect(await status("DELETE", on(core, A.stranger), as("member"))).toBe(
      204,
    );
    expect(
      await ok(
        o(),
        "GET",
        "/reach/teams/by-slug/core?account=" + String(A.stranger),
        as("member"),
      ),
    ).toMatchObject({ onTeam: false, role: null });
    expect(
      await ok(o(), "PUT", core, as("member"), {
        slug: "core-team",
        name: "Core team",
      }),
    ).toMatchObject({ slug: "core-team", name: "Core team", members: 1 });
    // A maintainer who makes themselves a member has nothing over the team after.
    await ok(o(), "PUT", on(core, A.member), as("member"), { role: "member" });
    expect(await status("PUT", on(core, A.person), as("member"))).toBe(403);
  });

  it("gives a maintainer nothing over another team, nor its deletion or grants, and a member nothing", async () => {
    await strangerJoins();
    const core = await team("core");
    const docs = await team("docs");
    await ok(o(), "PUT", on(core, A.member), as("person"), {
      role: "maintainer",
    });
    await ok(o(), "PUT", on(core, A.stranger), as("person"));
    await ok(o(), "PUT", on(docs, A.stranger), as("person"));
    const rename = { slug: "mine", name: "Mine" };
    const grant = "/grants/" + String(REPOS.orgRepo);
    // Another team: its members, their roles, its name, and their own place on it.
    expect(await status("PUT", on(docs, A.person), as("member"))).toBe(403);
    expect(await status("DELETE", on(docs, A.stranger), as("member"))).toBe(
      403,
    );
    expect(
      await status("PUT", on(docs, A.member), as("member"), {
        role: "maintainer",
      }),
    ).toBe(403);
    expect(await status("PUT", docs, as("member"), rename)).toBe(403);
    // Their own team: never its deletion or its repository grants, by id or by slug.
    expect(await status("DELETE", core, as("member"))).toBe(403);
    expect(
      await status("PUT", core + grant, as("member"), { role: "admin" }),
    ).toBe(403);
    expect(
      await status("PUT", "/reach/team-slugs/core" + grant, as("member"), {
        role: "admin",
      }),
    ).toBe(403);
    await ok(o(), "PUT", core + grant, as("person"), { role: "read" });
    expect(await status("DELETE", core + grant, as("member"))).toBe(403);
    expect(
      await status("DELETE", "/reach/team-slugs/core" + grant, as("member")),
    ).toBe(403);
    // A plain member of the team: none of it, nor making themselves a maintainer.
    for (const [method, path, body] of [
      ["PUT", on(core, A.person), null],
      ["PUT", on(core, A.stranger), { role: "maintainer" }],
      ["PUT", on(core, A.member), { role: "member" }],
      ["DELETE", on(core, A.member), null],
      ["PUT", core, rename],
      ["DELETE", core, null],
    ] as const)
      expect(await status(method, path, as("stranger"), body)).toBe(403);
    // Outside the org: 404, as for anything else here.
    const outsider = await status("PUT", on(core, A.member), as("newOrg"));
    expect(outsider).toBe(404);
    // A maintainer's fine-grained token is no maintainer's own act.
    const tokened = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("member"),
        token: {
          id: "t1",
          scopes: { administration: "write", metadata: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    const byToken = await env.TenantDomain.getByName(o()).fetch(
      "https://tenant.local" + on(core, A.person),
      { method: "PUT", headers: { Authorization: "Bearer " + tokened } },
    );
    expect(byToken.status).toBe(403);
    await byToken.text();
    // Nothing changed through any of it.
    expect(await ok(o(), "GET", docs + "/members", as("person"))).toMatchObject(
      {
        members: [{ accountId: A.stranger, role: "member" }],
      },
    );
    expect(await ok(o(), "GET", core + "/members", as("person"))).toMatchObject(
      {
        accountIds: [A.member, A.stranger].sort((a, b) => a - b),
      },
    );
  });

  it("keeps a maintainer off a slug another team has had, which CODEOWNERS may still name", async () => {
    const core = await team("atlas");
    const docs = await team("guide");
    await ok(o(), "PUT", on(core, A.member), as("person"), {
      role: "maintainer",
    });
    // guide is renamed away by its owner: its old slug is free, and still another team's name.
    await ok(o(), "PUT", docs, as("person"), {
      slug: "manual",
      name: "Manual",
    });
    const r = await call(o(), "PUT", core, as("member"), {
      slug: "guide",
      name: "Guide",
    });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ type: "slug-taken" });
    expect(
      await status("PUT", core, as("member"), {
        slug: "manual",
        name: "Manual",
      }),
    ).toBe(409);
    // Its own name back, or a new one, is theirs to give; an owner may give the old one.
    expect(
      await status("PUT", core, as("member"), {
        slug: "atlas",
        name: "Atlas!",
      }),
    ).toBe(200);
    expect(
      await status("PUT", core, as("person"), { slug: "guide", name: "Guide" }),
    ).toBe(200);
  });

  it("makes an agent a maintainer only as far as the people it answers to are", async () => {
    const core = await team("core");
    // The org's agent joins the org; it can't be made core's maintainer, which no row of its own decides.
    await ok(o(), "PUT", "/reach/members/" + String(A.orgAgent), as("person"), {
      role: "member",
    });
    expect(
      await status("PUT", on(core, A.orgAgent), as("person"), {
        role: "maintainer",
      }),
    ).toBe(422);
    // Its chain's person owns the org: it acts as a maintainer, without a place on the team.
    expect(await status("PUT", on(core, A.member), as("orgAgent"))).toBe(200);
    // Answering to someone who doesn't maintain core, its row does nothing.
    const under = async (chain: readonly number[]): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { ...principal("orgAgent"), chain },
      });
      const r = await env.TenantDomain.getByName(o()).fetch(
        "https://tenant.local" + on(core, A.member),
        {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ role: "member" }),
        },
      );
      await r.text();
      return r.status;
    };
    expect(await under([A.member])).toBe(403);
    // Once that person maintains core, so may the agent.
    await ok(o(), "PUT", on(core, A.member), as("person"), {
      role: "maintainer",
    });
    expect(await under([A.member])).toBe(200);
    // Less than admin on every repository makes it no maintainer.
    await ok(
      o(),
      "PUT",
      "/reach/agents/" + String(A.orgAgent) + "/all",
      as("person"),
      { role: "write" },
    );
    const narrowed = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: principal("orgAgent"),
    });
    const r = await env.TenantDomain.getByName(o()).fetch(
      "https://tenant.local" + on(core, A.member),
      { method: "PUT", headers: { Authorization: "Bearer " + narrowed } },
    );
    expect(r.status).toBe(403);
    await r.text();
  });
});

describe("who can be asked to review", () => {
  beforeEach(buildWorld);

  const path = "/reach/assignable?repoId=" + String(REPOS.orgRepo);
  const give = (accountId: number, role: Reach.Role) =>
    runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (_: TenantDomain, state) => {
        seeded(state, () => {
          ReachSql.putAccess(
            state.storage.sql,
            REPOS.orgRepo,
            accountId,
            { role, refs: null, paths: null },
            Date.now(),
          );
        });
      },
    );
  const base = (role: Reach.Role | null) =>
    runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (_: TenantDomain, state) => {
        seeded(state, () => {
          ReachSql.putBase(state.storage.sql, role);
        });
      },
    );

  it("whoever else has a role here, as People shows them, and only when asked for", async () => {
    const o = tenantName("org");
    await give(A.stranger, "read");
    const owner = await ok(o, "GET", path + "&reviews=1", as("person"));
    expect(owner).toMatchObject({ readers: [A.stranger], more: false });
    expect(Reflect.get(Object(owner), "ids")).not.toContain(A.stranger);
    expect(await ok(o, "GET", path, as("person"))).toMatchObject({
      readers: [],
      teams: [],
    });
    // The reader themselves is outside the organization, and below triage: nobody is named to them.
    expect(await ok(o, "GET", path + "&reviews=1", as("stranger"))).toEqual({
      ids: [],
      readers: [],
      teams: [],
      more: false,
    });
    // Outside at triage they are, but not the organization's teams, which only somebody inside it sees.
    await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    await base("read");
    await give(A.stranger, "triage");
    expect(
      await ok(o, "GET", path + "&reviews=1", as("stranger")),
    ).toMatchObject({ readers: [A.stranger], teams: [] });
  });

  it("not to a member who has no role here, though anybody can open it: outside collaborators are People's to show", async () => {
    const o = tenantName("org");
    await give(A.stranger, "read");
    await base(null);
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      (_: TenantDomain, { storage }) => {
        const { rowsWritten } = storage.sql.exec(
          "UPDATE repos SET visibility = 'public' WHERE repo_id = ?",
          REPOS.orgRepo,
        );
        expect(rowsWritten).toBeGreaterThan(0);
      },
    );
    const readers = async (): Promise<unknown> =>
      Reflect.get(
        Object(await ok(o, "GET", path + "&reviews=1", as("member"))),
        "readers",
      );
    expect(await readers()).toEqual([]);
    await give(A.member, "read");
    expect(await readers()).toEqual([A.stranger]);
  });

  it("the teams that can open it: every one where each member can, else those given a role on it", async () => {
    const o = tenantName("org");
    const team = async (slug: string, name: string): Promise<number> =>
      Number(
        Reflect.get(
          Object(
            await ok(o, "POST", "/reach/teams", as("person"), { slug, name }),
          ),
          "teamId",
        ),
      );
    const core = await team("core", "Core");
    const docs = await team("docs", "Docs");
    const teams = async (): Promise<unknown> =>
      Reflect.get(
        Object(await ok(o, "GET", path + "&reviews=1", as("person"))),
        "teams",
      );
    await base(null);
    expect(await teams()).toEqual([]);
    await ok(
      o,
      "PUT",
      "/reach/teams/" + String(docs) + "/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "read" },
    );
    expect(await teams()).toEqual([
      { teamId: docs, slug: "docs", name: "Docs" },
    ]);
    // Named by slug for a request over REST, the same teams, and only to somebody who can open it themselves.
    const which = { slugs: ["core", "docs"], opens: REPOS.orgRepo };
    const named = async (): Promise<unknown> =>
      ok(o, "POST", "/reach/teams/which", as("person"), which);
    expect(await named()).toEqual({
      teams: [{ teamId: docs, slug: "docs", name: "Docs" }],
    });
    await ok(o, "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "member",
    });
    expect(
      (await call(o, "POST", "/reach/teams/which", as("member"), which)).status,
    ).toBe(404);
    await base("read");
    const both = [
      { teamId: core, slug: "core", name: "Core" },
      { teamId: docs, slug: "docs", name: "Docs" },
    ];
    expect(await teams()).toEqual(both);
    expect(await named()).toEqual({ teams: both });
    // By id, as the page's form sends them: the same, and nothing to somebody outside, whatever role they have.
    const ids = { ids: [core, docs, 9_999], opens: REPOS.orgRepo };
    expect(
      await ok(o, "POST", "/reach/teams/which", as("person"), ids),
    ).toEqual({ teams: both });
    await give(A.stranger, "triage");
    expect(
      (await call(o, "POST", "/reach/teams/which", as("stranger"), ids)).status,
    ).toBe(404);
    const many = Array.from({ length: 16 }, (_, i) => i + 1);
    expect(
      (
        await call(o, "POST", "/reach/teams/which", as("person"), {
          ids: many,
          opens: REPOS.orgRepo,
        })
      ).status,
    ).toBe(422);
  });
});

describe("whom a run held for approval tells", () => {
  beforeEach(buildWorld);

  const approvers = (o: string, query: string): Promise<unknown> =>
    ok(o, "GET", "/reach/approvers?" + query, repoSvc("authorize"));
  /** A role here as an accepted invitation leaves it. */
  const give = (
    accountId: number,
    role: Reach.Role,
    paths: readonly string[] | null,
  ) =>
    runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (_: TenantDomain, state) => {
        seeded(state, () => {
          ReachSql.putAccess(
            state.storage.sql,
            REPOS.orgRepo,
            accountId,
            {
              role,
              refs: null,
              paths,
            },
            Date.now(),
          );
        });
      },
    );

  it("a deleted one, which isn't listed here, by the owner it names", async () => {
    const o = tenantName("org");
    await give(A.stranger, "admin", null);
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      (_: TenantDomain, state) => {
        DirectorySql.unlistRepo(state.storage.sql, REPOS.orgRepo);
      },
    );
    const repo = "repoId=" + String(REPOS.orgRepo);
    expect(await approvers(o, repo + "&owner=" + String(A.org))).toEqual({
      ids: [A.person, A.stranger],
    });
  });

  it("a person's repository: its owner", async () => {
    const repo = "repoId=" + String(REPOS.personRepo);
    expect(await approvers(tenantName("person"), repo)).toEqual({
      ids: [A.person],
    });
    expect(
      await approvers(
        tenantName("person"),
        repo + "&except=" + String(A.person),
      ),
    ).toEqual({ ids: [] });
  });

  it("an organization's: its owners and the people with admin, directly or by a team, never the organization, an agent, a writer or an admin held to some paths", async () => {
    const o = tenantName("org");
    const repo = "repoId=" + String(REPOS.orgRepo);
    expect(await approvers(o, repo)).toEqual({ ids: [A.person] });
    await give(A.orgAgent, "admin", null);
    await give(A.stranger, "write", null);
    expect(await approvers(o, repo)).toEqual({ ids: [A.person] });
    await give(A.stranger, "admin", ["docs/"]);
    expect(await approvers(o, repo)).toEqual({ ids: [A.person] });
    await give(A.stranger, "admin", null);
    expect(await approvers(o, repo)).toEqual({ ids: [A.person, A.stranger] });
    const core = await ok(o, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(core), "teamId"));
    await ok(
      o,
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    await runInDurableObject(
      env.TenantDomain.getByName(o),
      (_: TenantDomain, state) => {
        seeded(state, () => {
          state.storage.sql.exec(
            "INSERT INTO team_grants (repo_id, team_id, role) VALUES (?, ?, 'admin')",
            REPOS.orgRepo,
            Number(teamId),
          );
        });
      },
    );
    expect(await approvers(o, repo + "&except=" + String(A.stranger))).toEqual({
      ids: [A.person, A.member],
    });
  });
});

describe("roles for an Inbox's settle", () => {
  beforeEach(buildWorld);

  // The Inbox's lists name a repository only where this says its owner reads it, so a public one
  // must count for someone with no role there.
  it("counts a public repository as read by anyone, and a private one only by a role", async () => {
    const read = (
      tenant: "person" | "org",
      repoId: number,
      accounts: readonly number[],
    ): Promise<unknown> =>
      ok(tenantName(tenant), "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [repoId],
        accounts,
      });
    const strangers = [A.stranger, A.orgAgent];
    expect(await read("person", REPOS.personRepo, strangers)).toEqual({
      roles: strangers.map((accountId) => ({
        repoId: REPOS.personRepo,
        accountId,
        role: "read",
      })),
    });
    expect(await read("org", REPOS.orgRepo, [A.stranger])).toEqual({
      roles: [],
    });
  });

  // What a page of notifications adds for each repository it names (inbox/readable-ops.ts).
  it("reads few rows for each repository a list asks about", async () => {
    const rows = async (accountId: number): Promise<number> =>
      runInDurableObject(
        env.TenantDomain.getByName(tenantName("org")),
        (tenant: TenantDomain) => {
          const context = tenant.initContext(directoryReads(env.directory));
          if (context === undefined) throw new Error("no Tenant");
          const cursors: ReturnType<SqlStorage["exec"]>[] = [];
          const exec = context.sql.exec.bind(context.sql);
          Object.defineProperty(context.sql, "exec", {
            configurable: true,
            value: (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            },
          });
          ReachOps.roles(context, [REPOS.orgRepo], [accountId]);
          Reflect.deleteProperty(context.sql, "exec");
          return cursors.reduce((n, c) => n + c.rowsRead, 0);
        },
      );
    const read = {
      owner: await rows(A.person),
      member: await rows(A.member),
      agent: await rows(A.orgAgent),
    };
    console.log("roles, rows a repository: " + JSON.stringify(read));
    expect(Math.max(...Object.values(read))).toBeLessThanOrEqual(20);
  });

  it("never answers a retired agent assignable or asked", async () => {
    const o = tenantName("org");
    await ok(
      o,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    const asked = (only: "assignable" | "people"): Promise<unknown> =>
      ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.person, A.orgAgent],
        [only]: true,
      });
    const roles = (ids: readonly number[]) => ({
      roles: ids.map((accountId) => ({
        repoId: REPOS.orgRepo,
        accountId,
        role: "admin",
      })),
    });
    const listed = (): Promise<unknown> =>
      ok(
        o,
        "GET",
        "/reach/assignable?repoId=" + String(REPOS.orgRepo),
        as("member"),
      );
    expect(await asked("assignable")).toEqual(roles([A.person, A.orgAgent]));
    expect(Reflect.get(Object(await listed()), "ids")).toContain(A.orgAgent);
    await deliver(o, { kind: "account", id: A.orgAgent }, [
      { type: "account/retired", seq: 3, at: 0, accountId: A.orgAgent },
    ]);
    // From the moment it's retired, whether or not its session still saves its work.
    expect(await asked("assignable")).toEqual(roles([A.person]));
    expect(await asked("people")).toEqual(roles([A.person]));
    // Nor is it among those offered, where it would take a place from one at work.
    expect(await listed()).toEqual({
      ids: [A.person, A.member],
      readers: [],
      teams: [],
      more: false,
    });
    // Its rows go once it has ended: it holds nothing any more.
    await deliver(o, { kind: "account", id: A.orgAgent }, [
      standingEvent(4, A.orgAgent, 9, "ended"),
    ]);
    expect(
      await ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.orgAgent],
      }),
    ).toEqual(roles([]));
  });

  it("answers an agent's role as judged, when asked: no more than its person's, and none with no person in its chain", async () => {
    const o = tenantName("org");
    await ok(
      o,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    const asked = async (chain: readonly number[], judged = true) => {
      const { roles } = (await ok(
        o,
        "POST",
        "/reach/roles",
        repoSvc("authorize"),
        {
          repos: [REPOS.orgRepo],
          accounts: [A.orgAgent],
          chains: [{ accountId: A.orgAgent, chain }],
          judged,
        },
      )) as Reach.RolesAnswer;
      return roles.map((role) => role.role);
    };
    // Its own grant, unless judged; then the lowest over it and its chain.
    expect(await asked([A.member], false)).toEqual(["admin"]);
    expect(await asked([A.person])).toEqual(["admin"]);
    expect(await asked([A.member])).toEqual(["read"]);
    expect(await asked([A.stranger])).toEqual([]);
    expect(await asked([])).toEqual([]);
    // One as deep as an agent may be: its Inbox names all eight above it, and the organization whose it is. Refused, none
    // of its lines about a repository would ever reach it.
    const deepest = [
      ...Array.from(
        { length: Reach.MAX_CHAIN - 1 },
        (_, i) => 2 ** 40 + 50 + i,
      ),
      A.person,
      A.org,
    ];
    expect(await asked(deepest, false)).toEqual(["admin"]);
    expect(
      (
        await call(o, "POST", "/reach/roles", repoSvc("authorize"), {
          repos: [REPOS.orgRepo],
          accounts: [A.orgAgent],
          chains: [{ accountId: A.orgAgent, chain: [...deepest, A.member] }],
        })
      ).status,
    ).toBe(400);
  });

  it("puts an organization's agent on a repository's Agents page while everyone up its chain has a role there", async () => {
    const o = tenantName("org");
    await ok(
      o,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    // Another of the organization's agents, with the same grant, made it.
    const LEAD = 2 ** 40 + 3;
    const sql = (q: string, ...args: (number | string | null)[]) =>
      runInDurableObject(
        env.TenantDomain.getByName(o),
        (_: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            state.storage.sql.exec(q, ...args);
          });
        },
      );
    const copy = async (table: string, key: string): Promise<void> => {
      const cols = await runInDurableObject(
        env.TenantDomain.getByName(o),
        (_: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ name: string }>(
              "SELECT name FROM pragma_table_info(?)",
              table,
            )
            .toArray()
            .map((c) => c.name),
      );
      const picked = cols.map((c) =>
        c === key ? "?" : c === "login" ? "login || '-lead'" : c,
      );
      await sql(
        "INSERT INTO " +
          table +
          " (" +
          cols.join(", ") +
          ") SELECT " +
          picked.join(", ") +
          " FROM " +
          table +
          " WHERE " +
          key +
          " = ?",
        LEAD,
        A.orgAgent,
      );
    };
    await copy("accounts", "account_id");
    await copy("agent_standing", "account_id");
    await sql(
      "UPDATE accounts SET chain = ? WHERE account_id = ?",
      JSON.stringify([A.person]),
      LEAD,
    );
    const shown = async (root: number | null): Promise<unknown> => {
      await sql(
        "UPDATE accounts SET chain = ? WHERE account_id = ?",
        root === null ? null : JSON.stringify([LEAD, root]),
        A.orgAgent,
      );
      return Reflect.get(
        Object(
          await ok(
            o,
            "GET",
            "/directory/repos/" +
              String(REPOS.orgRepo) +
              "/agents?ids=" +
              String(A.orgAgent),
            repoSvc("shown"),
          ),
        ),
        "agents",
      );
    };
    expect(await shown(A.person)).toEqual([A.orgAgent]);
    expect(await shown(A.member)).toEqual([A.orgAgent]);
    // Its person has no role there: it goes with them.
    expect(await shown(A.stranger)).toEqual([]);
    // Nothing known of its chain: its own role, as before.
    expect(await shown(null)).toEqual([A.orgAgent]);
  });

  it("answers only the assignable pairs when asked: no organization, a reader from outside not, a writer so", async () => {
    // Agents hold their owner's repositories by explicit grants.
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    const o = tenantName("org");
    const assignable = (): Promise<unknown> =>
      ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.person, A.member, A.stranger, A.org, A.orgAgent],
        assignable: true,
      });
    const at = (accountId: number, role: Reach.Role) => ({
      repoId: REPOS.orgRepo,
      accountId,
      role,
    });
    expect(await assignable()).toEqual({
      roles: [
        at(A.person, "admin"),
        at(A.member, "read"),
        at(A.orgAgent, "admin"),
      ],
    });
    // An outside collaborator who only reads isn't assigned work; given write, they are.
    const grant = (role: string) =>
      runInDurableObject(
        env.TenantDomain.getByName(o),
        (_: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            state.storage.sql.exec(
              "INSERT OR REPLACE INTO access (repo_id, account_id, role, refs, paths) VALUES (?, ?, ?, NULL, NULL)",
              REPOS.orgRepo,
              A.stranger,
              role,
            );
          });
        },
      );
    await grant("read");
    expect(await assignable()).toEqual({
      roles: [
        at(A.person, "admin"),
        at(A.member, "read"),
        at(A.orgAgent, "admin"),
      ],
    });
    // Of people alone, a reader is enough; an organization never is.
    expect(
      await ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.person, A.member, A.stranger, A.org, A.orgAgent],
        people: true,
      }),
    ).toEqual({
      roles: [
        at(A.person, "admin"),
        at(A.member, "read"),
        at(A.stranger, "read"),
        at(A.orgAgent, "admin"),
      ],
    });
    // Asked to review, the role read gives is enough; with no role there's none to find.
    const reviewers = (): Promise<unknown> =>
      ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.stranger, A.org],
        people: true,
        granted: true,
      });
    expect(await reviewers()).toEqual({ roles: [at(A.stranger, "read")] });
    await grant("write");
    expect(await assignable()).toEqual({
      roles: [
        at(A.person, "admin"),
        at(A.member, "read"),
        at(A.stranger, "write"),
        at(A.orgAgent, "admin"),
      ],
    });
    expect(
      (
        await call(o, "POST", "/reach/roles", repoSvc("authorize"), {
          repos: [REPOS.orgRepo],
          accounts: [A.person],
          assignable: "yes",
        })
      ).status,
    ).toBe(400);
    // With limits, the branches a direct grant keeps writes to; nothing where the org gives write.
    const narrow = (id: number) =>
      runInDurableObject(
        env.TenantDomain.getByName(o),
        (_: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            state.storage.sql.exec(
              "INSERT OR REPLACE INTO access (repo_id, account_id, role, refs, paths) VALUES (?, ?, 'write', ?, NULL)",
              REPOS.orgRepo,
              id,
              JSON.stringify(["refs/heads/bot/**"]),
            );
          });
        },
      );
    await narrow(A.stranger);
    await narrow(A.person);
    expect(
      await ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.person, A.stranger],
        limits: true,
      }),
    ).toEqual({
      roles: [
        { ...at(A.person, "admin"), refs: null, paths: null },
        {
          ...at(A.stranger, "write"),
          refs: ["refs/heads/bot/**"],
          paths: null,
        },
      ],
    });
  });

  it("answers each pair's role in one call, leaves out the rest, and refuses past its bound", async () => {
    // Agents hold their owner's repositories by explicit grants.
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    const o = tenantName("org");
    expect(
      await ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo, 999],
        accounts: [A.person, A.member, A.stranger, A.orgAgent],
      }),
    ).toEqual({
      roles: [
        { repoId: REPOS.orgRepo, accountId: A.person, role: "admin" },
        { repoId: REPOS.orgRepo, accountId: A.member, role: "read" },
        { repoId: REPOS.orgRepo, accountId: A.orgAgent, role: "admin" },
      ],
    });
    const many = await call(o, "POST", "/reach/roles", repoSvc("authorize"), {
      repos: [REPOS.orgRepo],
      accounts: Array.from({ length: 65 }, (_, i) => i + 1),
    });
    expect(many.status).toBe(422);
    expect(await many.json()).toMatchObject({ type: "too-many-pairs" });
  });
});

describe("an agent reading an org's people (#64)", () => {
  beforeEach(async () => {
    await buildWorld();
    await ownedBy(A.agent, A.person);
  });
  // As the world was.
  afterEach(async () => {
    await env.directory.prepare("DELETE FROM id_blocks").run();
  });
  const t = (): string => tenantName("org");
  /** Not a member by a row of its own, whether or not the world made it one. */
  const notAMember = async (id: number) => {
    const res = await call(
      t(),
      "DELETE",
      "/reach/members/" + String(id),
      as("person"),
    );
    expect([204, 404]).toContain(res.status);
    await res.text();
  };
  /** What a caller is answered, whole: an outsider's must be the same, byte for byte. */
  const answer = async (caller: Caller) => {
    const members = await call(t(), "GET", "/reach/members", caller);
    const which = await call(t(), "POST", "/reach/members/which", caller, {
      ids: [A.person],
    });
    return {
      members: [members.status, await members.text()],
      which: [which.status, await which.text()],
    };
  };
  it("lets the org's own agent read as a member does, with no member row of its own", async () => {
    // It has all of the org's repositories, and the org owns it. Whoever made it needn't still be here.
    await notAMember(A.orgAgent);
    await ok(t(), "GET", "/reach/members", as("orgAgent"));
    expect(
      await ok(t(), "POST", "/reach/members/which", as("orgAgent"), {
        ids: [A.person, A.orgAgent],
      }),
    ).toEqual({ members: [A.person], owners: [A.person], caller: "member" });
    // It reads a member's view: owner-only reads stay an owner's.
    const change = await call(
      t(),
      "PUT",
      "/reach/members/" + String(A.member),
      as("orgAgent"),
      { role: "owner" },
    );
    expect(change.status).toBe(403);
    await change.text();
  });

  /** What an agent hears that an owner could make a member. */
  const could = (login: string) => ({
    type: "members-only",
    message: expect.stringMatching(
      new RegExp(
        `^Only \\S+'s members can see this\\. An owner of \\S+ can make ${login} a member: `,
      ),
    ) as unknown,
  });
  const refusal = async (caller: Caller): Promise<unknown> => {
    const res = await call(t(), "GET", "/reach/members", caller);
    expect(res.status).toBe(403);
    return res.json();
  };

  it("keeps out an agent of some repositories, or of a member who hasn't had it made one, and says what would let it in", async () => {
    await notAMember(A.orgAgent);
    await notAMember(A.agent);
    const stranger = await answer(as("stranger"));
    expect(stranger.members[0]).toBe(404);
    // One given some repositories doesn't read who's here.
    await ok(
      t(),
      "DELETE",
      "/reach/agents/" + String(A.orgAgent) + "/all",
      as("person"),
    );
    await ok(
      t(),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    expect(await refusal(as("orgAgent"))).toMatchObject(could(LOGINS.orgAgent));
    // Made a member, it does.
    await ok(t(), "PUT", "/reach/members/" + String(A.orgAgent), as("person"), {
      role: "member",
    });
    expect((await answer(as("orgAgent"))).members[0]).toBe(200);
    // A member's agent is a collaborator here, until an owner makes it a member too.
    expect(await refusal(as("agent"))).toMatchObject(could(LOGINS.agent));
    // What only an owner may do says so at once: being made a member first wouldn't help.
    const change = await call(
      t(),
      "PUT",
      "/reach/members/" + String(A.member),
      as("agent"),
      { role: "owner" },
    );
    expect([change.status, await change.text()]).toEqual([
      403,
      expect.stringContaining("Only an owner may do this"),
    ]);
    await ok(t(), "PUT", "/reach/members/" + String(A.agent), as("person"), {
      role: "member",
    });
    expect((await answer(as("agent"))).members[0]).toBe(200);
    // The person leaves, and it's a stranger here at once: another owner first, as an org keeps one.
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await ok(t(), "PUT", "/reach/members/" + String(A.member), as("person"), {
      role: "owner",
    });
    await ok(t(), "DELETE", "/reach/members/" + String(A.person), as("member"));
    expect(await answer(as("agent"))).toEqual(stranger);
  });

  it("lets in the agents below a member agent, while it is one and their person is, on a token for every repository", async () => {
    await notAMember(A.agent);
    const HELPER = 2 ** 41 + 77;
    await deliver(tenantName("person"), { kind: "account", id: HELPER }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: HELPER,
        login: "helper",
        kind: "Bot",
        ownerId: A.person,
        name: "helper",
      },
      standingEvent(2, HELPER, 0),
    ]);
    /** 200, or the refusal's type. */
    const helper = async (over: Partial<Principal> = {}): Promise<unknown> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...principal("agent"),
          id: HELPER,
          grantVersion: 0,
          login: "helper",
          // Another agent between them, which is no member: only one above need be.
          chain: [2 ** 41 + 76, A.agent, A.person],
          ...over,
        },
      });
      const res = await env.TenantDomain.getByName(t()).fetch(
        "https://tenant.local/reach/members",
        { headers: { Authorization: "Bearer " + seal } },
      );
      const body: unknown = await res.json();
      return res.status === 200 ? 200 : field(body, "type");
    };
    expect(await helper()).toBe("members-only");
    await ok(t(), "PUT", "/reach/members/" + String(A.agent), as("person"), {
      role: "member",
    });
    expect(await helper()).toBe(200);
    // Every person it answers to is a member.
    expect(await helper({ chain: [A.agent, A.stranger] })).toBe("not-found");
    // On a token for some repositories it stays a stranger.
    expect(
      await helper({
        token: {
          id: "t",
          scopes: { metadata: "read" },
          repos: [REPOS.orgRepo],
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      }),
    ).toBe("not-found");
    await ok(t(), "DELETE", "/reach/members/" + String(A.agent), as("person"));
    expect(await helper()).toBe("members-only");
  });
});

describe("the repositories a person names as they make an agent (githost#648)", () => {
  beforeEach(async () => {
    await buildWorld();
    // Whose the agent is comes from the directory's id blocks, taken before an agent has its id.
    await applyDirectory(env.directory);
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
  });
  const org = (): string => tenantName("org");
  /** auth's ask, on `on`'s own seal: check them (no agent), or give them to one. */
  const asks = (
    on: Account,
    repos: readonly number[],
    agentId: number | null,
    making = agentId !== null,
  ) =>
    call(
      org(),
      "POST",
      "/reach/named",
      { kind: "service", iss: "auth", purpose: "named", for: null, on },
      { repos, role: "write", agentId, making },
    );
  const refusedOf = async (res: Response): Promise<unknown> => {
    expect(res.status).toBe(200);
    return field(await res.json(), "refused");
  };
  const NOWHERE = 987_654;
  const row = (agentId: number): Promise<unknown> =>
    runInDurableObject(
      env.TenantDomain.getByName(org()),
      (_i: TenantDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "SELECT role, giver_root AS giver FROM access WHERE repo_id = ? AND account_id = ?",
            REPOS.orgRepo,
            agentId,
          )
          .toArray(),
    );

  it("says who may give one, and one they can't read answers as one that isn't there", async () => {
    const both = [REPOS.orgRepo, NOWHERE];
    const missing = { repoId: NOWHERE, why: "not-found" };
    expect(await refusedOf(await asks("person", both, null))).toEqual([
      missing,
    ]);
    // A member reads it by the base role, and doesn't administer it.
    expect(await refusedOf(await asks("member", both, null))).toEqual([
      { repoId: REPOS.orgRepo, why: "not-admin" },
      missing,
    ]);
    expect(await refusedOf(await asks("stranger", both, null))).toEqual([
      { repoId: REPOS.orgRepo, why: "not-found" },
      missing,
    ]);
    // Asking gives nothing.
    expect(await row(A.agent)).toEqual([]);
  });

  /** Who hears of the agent's new role, and whose act each line says it was. */
  const toldOf = () =>
    runInDurableObject(
      env.TenantDomain.getByName(org()),
      (instance: TenantDomain, state: DurableObjectState) => {
        const context = instance.context;
        if (context === undefined) throw new Error("no context");
        return state.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'told/agent-role'",
          )
          .toArray()
          .map((r) => {
            const m = JSON.parse(
              r.payload,
            ) as ReachAgentToldOps.AgentRoleMessage;
            return {
              by: m.by,
              to: ReachAgentToldOps.deliveriesOf(context, m).map((l) => l.to),
            };
          });
      },
    );

  it("names the person naming it as who gave it its role, so they aren't told of their own act (githost#729)", async () => {
    await refusedOf(await asks("person", [REPOS.orgRepo], A.agent, false));
    expect(await toldOf()).toEqual([{ by: A.person, to: [A.agent] }]);
  });

  it("tells an agent nothing of the roles it's made with: they'd wake one that never began (#240)", async () => {
    await refusedOf(await asks("person", [REPOS.orgRepo], A.agent));
    expect(await row(A.agent)).toEqual([{ role: "write", giver: null }]);
    expect(await toldOf()).toEqual([]);
  });

  it("gives them to that person's own agent as an administrator's grant, and nothing where they aren't one", async () => {
    expect(
      await refusedOf(await asks("person", [REPOS.orgRepo, NOWHERE], A.agent)),
    ).toEqual([{ repoId: NOWHERE, why: "not-found" }]);
    // Given by a person, so it counts as itself in reviews.
    expect(await row(A.agent)).toEqual([{ role: "write", giver: null }]);
    await ok(
      org(),
      "DELETE",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.agent),
      as("person"),
    );
    // Somebody else's agent, whoever asks, and any agent asking for itself.
    const theirs = await asks("member", [REPOS.orgRepo], A.agent);
    expect(theirs.status).toBe(422);
    await theirs.text();
    const itself = await asks("agent", [REPOS.orgRepo], A.agent);
    expect(itself.status).toBe(403);
    await itself.text();
    expect(await row(A.agent)).toEqual([]);
  });

  it("is auth's alone to ask, on a person's seal", async () => {
    const body = {
      repos: [REPOS.orgRepo],
      role: "write",
      agentId: A.agent,
      making: true,
    };
    for (const caller of [
      as("person"),
      {
        kind: "service",
        iss: "api",
        purpose: "named",
        for: null,
        on: "person",
      },
      {
        kind: "service",
        iss: "auth",
        purpose: "reach",
        for: null,
        on: "person",
      },
    ] satisfies Caller[]) {
      const res = await call(org(), "POST", "/reach/named", caller, body);
      expect([401, 403]).toContain(res.status);
      await res.text();
    }
    expect(await row(A.agent)).toEqual([]);
  });
});

describe("a writer bringing their own agent (githost#648)", () => {
  /** The member's agents, in a block of the member's own: it writes in orgRepo and doesn't administer it. */
  const BROUGHT = A.agent + 50 * BLOCK_SIZE;
  const org = (): string => tenantName("org");
  const at = (id: number): string =>
    "/reach/access/" + String(REPOS.orgRepo) + "/" + String(id);
  beforeEach(async () => {
    await buildWorld();
    await applyDirectory(env.directory);
    await env.directory.batch([
      env.directory
        .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
        .bind(blockOf(A.agent), A.person),
      env.directory
        .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
        .bind(blockOf(BROUGHT), A.member),
    ]);
    expect(blockOf(BROUGHT)).not.toBe(blockOf(A.agent));
    await memberAt("write");
  });
  /** The member's own role, as the organization's owner gives it. */
  const memberAt = (role: Reach.Role, refs: readonly string[] | null = null) =>
    ok(org(), "PUT", at(A.member), as("person"), { role, refs, paths: null });
  const put = (
    who: Account,
    id: number,
    role: Reach.Role,
    refs: readonly string[] | null = null,
  ): Promise<Response> =>
    call(org(), "PUT", at(id), as(who), { role, refs, paths: null });
  /** A call's status, and the type its refusal names. */
  const said = async (res: Response): Promise<readonly unknown[]> => {
    const body: unknown = await res.json();
    return [res.status, res.status < 300 ? "ok" : field(body, "type")];
  };
  const row = async (id: number): Promise<unknown> =>
    runInDurableObject(
      env.TenantDomain.getByName(org()),
      (_i: TenantDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "SELECT role, refs, brought_by AS broughtBy FROM access WHERE repo_id = ? AND account_id = ?",
            REPOS.orgRepo,
            id,
          )
          .toArray(),
    );
  /** The member's agent as the organization's Tenant hears of it: made by the member. */
  const known = (id: number, chain: readonly number[] = [A.member]) =>
    deliver(org(), { kind: "account", id }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: id,
        login: "member/agent-" + String(id),
        kind: "Bot",
        ownerId: A.member,
        name: "agent-" + String(id),
      },
      standingEvent(2, id, 0),
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: id,
        chain: [...chain],
      },
    ]);
  /**
   * Whom `id`, acting with `chain`, counts as in a required review there; null, itself. Read as the role answer
   * reads it (ReachSql.countsAt), here in the organization's Tenant: the member's own Tenant isn't in this world.
   */
  const countedAs = async (
    id: number,
    chain: readonly number[],
  ): Promise<number | null> => {
    const accounts = [id, ...chain];
    const at = await runInDurableObject(
      env.TenantDomain.getByName(org()),
      (_i: TenantDomain, state: DurableObjectState) =>
        ReachSql.countsAt(state.storage.sql, REPOS.orgRepo, accounts),
    );
    return at === 0 ? null : (accounts[at] ?? null);
  };

  it("brings it at write or below, and it counts as the writer in a review, so it never approves their work", async () => {
    await known(BROUGHT);
    await known(BROUGHT + 1);
    await known(BROUGHT + 2, [BROUGHT, A.member]);
    expect(await said(await put("member", BROUGHT, "write"))).toEqual([
      200,
      "ok",
    ]);
    expect(await row(BROUGHT)).toEqual([
      { role: "write", refs: null, broughtBy: A.member },
    ]);
    // Whoever administers it sees who brought it, where they see who has access.
    const listed = (await ok(
      org(),
      "GET",
      "/reach/people?affiliation=direct&repoId=" + String(REPOS.orgRepo),
      as("person"),
    )) as { people: { accountId: number; broughtBy?: number }[] };
    expect(listed.people.find((p) => p.accountId === BROUGHT)?.broughtBy).toBe(
      A.member,
    );
    expect(await countedAs(BROUGHT, [A.member])).toBe(A.member);
    // A second agent of theirs counts as them too: one person, however many agents, is one review.
    expect(await said(await put("member", BROUGHT + 1, "triage"))).toEqual([
      200,
      "ok",
    ]);
    expect(await countedAs(BROUGHT + 1, [A.member])).toBe(A.member);
    // And so does an agent one of them made, whatever its maker gave it.
    expect(await countedAs(BROUGHT + 2, [BROUGHT, A.member])).toBe(A.member);
  });

  it("tells each agent a writer brought when their branches or folders narrow, in one line that wakes nobody", async () => {
    // Kept from the drain, so each message is read as it was queued, and run here as the drain would.
    const narrowed = ReachAgentToldOps.narrowed;
    const spies = [
      vi.spyOn(ReachAgentToldOps, "tell").mockResolvedValue(),
      vi.spyOn(ReachAgentToldOps, "narrowed").mockReturnValue(),
    ];
    onTestFinished(() => {
      for (const spy of spies) spy.mockRestore();
    });
    await deliver(org(), { kind: "account", id: A.member }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: A.member,
        login: "member",
        kind: "User",
        ownerId: null,
        name: "Member",
      },
    ]);
    await known(BROUGHT);
    await known(BROUGHT + 1);
    expect(await said(await put("member", BROUGHT, "write"))).toEqual([
      200,
      "ok",
    ]);
    expect(await said(await put("member", BROUGHT + 1, "triage"))).toEqual([
      200,
      "ok",
    ]);
    /** What the queue holds of `type`, taken from it. */
    const take = (sql: SqlStorage, type: string): unknown[] => {
      const out = sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = ?",
          type,
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.payload));
      sql.exec("DELETE FROM actor_queue WHERE type = ?", type);
      return out;
    };
    /** How many told/brought-limits are queued, taken. */
    const narrowings = () =>
      runInDurableObject(
        env.TenantDomain.getByName(org()),
        (_i: TenantDomain, state: DurableObjectState) =>
          take(state.storage.sql, "told/brought-limits").length,
      );
    /** The lines to send, told/brought-limits run first as the drain would. */
    const queued = () =>
      runInDurableObject(
        env.TenantDomain.getByName(org()),
        (instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const context = instance.context;
          if (context === undefined) throw new Error("no context");
          for (const m of take(sql, "told/brought-limits"))
            narrowed(context, m as ReachAgentToldOps.BroughtLimitsMessage);
          return take(sql, "told/agent-role").flatMap((m) =>
            ReachAgentToldOps.deliveriesOf(
              context,
              m as ReachAgentToldOps.AgentRoleMessage,
            ).map((l) => ({
              to: l.to,
              title: l.delivery.subject.title,
              reach: l.delivery.reach ?? null,
              repo: l.delivery.repo?.repoId ?? null,
            })),
          );
        },
      );
    await queued();
    const limit = (
      paths: readonly string[] | null,
      refs: readonly string[] | null,
    ) =>
      ok(org(), "PUT", at(A.member), as("person"), {
        role: "write",
        refs,
        paths,
      });
    // The owner narrows the member to docs/: each agent they brought hears it, and only it.
    await limit(["docs/"], null);
    const lines = await queued();
    const byTo = (a: readonly unknown[], b: readonly unknown[]): number =>
      Number(a[0]) - Number(b[0]);
    expect(lines.map((l) => [l.to, l.reach, l.repo]).sort(byTo)).toEqual(
      [
        [BROUGHT, "send", REPOS.orgRepo],
        [BROUGHT + 1, "send", REPOS.orgRepo],
      ].sort(byTo),
    );
    expect(lines[0]?.title).toMatch(
      /^member's access to \S+\/\S+ now covers only docs\/, so yours reaches no further\.$/,
    );
    // On a branch too, said as a person would.
    await limit(["docs/"], ["refs/heads/main"]);
    expect((await queued())[0]?.title).toMatch(
      / now covers only docs\/ on main, so yours reaches no further\.$/,
    );
    // The same limits again, or lifted, tell nobody.
    await limit(["docs/"], ["refs/heads/main"]);
    expect(await narrowings()).toBe(0);
    await limit(null, null);
    expect(await narrowings()).toBe(0);
  });

  it("never brings admin, anyone else's agent, or anyone at all from somebody who only reads", async () => {
    expect(await said(await put("member", BROUGHT, "admin"))).toEqual([
      403,
      "forbidden",
    ]);
    // person's agent: the member isn't who it answers to.
    expect(await said(await put("member", A.agent, "write"))).toEqual([
      422,
      "invite-them",
    ]);
    await memberAt("read");
    expect(await said(await put("member", BROUGHT, "read"))).toEqual([
      403,
      "forbidden",
    ]);
    // Nor through the act of making it.
    const named = await call(
      org(),
      "POST",
      "/reach/named",
      {
        kind: "service",
        iss: "auth",
        purpose: "named",
        for: null,
        on: "member",
      },
      { repos: [REPOS.orgRepo], role: "write", agentId: BROUGHT, making: true },
    );
    expect(await named.json()).toEqual({
      refused: [{ repoId: REPOS.orgRepo, why: "not-admin" }],
    });
    expect(await row(BROUGHT)).toEqual([]);
  });

  it("is all that what `git` and `gh` use in a codespace gives a role: it invites nobody, changes no one's, and answers no invitation", async () => {
    /** auth's Codespace.TOKEN_MAY, in every repository its person can reach. */
    const codespaces = async (
      who: Account,
      method: string,
      path: string,
      body: unknown,
    ): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...principal(who),
          token: {
            id: "codespace:r-harbor",
            scopes: {
              metadata: "read",
              contents: "write",
              workflows: "write",
              issues: "write",
              pull_requests: "write",
              checks: "write",
              actions: "write",
              deployments: "write",
            },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      const res = await env.TenantDomain.getByName(org()).fetch(
        "https://tenant.local" + path,
        {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          ...(body === null ? {} : { body: JSON.stringify(body) }),
        },
      );
      await res.text();
      return res.status;
    };
    const role = { role: "read", refs: null, paths: null };
    const invite = {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.stranger,
      ...role,
    };
    // The organization's owner, who may do each of these signed in.
    for (const [method, path, body] of [
      ["PUT", at(A.member), role],
      ["DELETE", at(A.member), null],
      ["POST", "/reach/invitations", invite],
    ] as const)
      expect(
        await codespaces("person", method, path, body),
        method + " " + path,
      ).toBe(403);
    const made = await ok(
      org(),
      "POST",
      "/reach/invitations",
      as("person"),
      invite,
    );
    const answer =
      "/reach/invitations/" + String(field(made, "inviteId")) + "/accept";
    expect(await codespaces("stranger", "POST", answer, null)).toBe(403);
    expect(await row(A.stranger)).toEqual([]);
    expect(await row(A.member)).toMatchObject([{ role: "write" }]);
    // Their own agent they may bring, as any credential of theirs that writes there may.
    expect(
      await codespaces("member", "PUT", at(BROUGHT), {
        ...role,
        role: "admin",
      }),
    ).toBe(403);
    expect(await codespaces("member", "PUT", at(BROUGHT), role)).toBe(200);
  });

  it("gives it its role as the writer makes it, and says so in the audit log", async () => {
    const named = await call(
      org(),
      "POST",
      "/reach/named",
      {
        kind: "service",
        iss: "auth",
        purpose: "named",
        for: null,
        on: "member",
      },
      { repos: [REPOS.orgRepo], role: "write", agentId: BROUGHT, making: true },
    );
    expect(await named.json()).toEqual({ refused: [] });
    expect(await row(BROUGHT)).toEqual([
      { role: "write", refs: null, broughtBy: A.member },
    ]);
    const log = (await ok(org(), "GET", "/audit", as("person"))) as Audit.Page;
    expect(
      log.entries
        .filter((e) => e.entry.what === "role" && e.entry.who?.id === BROUGHT)
        .map((e) => e.entry.after),
    ).toEqual([
      { role: "write", refs: null, paths: null, broughtBy: A.member },
    ]);
  });

  it("taken off by its own person, comes back when they bring it; past an administrator, never (#898)", async () => {
    await known(BROUGHT);
    const ask = async (role: Reach.Role, checkFor = BROUGHT) =>
      (
        await call(
          org(),
          "POST",
          "/reach/named",
          {
            kind: "service",
            iss: "auth",
            purpose: "named",
            for: null,
            on: "member",
          },
          {
            repos: [REPOS.orgRepo],
            role,
            agentId: null,
            making: false,
            checkFor,
          },
        )
      ).json();
    const refused = (why: string) => ({
      refused: [{ repoId: REPOS.orgRepo, why }],
    });
    await put("member", BROUGHT, "write").then(said);
    // Twice, as a retry or a second tab would: it's still theirs to bring back.
    await ok(org(), "DELETE", at(BROUGHT), as("member"));
    await ok(org(), "DELETE", at(BROUGHT), as("member"));
    expect(await row(BROUGHT)).toEqual([]);
    expect(await ask("read")).toEqual({ refused: [] });
    expect(await said(await put("member", BROUGHT, "read"))).toEqual([
      200,
      "ok",
    ]);
    expect(await row(BROUGHT)).toEqual([
      { role: "read", refs: null, broughtBy: A.member },
    ]);
    // Nothing of the removal is left: an administrator's list of who's kept out doesn't name it.
    expect(
      await ok(
        org(),
        "GET",
        "/reach/repos/" + String(REPOS.orgRepo) + "/shut-out",
        as("person"),
      ),
    ).toEqual({ accountIds: [], next: null });
    // Taken off by its person, then by an administrator too: the administrator's stands.
    await ok(org(), "DELETE", at(BROUGHT), as("member"));
    await ok(org(), "DELETE", at(BROUGHT), as("person"));
    expect(await said(await put("member", BROUGHT, "read"))).toEqual([
      403,
      "agent-removed",
    ]);
    expect(await ask("read")).toEqual(refused("removed"));
    // Its person taking it off again changes nothing about that.
    await ok(org(), "DELETE", at(BROUGHT), as("member"));
    expect(await ask("read")).toEqual(refused("removed"));
    // A role an administrator set isn't traded for a wider one by taking it off and bringing it.
    await known(BROUGHT + 1);
    await put("member", BROUGHT + 1, "write").then(said);
    await ok(org(), "PUT", at(BROUGHT + 1), as("person"), {
      role: "read",
      refs: null,
      paths: null,
    });
    expect(await ask("write", BROUGHT + 1)).toEqual(refused("admin-set"));
    await ok(org(), "DELETE", at(BROUGHT + 1), as("member"));
    await ok(org(), "DELETE", at(BROUGHT + 1), as("member"));
    expect(await said(await put("member", BROUGHT + 1, "write"))).toEqual([
      403,
      "agent-removed",
    ]);
    expect(await row(BROUGHT + 1)).toEqual([]);
  });

  it("once an administrator gives it a role, it counts as itself, and once one takes it off, only an administrator brings it back", async () => {
    await known(BROUGHT);
    await put("member", BROUGHT, "write").then(said);
    await ok(org(), "PUT", at(BROUGHT), as("person"), {
      role: "write",
      refs: null,
      paths: null,
    });
    expect(await row(BROUGHT)).toEqual([
      { role: "write", refs: null, broughtBy: null },
    ]);
    expect(await countedAs(BROUGHT, [A.member])).toBe(null);
    // Lowered by an administrator, it stays lowered: its person can't put it back at write.
    await ok(org(), "PUT", at(BROUGHT), as("person"), {
      role: "read",
      refs: null,
      paths: null,
    });
    expect(await said(await put("member", BROUGHT, "write"))).toEqual([
      403,
      "forbidden",
    ]);
    expect(await row(BROUGHT)).toEqual([
      { role: "read", refs: null, broughtBy: null },
    ]);
    await ok(org(), "DELETE", at(BROUGHT), as("person"));
    expect(await said(await put("member", BROUGHT, "write"))).toEqual([
      403,
      "agent-removed",
    ]);
    const named = await call(
      org(),
      "POST",
      "/reach/named",
      {
        kind: "service",
        iss: "auth",
        purpose: "named",
        for: null,
        on: "member",
      },
      { repos: [REPOS.orgRepo], role: "write", agentId: BROUGHT, making: true },
    );
    expect(await named.json()).toEqual({
      refused: [{ repoId: REPOS.orgRepo, why: "removed" }],
    });
    expect(await row(BROUGHT)).toEqual([]);
    // An administrator brings it back as they would anyone's agent with no role here: by inviting it, which
    // its person accepts.
    expect(await said(await put("person", BROUGHT, "read"))).toEqual([
      422,
      "invite-them",
    ]);
  });

  it("holds it within the writer's own branches", async () => {
    await memberAt("write", ["main"]);
    await put("member", BROUGHT, "write").then(said);
    expect(await row(BROUGHT)).toEqual([
      {
        role: "write",
        refs: JSON.stringify(["refs/heads/main"]),
        broughtBy: A.member,
      },
    ]);
    expect(
      await said(await put("member", BROUGHT + 1, "write", ["release"])),
    ).toEqual([403, "forbidden"]);
    // Its role set again with no limit named, it keeps the narrower one it has.
    const seen = async (): Promise<unknown> =>
      field(((await row(BROUGHT)) as readonly unknown[])[0], "refs");
    await memberAt("write", ["main", "docs/*"]);
    expect(await seen()).toBe(JSON.stringify(["refs/heads/main"]));
    const again = await call(org(), "PUT", at(BROUGHT), as("member"), {
      role: "triage",
    });
    expect(again.status).toBe(200);
    await again.text();
    expect(await seen()).toBe(JSON.stringify(["refs/heads/main"]));
  });

  it("brings at most MAX_BROUGHT, and changing one already brought isn't another", async () => {
    for (let i = 0; i < ReachSql.MAX_BROUGHT; i++)
      expect([
        i,
        ...(await said(await put("member", BROUGHT + i, "read"))),
      ]).toEqual([i, 200, "ok"]);
    expect(
      await said(await put("member", BROUGHT + ReachSql.MAX_BROUGHT, "read")),
    ).toEqual([422, "too-many-brought"]);
    expect(await said(await put("member", BROUGHT, "write"))).toEqual([
      200,
      "ok",
    ]);
  });

  describe("when the organization says no", () => {
    /** The role `id`, acting for the member, holds in orgRepo, as a repository asking reads it. */
    const roleOf = async (id: number): Promise<unknown> =>
      Reflect.get(
        Object(
          await ok(
            org(),
            "GET",
            "/reach/role?repoId=" +
              String(REPOS.orgRepo) +
              "&accountId=" +
              String(id) +
              "&chain=" +
              String(A.member),
            repoSvc("authorize"),
          ),
        ),
        "role",
      );
    const setting = (allowed: boolean) =>
      call(org(), "PUT", "/reach/writers-bring", as("person"), { allowed });
    const drain = async (): Promise<void> => {
      // The no's own steps, run as the queue runs them, until none is left; the told and views messages
      // they queue call Tenants and repositories this world doesn't have.
      await runInDurableObject(
        env.TenantDomain.getByName(org()),
        (instance: TenantDomain, state: DurableObjectState) => {
          const context = instance.initContext(directoryReads(env.directory));
          if (context === undefined) throw new Error("no context");
          const sql = state.storage.sql;
          const waiting = (): number =>
            sql
              .exec<{ n: number }>(
                "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'reach/brought-ended'",
              )
              .one().n;
          for (let i = 0; waiting() > 0 && i < 10; i++) {
            sql.exec(
              "DELETE FROM actor_queue WHERE type = 'reach/brought-ended'",
            );
            ReachOps.broughtEnded(context, Date.now());
          }
        },
      );
    };
    const named = (agentId: number) =>
      call(
        org(),
        "POST",
        "/reach/named",
        {
          kind: "service",
          iss: "auth",
          purpose: "named",
          for: null,
          on: "member",
        },
        { repos: [REPOS.orgRepo], role: "write", agentId, making: true },
      );

    it("ends what writers brought to a private repository at once, and the queue removes it as following from the no", async () => {
      await known(BROUGHT);
      await put("member", BROUGHT, "write").then(said);
      expect(await roleOf(BROUGHT)).toBe("write");
      expect(
        await ok(org(), "GET", "/reach/writers-bring", as("person")),
      ).toEqual({
        allowed: true,
        brought: {
          count: 1,
          more: false,
          people: [{ accountId: A.member, agents: 1, agentIds: [BROUGHT] }],
        },
      });
      const res = await setting(false);
      expect(res.status).toBe(200);
      expect(Reflect.get(Object(await res.json()), "allowed")).toBe(false);
      // The row is still there until the queue runs, and gives nothing already.
      expect(await row(BROUGHT)).toHaveLength(1);
      expect(await roleOf(BROUGHT)).toBe(null);
      // Nobody brings another, by either way in.
      await known(BROUGHT + 1);
      expect(await said(await put("member", BROUGHT + 1, "write"))).toEqual([
        403,
        "writers-cannot-bring",
      ]);
      expect(await (await named(BROUGHT + 1)).json()).toEqual({
        refused: [{ repoId: REPOS.orgRepo, why: "org-no" }],
      });
      await drain();
      expect(await row(BROUGHT)).toEqual([]);
      expect(
        await ok(org(), "GET", "/reach/writers-bring", as("person")),
      ).toEqual({
        allowed: false,
        brought: { count: 0, more: false, people: [] },
      });
      const log = (await ok(
        org(),
        "GET",
        "/audit",
        as("person"),
      )) as Audit.Page;
      const ended = log.entries.filter(
        (e) =>
          e.entry.what === "role" &&
          e.entry.who?.id === BROUGHT &&
          e.entry.after === null,
      );
      expect(ended).toHaveLength(1);
      expect(ended[0]?.entry).toMatchObject({
        by: { id: A.person },
        from: { why: "writers-said-no" },
      });
      expect(
        log.entries
          .filter((e) => e.entry.what === "writers-bring")
          .map((e) => e.entry.after),
      ).toEqual([{ allowed: false }]);
    });

    it("leaves a role an administrator gave, and covers a repository made private while it stands", async () => {
      await known(BROUGHT);
      await known(BROUGHT + 1);
      await put("member", BROUGHT, "write").then(said);
      await put("member", BROUGHT + 1, "write").then(said);
      // An administrator takes BROUGHT on as its own: it's theirs now, not the writer's.
      await ok(org(), "PUT", at(BROUGHT), as("person"), {
        role: "write",
        refs: null,
        paths: null,
      });
      expect((await setting(false)).status).toBe(200);
      await drain();
      expect(await row(BROUGHT)).toEqual([
        { role: "write", refs: null, broughtBy: null },
      ]);
      expect(await roleOf(BROUGHT)).toBe("write");
      expect(await row(BROUGHT + 1)).toEqual([]);
      // Made public, the repository takes what writers bring: the no is about private ones.
      await deliver(org(), { kind: "repo", id: REPOS.orgRepo }, [
        {
          type: "repo/visibility",
          seq: 2,
          at: 0,
          repoId: REPOS.orgRepo,
          visibility: "public",
        },
      ]);
      expect(await said(await put("member", BROUGHT + 1, "write"))).toEqual([
        200,
        "ok",
      ]);
      expect(await roleOf(BROUGHT + 1)).toBe("write");
      // Made private again while the no stands, it ends at once what was brought while it was public, and
      // the queue removes it; the administrator's stays.
      await deliver(org(), { kind: "repo", id: REPOS.orgRepo }, [
        {
          type: "repo/visibility",
          seq: 3,
          at: 0,
          repoId: REPOS.orgRepo,
          visibility: "private",
        },
      ]);
      expect(await roleOf(BROUGHT + 1)).toBe(null);
      await drain();
      expect(await row(BROUGHT + 1)).toEqual([]);
      expect(await roleOf(BROUGHT)).toBe("write");
    });

    it("lets writers bring theirs again after a yes, keeping what's brought since while the no's pages finish", async () => {
      await known(BROUGHT);
      await known(BROUGHT + 1);
      await put("member", BROUGHT, "write").then(said);
      expect((await setting(false)).status).toBe(200);
      expect((await setting(true)).status).toBe(200);
      // Brought before the no: it stays ended, yes or no.
      expect(await roleOf(BROUGHT)).toBe(null);
      expect(await said(await put("member", BROUGHT + 1, "write"))).toEqual([
        200,
        "ok",
      ]);
      expect(await roleOf(BROUGHT + 1)).toBe("write");
      await drain();
      expect(await row(BROUGHT)).toEqual([]);
      expect(await row(BROUGHT + 1)).toEqual([
        { role: "write", refs: null, broughtBy: A.member },
      ]);
      expect(await roleOf(BROUGHT + 1)).toBe("write");
    });

    it("names who has nothing here but the base role, to an owner alone", async () => {
      const only = async () =>
        await ok(org(), "GET", "/reach/base/only", as("person"));
      const before = (await only()) as Reach.BaseOnlyAnswer;
      const LONE = 7_001;
      const TEAMED = 7_002;
      const GIVEN = 7_003;
      const EMPTY = 7_004;
      // Their only role, and their team's, is on a repository that was deleted: kept for its restore.
      const DELETED = 7_005;
      const TEAM_DELETED = 7_006;
      // Given only a public repository, which anyone can read: they lose every other one.
      const OPEN = 7_007;
      const GONE = 9_999_999;
      await runInDurableObject(
        env.TenantDomain.getByName(org()),
        (_i: unknown, state: DurableObjectState) =>
          seeded(state, () => {
            const { sql } = state.storage;
            for (const id of [
              LONE,
              TEAMED,
              GIVEN,
              EMPTY,
              DELETED,
              TEAM_DELETED,
              OPEN,
            ])
              sql.exec(
                "INSERT INTO members (account_id, role) VALUES (?, 'member')",
                id,
              );
            for (const [team, person] of [
              [901, TEAMED],
              // A team that gives nothing keeps nobody in.
              [902, EMPTY],
              [903, TEAM_DELETED],
            ] as const) {
              sql.exec(
                "INSERT INTO teams (team_id, slug, name) VALUES (?, ?, ?)",
                team,
                `t${String(team)}`,
                `t${String(team)}`,
              );
              sql.exec(
                "INSERT INTO team_members (team_id, account_id) VALUES (?, ?)",
                team,
                person,
              );
            }
            sql.exec(
              "INSERT INTO team_grants (repo_id, team_id, role) VALUES (?, 901, 'read')",
              REPOS.orgRepo,
            );
            sql.exec(
              "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'read')",
              REPOS.orgRepo,
              GIVEN,
            );
            sql.exec(
              "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (9000001, 'octo-org/second', ?, 'internal')",
              A.org,
            );
            sql.exec(
              "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (9000002, 'octo-org/open', ?, 'public')",
              A.org,
            );
            sql.exec(
              "INSERT INTO access (repo_id, account_id, role) VALUES (9000002, ?, 'write')",
              OPEN,
            );
            sql.exec(
              "INSERT INTO team_grants (repo_id, team_id, role) VALUES (?, 903, 'write')",
              GONE,
            );
            sql.exec(
              "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'write')",
              GONE,
              DELETED,
            );
          }),
      );
      const after = (await only()) as Reach.BaseOnlyAnswer;
      expect(after).toMatchObject({
        count: before.count + 5,
        more: false,
        accountIds: [
          ...before.accountIds,
          LONE,
          EMPTY,
          DELETED,
          TEAM_DELETED,
          OPEN,
        ],
        keep: before.keep + 2,
      });
      // Those who keep the one repository they were given lose each other that isn't public, by name.
      const closed = await runInDurableObject(
        env.TenantDomain.getByName(org()),
        (_i: unknown, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ name: string }>(
              "SELECT name FROM repos WHERE owner_id = ? AND visibility <> 'public' AND repo_id <> ? ORDER BY name_lc",
              A.org,
              REPOS.orgRepo,
            )
            .toArray()
            .map((r) => r.name),
      );
      expect(closed.length).toBeGreaterThan(0);
      expect(after.losses?.repositories).toBe(closed.length + 1);
      const [kept] = await runInDurableObject(
        env.TenantDomain.getByName(org()),
        (_i: unknown, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ name: string }>(
              "SELECT name FROM repos WHERE repo_id = ?",
              REPOS.orgRepo,
            )
            .toArray(),
      );
      for (const accountId of [TEAMED, GIVEN])
        expect(after.losses?.people).toContainEqual({
          accountId,
          count: closed.length,
          names: closed,
          keeps: { count: 1, names: [kept?.name] },
        });
      // Agents go by their person: one with a role on what its person loses, whether its own or on every repository.
      const AGENT = 1_073_741_824 * 2;
      const WITH_LONE = AGENT + 1;
      const ON_KEPT = AGENT + 2;
      const EVERYWHERE = AGENT + 3;
      const KEPT_OUT = AGENT + 4;
      const RETIRED = AGENT + 5;
      const NO_PERSON = AGENT + 6;
      // A member's own, whose chain its home keeps and this one doesn't: held as its owner's, or with no row at all.
      const MEMBERS_OWN = AGENT + 7;
      const NO_ROW = AGENT + 8;
      await runInDurableObject(
        env.TenantDomain.getByName(org()),
        (_i: unknown, state: DurableObjectState) =>
          seeded(state, () => {
            const { sql } = state.storage;
            for (const [id, person] of [
              [WITH_LONE, LONE],
              [ON_KEPT, GIVEN],
              [EVERYWHERE, GIVEN],
              [KEPT_OUT, GIVEN],
              [RETIRED, LONE],
              [NO_PERSON, undefined],
            ] as const)
              sql.exec(
                "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain, retired_at) VALUES (?, ?, 'Bot', '', ?, ?, ?)",
                id,
                `bot-${String(id)}`,
                A.org,
                JSON.stringify([
                  AGENT + 9,
                  ...(person === undefined ? [] : [person]),
                ]),
                id === RETIRED ? 1 : null,
              );
            sql.exec(
              "INSERT INTO accounts (account_id, login, kind, name) VALUES (?, 'lone-7001', 'User', '')",
              LONE,
            );
            sql.exec(
              "INSERT INTO accounts (account_id, login, kind, name, owner_id) VALUES (?, 'lone-bot', 'Bot', '', ?)",
              MEMBERS_OWN,
              LONE,
            );
            for (const [repo, agent] of [
              [9_000_001, MEMBERS_OWN],
              [9_000_001, WITH_LONE],
              [REPOS.orgRepo, ON_KEPT],
              // On a public one, which nobody loses.
              [9_000_002, ON_KEPT],
              [9_000_001, RETIRED],
              [9_000_001, NO_PERSON],
            ] as const)
              sql.exec(
                "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'write')",
                repo,
                agent,
              );
            for (const agent of [EVERYWHERE, KEPT_OUT])
              sql.exec(
                "INSERT INTO agent_all (account_id, role, given_at) VALUES (?, 'write', 1)",
                agent,
              );
            sql.exec(
              "INSERT INTO shut_out (repo_id, account_id) SELECT repo_id, ? FROM repos WHERE owner_id = ? AND visibility <> 'public'",
              KEPT_OUT,
              A.org,
            );
          }),
      );
      const agents = ((await only()) as Reach.BaseOnlyAnswer).losses?.agents;
      const were = after.losses?.agents;
      expect(were).toBeDefined();
      expect(agents).toEqual({
        count: (were?.count ?? 0) + 3,
        accountIds: [
          ...(were?.accountIds ?? []),
          WITH_LONE,
          EVERYWHERE,
          MEMBERS_OWN,
        ].toSorted((a, b) => a - b),
      });
      // One nobody can name the person of: it isn't said that no other loses anything.
      await runInDurableObject(
        env.TenantDomain.getByName(org()),
        (_i: unknown, state: DurableObjectState) =>
          seeded(state, () => {
            state.storage.sql.exec(
              "INSERT INTO access (repo_id, account_id, role) VALUES (9000001, ?, 'read')",
              NO_ROW,
            );
          }),
      );
      expect(
        ((await only()) as Reach.BaseOnlyAnswer).losses?.agents,
      ).toBeNull();
      // Once the directory has it, as its owner's.
      await env.directory.batch([
        env.directory
          .prepare(
            "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (?, 'lone-7001', 'lone-7001', 'User', 0) ON CONFLICT DO NOTHING",
          )
          .bind(LONE),
        env.directory
          .prepare(
            "INSERT INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'far', 'far')",
          )
          .bind(NO_ROW, LONE),
      ]);
      expect(
        ((await only()) as Reach.BaseOnlyAnswer).losses?.agents?.accountIds,
      ).toContain(NO_ROW);
      // The directory is every test's here.
      await env.directory.batch([
        env.directory.prepare("DELETE FROM agents WHERE id = ?").bind(NO_ROW),
        env.directory.prepare("DELETE FROM accounts WHERE id = ?").bind(LONE),
      ]);
      for (const [who, status] of [
        ["member", 403],
        ["stranger", 404],
      ] as const)
        expect(
          (await call(org(), "GET", "/reach/base/only", as(who))).status,
        ).toBe(status);
    });

    it("is the owners' to read and to set", async () => {
      // A member is refused; anyone outside doesn't see it's there.
      for (const [who, status] of [
        ["member", 403],
        ["stranger", 404],
      ] as const) {
        expect(
          (await call(org(), "GET", "/reach/writers-bring", as(who))).status,
        ).toBe(status);
        expect(
          (
            await call(org(), "PUT", "/reach/writers-bring", as(who), {
              allowed: false,
            })
          ).status,
        ).toBe(status);
      }
      expect(
        (await call(org(), "PUT", "/reach/writers-bring", as("person"), {}))
          .status,
      ).toBe(400);
      expect(
        (
          await call(
            tenantName("person"),
            "GET",
            "/reach/writers-bring",
            as("person"),
          )
        ).status,
      ).toBe(404);
    });
  });
});

describe("roles for api's reach read", () => {
  beforeEach(buildWorld);

  /** S(api, reach) on `viewer`'s own seal, as api's reach read signs it. */
  async function seen(viewer: Principal): Promise<unknown> {
    const key = KEYS["api"];
    if (key === undefined) throw new Error("no test key for api");
    const seal = await testSeal({
      iss: "api",
      key,
      sub: {
        kind: "service",
        purpose: "reach",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: viewer,
        }),
      },
    });
    const res = await env.TenantDomain.getByName(tenantName("org")).fetch(
      "https://tenant.local/reach/roles",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repos: [REPOS.orgRepo],
          accounts: [A.orgAgent, A.person, A.member],
        }),
      },
    );
    expect(res.status).toBe(200);
    return res.json();
  }

  it("bounds an agent viewer by its chain: a reader in it sees only its own role, as read", async () => {
    // Agents hold their owner's repositories by explicit grants.
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    expect(await seen(principal("orgAgent"))).toEqual({
      roles: [
        { repoId: REPOS.orgRepo, accountId: A.orgAgent, role: "admin" },
        { repoId: REPOS.orgRepo, accountId: A.person, role: "admin" },
        { repoId: REPOS.orgRepo, accountId: A.member, role: "read" },
      ],
    });
    expect(await seen({ ...principal("orgAgent"), chain: [A.member] })).toEqual(
      {
        roles: [{ repoId: REPOS.orgRepo, accountId: A.orgAgent, role: "read" }],
      },
    );
  });
});

describe.each(["api", "web"] as const)("a comment box's %s read", (iss) => {
  beforeEach(buildWorld);

  const mentioned = (
    owner: Account,
    repoId: number,
    agentId: number,
    viewer: Account,
    chain: readonly number[] = [A.person],
  ): Promise<unknown> =>
    ok(
      tenantName(owner),
      "GET",
      "/reach/mentioned?repoId=" +
        String(repoId) +
        "&agentId=" +
        String(agentId) +
        "&chain=" +
        chain.join(","),
      { kind: "service", iss, purpose: "reach", for: null, on: viewer },
    );

  it("says an agent works on a public repository only by a role it was given, not by its openness", async () => {
    // personRepo is public: the stranger reads it, and no agent works there until it's let in.
    const other = A.orgAgent;
    const made = A.agent + 900;
    for (const id of [other, made])
      expect(
        await mentioned("person", REPOS.personRepo, id, "stranger"),
        String(id),
      ).toEqual({ reads: true, works: false, writes: false, offline: null });
    await ok(
      tenantName("person"),
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    // Two words, and never its role, even to someone who only reads.
    expect(
      await mentioned("person", REPOS.personRepo, A.agent, "stranger"),
    ).toEqual({ reads: true, works: true, writes: false, offline: null });
  });

  it("tells a reader of a private repository of an agent there, and an outsider nothing", async () => {
    const at = (viewer: Account): Promise<unknown> =>
      mentioned("org", REPOS.orgRepo, A.orgAgent, viewer);
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    expect(await at("member")).toEqual({
      reads: true,
      works: true,
      writes: false,
      offline: null,
    });
    expect(await at("person")).toEqual({
      reads: true,
      works: true,
      writes: true,
      offline: null,
    });
    expect(await at("stranger")).toEqual({
      reads: false,
      works: false,
      writes: false,
      offline: null,
    });
  });

  it("says an agent another agent made works only where it was given a role itself, never by its maker's", async () => {
    const made = A.agent + 900;
    const now = (): Promise<unknown> =>
      mentioned("person", REPOS.personRepo, made, "stranger", [
        A.agent,
        A.person,
      ]);
    const give = (id: number): Promise<unknown> =>
      ok(
        tenantName("person"),
        "PUT",
        "/reach/access/" + String(REPOS.personRepo) + "/" + String(id),
        as("person"),
        { role: "write", refs: null, paths: null },
      );
    await deliver(tenantName("person"), { kind: "account", id: made }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: made,
        login: "mona/worker",
        kind: "Bot",
        ownerId: A.person,
        name: "worker",
      },
    ]);
    expect(await now()).toEqual({
      reads: true,
      works: false,
      writes: false,
      offline: null,
    });
    await give(A.agent);
    expect(await now()).toEqual({
      reads: true,
      works: false,
      writes: false,
      offline: null,
    });
    await give(made);
    expect(await now()).toEqual({
      reads: true,
      works: true,
      writes: false,
      offline: null,
    });
  });

  it("says its computer is offline, by name to whose it is and in an organization to every reader", async () => {
    const off = (owner: Account, agentId: number, whose: number) =>
      runInDurableObject(
        env.TenantDomain.getByName(tenantName(owner)),
        (_, state) => {
          const wrote = state.storage.sql.exec(
            "UPDATE agent_listing SET run_state = 'asleep', run_offline = 'cedar', run_offline_of = ?, run_offline_since = 5 WHERE account_id = ?",
            whose,
            agentId,
          );
          expect(wrote.rowsWritten).toBeGreaterThan(0);
        },
      );
    const heard = (owner: Account, agentId: number, viewer: Account) =>
      mentioned(
        owner,
        owner === "org" ? REPOS.orgRepo : REPOS.personRepo,
        agentId,
        viewer,
      );
    await off("person", A.agent, A.person);
    expect(await heard("person", A.agent, "person")).toMatchObject({
      offline: { computer: "cedar" },
    });
    // The front passes it on only to who may read the agent's sessions; the name isn't even said to it.
    expect(await heard("person", A.agent, "stranger")).toMatchObject({
      offline: { computer: null },
    });
    await off("org", A.orgAgent, A.org);
    expect(await heard("org", A.orgAgent, "member")).toMatchObject({
      offline: { computer: "cedar" },
    });
    // Who can't read the repository hears nothing of it.
    expect(await heard("org", A.orgAgent, "stranger")).toMatchObject({
      reads: false,
      offline: null,
    });
  });

  it("is a front's on a viewer's seal, never a principal's own", async () => {
    const res = await call(
      tenantName("org"),
      "GET",
      "/reach/mentioned?repoId=" +
        String(REPOS.orgRepo) +
        "&agentId=" +
        String(A.orgAgent) +
        "&chain=",
      as("person"),
    );
    expect(res.status).toBe(401);
  });
});

describe("an ownerless organization", () => {
  beforeEach(buildWorld);

  it("is constructed only when the body says so, with no members, and refuses a person's owner call", async () => {
    const t = tenantName("newOrg");
    await ok(t, "DELETE", "/", auth("delete"));
    const unsaid = await call(t, "POST", "/", auth("construct"), {
      tenantId: A.newOrg,
      kind: "Organization",
      firstOwner: null,
    });
    expect(unsaid.status).toBe(422);
    const both = await call(t, "POST", "/", auth("construct"), {
      tenantId: A.newOrg,
      kind: "Organization",
      firstOwner: A.person,
      ownerless: true,
    });
    expect(both.status).toBe(422);
    await ok(t, "POST", "/", auth("construct"), {
      tenantId: A.newOrg,
      kind: "Organization",
      firstOwner: null,
      ownerless: true,
    });
    expect(
      await ok(t, "POST", "/reach/members/which", auth("members"), {
        ids: [A.person],
      }),
    ).toEqual({ members: [], owners: [], caller: null });
    const add = await call(
      t,
      "PUT",
      "/reach/members/" + String(A.member),
      as("person"),
      { role: "owner" },
    );
    // No one is inside: a person's owner call is an outsider's, told nothing (404), as at any org.
    expect(add.status).toBe(404);
  });

  it("isn't a person's", async () => {
    const t = tenantName("stranger");
    await ok(t, "DELETE", "/", auth("delete"));
    const res = await call(t, "POST", "/", auth("construct"), {
      tenantId: A.stranger,
      kind: "User",
      firstOwner: null,
      ownerless: true,
    });
    expect(res.status).toBe(422);
  });
});

describe("sources: what a home reads, told by each Tenant in order", () => {
  beforeEach(async () => {
    await buildWorld();
    // stranger's home: the world builds only person's and org's.
    await ok(tenantName("stranger"), "POST", "/", auth("construct"), {
      tenantId: A.stranger,
      kind: "User",
      firstOwner: null,
    });
  });

  const org = (): string => tenantName("org");
  const home = (): string => tenantName("stranger");
  const views: Caller = {
    kind: "service",
    iss: "repo",
    purpose: "views",
    for: null,
  };

  /** The org's queued deliveries, run now. */
  async function drainOrg(ranOut = false): Promise<void> {
    await runInDurableObject(
      env.TenantDomain.getByName(org()),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE scheduled < ? OR ?",
          // Not what waits for an invitation to run out, a week on, unless that's `ranOut`.
          Date.now() + 86_400_000,
          ranOut ? 1 : 0,
        );
        await instance.alarm();
      },
    );
  }

  const sources = (): Promise<unknown> =>
    ok(home(), "GET", "/views/sources", as("stranger"));

  it("makes a new org a source at its first owner's home as it's constructed, with no queue to run", async () => {
    // buildWorld constructed the org with the person as its first owner.
    const at = await ok(
      tenantName("person"),
      "GET",
      "/views/sources",
      as("person"),
    );
    expect(at).toMatchObject({
      sources: [{ sourceId: A.org, role: "owner" }],
      total: 1,
    });
  });

  it("tells auth what a person holds elsewhere, and withdraws their own invitations for it alone", async () => {
    // auth removing the account `who`, which nobody ever used (githost#320).
    const removing = (who: "stranger" | "person"): Caller => ({
      kind: "service",
      iss: "auth",
      purpose: "remove",
      for: who,
    });
    const invited = Object(
      await ok(org(), "POST", "/reach/invitations", as("person"), {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId: A.stranger,
        role: "read",
      }),
    ) as { inviteId: number };
    const waiting = { tenantId: A.org, inviteId: invited.inviteId };
    const held = async () =>
      Object(await ok(home(), "GET", "/views/held", removing("stranger"))) as {
        tenants: number;
        invitations: unknown[];
      };
    expect((await held()).tenants).toBe(0);
    expect((await held()).invitations).toContainEqual(waiting);
    // Only at their own home, and only what's theirs.
    const elsewhere = await call(
      home(),
      "GET",
      "/views/held",
      removing("person"),
    );
    expect(elsewhere.status).toBe(404);
    await elsewhere.text();
    const path = "/reach/invitations/" + String(invited.inviteId);
    await ok(org(), "DELETE", path, removing("person"));
    expect((await held()).invitations).toContainEqual(waiting);
    await ok(org(), "DELETE", path, removing("stranger"));
    expect((await held()).invitations).not.toContainEqual(waiting);
    // Nobody declined it: it ended as the account was removed.
    const [last] = await runInDurableObject(
      env.TenantDomain.getByName(org()),
      (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ entry: string }>(
            "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'invitation' ORDER BY seq DESC LIMIT 1",
          )
          .toArray(),
    );
    expect(JSON.parse(last?.entry ?? "null")).toMatchObject({
      who: { id: A.stranger },
      by: null,
      from: { why: "account-removed" },
    });
    // A role there counts, as a member's or on one repository.
    await ok(org(), "POST", "/reach/invitations/1/accept", as("stranger"));
    expect((await held()).tenants).toBe(1);
  });

  it("makes an org a source at its new member's home, with the role, and signs it after a miss", async () => {
    await ok(org(), "POST", "/reach/invitations/1/accept", as("stranger"));
    // No drain: the acceptance delivered it before it answered.
    expect(await sources()).toEqual({
      deleted: [],
      sources: [{ sourceId: A.org, role: "member", sig: null, epoch: 0 }],
      total: 1,
    });
    await ok(home(), "PUT", "/views/sources/" + String(A.org), as("stranger"), {
      sig: "s1",
      epoch: 4,
    });
    expect(await sources()).toEqual({
      deleted: [],
      sources: [{ sourceId: A.org, role: "member", sig: "s1", epoch: 4 }],
      total: 1,
    });
    // A role change clears what it signed: the next read asks the org again.
    await ok(
      org(),
      "PUT",
      "/reach/members/" + String(A.stranger),
      as("person"),
      { role: "owner" },
    );
    // No drain: the role change delivered it before it answered.
    expect(await sources()).toEqual({
      deleted: [],
      sources: [{ sourceId: A.org, role: "owner", sig: null, epoch: 0 }],
      total: 1,
    });
    expect(
      (
        await call(home(), "PUT", "/views/sources/999", as("stranger"), {
          sig: "s",
          epoch: 0,
        })
      ).status,
    ).toBe(404);
  });

  it("tells the home of a removal before the removal answers", async () => {
    await ok(org(), "POST", "/reach/invitations/1/accept", as("stranger"));
    await drainOrg();
    await ok(
      org(),
      "DELETE",
      "/reach/members/" + String(A.stranger),
      as("person"),
    );
    // No drain: the removal delivered it itself.
    expect(await sources()).toEqual({ deleted: [], sources: [], total: 0 });
  });

  it("tells the homes of a deleted org's people, who read it no more and still see it named, until it's restored", async () => {
    await ok(org(), "POST", "/reach/invitations/1/accept", as("stranger"));
    await drainOrg();
    const marked = async (
      seq: number,
      mark: { at: number; by: number; until: number } | null,
    ): Promise<void> => {
      await deliver(org(), { kind: "account", id: A.org }, [
        {
          type: "account/deletion",
          seq,
          at: 0,
          accountId: A.org,
          deletion: mark,
        },
      ]);
      // The walk, then what it queued for each home.
      await drainOrg();
      await drainOrg();
    };
    await marked(2, { at: 1_000, by: A.person, until: 2_000 });
    expect(await sources()).toEqual({
      deleted: [{ sourceId: A.org, role: "member" }],
      sources: [],
      total: 0,
    });
    expect(
      await ok(tenantName("person"), "GET", "/views/sources", as("person")),
    ).toMatchObject({ deleted: [{ sourceId: A.org, role: "owner" }] });
    await marked(3, null);
    expect(await sources()).toEqual({
      deleted: [],
      sources: [{ sourceId: A.org, role: "member", sig: null, epoch: 0 }],
      total: 1,
    });
  });

  it("tells a full page of people it's deleted, and reads a person's sources in one pass, within the rows each declares", async () => {
    const metered = async (
      name: string,
      set: (sql: SqlStorage) => void,
      run: (context: Tenant.Context) => void,
    ): Promise<{ read: number; written: number }> =>
      await runInDurableObject(
        env.TenantDomain.getByName(name),
        (instance: TenantDomain, state: DurableObjectState) => {
          set(state.storage.sql);
          const context = instance.initContext(directoryReads(env.directory));
          if (context === undefined) throw new Error("not constructed");
          const cursors: { rowsRead: number; rowsWritten: number }[] = [];
          const sql = new Proxy(context.sql, {
            get: (target, p): unknown =>
              p === "exec"
                ? (...args: Parameters<SqlStorage["exec"]>) => {
                    const cursor = target.exec(...args);
                    cursors.push(cursor);
                    return cursor;
                  }
                : Reflect.get(target, p),
          });
          run({ ...context, sql });
          return {
            read: cursors.reduce((n, c) => n + c.rowsRead, 0),
            written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
          };
        },
      );
    const told = await metered(
      org(),
      (sql) => {
        sql.exec(
          `INSERT INTO audit_act (id, head) VALUES (1, '{"v":1,"act":"a test","at":1,"by":null}')`,
        );
        for (let i = 0; i < 60; i++)
          sql.exec(
            "INSERT INTO members (account_id, role) VALUES (?, 'member')",
            900_000 + i,
          );
        sql.exec("DELETE FROM audit_act");
      },
      (context) => {
        ViewsOps.tellDeletion(context, 899_999);
      },
    );
    const { rows } = ViewsActor.policies["views/deletion"];
    expect(told.written).toBeGreaterThan(50);
    expect(told.read).toBeLessThanOrEqual(rows?.read ?? 0);
    expect(told.written).toBeLessThanOrEqual(rows?.written ?? 0);
    const read: number[] = [];
    for (const n of [3, 30]) {
      const spent = await metered(
        home(),
        (sql) => {
          for (let i = 0; i < n; i++)
            sql.exec(
              "INSERT OR REPLACE INTO sources (account_id, source_id, role, sig, epoch, deleted) VALUES (?, ?, 'member', NULL, 0, 0)",
              A.stranger,
              800_000 + i,
            );
        },
        (context) => {
          ViewsOps.sources(context, A.stranger);
        },
      );
      read.push(spent.read);
    }
    // One row each, and nothing besides.
    expect(read).toEqual([3, 30]);
  });

  it("tells the home of a withdrawn grant before the withdrawal answers", async () => {
    await grantByInvitation(org(), REPOS.orgRepo, "stranger", { role: "read" });
    await drainOrg();
    expect(await sources()).toMatchObject({ total: 1 });
    await ok(
      org(),
      "DELETE",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.stranger),
      as("person"),
    );
    // No drain: the withdrawal delivered it itself (main's hideRemoved).
    expect(await sources()).toEqual({ deleted: [], sources: [], total: 0 });
  });

  it("makes a direct grant a source with no role, until the last grant goes", async () => {
    const access =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.stranger);
    await grantByInvitation(org(), REPOS.orgRepo, "stranger", {
      role: "read",
    });
    await drainOrg();
    expect(await sources()).toEqual({
      deleted: [],
      sources: [{ sourceId: A.org, role: null, sig: null, epoch: 0 }],
      total: 1,
    });
    await ok(org(), "DELETE", access, as("person"));
    await drainOrg();
    expect(await sources()).toEqual({ deleted: [], sources: [], total: 0 });
  });

  it("applies a sender's items once each, in order, and asks for what it missed", async () => {
    const item = (role: "owner" | "member") => ({
      kind: "source" as const,
      accountId: A.stranger,
      role,
    });
    expect(
      await ok(home(), "POST", "/views/receive", views, {
        from: 77,
        first: 2,
        items: [item("member")],
      }),
    ).toEqual({ resendFrom: 1 });
    expect(
      await ok(home(), "POST", "/views/receive", views, {
        from: 77,
        first: 1,
        items: [item("member"), item("owner")],
      }),
    ).toEqual({ applied: 2 });
    // A resend of what's applied changes nothing.
    expect(
      await ok(home(), "POST", "/views/receive", views, {
        from: 77,
        first: 1,
        items: [item("member")],
      }),
    ).toEqual({ applied: 2 });
    expect(await sources()).toEqual({
      deleted: [],
      sources: [{ sourceId: 77, role: "owner", sig: null, epoch: 0 }],
      total: 1,
    });
    // Only repo's views claim delivers.
    expect(
      (
        await call(home(), "POST", "/views/receive", as("stranger"), {
          from: 77,
          first: 3,
          items: [],
        })
      ).status,
    ).toBe(401);
  });

  it("keeps one line of retries for a home that's down, however many items come for it", async () => {
    const down = 90_105;
    await runInDurableObject(
      env.TenantDomain.getByName(org()),
      async (instance: TenantDomain, state: DurableObjectState) => {
        const context = instance.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no context");
        const { sql } = state.storage;
        // Only this home's deliveries, so each alarm has the calls for them.
        sql.exec("DELETE FROM actor_queue");
        for (let failed = 1; failed <= 3; failed++) {
          ViewsOps.standingChanged(context, down, Date.now());
          sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
          expect(
            sql
              .exec(
                "SELECT json_extract(payload, '$.attempt') AS attempt FROM actor_queue " +
                  "WHERE type = 'views/deliver' AND json_extract(payload, '$.home') = ?",
                down,
              )
              .toArray(),
          ).toEqual([{ attempt: failed }]);
        }
      },
    );
  });

  it("unsources an outside collaborator at their home when the repository they held is purged", async () => {
    await grantByInvitation(org(), REPOS.orgRepo, "stranger", { role: "read" });
    await drainOrg();
    expect(await sources()).toMatchObject({
      sources: [{ sourceId: A.org, role: null }],
      total: 1,
    });
    // The repository is purged: its grant goes with it, and with that the stranger's only standing.
    await deliver(org(), { kind: "repo", id: REPOS.orgRepo }, [
      {
        type: "repo/removed",
        seq: 2,
        at: 0,
        repoId: REPOS.orgRepo,
        why: "repository-purged",
        cause: null,
      },
    ]);
    await drainOrg();
    expect(await sources()).toEqual({ deleted: [], sources: [], total: 0 });
  });

  it("shows an agent's received invitations at its home to its person, and to no one else", async () => {
    // The agent as the directory has it: person's, from its id block and its row.
    await applyDirectory(env.directory);
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
      )
      .bind(A.agent, A.person)
      .run();
    const made = await ok(org(), "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.agent,
      role: "read",
      refs: null,
      paths: null,
    });
    const inviteId = Number(Reflect.get(Object(made), "inviteId"));
    await drainOrg();
    const path = "/views/invitations?accountId=" + String(A.agent);
    expect(
      await ok(tenantName("person"), "GET", path, as("person")),
    ).toMatchObject({
      invitations: [{ tenantId: A.org, inviteId, inviteeId: A.agent }],
    });
    // The person's own list holds it too, with its invitee: they answer for it. A stranger can't
    // read the agent's.
    expect(
      await ok(tenantName("person"), "GET", "/views/invitations", as("person")),
    ).toMatchObject({
      invitations: [{ tenantId: A.org, inviteId, inviteeId: A.agent }],
    });
    const stranger = await call(
      tenantName("person"),
      "GET",
      path,
      as("stranger"),
    );
    expect(stranger.status).toBe(404);
    await stranger.text();
  });

  it("tells an invitation in the Inbox of whoever answers it: the invitee, or an agent's person", async () => {
    await applyDirectory(env.directory);
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    const inbox = (id: number) => env.InboxDomain.getByName("i" + String(id));
    const inboxCall = async (
      id: number,
      method: string,
      path: string,
      caller: Caller,
      body: unknown = null,
    ): Promise<unknown> => {
      const seal = await sealFor(caller);
      const res = await inbox(id).fetch("https://inbox.local" + path, {
        method,
        headers: {
          ...(seal === null ? {} : { Authorization: "Bearer " + seal }),
          ...(body === null ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      if (res.status >= 300)
        throw new Error(path + " → " + String(res.status) + " " + text);
      return text === "" ? null : JSON.parse(text);
    };
    for (const id of [A.stranger, A.person])
      await inboxCall(id, "POST", "/", auth("construct"), { accountId: id });
    const invite = (inviteeId: number) =>
      ok(org(), "POST", "/reach/invitations", as("person"), {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId,
        role: "read",
        refs: null,
        paths: null,
      });
    await invite(A.stranger);
    await invite(A.agent);
    // To the org too, as its People page invites: the world's invitation declined, and stranger
    // invited again.
    await ok(org(), "DELETE", "/reach/invitations/1", as("stranger"));
    await ok(
      org(),
      "PUT",
      "/reach/members/" + String(A.stranger),
      as("person"),
      { role: "member" },
    );
    // The notices wait behind what else the invitations queued.
    for (let i = 0; i < 8; i += 1) await drainOrg();
    // Each Inbox holds the line: a repository's as a slot, to settle on its own queue
    // (inbox-domain.test.ts settles one); an organization's, with no repository, as its own thread.
    const held = async (id: number): Promise<string[][]> =>
      runInDurableObject(
        inbox(id),
        async (_i: unknown, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ reason: string; title: string }>(
              "SELECT reason, subject ->> 'title' AS title FROM slots UNION ALL " +
                "SELECT reason, subject ->> 'title' AS title FROM threads ORDER BY title",
            )
            .toArray()
            .map((r) => [r.reason, r.title]),
      );
    expect(await held(A.stranger)).toEqual([
      ["invitation", "Invitation to join octo-org"],
      ["invitation", "Invitation to join octo-org/vault"],
    ]);
    // The newest one declined, its number is the next one's: invited again, they hear it again.
    const [newest] = (
      (await ok(org(), "GET", "/reach/invitations", as("stranger"))) as {
        readonly invitations: readonly {
          readonly inviteId: number;
          readonly kind: string;
        }[];
      }
    ).invitations.filter((i) => i.kind === "org");
    await ok(
      org(),
      "DELETE",
      "/reach/invitations/" + String(newest?.inviteId),
      as("stranger"),
    );
    await ok(
      org(),
      "PUT",
      "/reach/members/" + String(A.stranger),
      as("person"),
      { role: "member" },
    );
    for (let i = 0; i < 4; i += 1) await drainOrg();
    // The same line, asking again.
    expect(await held(A.stranger)).toEqual([
      ["invitation", "Invitation to join octo-org"],
      ["invitation", "Invitation to join octo-org/vault"],
    ]);
    // The agent's goes to its person, named for the agent.
    expect(await held(A.person)).toEqual([
      ["invitation", "Invitation for your agent to join octo-org/vault"],
    ]);
    // Ready for them until it's answered (githost#388): then nothing asks any more.
    const asks = (id: number): Promise<(string | null)[]> =>
      runInDurableObject(
        inbox(id),
        async (_i: unknown, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ ask: string | null }>(
              "SELECT json_extract(now_facets, '$.ask[0]') AS ask FROM slots ORDER BY subject ->> 'title'",
            )
            .toArray()
            .map((r) => r.ask),
      );
    expect(await asks(A.stranger)).toEqual(["1", "1"]);
    const mine = await runInDurableObject(
      env.TenantDomain.getByName(org()),
      async (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ id: number }>(
            "SELECT invite_id AS id FROM invitations WHERE invitee_id = ?",
            A.stranger,
          )
          .toArray(),
    );
    for (const { id } of mine)
      await ok(
        org(),
        "DELETE",
        "/reach/invitations/" + String(id),
        as("stranger"),
      );
    for (let i = 0; i < 8; i += 1) await drainOrg();
    expect(await asks(A.stranger)).toEqual(["0", "0"]);
    expect(await asks(A.person)).toEqual(["1"]);
    // Nobody answered the agent's: it runs out, and stops asking.
    for (let i = 0; i < 4; i += 1) await drainOrg(true);
    expect(await asks(A.person)).toEqual(["0"]);
  });

  it("tells another owner's agent's home of an invitation, its home read from the directory", async () => {
    // person's agent, which org's Tenant holds no row for: its owner from the directory's id blocks.
    await applyDirectory(env.directory);
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    const made = await ok(org(), "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.agent,
      role: "write",
      refs: null,
      paths: null,
    });
    const inviteId = Number(Reflect.get(Object(made), "inviteId"));
    await drainOrg();
    expect(
      await ok(tenantName("person"), "GET", "/views/invitations", as("agent")),
    ).toMatchObject({
      invitations: [
        {
          tenantId: A.org,
          inviteId,
          kind: "repo",
          repoId: REPOS.orgRepo,
          inviteeId: A.agent,
          role: "write",
        },
      ],
    });
  });

  describe("an org's agent invited elsewhere: the org's owners answer for it", () => {
    const lab = 510;

    /** stranger's repository, and an invitation there for org's agent, its owner in the directory. */
    async function invited(): Promise<number> {
      await applyDirectory(env.directory);
      await env.directory.batch([
        env.directory
          .prepare(
            "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, 'octo-org', 'octo-org', 'Organization', 1)",
          )
          .bind(A.org),
        env.directory
          .prepare(
            "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'octo-bot', 'octo-bot')",
          )
          .bind(A.orgAgent, A.org),
        env.directory
          .prepare(
            "INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)",
          )
          .bind(blockOf(A.orgAgent), A.org),
      ]);
      await deliver(home(), { kind: "account", id: A.stranger }, [
        created("stranger", "User", null),
      ]);
      await deliver(home(), { kind: "repo", id: lab }, [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId: lab,
          name: "lab",
          ownerId: A.stranger,
          visibility: "private",
        },
      ]);
      const made = await ok(
        home(),
        "POST",
        "/reach/invitations",
        as("stranger"),
        {
          kind: "repo",
          repoId: lab,
          inviteeId: A.orgAgent,
          role: "write",
          refs: null,
          paths: null,
        },
      );
      return Number(Reflect.get(Object(made), "inviteId"));
    }

    it("lists it to an owner of the org as answerable, and not to a member", async () => {
      const inviteId = await invited();
      expect(
        await ok(home(), "GET", "/reach/invitations", as("person")),
      ).toEqual({
        invitations: [
          expect.objectContaining({
            inviteId,
            inviteeId: A.orgAgent,
            answerable: true,
          }),
        ],
        more: false,
        omitted: false,
        administers: false,
      });
      expect(
        await ok(home(), "GET", "/reach/invitations", as("member")),
      ).toEqual({
        invitations: [],
        more: false,
        omitted: false,
        administers: false,
      });
      // The inviter sees it as the Tenant's owner, and doesn't answer for the agent.
      expect(
        await ok(home(), "GET", "/reach/invitations", as("stranger")),
      ).toMatchObject({
        invitations: [{ inviteId, answerable: false }],
      });
    });

    it("tells the repository's admin the role of the person an invited agent works for, and nobody else", async () => {
      await invited();
      const inviteId = async (inviteeId: number): Promise<number> =>
        Number(
          Reflect.get(
            Object(
              await ok(home(), "POST", "/reach/invitations", as("stranger"), {
                kind: "repo",
                repoId: lab,
                inviteeId,
                role: "write",
                refs: null,
                paths: null,
              }),
            ),
            "inviteId",
          ),
        );
      await env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'builder', 'builder')",
        )
        .bind(A.agent, A.person)
        .run();
      await inviteId(A.agent);
      const roleTold = async (who: "stranger" | "person"): Promise<unknown> => {
        const { invitations } = (await ok(
          home(),
          "GET",
          "/reach/invitations?repoId=" + String(lab),
          as(who),
        )) as { invitations: InvitationListed[] };
        const of = invitations.find((i) => i.inviteeId === A.agent);
        return of === undefined ? "not listed" : of.personRole;
      };
      expect(await roleTold("stranger")).toBeNull();
      // Nor on a public one, which anybody may read: an agent works only where its person was given a role.
      const seenBy = async (visibility: "public" | "private") => {
        await runInDurableObject(
          env.TenantDomain.getByName(home()),
          (_: TenantDomain, state: DurableObjectState) => {
            state.storage.sql.exec(
              "UPDATE repos SET visibility = ? WHERE repo_id = ?",
              visibility,
              lab,
            );
          },
        );
        return await roleTold("stranger");
      };
      expect(await seenBy("public")).toBeNull();
      expect(await seenBy("private")).toBeNull();
      // The person answers for it and sees the invitation, and isn't told what only an admin reads.
      expect(await roleTold("person")).toBeUndefined();
      const mine = await inviteId(A.person);
      await ok(
        home(),
        "POST",
        "/reach/invitations/" + String(mine) + "/accept",
        as("person"),
      );
      expect(await roleTold("stranger")).toBe("write");
    });

    it("lets an owner of the org accept for it, and refuses a member", async () => {
      const inviteId = await invited();
      const path = "/reach/invitations/" + String(inviteId);
      const refused = await call(
        home(),
        "POST",
        path + "/accept",
        as("member"),
      );
      expect(refused.status).toBe(403);
      await ok(home(), "POST", path + "/accept", as("person"));
      // The grant is the agent's.
      const roles = await runInDurableObject(
        env.TenantDomain.getByName(home()),
        (_: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ role: string }>(
              "SELECT role FROM access WHERE repo_id = ? AND account_id = ?",
              lab,
              A.orgAgent,
            )
            .toArray()
            .map((r) => r.role),
      );
      expect(roles).toEqual(["write"]);
    });

    it("reads an owning org whose Tenant is gone as not owned, and says some may be missing", async () => {
      const inviteId = await invited();
      await ok(org(), "DELETE", "/", auth("delete"));
      expect(
        await ok(home(), "GET", "/reach/invitations", as("person")),
      ).toEqual({
        invitations: [],
        more: false,
        omitted: true,
        administers: false,
      });
      // The inviter still reads its list, the agent's row not answerable by it.
      expect(
        await ok(home(), "GET", "/reach/invitations", as("stranger")),
      ).toMatchObject({
        invitations: [{ inviteId, answerable: false }],
        omitted: true,
      });
      const refused = await call(
        home(),
        "POST",
        "/reach/invitations/" + String(inviteId) + "/accept",
        as("person"),
      );
      expect(refused.status).toBe(403);
    });

    it("answers for no retired agent", async () => {
      const inviteId = await invited();
      await env.directory
        .prepare("UPDATE agents SET retired_at = 1 WHERE id = ?")
        .bind(A.orgAgent)
        .run();
      expect(
        await ok(home(), "GET", "/reach/invitations", as("person")),
      ).toEqual({
        invitations: [],
        more: false,
        omitted: false,
        administers: false,
      });
      const refused = await call(
        home(),
        "POST",
        "/reach/invitations/" + String(inviteId) + "/accept",
        as("person"),
      );
      expect(refused.status).toBe(403);
    });

    it("lets an owner of the org decline for it", async () => {
      const inviteId = await invited();
      await ok(
        home(),
        "DELETE",
        "/reach/invitations/" + String(inviteId),
        as("person"),
      );
      expect(
        await ok(home(), "GET", "/reach/invitations", as("stranger")),
      ).toMatchObject({ invitations: [] });
    });
  });

  it("lists a person's repositories at their home: every one to them and their agents, what a viewer can see and the public ones elsewhere to anyone else", async () => {
    const at = tenantName("person");
    // A private repository of the person's, and a direct grant at org's (told to their home).
    await deliver(at, { kind: "repo", id: 509 }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId: 509,
        name: "diary",
        ownerId: A.person,
        visibility: "private",
      },
    ]);
    await ok(
      org(),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.person),
      as("person"),
      { role: "write" },
    );
    await drainOrg();
    const repos = (who: Account): Promise<unknown> =>
      ok(at, "GET", "/views/repos?accountId=" + String(A.person), as(who));
    const kiosk = {
      repoId: REPOS.personRepo,
      tenantId: A.person,
      role: "admin",
      effective: true,
      isPublic: true,
      // Theirs as its owner: no role was given there to change.
      mayChange: false,
    };
    const whole = {
      every: null,
      repos: [
        kiosk,
        {
          repoId: REPOS.orgRepo,
          tenantId: A.org,
          role: "write",
          effective: false,
          isPublic: false,
          mayChange: false,
        },
        {
          repoId: 509,
          tenantId: A.person,
          role: "admin",
          effective: true,
          isPublic: false,
          mayChange: false,
        },
      ],
      next: null,
    };
    expect(await repos("person")).toEqual(whole);
    expect(await repos("agent")).toEqual(whole);
    // The person on a token narrowed to kiosk: only kiosk (main's tokenHandles).
    const narrowed = await env.TenantDomain.getByName(at).fetch(
      "https://tenant.local/views/repos?accountId=" + String(A.person),
      {
        headers: {
          Authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: {
                ...principal("person"),
                token: {
                  id: "t1",
                  scopes: { metadata: "read" },
                  repos: [REPOS.personRepo],
                  refs: null,
                  paths: null,
                  expiresAt: null,
                  agentsOrg: null,
                },
              },
            })),
        },
      },
    );
    expect(await narrowed.json()).toEqual({
      every: null,
      repos: [kiosk],
      next: null,
    });
    // Anyone else: the home's they can see (the public one), and nothing elsewhere while the
    // org's is private.
    expect(await repos("stranger")).toEqual({
      every: null,
      repos: [kiosk],
      next: null,
    });
    // The org's goes public: its grantees' homes are told again, and the grant shows to anyone;
    // private again, it's gone from their view (and still the person's).
    const visibility = async (
      seq: number,
      v: "public" | "private",
    ): Promise<void> => {
      await deliver(org(), { kind: "repo", id: REPOS.orgRepo }, [
        {
          type: "repo/visibility",
          seq,
          at: 0,
          repoId: REPOS.orgRepo,
          visibility: v,
        },
      ]);
      await drainOrg();
    };
    await visibility(2, "public");
    expect(await repos("stranger")).toEqual({
      every: null,
      repos: [
        kiosk,
        {
          repoId: REPOS.orgRepo,
          tenantId: A.org,
          role: "write",
          effective: false,
          isPublic: true,
          mayChange: false,
        },
      ],
      next: null,
    });
    await visibility(3, "private");
    expect(await repos("stranger")).toEqual({
      every: null,
      repos: [kiosk],
      next: null,
    });
    expect(await repos("person")).toEqual(whole);
    // Signed out, there's no viewer to filter for.
    const anonymous = await call(
      at,
      "GET",
      "/views/repos?accountId=" + String(A.person),
      { kind: "anonymous" },
    );
    expect(anonymous.status).toBe(401);
    await anonymous.text();
  });

  it("tells another owner's agent's home of its grants, read from the directory, and lists them as granted", async () => {
    // Agents hold their owner's repositories by explicit grants.
    await ok(
      tenantName("person"),
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    // person's agent, which org's Tenant holds no row for: its owner from the directory's id blocks.
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    const access =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.agent);
    await ok(org(), "PUT", access, as("person"), { role: "write" });
    await drainOrg();
    const at = tenantName("person");
    const repos = (who: Account, q: string): Promise<unknown> =>
      ok(at, "GET", "/views/repos?accountId=" + String(A.agent) + q, as(who));
    const mine = {
      repoId: REPOS.personRepo,
      tenantId: A.person,
      role: "admin",
      effective: true,
      isPublic: true,
      // Given there, and read by somebody who administers it.
      mayChange: true,
    };
    const granted = {
      repoId: REPOS.orgRepo,
      tenantId: A.org,
      role: "write",
      effective: false,
      isPublic: false,
      mayChange: false,
    };
    // Its person's repository, with the role it acts with; org's, as granted.
    expect(await repos("person", "")).toEqual({
      every: null,
      repos: [mine, granted],
      next: null,
    });
    // The agent itself reads it too, a page at a time.
    const first = await repos("agent", "&limit=1");
    expect(first).toEqual({
      every: null,
      repos: [mine],
      next: String(REPOS.personRepo),
    });
    expect(
      await repos("agent", "&limit=1&after=" + String(REPOS.personRepo)),
    ).toEqual({ every: null, repos: [granted], next: null });
    // The agent's merged reads now reach org's Tenant: a source at its home.
    expect(await ok(at, "GET", "/views/sources", as("agent"))).toMatchObject({
      sources: [{ sourceId: A.org, role: null }],
      total: 1,
    });
    // Someone else: as if there were no such agent.
    for (const who of ["stranger", "member"] as const) {
      const refused = await call(
        at,
        "GET",
        "/views/repos?accountId=" + String(A.agent),
        as(who),
      );
      expect(refused.status).toBe(404);
      await refused.text();
    }
    // A chain a caller names is no one's word: the home's own record says who's in it.
    const forged = await call(
      at,
      "GET",
      "/views/repos?accountId=" +
        String(A.agent) +
        "&chain=" +
        String(A.member),
      as("member"),
    );
    expect(forged.status).toBe(404);
    await forged.text();
    // auth's tree says the member is in its chain (account/chain): now the member reads it, as
    // auth's agent pages admit them, and a link that only reads the (public) repository caps the
    // agent there at read, as GET /reach/role does.
    await deliver(at, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.member],
      },
    ]);
    expect(await repos("member", "")).toEqual({
      every: null,
      repos: [{ ...mine, role: "read", mayChange: false }, granted],
      next: null,
    });
    // A role on all of its person's repositories is said once, for those made later too (githost#734).
    await ok(
      at,
      "PUT",
      "/reach/agents/" + String(A.agent) + "/all",
      as("person"),
      {
        role: "triage",
      },
    );
    expect(await repos("person", "")).toMatchObject({ every: "triage" });
    await ok(
      at,
      "DELETE",
      "/reach/agents/" + String(A.agent) + "/all",
      as("person"),
    );
    // Withdrawn, the grant and the source go from its home.
    await ok(org(), "DELETE", access, as("person"));
    await drainOrg();
    // (The member in its chain still caps its person's repository at read.)
    expect(await repos("person", "")).toEqual({
      every: null,
      repos: [{ ...mine, role: "read" }],
      next: null,
    });
    expect(await ok(at, "GET", "/views/sources", as("agent"))).toEqual({
      deleted: [],
      sources: [],
      total: 0,
    });
  });
});

describe("acceptance's grants in bulk", () => {
  beforeEach(buildWorld);

  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "acceptance",
    for: null,
  };
  const path = "/reach/access/" + String(REPOS.orgRepo);

  it("grants admins, writers and readers at once, and again changes nothing", async () => {
    const t = tenantName("org");
    const body = {
      grants: [
        { id: A.member, role: "write" },
        { id: A.stranger, role: "read" },
        { id: A.orgAgent, role: "admin" },
      ],
    };
    await ok(t, "POST", path, api, body);
    await ok(t, "POST", path, api, body);
    expect(
      await ok(t, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.member, A.stranger, A.orgAgent],
      }),
    ).toEqual({
      roles: [
        { repoId: REPOS.orgRepo, accountId: A.member, role: "write" },
        { repoId: REPOS.orgRepo, accountId: A.stranger, role: "read" },
        { repoId: REPOS.orgRepo, accountId: A.orgAgent, role: "admin" },
      ],
    });
  });

  it("refuses more than 100, a role other than admin, write or read, and any other caller", async () => {
    const t = tenantName("org");
    const many = Array.from({ length: 101 }, (_, i) => ({
      id: 2 ** 40 + 100 + i,
      role: "read",
    }));
    expect((await call(t, "POST", path, api, { grants: many })).status).toBe(
      422,
    );
    expect(
      (
        await call(t, "POST", path, api, {
          grants: [{ id: A.stranger, role: "maintain" }],
        })
      ).status,
    ).toBe(400);
    expect(
      (await call(t, "POST", path, auth("acceptance"), { grants: [] })).status,
    ).toBe(401);
  });
});

describe("a grant a site administrator gives", () => {
  beforeEach(buildWorld);

  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "person",
  };
  const path =
    "/reach/by-admin/access/" +
    String(REPOS.orgRepo) +
    "/" +
    String(A.stranger);

  it("writes a person new to the repository, with no invitation, and again changes nothing", async () => {
    const t = tenantName("org");
    const grant = { role: "write", refs: ["refs/heads/main"], paths: null };
    await ok(t, "PUT", path, api, grant);
    await ok(t, "PUT", path, api, grant);
    expect(
      await ok(t, "POST", "/reach/roles", repoSvc("authorize"), {
        repos: [REPOS.orgRepo],
        accounts: [A.stranger],
      }),
    ).toEqual({
      roles: [{ repoId: REPOS.orgRepo, accountId: A.stranger, role: "write" }],
    });
  });

  it("refuses a malformed grant, a repository not here, and any other caller", async () => {
    const t = tenantName("org");
    for (const bad of [
      { role: "owner", refs: null, paths: null },
      { role: "write", refs: [], paths: null },
      { role: "write", refs: null, paths: ["../x"] },
    ])
      expect((await call(t, "PUT", path, api, bad)).status).toBe(400);
    const grant = { role: "read", refs: null, paths: null };
    expect(
      (
        await call(
          t,
          "PUT",
          "/reach/by-admin/access/987654/" + String(A.stranger),
          api,
          grant,
        )
      ).status,
    ).toBe(404);
    // A repository admin's own seal is not a site administrator's.
    expect((await call(t, "PUT", path, as("person"), grant)).status).toBe(401);
    expect(
      (await call(t, "PUT", path, { ...api, purpose: "acceptance" }, grant))
        .status,
    ).toBe(401);
  });
});

describe("a site administrator's step into somebody's own, told to them (githost#766)", () => {
  beforeEach(async () => {
    await buildWorld();
    await applyDirectory(env.directory);
    await addAccount(env.directory, { id: A.stranger, login: "chris" });
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "lisa" });
    // The directory outlives a test too, and an account keeps the first name a test gave it.
    await env.directory.batch(
      (
        [
          [A.stranger, "chris"],
          [A.person, "mona"],
          [A.member, "lisa"],
        ] as const
      ).map(([id, login]) =>
        env.directory
          .prepare("UPDATE accounts SET login = ?, login_lc = ? WHERE id = ?")
          .bind(login, login, id),
      ),
    );
    for (const id of [A.person, A.stranger, A.member]) {
      const seal = await sealFor(auth("construct"));
      await env.InboxDomain.getByName("i" + String(id)).fetch(
        "https://inbox.local/",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + String(seal),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ accountId: id }),
        },
      );
      // An Inbox outlives a test, so each starts with none of the last one's lines.
      await runInDurableObject(
        env.InboxDomain.getByName("i" + String(id)),
        (_i: unknown, state: DurableObjectState) => {
          state.storage.sql.exec("DELETE FROM slots");
          state.storage.sql.exec("DELETE FROM threads");
        },
      );
    }
  });

  /** An administrator of the site, who has no role in the organization. */
  const outside: Caller = { ...ADMIN, for: "stranger" };
  const access =
    "/reach/by-admin/access/" + String(REPOS.orgRepo) + "/" + String(A.member);
  const write = { role: "write", refs: null, paths: null };

  const put = async (
    path: string,
    caller: Caller,
    body: unknown,
    reason?: string,
  ): Promise<void> => {
    const res = await env.TenantDomain.getByName(tenantName("org")).fetch(
      "https://tenant.local" + path,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + String(await sealFor(caller)),
          "Content-Type": "application/json",
          ...reasonHeader(reason),
        },
        body: JSON.stringify(body),
      },
    );
    expect(res.status, await res.text()).toBeLessThan(300);
  };

  /** Run every telling queued in `as`'s Tenant, twice, as a drain that failed after sending would: how many. */
  const tellAll = async (as: Account): Promise<number> =>
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName(as)),
      async (instance: TenantDomain, state: DurableObjectState) => {
        const context = instance.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no context");
        let told = 0;
        for (;;) {
          const row = state.storage.sql
            .exec<{ payload: string }>(
              "DELETE FROM actor_queue WHERE messageId = (SELECT messageId FROM actor_queue " +
                "WHERE type = 'told/stepped-in' LIMIT 1) RETURNING payload",
            )
            .toArray()[0];
          if (row === undefined) return told;
          const message = JSON.parse(row.payload) as SteppedInOps.Message;
          await SteppedInOps.tell(context, message);
          await SteppedInOps.tell(context, message);
          told += 1;
        }
      },
    );

  /** The lines in `as`'s Inbox. */
  const lines = async (as: Account): Promise<string[]> =>
    await runInDurableObject(
      env.InboxDomain.getByName("i" + String(A[as])),
      (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ title: string }>(
            "SELECT subject ->> 'title' AS title FROM slots UNION ALL " +
              "SELECT subject ->> 'title' AS title FROM threads",
          )
          .toArray()
          .map((r) => r.title),
    );

  it("tells an owner who blocks the administrator all the same (githost#1176)", async () => {
    const block = env.directory.prepare(
      "INSERT INTO blocks (owner_id, blocked_id) VALUES (?, ?)",
    );
    await block.bind(A.person, A.stranger).run();
    try {
      await put(access, outside, write);
      expect(await tellAll("org")).toBe(1);
      expect(await lines("person")).toEqual([
        "chris, a site administrator, gave lisa Write in octo-org/vault. They gave no reason.",
      ]);
    } finally {
      await env.directory.prepare("DELETE FROM blocks").run();
    }
  });

  it("tells the organization's owner who gave whom what, and why, and keeps the reason in the log", async () => {
    await put(access, outside, write, "  mona asked me to\n let lisa in ");
    expect(await tellAll("org")).toBe(1);
    expect(await lines("person")).toEqual([
      "chris, a site administrator, gave lisa Write in octo-org/vault. Their reason: “mona asked me to let lisa in.”",
    ]);
    // Not whoever did it, and not whoever it was given to: this line is the owners'.
    expect(await lines("stranger")).toEqual([]);
    const page = await ok(
      tenantName("org"),
      "GET",
      "/audit?what=role&limit=1",
      as("person"),
    );
    expect(page).toMatchObject({
      entries: [
        { entry: { admin: true }, reason: "mona asked me to let lisa in" },
      ],
    });
  });

  it("tells a person before their account goes back, to when, and what may work again; asked again, once", async () => {
    const restore = async (
      to: number | null,
      act: string = crypto.randomUUID(),
    ): Promise<void> => {
      const res = await env.TenantDomain.getByName(tenantName("person")).fetch(
        "https://tenant.local/audit/restores",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + String(await sealFor(outside)),
            "Content-Type": "application/json",
            ...reasonHeader("its rows were damaged"),
          },
          body: JSON.stringify({ act, kind: "account", id: A.person, to }),
        },
      );
      expect(res.status, await res.text()).toBe(204);
    };
    const to = Date.UTC(2026, 11, 20, 14, 5);
    await restore(to);
    // The object wasn't ready, and it's asked again.
    await restore(to);
    expect(await tellAll("person")).toBe(1);
    expect(await lines("person")).toEqual([
      "chris, a site administrator, asked to put your account back as it was at Dec 20, 2026, 2:05 PM UTC. " +
        "Their reason: “its rows were damaged.” Tokens and keys ended since then may work again. Look through them.",
    ]);
    await restore(to + 60_000);
    expect(await tellAll("person")).toBe(1);
    // To a bookmark: the same ask again, as when its answer was lost, is told once; another is its own.
    const act = crypto.randomUUID();
    await restore(null, act);
    await restore(null, act);
    expect(await tellAll("person")).toBe(1);
    await restore(null);
    expect(await tellAll("person")).toBe(1);
  });

  it("tells the other owners when an owner who runs the site puts something back, and not whoever did", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (_i: unknown, state: DurableObjectState) =>
        seeded(state, () => {
          state.storage.sql.exec(
            "INSERT INTO members (account_id, role) VALUES (?, 'owner') " +
              "ON CONFLICT DO UPDATE SET role = 'owner'",
            A.member,
          );
        }),
    );
    // ADMIN acts for the organization's owner.
    const res = await env.TenantDomain.getByName(tenantName("org")).fetch(
      "https://tenant.local/audit/restores",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + String(await sealFor(ADMIN)),
          "Content-Type": "application/json",
          ...reasonHeader("a bad push"),
        },
        body: JSON.stringify({
          act: crypto.randomUUID(),
          kind: "repository",
          id: REPOS.orgRepo,
          to: null,
        }),
      },
    );
    expect(res.status, await res.text()).toBe(204);
    expect(await tellAll("org")).toBe(1);
    expect(await lines("person")).toEqual([]);
    expect(await lines("member")).toEqual([
      "mona, a site administrator, asked to put octo-org/vault back as it was before. Their reason: “a bad push.”",
    ]);
  });

  it("reads one saved key's entries alone, latest first, a page at a time", async () => {
    const copy = (seq: number, id: string, what: string, by: Account) => ({
      seq,
      entry: JSON.stringify({
        v: 1,
        act: `act-${String(seq)}`,
        at: seq,
        by: { kind: "user", id: A[by], owner: null, chain: [] },
        admin: false,
        through: null,
        from: null,
        what,
        who: { kind: "account", id: A.member },
        on: { kind: "key", id },
        before: null,
        after: {},
      }),
      names: [],
    });
    await ok(tenantName("org"), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r9",
      copies: [
        copy(1, "r9.1", "key", "person"),
        copy(2, "r9.1", "key-use", "person"),
        copy(3, "r9.12", "key-use", "person"),
        copy(4, "r9.1", "key-use", "member"),
      ],
    });
    const read = async (query: string): Promise<Audit.Page> =>
      (await ok(
        tenantName("org"),
        "GET",
        `/audit?${query}`,
        as("person"),
      )) as Audit.Page;
    const times = (page: Audit.Page): number[] =>
      page.entries.map((l) => l.entry.at);
    expect(times(await read("key=r9.1"))).toEqual([4, 2, 1]);
    expect(times(await read("key=r9.1&what=key-use"))).toEqual([4, 2]);
    expect(times(await read(`key=r9.1&by=${String(A.person)}`))).toEqual([
      2, 1,
    ]);
    const first = await read("key=r9.1&limit=2");
    expect(times(first)).toEqual([4, 2]);
    const rest = await read(`key=r9.1&limit=2&before=${String(first.next)}`);
    expect(times(rest)).toEqual([1]);
    expect(rest.next).toBeNull();
    expect((await read("key=r9.7")).entries).toEqual([]);
  });

  it("tells an act that names one this log never had as its own, and once where it has it", async () => {
    const send = async (seq: number, act: string, from: string | null) =>
      await ok(tenantName("org"), "POST", "/audit/copies", repoSvc("audit"), {
        origin: "r9",
        copies: [
          {
            seq,
            entry: JSON.stringify({
              v: 1,
              act,
              at: 5,
              by: { kind: "user", id: A.stranger, owner: null, chain: [] },
              admin: true,
              through: null,
              from: from === null ? null : { act: from, why: "test" },
              what: "role",
              who: { kind: "account", id: A.member },
              on: { kind: "repository", id: REPOS.orgRepo },
              before: null,
              after: { role: "write" },
            }),
            names: [],
          },
        ],
      });
    await send(1, "act-followed", "act-elsewhere");
    expect(await tellAll("org")).toBe(1);
    expect(await lines("person")).toHaveLength(1);
    await send(2, "act-first", null);
    await send(3, "act-second", "act-first");
    expect(await tellAll("org")).toBe(1);
    expect(await lines("person")).toHaveLength(2);
  });

  it("tells an act that reaches many agents once, however many copies come", async () => {
    const act = crypto.randomUUID();
    const send = async (seq: number): Promise<void> => {
      const entry: Audit.Entry = {
        v: 1,
        act,
        at: Date.now(),
        by: { kind: "user", id: A.stranger, owner: null, chain: [] },
        admin: true,
        through: null,
        from: null,
        what: "agent",
        who: { kind: "account", id: A.agent + seq },
        on: { kind: "agent", id: A.agent + seq },
        before: { revokedAt: null, retiredAt: null },
        after: { revokedAt: 1, retiredAt: null },
      };
      await ok(tenantName("org"), "POST", "/audit/copies", repoSvc("audit"), {
        origin: "r" + String(seq),
        copies: [
          {
            seq: 1,
            entry: JSON.stringify(entry),
            names: [{ id: A.agent + seq, name: "octo-org/bot-" + String(seq) }],
            reason: "it left",
          },
        ],
      });
    };
    await send(1);
    expect(await tellAll("org")).toBe(1);
    await send(2);
    expect(await tellAll("org")).toBe(0);
    expect(await lines("person")).toHaveLength(1);
  });

  it("says so when no reason was given", async () => {
    await put(access, outside, write);
    await tellAll("org");
    expect(await lines("person")).toEqual([
      "chris, a site administrator, gave lisa Write in octo-org/vault. They gave no reason.",
    ]);
  });

  it("tells nobody of an owner's own work, though they run the site too, and doesn't mark it", async () => {
    await put(access, ADMIN, write, "never kept");
    expect(await tellAll("org")).toBe(0);
    expect(
      await ok(
        tenantName("org"),
        "GET",
        "/audit?what=role&limit=1",
        as("person"),
      ),
    ).toMatchObject({ entries: [{ entry: { admin: false }, reason: null }] });
  });

  it("tells of an act that arrives as a copy, once however many entries and deliveries it has", async () => {
    const act = {
      v: 1,
      act: "act-1",
      at: 5,
      by: { kind: "user", id: A.stranger, owner: null, chain: [] },
      admin: true,
      through: null,
      from: null,
    };
    const me = { kind: "account", id: A.person };
    const entry = (what: string) =>
      JSON.stringify({
        ...act,
        what,
        who: me,
        on: me,
        before: null,
        after: {},
      });
    const fromAuth: Caller = {
      kind: "service",
      iss: "auth",
      purpose: "audit",
      for: "person",
    };
    const send = (seq: number, what: string) =>
      ok(tenantName("person"), "POST", "/audit/copies", fromAuth, {
        origin: "a" + String(A.person),
        copies: [
          { seq, entry: entry(what), names: [], reason: "you were locked out" },
        ],
      });
    await send(1, "sign-in");
    await send(2, "a-kind-nobody-wrote-words-for");
    await tellAll("person");
    expect(await lines("person")).toEqual([
      "chris, a site administrator, made a link that signs in to your account. Their reason: “you were locked out.”",
    ]);

    // The link used, by whoever had it: an act of its own that names the link's.
    await ok(tenantName("person"), "POST", "/audit/copies", fromAuth, {
      origin: "a" + String(A.person),
      copies: [
        {
          seq: 3,
          entry: JSON.stringify({
            ...act,
            act: "act-2",
            admin: false,
            by: { kind: "user", id: A.person, owner: null, chain: [] },
            from: { act: "act-1", why: "sign-in-link" },
            what: "sign-in",
            who: me,
            on: me,
            before: { link: "made" },
            after: null,
          }),
          names: [],
        },
      ],
    });
    await tellAll("person");
    expect(await lines("person")).toContain(
      "Somebody signed in to your account with the link chris, a site administrator, made. Their reason: “you were locked out.” If that wasn't you, sign out everywhere.",
    );
    expect(await lines("person")).toHaveLength(2);
  });

  it("doesn't tell an administrator of their own act, which their log has too", async () => {
    // A stand-in's token has an entry in the stand-in's log and in its maker's (auth's createStandInToken).
    await ok(
      tenantName("person"),
      "POST",
      "/audit/copies",
      { kind: "service", iss: "auth", purpose: "audit", for: "person" },
      {
        origin: "a" + String(A.person),
        copies: [
          {
            seq: 1,
            entry: JSON.stringify({
              v: 1,
              act: "act-token",
              at: 5,
              by: { kind: "user", id: A.person, owner: null, chain: [] },
              admin: true,
              through: null,
              from: null,
              what: "token",
              who: { kind: "account", id: A.stranger },
              on: { kind: "account", id: A.stranger },
              before: null,
              after: {},
            }),
            names: [],
          },
        ],
      },
    );
    await tellAll("person");
    expect(await lines("person")).toEqual([]);
  });

  it("stays within the rows it declares: a restore written down, and an act of many entries told", async () => {
    const home = env.TenantDomain.getByName(tenantName("person"));
    const restore = async (): Promise<void> => {
      const res = await home.fetch("https://tenant.local/audit/restores", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + String(await sealFor(outside)),
          "Content-Type": "application/json",
          ...reasonHeader("its rows were damaged"),
        },
        body: JSON.stringify({
          act: crypto.randomUUID(),
          kind: "account",
          id: A.person,
          to: 5,
        }),
      });
      expect(res.status, await res.text()).toBe(204);
    };
    // A long history, of which only the newest entries are looked through.
    for (const batch of [0, 1])
      await ok(
        tenantName("person"),
        "POST",
        "/audit/copies",
        { kind: "service", iss: "auth", purpose: "audit", for: "person" },
        {
          origin: "a" + String(A.person),
          copies: Array.from({ length: 60 }, (_, i) => ({
            seq: batch * 60 + i + 1,
            entry: JSON.stringify({
              v: 1,
              act: "act-old-" + String(batch * 60 + i),
              at: 4,
              by: null,
              admin: false,
              through: null,
              from: { act: null, why: "test" },
              what: "token",
              who: null,
              on: { kind: "account", id: A.person },
              before: null,
              after: {},
            }),
            names: [],
          })),
        },
      );
    const wrote = await ownRowsOf(home, restore);
    const route = declared(TENANT_ROUTES, "POST", "/audit/restores");
    expect(wrote.read).toBeLessThanOrEqual(route.read);
    expect(wrote.written).toBeLessThanOrEqual(route.written);

    const org = env.TenantDomain.getByName(tenantName("org"));
    await ok(tenantName("org"), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r9",
      copies: Array.from({ length: 40 }, (_, i) => ({
        seq: i + 1,
        entry: JSON.stringify({
          v: 1,
          act: "act-many",
          at: 5,
          by: { kind: "user", id: A.stranger, owner: null, chain: [] },
          admin: true,
          through: null,
          from: null,
          what: "role",
          who: { kind: "account", id: A.member },
          on: { kind: "repository", id: REPOS.orgRepo },
          before: null,
          after: { role: "write" },
        }),
        names: [],
        reason: "a test",
      })),
    });
    const told = await ownRowsOf(org, () => tellAll("org"));
    const { rows } = SteppedInOps.policies["told/stepped-in"];
    // tellAll runs each message twice.
    expect(told.read).toBeLessThanOrEqual(2 * (rows?.read ?? 0));
    expect(told.written).toBeLessThanOrEqual(2 * (rows?.written ?? 0));
  });

  it("says an agent was revoked, not that its token ended, whichever was written first", async () => {
    const said = {
      v: 1,
      act: "act-revoke",
      at: 5,
      by: { kind: "user", id: A.stranger, owner: null, chain: [] },
      admin: true,
      through: null,
      from: null,
      who: null,
      on: { kind: "agent", id: A.agent },
    };
    const entries = [
      { ...said, what: "token", before: { kind: "full" }, after: null },
      {
        ...said,
        what: "agent",
        before: { revokedAt: null, retiredAt: null },
        after: { revokedAt: 5, retiredAt: null },
      },
    ];
    await ok(tenantName("person"), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r9",
      copies: entries.map((entry, i) => ({
        seq: i + 1,
        entry: JSON.stringify(entry),
        names: [],
      })),
    });
    await tellAll("person");
    const [line] = await lines("person");
    expect(line).toMatch(/^chris, a site administrator, revoked /);
  });

  it("tells of a kind of act nobody wrote words for", async () => {
    const me = { kind: "account", id: A.person };
    await ok(
      tenantName("person"),
      "POST",
      "/audit/copies",
      { kind: "service", iss: "auth", purpose: "audit", for: "person" },
      {
        origin: "a" + String(A.person),
        copies: [
          {
            seq: 1,
            entry: JSON.stringify({
              v: 1,
              act: "act-3",
              at: 5,
              by: { kind: "user", id: A.stranger, owner: null, chain: [] },
              admin: true,
              through: null,
              from: null,
              what: "something-new",
              who: null,
              on: me,
              before: null,
              after: {},
            }),
            names: [],
          },
        ],
      },
    );
    await tellAll("person");
    expect(await lines("person")).toEqual([
      "chris, a site administrator, made a change to your account. They gave no reason.",
    ]);
  });
});

describe("the acceptance interface's grants (POST /reach/access/:repoId)", () => {
  beforeEach(buildWorld);

  it("learns another owner's agent's home first, so the grant reaches its lists, as restoreAccess does", async () => {
    const t = tenantName("org");
    await ownedBy(A.agent, A.person);
    await ok(
      t,
      "POST",
      "/reach/access/" + String(REPOS.orgRepo),
      { kind: "service", iss: "api", purpose: "acceptance", for: null },
      { grants: [{ id: A.agent, role: "read" }] },
    );
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_instance: unknown, state: DurableObjectState) => {
        const home = state.storage.sql
          .exec<{ homeId: number }>(
            "SELECT home_id AS homeId FROM agent_homes WHERE account_id = ?",
            A.agent,
          )
          .toArray();
        // Without it, ViewsOps found no home and told no one: /user/repos never listed the grant.
        expect(home).toEqual([{ homeId: A.person }]);
      },
    );
  });
});

describe("a repository's grants read for its export", () => {
  beforeEach(buildWorld);
  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "stranger",
  };
  const repo = String(REPOS.orgRepo);
  const grants = "/reach/repos/" + repo + "/grants";
  const teams = "/reach/repos/" + repo + "/teams";

  it("gives a site administrator with no role here both lists, in pages, with the limits as written", async () => {
    const t = tenantName("org");
    const limited = {
      role: "write",
      refs: ["refs/heads/bot/**"],
      paths: ["docs"],
    };
    await ok(
      t,
      "PUT",
      "/reach/by-admin/access/" + repo + "/" + String(A.stranger),
      api,
      limited,
    );
    await ok(
      t,
      "PUT",
      "/reach/access/" + repo + "/" + String(A.orgAgent),
      as("person"),
      {
        role: "read",
        refs: null,
        paths: null,
      },
    );
    const all = await ok(t, "GET", grants, api);
    // Both given by a person: no agent's tree gave either.
    const first = { accountId: A.stranger, ...limited, giverRoot: null };
    const second = {
      accountId: A.orgAgent,
      role: "read",
      refs: null,
      paths: null,
      giverRoot: null,
    };
    expect(all).toEqual({ grants: [first, second], next: null });
    expect(await ok(t, "GET", grants + "?limit=1", api)).toEqual({
      grants: [first],
      next: A.stranger,
    });
    expect(
      await ok(
        t,
        "GET",
        grants + "?limit=100&after=" + String(A.stranger),
        api,
      ),
    ).toEqual({ grants: [second], next: null });
    const team = await ok(t, "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    await ok(
      t,
      "PUT",
      "/reach/teams/" + teamId + "/grants/" + repo,
      as("person"),
      {
        role: "write",
      },
    );
    expect(await ok(t, "GET", teams, api)).toMatchObject({
      teams: [{ slug: "core", role: "write" }],
      next: null,
    });
  });

  it("gives the agents shut out", async () => {
    const t = tenantName("org");
    const shut = "/reach/repos/" + repo + "/shut-out";
    expect(await ok(t, "GET", shut, api)).toEqual({
      accountIds: [],
      next: null,
    });
    // An agent's role taken away keeps it out until someone gives it one again.
    const access = "/reach/access/" + repo + "/" + String(A.orgAgent);
    await ok(t, "PUT", access, as("person"), {
      role: "read",
      refs: null,
      paths: null,
    });
    expect((await call(t, "DELETE", access, as("person"))).status).toBeLessThan(
      300,
    );
    expect(await ok(t, "GET", shut, api)).toEqual({
      accountIds: [A.orgAgent],
      next: null,
    });
    expect((await call(t, "GET", shut, as("person"))).status).toBe(200);
    expect((await call(t, "GET", shut, as("member"))).status).toBe(403);
    expect((await call(t, "GET", shut, as("stranger"))).status).toBe(404);
  });

  it("tells a site administrator who had access to a deleted repository, which has left the listing, and nobody else; one missing otherwise is refused", async () => {
    const t = tenantName("org");
    const shut = "/reach/repos/" + repo + "/shut-out";
    const grant = { role: "read", refs: null, paths: null };
    const given = "/reach/by-admin/access/" + repo + "/";
    await ok(t, "PUT", given + String(A.stranger), api, grant);
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "DELETE FROM repos WHERE repo_id = ?",
          Number(repo),
        );
      },
    );
    const status = async (path: string, who: Caller): Promise<number> => {
      const r = await call(t, "GET", path, who);
      await r.text();
      return r.status;
    };
    const makers = "/reach/repos/" + repo + "/makers";
    const waiting = "/reach/waiting?repoId=" + repo;
    for (const path of [teams, grants, shut]) {
      expect(await status(path, api)).toBe(404);
      expect(await status(path + "?deleted=true", as("person"))).toBe(404);
      expect(await status(path + "?deleted=true", api)).toBe(200);
    }
    // Read through api alone, which a person can't call.
    for (const path of [makers + "?", waiting + "&"]) {
      expect(await status(path.slice(0, -1), api)).toBe(404);
      expect(await status(path + "deleted=true", as("person"))).toBe(401);
      expect(await status(path + "deleted=true", api)).toBe(200);
    }
    expect(await ok(t, "GET", grants + "?deleted=true", api)).toMatchObject({
      grants: [{ accountId: A.stranger, role: "read" }],
    });
  });

  it("answers api asking for its caller, with that caller's role", async () => {
    const t = tenantName("org");
    const shut = "/reach/repos/" + repo + "/shut-out";
    // api's S(api, reach) on the caller's seal: how it asks for anyone but a site administrator.
    const status = async (path: string, on: Account): Promise<number> => {
      const r = await call(t, "GET", path, {
        kind: "service",
        iss: "api",
        purpose: "reach",
        for: null,
        on,
      });
      await r.text();
      return r.status;
    };
    for (const path of [teams, grants, shut]) {
      expect(await status(path, "person")).toBe(200);
      expect(await status(path, "member")).toBe(403);
      expect(await status(path, "stranger")).toBe(404);
    }
  });

  it("gives them to the repository's admins, and to no one else", async () => {
    const t = tenantName("org");
    const status = async (who: Caller): Promise<number> => {
      const r = await call(t, "GET", grants, who);
      await r.text();
      return r.status;
    };
    expect(await status(as("person"))).toBe(200);
    expect(await status(as("member"))).toBe(403);
    // The same person as the administrator above, on their own seal: being one is no role.
    expect(await status(as("stranger"))).toBe(404);
    expect(await status({ ...api, purpose: "acceptance" })).toBe(401);
    expect(
      (await call(t, "GET", "/reach/repos/987654/grants", api)).status,
    ).toBe(404);
  });
});

describe("the base role of an organization a site administrator makes", () => {
  beforeEach(buildWorld);

  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "person",
  };
  const role = async () =>
    await ok(
      tenantName("org"),
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.orgRepo) +
        "&accountId=" +
        String(A.member) +
        "&chain=",
      repoSvc("authorize"),
    );

  it("sets an organization's base role with no owner asked, and clears it", async () => {
    const t = tenantName("org");
    await ok(t, "PUT", "/reach/by-admin/base", api, {
      base: "maintain",
    });
    expect(await role()).toMatchObject({ role: "maintain" });
    await ok(t, "PUT", "/reach/by-admin/base", api, {
      base: null,
    });
    expect(await role()).not.toMatchObject({ role: "maintain" });
  });

  it("refuses a role that isn't one, a person's Tenant, and any other caller", async () => {
    const t = tenantName("org");
    expect(
      (
        await call(t, "PUT", "/reach/by-admin/base", api, {
          base: "owner",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(tenantName("person"), "PUT", "/reach/by-admin/base", api, {
          base: "read",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(t, "PUT", "/reach/by-admin/base", as("person"), {
          base: "read",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(
          t,
          "PUT",
          "/reach/by-admin/base",
          { ...api, purpose: "acceptance" },
          { base: "read" },
        )
      ).status,
    ).toBe(401);
  });
});

describe("an organization whose owners can't all act", () => {
  beforeEach(async () => {
    await buildWorld();
    await applyDirectory(env.directory);
    // The directory is the file's: what another test revoked or told is put back.
    await env.directory.batch([
      env.directory.prepare("UPDATE accounts SET revoked = 0"),
      env.directory.prepare("DELETE FROM org_owners"),
      env.directory.prepare("UPDATE org_owners_told SET at = NULL"),
    ]);
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await env.directory
      .prepare(
        "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, 'acme', 'acme', 'Organization', 1)",
      )
      .bind(A.org)
      .run();
  });

  const t = (): string => tenantName("org");
  const admin: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "stranger",
  };
  const member = (id: number): string => "/reach/members/" + String(id);
  const owner = (id: number): string => "/reach/owners/" + String(id);
  const revoke = async (id: number): Promise<void> => {
    await env.directory
      .prepare("UPDATE accounts SET revoked = 1 WHERE id = ?")
      .bind(id)
      .run();
  };
  const bothOwn = async (): Promise<void> => {
    await ok(t(), "PUT", member(A.member), as("person"), { role: "owner" });
  };
  const ownersTold = async (): Promise<readonly unknown[]> =>
    (
      await env.directory
        .prepare(
          "SELECT account_id FROM org_owners WHERE org_id = ? ORDER BY account_id",
        )
        .bind(A.org)
        .all()
    ).results.map((r) => r["account_id"]);

  it("doesn't count a revoked owner: the last who can act is neither demoted, nor removed, nor leaves", async () => {
    await bothOwn();
    await revoke(A.member);
    const demoted = await call(t(), "PUT", member(A.person), as("person"), {
      role: "member",
    });
    expect([demoted.status, await demoted.json()]).toMatchObject([
      409,
      { type: "last-owner" },
    ]);
    expect(
      (await call(t(), "DELETE", member(A.person), as("person"))).status,
    ).toBe(409);
    expect(
      (
        await call(
          t(),
          "PUT",
          "/reach/by-admin/members/" + String(A.person),
          admin,
          {
            role: "member",
          },
        )
      ).status,
    ).toBe(409);
    // The revoked one can still be taken out.
    await ok(t(), "DELETE", member(A.member), as("person"));
  });

  it("lets only one of two owners who leave at once go", async () => {
    await bothOwn();
    const left = await Promise.all([
      call(t(), "DELETE", member(A.person), as("person")),
      call(t(), "DELETE", member(A.member), as("member")),
    ]);
    expect(left.map((r) => r.status).sort((a, b) => a - b)).toEqual([204, 409]);
  });

  it("refuses an owner who stops being one while their change is read for, though a third stays", async () => {
    const three = async (): Promise<void> => {
      for (const id of [A.person, A.member, A.stranger])
        await ok(t(), "PUT", "/reach/by-admin/members/" + String(id), admin, {
          role: "owner",
        });
    };
    const statuses = (all: readonly { readonly status: number }[]) =>
      all.map((r) => r.status).sort((x, y) => x - y);
    await three();
    // Out of the organization, the second is answered as anyone outside it is.
    expect(
      statuses(
        await Promise.all([
          call(t(), "DELETE", member(A.member), as("person")),
          call(t(), "DELETE", member(A.person), as("member")),
        ]),
      ),
    ).toEqual([204, 404]);
    await three();
    expect(
      statuses(
        await Promise.all([
          call(t(), "PUT", member(A.member), as("person"), { role: "member" }),
          call(t(), "PUT", member(A.person), as("member"), { role: "member" }),
        ]),
      ),
    ).toEqual([200, 403]);
  });

  it("lets a site administrator name an owner where none can act, at once, and says so in the audit log", async () => {
    await bothOwn();
    await revoke(A.person);
    const early = await call(t(), "PUT", owner(A.stranger), admin);
    expect([early.status, await early.json()]).toMatchObject([
      409,
      { type: "has-owner" },
    ]);
    await revoke(A.member);
    expect(await ok(t(), "PUT", owner(A.stranger), admin)).toEqual({
      accountId: A.stranger,
      role: "owner",
      state: "active",
    });
    const log = (await ok(
      t(),
      "GET",
      "/audit?why=no-owner",
      as("stranger"),
    )) as Audit.Page;
    // One act: they own it, and the invitation the world had sent them goes with it.
    expect(
      log.entries.map((e) => [e.entry.what, e.entry.who, e.entry.after]),
    ).toEqual([
      ["member", { kind: "account", id: A.stranger }, { role: "owner" }],
      ["invitation", { kind: "account", id: A.stranger }, null],
    ]);
    expect(new Set(log.entries.map((e) => e.entry.act)).size).toBe(1);
    // It has an owner again, so the administrator is out.
    expect((await call(t(), "PUT", owner(A.member), admin)).status).toBe(409);
  });

  it("names one owner when two administrators name someone at once", async () => {
    await revoke(A.person);
    const named = await Promise.all([
      call(t(), "PUT", owner(A.member), admin),
      call(t(), "PUT", owner(A.stranger), admin),
    ]);
    expect(named.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);
  });

  it("unblocks whoever an administrator names owner, since nobody there could (githost#363)", async () => {
    const block = "/blocks/" + String(A.stranger);
    await ok(t(), "PUT", block, as("person"));
    await ok(t(), "GET", block, as("person"));
    await revoke(A.person);
    await ok(t(), "PUT", owner(A.stranger), admin);
    expect((await call(t(), "GET", block, as("stranger"))).status).toBe(404);
  });

  it("takes web's administrator as api's, on their own seal, for naming an owner and telling the directory, and nothing else", async () => {
    const web: Caller = {
      kind: "service",
      iss: "web",
      purpose: "admin",
      for: null,
      on: "stranger",
    };
    expect((await call(t(), "PUT", owner(A.stranger), web)).status).toBe(409);
    await revoke(A.person);
    for (const [method, path] of [
      ["PUT", "/reach/by-admin/members/" + String(A.stranger)],
      ["DELETE", member(A.member)],
      ["GET", "/audit"],
    ] as const)
      expect(
        (
          await call(
            t(),
            method,
            path,
            web,
            method === "PUT" ? { role: "member" } : null,
          )
        ).status,
        path,
      ).toBe(401);
    await ok(t(), "POST", "/reach/owners/tell", web);
    expect(await ownersTold()).toEqual([A.person]);
    expect(await ok(t(), "PUT", owner(A.stranger), web)).toMatchObject({
      accountId: A.stranger,
      role: "owner",
    });
    // The log names them, and says they did it as an administrator.
    const log = (await ok(
      t(),
      "GET",
      "/audit?why=no-owner",
      as("stranger"),
    )) as Audit.Page;
    // Naming them owner also took back their open invitation, in the same act.
    expect(log.entries).toHaveLength(2);
    expect(log.entries.every((e) => e.entry.admin)).toBe(true);
  });

  it("names nobody who couldn't act either, and takes no caller but an administrator's", async () => {
    await revoke(A.person);
    await revoke(A.member);
    for (const id of [A.member, A.orgAgent, A.org, 987_654])
      expect(
        (await call(t(), "PUT", owner(id), admin)).status,
        String(id),
      ).toBe(422);
    for (const caller of [
      as("person"),
      as("stranger"),
      { ...admin, purpose: "acceptance" },
      { ...admin, iss: "repo" as const },
    ])
      expect((await call(t(), "PUT", owner(A.stranger), caller)).status).toBe(
        401,
      );
  });

  it("tells the directory its owners as it wakes and whenever they change", async () => {
    const drain = async (): Promise<void> => {
      for (let i = 0; i < 4; i++)
        await runDurableObjectAlarm(env.TenantDomain.getByName(t()));
    };
    await ok(t(), "POST", "/reach/members/which", auth("members"), {
      ids: [1],
    });
    await drain();
    expect(await ownersTold()).toEqual([A.person]);
    await bothOwn();
    await drain();
    expect(await ownersTold()).toEqual(
      [A.person, A.member].sort((a, b) => a - b),
    );
    await ok(t(), "DELETE", member(A.person), as("person"));
    await ok(t(), "POST", "/reach/owners/tell", admin);
    expect(await ownersTold()).toEqual([A.member]);
  });

  it("reads and writes no more rows for an organization with many owners", async () => {
    type Rows = { read: number; written: number };
    const stub = () => env.TenantDomain.getByName(t());
    /** The rows every statement reads and writes during `run`. */
    const rowsOf = async (run: () => Promise<unknown>): Promise<Rows> => {
      const cursors: { rowsRead: number; rowsWritten: number }[] = [];
      await runInDurableObject(
        stub(),
        (_d: unknown, state: DurableObjectState) => {
          const { sql } = state.storage;
          const exec = sql.exec.bind(sql);
          Object.defineProperty(sql, "exec", {
            configurable: true,
            value: (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            },
          });
        },
      );
      await run();
      return await runInDurableObject(
        stub(),
        (_d: unknown, state: DurableObjectState) => {
          Reflect.deleteProperty(state.storage.sql, "exec");
          return cursors.reduce<Rows>(
            (n, c) => ({
              read: n.read + c.rowsRead,
              written: n.written + c.rowsWritten,
            }),
            { read: 0, written: 0 },
          );
        },
      );
    };
    // 150 owners whose accounts the directory doesn't know, so none can act, and the two it does, revoked.
    // Whoever is named was blocked (githost#363), which goes as they're named.
    await bothOwn();
    await runInDurableObject(
      stub(),
      (_d: unknown, state: DurableObjectState) => {
        seeded(state, () => {
          state.storage.sql.exec(
            "INSERT INTO blocks (blocked_id, blocked_at, by_id) VALUES (?, 1, ?)",
            A.stranger,
            A.person,
          );
          for (let i = 1; i <= 150; i++)
            state.storage.sql.exec(
              "INSERT INTO members (account_id, role) VALUES (?, 'owner')",
              9000 + i,
            );
        });
      },
    );
    await revoke(A.person);
    await revoke(A.member);
    const named = await rowsOf(() => ok(t(), "PUT", owner(A.stranger), admin));
    // The message alone, as the drain runs it: the alarm would run the views' deliveries too.
    const queued = await rowsOf(() =>
      runInDurableObject(stub(), async (d: TenantDomain) => {
        const context = d.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("not constructed");
        await OwnersOps.tellQueued(context, Date.now());
      }),
    );
    const told = await rowsOf(() =>
      ok(t(), "POST", "/reach/owners/tell", admin),
    );
    expect((await ownersTold()).length).toBe(100);
    // Measured with the request's own rows and the alarm's: within each route's and the message's `rows`.
    // Measured at 251 read and 47 written to name someone blocked (247 and 27 otherwise), 111 and 2 for the message, 112 and 1 to be told
    // now (tenant-routes' and reach-actor's `rows`): the owners are read 100 at most, whatever there are.
    expect(named.read).toBeLessThanOrEqual(270);
    expect(named.written).toBeLessThanOrEqual(52);
    expect(queued.read).toBeLessThanOrEqual(115);
    expect(queued.written).toBeLessThanOrEqual(2);
    expect(told.read).toBeLessThanOrEqual(115);
    expect(told.written).toBeLessThanOrEqual(2);
  });
});

describe("a site administrator's org people and teams (S(api, admin))", () => {
  beforeEach(buildWorld);

  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "person",
  };
  const t = (): string => tenantName("org");
  const restore = (id: number): string =>
    "/reach/by-admin/members/" + String(id);
  const which = async (ids: readonly number[]): Promise<unknown> =>
    await ok(t(), "POST", "/reach/members/which", repoSvc("members"), {
      ids,
    });

  it("adds a member with no invitation, and drops an open one", async () => {
    // The owner invites the stranger; the site administrator makes them a member at once.
    expect(
      await ok(
        t(),
        "PUT",
        "/reach/members/" + String(A.stranger),
        as("person"),
        {
          role: "member",
        },
      ),
    ).toMatchObject({ state: "pending" });
    expect(
      await ok(t(), "PUT", restore(A.stranger), api, { role: "member" }),
    ).toEqual({ accountId: A.stranger, role: "member", state: "active" });
    expect(await which([A.stranger])).toEqual({
      members: [A.stranger],
      owners: [],
      caller: null,
    });
    const open = await ok(
      t(),
      "GET",
      "/reach/invitations?kind=org",
      as("person"),
    );
    expect(JSON.stringify(open)).not.toContain(
      '"inviteeId":' + String(A.stranger),
    );
    // Again, as an owner: the role changes.
    expect(
      await ok(t(), "PUT", restore(A.stranger), api, { role: "owner" }),
    ).toEqual({ accountId: A.stranger, role: "owner", state: "active" });
    expect(await which([A.stranger])).toEqual({
      members: [A.stranger],
      owners: [A.stranger],
      caller: null,
    });
  });

  it("refuses a role, the last owner's demotion, an agent as an owner, and any caller but api's admin", async () => {
    expect(
      (await call(t(), "PUT", restore(A.stranger), api, { role: "admin" }))
        .status,
    ).toBe(400);
    expect(
      (await call(t(), "PUT", restore(A.person), api, { role: "member" }))
        .status,
    ).toBe(409);
    expect(
      (await call(t(), "PUT", restore(A.orgAgent), api, { role: "owner" }))
        .status,
    ).toBe(422);
    for (const caller of [
      as("person"),
      { ...api, purpose: "acceptance" },
      { ...api, iss: "repo" as const },
    ])
      expect(
        (
          await call(t(), "PUT", restore(A.stranger), caller, {
            role: "member",
          })
        ).status,
      ).toBe(401);
  });

  it("makes a team, adds a member and reads both back, as an owner would", async () => {
    const made = await ok(t(), "POST", "/reach/teams", api, {
      slug: "core",
      name: "Core",
    });
    expect(made).toMatchObject({ slug: "core", name: "Core" });
    const { teams } = (await ok(t(), "POST", "/reach/teams/which", api, {
      slugs: ["core", "none"],
    })) as { readonly teams: readonly { readonly teamId: number }[] };
    const teamId = teams[0]?.teamId ?? 0;
    const members = "/reach/teams/" + String(teamId) + "/members";
    // A restore gives a maintainer back as one.
    expect(
      await ok(t(), "PUT", members + "/" + String(A.member), api, {
        role: "maintainer",
      }),
    ).toEqual({ role: "maintainer" });
    // Someone not the org's member isn't a team's.
    expect(
      (await call(t(), "PUT", members + "/" + String(A.stranger), api)).status,
    ).toBe(422);
    expect(await ok(t(), "GET", members, api)).toEqual({
      accountIds: [A.member],
      members: [{ accountId: A.member, role: "maintainer" }],
      next: null,
    });
    expect(await ok(t(), "GET", "/reach/teams", api)).toMatchObject({
      teams: [{ slug: "core", name: "Core", members: 1 }],
      total: 1,
    });
    expect(await ok(t(), "GET", "/reach/members?limit=100", api)).toMatchObject(
      { total: 2 },
    );
  });

  it("grants a team a role on the org's repository, and refuses a member", async () => {
    const { teamId } = (await ok(t(), "POST", "/reach/teams", api, {
      slug: "core",
      name: "Core",
    })) as { readonly teamId: number };
    await ok(
      t(),
      "PUT",
      "/reach/teams/" + String(teamId) + "/members/" + String(A.member),
      api,
    );
    const grant =
      "/reach/teams/" + String(teamId) + "/grants/" + String(REPOS.orgRepo);
    expect(
      (await call(t(), "PUT", grant, as("member"), { role: "admin" })).status,
    ).toBe(403);
    expect((await call(t(), "PUT", grant, api, { role: "write" })).status).toBe(
      204,
    );
    expect(
      await ok(
        t(),
        "GET",
        "/reach/role?repoId=" +
          String(REPOS.orgRepo) +
          "&accountId=" +
          String(A.member) +
          "&chain=",
        repoSvc("authorize"),
      ),
    ).toMatchObject({ role: "write", teams: [teamId] });
  });

  it("names a team by slug to the org's people, and to no one outside", async () => {
    await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const asked = { slugs: ["core"] };
    expect(
      await ok(t(), "POST", "/reach/teams/which", as("member"), asked),
    ).toMatchObject({ teams: [{ slug: "core" }] });
    expect(
      (await call(t(), "POST", "/reach/teams/which", as("stranger"), asked))
        .status,
    ).toBe(404);
    // A member doesn't make teams, nor does api for any other purpose.
    expect(
      (
        await call(t(), "POST", "/reach/teams", as("member"), {
          slug: "x",
          name: "X",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          t(),
          "POST",
          "/reach/teams",
          { ...api, purpose: "reads" },
          { slug: "x", name: "X" },
        )
      ).status,
    ).toBe(401);
  });
});

describe("the audit log, read (GET /audit)", () => {
  beforeEach(buildWorld);

  const t = (): string => tenantName("org");
  const api: Caller = {
    kind: "service",
    iss: "api",
    purpose: "admin",
    for: "stranger",
  };
  /** A repository's making, as repo/create copies it here: by the person, with its name. */
  const made = (repoId: number, at: number): Audit.Copy["entry"] =>
    JSON.stringify({
      v: 1,
      act: "made-" + String(repoId),
      at,
      by: { kind: "user", id: A.person, owner: null, chain: [] },
      admin: false,
      through: { kind: "signed-in", id: null, session: null },
      from: { act: null, why: "repository-made" },
      what: "role",
      who: { kind: "account", id: A.person },
      on: { kind: "repository", id: repoId },
      before: null,
      after: { role: "admin" },
    });
  const keepMade = async (): Promise<void> => {
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r901",
      copies: [
        {
          seq: 1,
          entry: made(901, 1_000),
          names: [{ id: A.person, name: "mona" }],
        },
      ],
    });
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r902",
      copies: [{ seq: 1, entry: made(902, 2_000), names: [] }],
    });
  };

  it("gives an owner the org's own entries and the copies sent it, newest first, filtered and paged", async () => {
    await keepMade();
    const all = (await ok(t(), "GET", "/audit", as("person"))) as Audit.Page;
    // The world's membership changes, then the two copies: kept last, of things that happened long before.
    expect(all.entries.length).toBeGreaterThan(2);
    expect(all.next).toBeNull();
    const order = all.entries.map((e) => [e.entry.at, e.seq] as const);
    expect(order).toEqual(
      [...order].sort((a, b) => (a[0] === b[0] ? b[1] - a[1] : b[0] - a[0])),
    );
    expect(all.entries.slice(-2).map((e) => e.origin)).toEqual([
      "r902",
      "r901",
    ]);
    const madeOnes = (await ok(
      t(),
      "GET",
      "/audit?why=repository-made",
      as("person"),
    )) as Audit.Page;
    expect(
      madeOnes.entries.map((e) => [e.origin, e.entry.on, e.names]),
    ).toEqual([
      [
        "r902",
        { kind: "repository", id: 902 },
        [{ id: A.person, name: "mona" }],
      ],
      [
        "r901",
        { kind: "repository", id: 901 },
        [{ id: A.person, name: "mona" }],
      ],
    ]);
    // One a page: the first says where the next begins, and the next is the older one.
    const first = (await ok(
      t(),
      "GET",
      "/audit?why=repository-made&limit=1",
      as("person"),
    )) as Audit.Page;
    expect(first.entries.map((e) => e.origin)).toEqual(["r902"]);
    expect(first.next).toBe(first.entries[0]?.seq);
    const second = (await ok(
      t(),
      "GET",
      "/audit?why=repository-made&limit=1&before=" + String(first.next),
      as("person"),
    )) as Audit.Page;
    expect(second.entries.map((e) => e.origin)).toEqual(["r901"]);
    const roles = (await ok(
      t(),
      "GET",
      "/audit?what=bypass",
      as("person"),
    )) as Audit.Page;
    expect(roles.entries).toEqual([]);
  });

  it("keeps the first entry under a number, and says so when another comes as the same one", async () => {
    await keepMade();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Sent again, as after an answer that was lost.
      await keepMade();
      expect(said).not.toHaveBeenCalled();
      await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
        origin: "r901",
        copies: [{ seq: 1, entry: made(901, 3_000), names: [] }],
      });
      expect(said).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("r901 sent another entry as its 1,"),
      );
    } finally {
      said.mockRestore();
    }
    const kept = (await ok(
      t(),
      "GET",
      "/audit?why=repository-made",
      as("person"),
    )) as Audit.Page;
    expect(kept.entries.map((e) => [e.origin, e.entry.at])).toEqual([
      ["r902", 2_000],
      ["r901", 1_000],
    ]);
  });

  it("pages by when each thing happened, whenever its entry got here, each once, and reads no more than the page", async () => {
    // Three at one moment and one after it, then one from between them and before, sent last.
    const copies = (from: number, ats: readonly number[]): object[] =>
      ats.map((at, i) => ({
        seq: from + i,
        entry: made(1000 + from + i, at),
        names: [],
      }));
    for (const sent of [
      copies(1, [5_000, 5_000, 5_000, 9_000]),
      copies(5, [7_000, 5_000, 3_000]),
    ])
      await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
        origin: "r903",
        copies: sent,
      });
    const found: number[] = [];
    let before = "";
    for (let pages = 0; pages < 10; pages++) {
      const page = (await ok(
        t(),
        "GET",
        "/audit?why=repository-made&limit=2" + before,
        as("person"),
      )) as Audit.Page;
      found.push(...page.entries.map((e) => Number(e.entry.on.id) - 1000));
      if (page.next === null) break;
      expect(page.next).toBe(page.entries.at(-1)?.seq);
      before = "&before=" + String(page.next);
    }
    expect(found).toEqual([4, 5, 6, 3, 2, 1, 7]);

    // Read down the index on when, only as far as the page goes: a log of any length costs the same.
    const rows = await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_d: unknown, { storage: { sql } }: DurableObjectState) => {
        const read = (
          limit: number,
          more: {
            readonly before?: number;
            readonly what?: string;
            readonly by?: number;
          } = {},
        ): number => {
          const cursors: ReturnType<SqlStorage["exec"]>[] = [];
          const exec = sql.exec.bind(sql);
          Object.defineProperty(sql, "exec", {
            configurable: true,
            value: (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...bindings);
              if (query.includes("FROM audit_log")) cursors.push(cursor);
              return cursor;
            },
          });
          AuditSql.selectPage(sql, {
            before: more.before,
            limit,
            by: more.by,
            what: more.what,
            why: undefined,
            key: undefined,
            secret: undefined,
          });
          Reflect.deleteProperty(sql, "exec");
          return cursors.reduce((n, c) => n + c.rowsRead, 0);
        };
        // The second of the four that share a moment.
        const within = sql
          .exec<{ seq: number }>(
            "SELECT seq FROM audit_log WHERE json_extract(entry, '$.on.id') = 1003",
          )
          .one().seq;
        return {
          one: read(1),
          three: read(3),
          within: read(1, { before: within }),
          all: sql.exec("SELECT 1 FROM audit_log").toArray().length,
          none: read(100, { what: "nothing" }),
          // Nobody's: no entry of the log is looked at.
          nobodys: read(100, { by: 999_999 }),
        };
      },
    );
    console.log("audit page, rows of the log: " + JSON.stringify(rows));
    expect(rows.one).toBeLessThanOrEqual(4);
    expect(rows.three).toBeLessThanOrEqual(8);
    expect(rows.within).toBeLessThanOrEqual(4);
    expect(rows.none).toBeLessThanOrEqual(rows.all + 1);
    expect(rows.nobodys).toBeLessThanOrEqual(1);

    const none = await call(t(), "GET", "/audit?before=999999", as("person"));
    expect(none.status).toBe(400);
  });

  it("pages one agent's entries by when each happened, each once, and reads no others", async () => {
    const [scribe, other] = [2 ** 40 + 1, 2 ** 40 + 2];
    const by = (id: number | null, seq: number, at: number): object => ({
      seq,
      entry: JSON.stringify({
        ...(JSON.parse(made(2000 + seq, at)) as object),
        by:
          id === null
            ? null
            : { kind: "agent", id, owner: A.person, chain: [A.person] },
      }),
      names: [],
    });
    // Three of one moment with another's between them; the oldest of all sent last.
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r905",
      copies: [
        by(scribe, 1, 5_000),
        by(other, 2, 5_000),
        by(scribe, 3, 5_000),
        by(scribe, 4, 5_000),
        by(null, 5, 6_000),
        by(scribe, 6, 9_000),
        by(scribe, 7, 1_000),
        by(other, 8, 9_500),
      ],
    });
    const asked = `/audit?by=${String(scribe)}&limit=2`;
    const found: number[] = [];
    let before = "";
    for (let pages = 0; pages < 10; pages++) {
      const page = (await ok(
        t(),
        "GET",
        asked + before,
        as("person"),
      )) as Audit.Page;
      found.push(...page.entries.map((e) => Number(e.entry.on.id) - 2000));
      if (page.next === null) break;
      before = "&before=" + String(page.next);
    }
    expect(found).toEqual([6, 4, 3, 1, 7]);
    const kinds = (await ok(
      t(),
      "GET",
      asked + "&what=bypass",
      as("person"),
    )) as Audit.Page;
    expect(kinds).toEqual({ entries: [], next: null });
    const refused = await call(t(), "GET", "/audit?by=scribe", as("person"));
    expect(refused.status).toBe(400);
  });

  it("a page of nothing but keys stays in its rows, with each key and its repository named", async () => {
    const n = AuditSql.MAX_PAGE;
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "k904",
      copies: Array.from({ length: n }, (_, i) => {
        const key = `r904.${String(i + 1)}`;
        return {
          seq: i + 1,
          entry: JSON.stringify({
            ...(JSON.parse(made(904, 9_000 + i)) as object),
            from: null,
            what: "key-use",
            who: { kind: "account", id: 2 ** 40 + 7_000 + i },
            on: { kind: "key", id: key },
            before: null,
            // Passed on by another agent, which is one more name.
            after: {
              from: 2 ** 40 + 8_000 + i,
              givenBy: A.person,
              givenAt: 9_000 + i,
            },
          }),
          names: [
            { id: A.person, name: "mona" },
            { id: 2 ** 40 + 8_000 + i, name: `mona/b${String(i)}` },
            { id: 2 ** 40 + 7_000 + i, name: `mona/a${String(i)}` },
          ],
          key: { id: key, name: `KEY_${String(i + 1)}` },
        };
      }),
    });
    const { page, read } = await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_d: unknown, { storage: { sql } }: DurableObjectState) => {
        AuditSql.noteName(sql, "repository", 904, "orbit", 1);
        const cursors: ReturnType<SqlStorage["exec"]>[] = [];
        const exec = sql.exec.bind(sql);
        Object.defineProperty(sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]) => {
            const cursor = exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          },
        });
        const page = AuditSql.selectPage(sql, {
          before: undefined,
          limit: n,
          by: undefined,
          what: "key-use",
          why: undefined,
          key: undefined,
          secret: undefined,
        });
        Reflect.deleteProperty(sql, "exec");
        return { page, read: cursors.reduce((sum, c) => sum + c.rowsRead, 0) };
      },
    );
    expect(page?.entries.map((l) => l.key)).toEqual(
      Array.from({ length: n }, (_, i) => `KEY_${String(n - i)}`),
    );
    expect(page?.entries.every((l) => l.repository === "orbit")).toBe(true);
    console.log("audit page of keys, rows read: " + String(read));
    // Beside the 1,000 entries a page may look at, within the route's ceiling (tenant-routes.ts).
    expect(read).toBeLessThanOrEqual(1_550);
  });

  it("names the agents and teams its entries name, where nothing sent their names: an agent by its login, a team by its slug, as now", async () => {
    const scribe = 2 ** 40 + 5_000;
    await env.directory.batch([
      env.directory
        .prepare(
          "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, 'mona', 'mona', 'User', 0)",
        )
        .bind(A.person),
      env.directory
        .prepare(
          "INSERT INTO agents (id, owner_id, name, name_lc, retired_at) VALUES (?, ?, 'scribe', 'scribe', NULL)",
        )
        .bind(scribe, A.person),
    ]);
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r903",
      copies: [
        {
          seq: 1,
          entry: JSON.stringify({
            ...(JSON.parse(made(903, 3_000)) as object),
            from: null,
            who: { kind: "account", id: scribe },
            before: { role: "read", refs: null, paths: null },
            after: null,
          }),
          names: [],
        },
        {
          seq: 2,
          entry: JSON.stringify({
            ...(JSON.parse(made(903, 3_001)) as object),
            from: null,
            what: "key-use",
            who: { kind: "workflows", id: "r903" },
            on: { kind: "key", id: "r903.1" },
            before: null,
            after: { from: scribe, givenBy: A.person, givenAt: 3_001 },
          }),
          names: [],
        },
      ],
    });
    await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "docs",
      name: "Docs",
    });
    // Making a team keeps its name and no entry; what it's given is the entry that names it.
    await ok(
      t(),
      "PUT",
      "/reach/team-slugs/docs/grants/" + String(REPOS.orgRepo),
      as("person"),
      { role: "write" },
    );
    const page = (await ok(t(), "GET", "/audit", as("person"))) as Audit.Page;
    // The agent whose access it was, and the one that passed a key on.
    const agentOnes = page.entries.filter((e) => e.origin === "r903");
    expect(agentOnes).toHaveLength(2);
    for (const one of agentOnes)
      expect(one.names).toEqual(
        expect.arrayContaining([{ id: scribe, name: "mona/scribe" }]),
      );
    const teamOne = page.entries.find(
      (e) => e.entry.on.kind === "team" || e.entry.who?.kind === "team",
    );
    expect(teamOne?.teams.map((n) => n.name)).toEqual(["docs"]);
  });

  it("shows a person how they sign in, with its email, to them alone; the email goes with their account", async () => {
    const mine = tenantName("person");
    const entry = (identity: string, at: number): string =>
      JSON.stringify({
        ...(JSON.parse(made(1, at)) as object),
        from: null,
        what: "sign-in-method",
        who: { kind: "account", id: A.person },
        on: { kind: "account", id: A.person },
        after: { identity, provider: "github", issuer: "https://github.com" },
      });
    await ok(
      mine,
      "POST",
      "/audit/copies",
      { kind: "service", iss: "auth", purpose: "audit", for: "person" },
      {
        origin: "a" + String(A.person),
        copies: [
          {
            seq: 1,
            entry: entry("one", 1_000),
            names: [{ id: A.person, name: "mona" }],
            signIn: { id: "one", name: "mona@example.com" },
          },
          { seq: 2, entry: entry("two", 2_000), names: [] },
        ],
      },
    );
    const emails = async (): Promise<(string | null)[]> =>
      (
        (await ok(
          mine,
          "GET",
          "/audit?what=sign-in-method",
          as("person"),
        )) as Audit.Page
      ).entries.map((e) => e.signIn);
    expect(await emails()).toEqual([null, "mona@example.com"]);
    // Neither their agent nor anybody else reads it.
    for (const other of ["agent", "stranger"] as const)
      expect(
        (await call(mine, "GET", "/audit", as(other))).status,
      ).toBeGreaterThanOrEqual(403);
    await env.directory
      .prepare(
        "INSERT INTO accounts (id, login, login_lc, type, created_at, retired_at, revoked) VALUES (?, 'mona', 'mona', 'User', 0, 2, 1) " +
          "ON CONFLICT (id) DO UPDATE SET retired_at = 2, revoked = 1",
      )
      .bind(A.person)
      .run();
    await runInDurableObject(
      env.TenantDomain.getByName(mine),
      async (instance: TenantDomain, state: DurableObjectState) => {
        // The day's walk of the names, due now: begun a day ago.
        AuditNames.begin(state.storage.sql, Date.now() - 24 * 3600_000);
        for (let i = 0; i < 5; i++) await instance.alarm();
        expect(
          AuditSql.nameAt(state.storage.sql, "sign-in", "one", Date.now()),
        ).toBeNull();
      },
    );
    await env.directory
      .prepare(
        "UPDATE accounts SET retired_at = NULL, revoked = 0 WHERE id = ?",
      )
      .bind(A.person)
      .run();
  });

  it("keeps an Account's own copies from auth at its home, and refuses any other origin, another home, and an account origin from repo", async () => {
    const fromAuth: Caller = {
      kind: "service",
      iss: "auth",
      purpose: "audit",
      for: "orgAgent",
    };
    const body = (origin: string) => ({
      origin,
      copies: [{ seq: 1, entry: made(903, 3_000), names: [] }],
    });
    expect(
      (
        await call(
          t(),
          "POST",
          "/audit/copies",
          fromAuth,
          body("a" + String(A.orgAgent)),
        )
      ).status,
    ).toBe(204);
    for (const origin of ["a" + String(A.person), "r903"])
      expect(
        (await call(t(), "POST", "/audit/copies", fromAuth, body(origin)))
          .status,
      ).toBe(403);
    // An account homed elsewhere (person's agent is person's), even sending as itself: 403.
    expect(
      (
        await call(
          t(),
          "POST",
          "/audit/copies",
          { ...fromAuth, for: "agent" },
          body("a" + String(A.agent)),
        )
      ).status,
    ).toBe(403);
    // Its own home takes it, and the person's own Tenant takes the person's.
    expect(
      (
        await call(
          tenantName("person"),
          "POST",
          "/audit/copies",
          { ...fromAuth, for: "agent" },
          body("a" + String(A.agent)),
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await call(
          tenantName("person"),
          "POST",
          "/audit/copies",
          { ...fromAuth, for: "person" },
          body("a" + String(A.person)),
        )
      ).status,
    ).toBe(204);
    // An Account's origin is auth's alone: repo's claim may not write one.
    expect(
      (
        await call(
          t(),
          "POST",
          "/audit/copies",
          repoSvc("audit"),
          body("a" + String(A.orgAgent)),
        )
      ).status,
    ).toBe(403);
    const kept = (await ok(
      t(),
      "GET",
      "/audit?why=repository-made",
      as("person"),
    )) as Audit.Page;
    expect(kept.entries.map((e) => e.origin)).toEqual([
      "a" + String(A.orgAgent),
    ]);
  });

  it("is for an owner and a site administrator only: a member 403, anyone outside 404, a service 401, a bad filter 400", async () => {
    await keepMade();
    expect(
      ((await ok(t(), "GET", "/audit?why=repository-made", api)) as Audit.Page)
        .entries,
    ).toHaveLength(2);
    expect((await call(t(), "GET", "/audit", as("member"))).status).toBe(403);
    expect((await call(t(), "GET", "/audit", as("stranger"))).status).toBe(404);
    expect((await call(t(), "GET", "/audit", repoSvc("audit"))).status).toBe(
      401,
    );
    expect(
      (await call(t(), "GET", "/audit", { ...api, purpose: "acceptance" }))
        .status,
    ).toBe(401);
    expect(
      (await call(t(), "GET", "/audit?what=DROP%20TABLE", as("person"))).status,
    ).toBe(400);
  });
});

describe("the feed and reviews, as a reader sees them", () => {
  beforeEach(buildWorld);

  const T0 = 1_700_000_000_000;
  const orgStream = { kind: "repo" as const, id: REPOS.orgRepo };
  const feed = (
    seq: number,
    actorId: number,
    kind: string,
    repoId: number = REPOS.orgRepo,
  ): Ingest.StreamEvent => ({
    type: "feed/event",
    seq,
    at: T0 + seq,
    repoId,
    actorId,
    actorHome: null,
    kind,
    payload: { n: seq },
    involved: [],
    subject: { kind: "ref", id: "refs/heads/main" },
    title: null,
  });
  const review = (
    seq: number,
    number: number,
    over: Partial<Reviews.Entry> = {},
  ): Ingest.StreamEvent => ({
    type: "review/upsert",
    added: { mentioned: [], commenter: null },
    text: { body: "", comments: "" },
    seq,
    at: T0 + seq,
    entry: {
      repoId: REPOS.orgRepo,
      number,
      kind: "pull",
      state: "open",
      title: "PR " + String(number),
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
      updatedAt: T0 + seq,
      comments: 0,
      pull: null,
      ...over,
    },
  });

  it("drops the issues and pulls it held of a repository that tells all of itself again", async () => {
    const t = tenantName("org");
    const held = (): Promise<number[]> =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (_i: unknown, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ number: number }>(
              "SELECT number FROM reviews WHERE repo_id = ? ORDER BY number",
              REPOS.orgRepo,
            )
            .toArray()
            .map((r) => r.number),
      );
    await deliver(t, orgStream, [review(1_000, 1), review(1_001, 2)]);
    expect(await held()).toEqual([1, 2]);
    // Recovered to before its second was opened.
    const again = { ...orgStream, epoch: T0 };
    expect(await deliver(t, again, [review(1, 1)])).toEqual({
      acked: 1,
      refused: [],
    });
    expect(await held()).toEqual([1]);
  });

  const eventsOf = (v: unknown): Feed.EventsAnswer => {
    if (typeof v !== "object" || v === null || !("events" in v))
      throw new Error("not an events answer");
    const events: unknown = Reflect.get(v, "events");
    const cursor: unknown = Reflect.get(v, "cursor");
    if (!Array.isArray(events)) throw new Error("not an events answer");
    return {
      events: events.filter(
        (e): e is Feed.Item => typeof e === "object" && e !== null,
      ),
      cursor: typeof cursor === "string" ? cursor : null,
    };
  };
  const reviewsOf = (v: unknown): Reviews.ReviewsAnswer => {
    if (typeof v !== "object" || v === null || !("reviews" in v))
      throw new Error("not a reviews answer");
    const reviews: unknown = Reflect.get(v, "reviews");
    const cursor: unknown = Reflect.get(v, "cursor");
    if (!Array.isArray(reviews)) throw new Error("not a reviews answer");
    return {
      reviews: reviews.filter(
        (e): e is Reviews.Listed => typeof e === "object" && e !== null,
      ),
      cursor: typeof cursor === "string" ? cursor : null,
    };
  };

  /** Three events and three reviews on org's private repository. */
  async function fill(): Promise<string> {
    const t = tenantName("org");
    await deliver(t, orgStream, [
      feed(2, A.person, "issues.opened"),
      feed(3, A.member, "issues.commented"),
      feed(4, A.person, "pulls.opened"),
      review(5, 1, { involved: [A.member], assignees: [A.member] }),
      review(6, 2, { authorId: A.member }),
      review(7, 3, { state: "merged" }),
    ]);
    return t;
  }

  it("reads a page of the feed, and its head, for the same beside 1,200 events and 3,000", async () => {
    const t = tenantName("org");
    const stub = env.TenantDomain.getByName(t);
    /** `n` more events, the person's but for every 5th, the member's: a page of theirs either way. */
    const more = async (from: number, n: number) => {
      for (let i = 0; i < n; i += 100)
        await deliver(
          t,
          orgStream,
          Array.from({ length: Math.min(100, n - i) }, (_, j) => {
            const seq = from + i + j;
            return feed(
              seq,
              seq % 5 === 0 ? A.member : A.person,
              "issues.commented",
            );
          }),
        );
    };
    const uses = async () => {
      const out: Record<string, { read: number; written: number }> = {};
      for (const [key, path] of [
        ["GET /feed/events", "/feed/events?limit=100"],
        [
          "GET /feed/events, one actor's",
          "/feed/events?limit=100&actorId=" + String(A.member),
        ],
        ["GET /feed/head", "/feed/head"],
      ] as const)
        out[key] = await rowsOf(stub, () => ok(t, "GET", path, as("member")));
      // A reader who may see none of it scans the most before its page ends short.
      out["GET /feed/events, an outsider's"] = await rowsOf(stub, () =>
        ok(t, "GET", "/feed/events?limit=100", as("stranger")),
      );
      return out;
    };
    // Both past MAX_SCAN (1,000), so an outsider's scan runs to its most beside either.
    await more(2, 1_200);
    const few = await uses();
    await more(1_202, 1_800);
    const many = await uses();
    console.info(JSON.stringify({ few, many }));
    for (const key of Object.keys(few))
      expect(many[key]?.read, key).toBeLessThanOrEqual(
        (few[key]?.read ?? 0) + 2,
      );
  });

  it("ends an outsider's page at once beside events in 100 repositories, and stops at 50 of them beside 600 or 700", async () => {
    const t = tenantName("org");
    const stub = env.TenantDomain.getByName(t);
    /** Private repositories `from`..`to` of org's, an event in each. */
    const more = async (from: number, to: number) => {
      // Each on its own repository's stream, as each Repo sends its own.
      for (let i = from; i < to; i++)
        await deliver(t, { kind: "repo", id: 50_000 + i }, [
          feed(2, A.person, "issues.opened", 50_000 + i),
        ]);
      await runInDurableObject(stub, async (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        for (let i = from; i < to; i++)
          DirectorySql.putRepo(context.sql, {
            repoId: 50_000 + i,
            name: "spread" + String(i),
            ownerId: A.org,
            visibility: "private",
            createdAt: T0,
          });
      });
    };
    const page = async () => {
      let answer: Feed.EventsAnswer = { events: [], cursor: null };
      const rows = await rowsOf(stub, async () => {
        answer = eventsOf(
          await ok(t, "GET", "/feed/events?limit=100", as("stranger")),
        );
      });
      return { ...rows, cursor: answer.cursor, shown: answer.events.length };
    };
    await more(0, 100);
    const few = await page();
    await more(100, 600);
    const many = await page();
    await more(600, 700);
    const most = await page();
    console.info(JSON.stringify({ few, many, most }));
    // Up to 500 repositories are ranked, so it knows that nothing in them is the reader's.
    expect(few).toMatchObject({ shown: 0, cursor: null });
    // Past those it stops after 50, with a cursor: the events of the 51st on are the next page's.
    expect(many).toMatchObject({ shown: 0, cursor: "551" });
    expect(most).toMatchObject({ shown: 0, cursor: "651" });
    expect(most.read).toBeLessThanOrEqual(many.read + 2);
  });

  it("reads an outsider's page at both caps at once: 1,000 events over 50 repositories, then 60", async () => {
    const t = tenantName("org");
    const stub = env.TenantDomain.getByName(t);
    /** Private repositories `from`..`to` of org's, `each` events in every one, interleaved. */
    const more = async (from: number, to: number, each: number) => {
      for (let i = from; i < to; i++)
        await deliver(
          t,
          { kind: "repo", id: 60_000 + i },
          Array.from({ length: each }, (_, j) =>
            feed(2 + j, A.person, "issues.opened", 60_000 + i),
          ),
        );
      await runInDurableObject(stub, async (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        for (let i = from; i < to; i++)
          DirectorySql.putRepo(context.sql, {
            repoId: 60_000 + i,
            name: "both" + String(i),
            ownerId: A.org,
            visibility: "private",
            createdAt: T0,
          });
      });
    };
    const uses = async () => ({
      page: await rowsOf(stub, () =>
        ok(t, "GET", "/feed/events?limit=100", as("stranger")),
      ),
      tail: await rowsOf(stub, () =>
        ok(
          t,
          "GET",
          "/feed/pull?kind=events&after=0&limit=100",
          as("stranger"),
        ),
      ),
    });
    // The newest 1,000 are all in the last 50 repositories delivered, and the oldest in the first.
    await more(0, 50, 20);
    const fifty = await uses();
    await more(50, 110, 20);
    const more60 = await uses();
    console.info(JSON.stringify({ fifty, more60 }));
    // The feed that's followed all day is held here: its routes declare what one actor's events
    // read (feed-actor.test.ts), ten times as much.
    expect(more60.tail.read).toBeLessThanOrEqual(fifty.tail.read + 2);
    expect(fifty.tail.read).toBeLessThanOrEqual(1_500);
    // A page that finds nothing goes on to ask which repositories are the reader's: a few rows for
    // each, in 500 at most.
    expect(fifty.page.read).toBeLessThanOrEqual(1_800);
    expect(more60.page.read).toBeLessThanOrEqual(fifty.page.read + 60 * 8);
  });

  it("pages the events a member reads, newest first, and shows an outsider none", async () => {
    const t = await fill();
    const page = eventsOf(
      await ok(t, "GET", "/feed/events?limit=2", as("member")),
    );
    expect(page.events.map((e) => [e.seq, e.kind, e.payload])).toEqual([
      [3, "pulls.opened", { n: 4 }],
      [2, "issues.commented", { n: 3 }],
    ]);
    const rest = eventsOf(
      await ok(
        t,
        "GET",
        "/feed/events?limit=2&cursor=" + String(page.cursor),
        as("member"),
      ),
    );
    expect(rest.events.map((e) => e.kind)).toEqual(["issues.opened"]);
    expect(rest.cursor).toBeNull();
    const mine = eventsOf(
      await ok(
        t,
        "GET",
        "/feed/events?actorId=" + String(A.member),
        as("person"),
      ),
    );
    expect(mine.events.map((e) => e.actorId)).toEqual([A.member]);
    expect(await ok(t, "GET", "/feed/events", as("stranger"))).toEqual({
      events: [],
      cursor: null,
    });
  });

  it("lists how an entry's author stood to its repository, as its Repo last said, and nothing where it hasn't", async () => {
    const t = await fill();
    await deliver(t, orgStream, [
      review(8, 2, { authorRelation: "member" }),
      review(9, 3, { authorRelation: null }),
    ]);
    const listed = async (): Promise<unknown[]> =>
      reviewsOf(await ok(t, "GET", "/reviews?state=all", as("person")))
        .reviews.filter((r) => r.number === 2 || r.number === 3)
        .map((r) => [r.number, r.authorRelation]);
    expect(await listed()).toEqual([
      [3, null],
      [2, "member"],
    ]);
    // Said later, with an update time no newer: a repository that tells its entries again.
    await deliver(t, orgStream, [
      review(10, 3, { authorRelation: "owner", updatedAt: T0 + 9 }),
    ]);
    expect(await listed()).toEqual([
      [3, "owner"],
      [2, "member"],
    ]);
  });

  it("finds the issues that are blocked or block one as their Repo last said, and only the issues a search is held to", async () => {
    const t = await fill();
    const issue = (
      seq: number,
      number: number,
      blocked: boolean | null,
      blocking: boolean | null,
    ): Ingest.StreamEvent =>
      review(seq, number, {
        kind: "issue",
        title: "Issue " + String(number),
        blocked,
        blocking,
      });
    await deliver(t, orgStream, [
      issue(8, 41, true, false),
      issue(9, 42, false, true),
      issue(10, 43, true, true),
      issue(11, 44, null, null),
    ]);
    const numbers = async (query: string): Promise<number[]> =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + query, as("person")),
      ).reviews.map((r) => r.number);
    expect(await numbers("&blocked=true")).toEqual([43, 41]);
    expect(await numbers("&blocking=true")).toEqual([43, 42]);
    expect(
      await numbers(
        "&blocked=true&blocking=true&repoId=" + String(REPOS.orgRepo),
      ),
    ).toEqual([43]);
    // Another issue closed: those it moved, in one event, and none this doesn't hold.
    await deliver(t, orgStream, [
      {
        type: "review/blocks",
        seq: 12,
        at: T0 + 12,
        repoId: REPOS.orgRepo,
        issues: [
          { number: 41, blocked: false, blocking: false },
          { number: 44, blocked: true, blocking: false },
          { number: 77, blocked: true, blocking: true },
        ],
      },
    ]);
    expect(await numbers("&blocked=true")).toEqual([44, 43]);
    const among = (...keys: readonly (readonly [number, number])[]): string =>
      "&among=" + encodeURIComponent(JSON.stringify(keys));
    const named = among(
      [REPOS.orgRepo, 42],
      [REPOS.orgRepo, 41],
      [REPOS.orgRepo, 999],
      [REPOS.personRepo, 43],
    );
    expect(await numbers(named)).toEqual([42, 41]);
    expect(await numbers(named + "&q=42")).toEqual([42]);
    expect(await numbers(named + "&blocking=true")).toEqual([42]);
    expect(await numbers(among())).toEqual([]);
    const refused = await call(
      t,
      "GET",
      "/reviews?among=" + encodeURIComponent("[[1]]"),
      as("person"),
    );
    expect(refused.status).toBe(400);
  });

  it("adds the people a restored repository says an entry has had, and none to one it doesn't hold", async () => {
    const t = await fill();
    const people = (seq: number, number: number): Ingest.StreamEvent => ({
      type: "review/people",
      seq,
      at: T0 + seq,
      repoId: REPOS.orgRepo,
      number,
      mentioned: [A.stranger],
      commenters: [A.member, A.person],
    });
    await deliver(t, orgStream, [people(8, 2), people(9, 77)]);
    const numbers = async (query: string): Promise<number[]> =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + query, as("person")),
      ).reviews.map((r) => r.number);
    expect(await numbers("&mentionedId=" + String(A.stranger))).toEqual([2]);
    expect(await numbers("&commenterId=" + String(A.person))).toEqual([2]);
    expect(await numbers("&commenterId=" + String(A.member))).toEqual([2]);
    expect(
      await runInDurableObject(
        env.TenantDomain.getByName(t),
        (_i, state: DurableObjectState) =>
          state.storage.sql
            .exec("SELECT 1 FROM review_people WHERE number = 77")
            .toArray().length,
      ),
    ).toBe(0);
  });

  it("shows anyone what an organization's agents are doing only where all it names was open when it was said, and is", async () => {
    const home = tenantName("org");
    const org = LOGINS.org;
    const agentName = LOGINS.orgAgent.split("/").at(-1) ?? "";
    const [OPEN, QUIET, SHUT] = [90_101, 90_102, 90_103];
    await addAccount(env.directory, { id: A.org, login: org });
    const repo = (id: number, owner: number, name: string) =>
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, ?, ?, 0, 'ready', 0)",
        )
        .bind(id, owner, name, name);
    await env.directory.batch([
      repo(OPEN, A.org, "open"),
      repo(QUIET, A.org, "quiet"),
      repo(SHUT, A.org, "shut"),
      repo(REPOS.personRepo, A.person, "kiosk"),
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, ?, ?)",
        )
        .bind(A.orgAgent, A.org, agentName, agentName),
    ]);
    await ownedBy(A.orgAgent, A.org);
    for (const [repoId, name] of [
      [OPEN, "open"],
      [QUIET, "quiet"],
      [SHUT, "shut"],
    ] as const)
      await deliver(home, { kind: "repo", id: repoId }, [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name,
          ownerId: A.org,
          visibility: repoId === SHUT ? "private" : "public",
        },
      ]);
    const sql = async (query: string, ...of: number[]): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName(home),
        (_i: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec(query, ...of);
        },
      );
    };
    const stands = (id: number, visibility: string, shows: boolean) =>
      sql(
        `UPDATE repos SET visibility = '${visibility}', public_statuses = ${shows ? "1" : "0"} WHERE repo_id = ?`,
        id,
      );
    const say = async (text: string, repoId: number, name: string) => {
      const r = await call(home, "POST", "/statuses", as("orgAgent"), {
        text,
        issue: { repoId, repo: org + "/" + name, number: 7 },
      });
      expect(r.status, text).toBe(201);
      return Number(Reflect.get(Object(await r.json()), "id"));
    };
    const SHOWN: Caller = {
      kind: "service",
      iss: "api",
      purpose: "shown",
      for: null,
    };
    const list = async (at = home): Promise<unknown> => {
      const got = await ok(at, "GET", "/statuses/shown", SHOWN);
      const all: unknown = Reflect.get(Object(got), "statuses");
      return Array.isArray(all)
        ? all.map((x): unknown => Reflect.get(Object(x), "text"))
        : all;
    };

    const alone = `On ${org}/open#7`;
    const first = await say(alone, OPEN, "open");
    // Nothing shows until an administrator chooses it.
    expect(await list()).toEqual([]);
    await stands(OPEN, "public", true);
    expect(await ok(home, "GET", "/statuses/shown", SHOWN)).toEqual({
      statuses: [
        {
          id: first,
          at: expect.any(Number) as number,
          agentId: A.orgAgent,
          text: alone,
          issue: { repoId: OPEN, repo: "open", number: 7 },
        },
      ],
    });
    // Its newest can't be shown: the last that can stands, and nothing says so.
    const quiet = `${org}/open#7, after ${org}/quiet#2`;
    await say(quiet, OPEN, "open");
    expect(await list()).toEqual([alone]);
    await stands(QUIET, "public", true);
    expect(await list()).toEqual([quiet]);
    // Private when it was said: never on it, whatever is made public after.
    await say(`${org}/open#7, for ${org}/shut`, OPEN, "open");
    await say(`${org}/shut#7`, SHUT, "shut");
    expect(await list()).toEqual([quiet]);
    await stands(SHUT, "public", true);
    expect(await list()).toEqual([quiet]);
    // Another owner's repository, one that isn't there, and one that names nothing.
    await say(`${org}/open#7, as mona/kiosk#3 does`, OPEN, "open");
    await say(`${org}/open#7, for ${org}/nothing`, OPEN, "open");
    const nothing = await call(home, "POST", "/statuses", as("orgAgent"), {
      text: "Reading",
      issue: null,
    });
    expect(nothing.status).toBe(201);
    await nothing.text();
    expect(await list()).toEqual([quiet]);
    // Turned off, or made private, in any it names.
    await stands(QUIET, "public", false);
    expect(await list()).toEqual([alone]);
    await stands(OPEN, "private", false);
    expect(await list()).toEqual([]);
    await stands(OPEN, "public", true);
    const last = await say(`${org}/shut#7 is open now`, SHUT, "shut");
    expect(await list()).toEqual([`${org}/shut#7 is open now`]);
    await ok(home, "DELETE", "/statuses/" + String(last), as("orgAgent"));
    expect(await list()).toEqual([alone]);
    // A day later it's no longer what the agent is doing.
    await sql("UPDATE status SET at = at - 86400000 WHERE seq = ?", first);
    expect(await list()).toEqual([]);
    await sql("UPDATE status SET at = at + 86400000 WHERE seq = ?", first);
    // With no role left there, its words go with it.
    await sql(
      "UPDATE accounts SET chain = '[999]' WHERE account_id = ?",
      A.orgAgent,
    );
    expect(await list()).toEqual([]);

    // A person's agents aren't an organization's.
    const mine = await call(
      tenantName("person"),
      "POST",
      "/statuses",
      as("agent"),
      {
        text: "On mona/kiosk#3",
        issue: { repoId: REPOS.personRepo, repo: "mona/kiosk", number: 3 },
      },
    );
    expect(mine.status).toBe(201);
    await mine.text();
    expect(await list(tenantName("person"))).toEqual([]);
    // The directory is every test's here.
    await env.directory.batch([
      ...[OPEN, QUIET, SHUT, REPOS.personRepo].map((id) =>
        env.directory.prepare("DELETE FROM repos WHERE id = ?").bind(id),
      ),
      env.directory.prepare("DELETE FROM agents WHERE id = ?").bind(A.orgAgent),
    ]);
  });

  it("refuses a status that holds a key, said either way, and keeps none of it", async () => {
    const sent: unknown[] = [];
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockImplementation(async (messages) => {
        sent.push(...[...messages].map((m) => m.body));
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      });
    onTestFinished(() => spy.mockRestore());
    const home = tenantName("person");
    // Made up, both.
    const theirs = "sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc";
    const ours = (of: number) =>
      "ghp_" + "Ab3".repeat(14) + "x.1." + String(of);
    const list = async (): Promise<string> =>
      JSON.stringify(
        await ok(
          home,
          "GET",
          "/statuses?accountId=" + String(A.agent),
          as("agent"),
        ),
      );
    const before = await list();
    for (const [method, path, who] of [
      ["POST", "/statuses", "agent"],
      ["PUT", "/user-status", "agent"],
      ["PUT", "/user-status", "person"],
    ] as const) {
      const r = await call(home, method, path, as(who), {
        text: "Taking payments\n\nwith " + theirs,
        issue: null,
      });
      const said = await r.text();
      expect(r.status, path).toBe(422);
      expect(said).toContain("credential-found");
      expect(said).toContain("refused this status");
      expect(said).toContain("Stripe API Key in its text line 3");
      expect(said).toContain("shorten it, such as sk_live_…");
      expect(said).not.toContain(theirs);
    }
    // Another service's is nothing githost can end.
    expect(sent).toEqual([]);
    const r = await call(home, "POST", "/statuses", as("agent"), {
      text: `${ours(A.person)} and ${ours(A.stranger)}`,
      issue: null,
    });
    const said = await r.text();
    expect(r.status).toBe(422);
    expect(said).toContain("it's being ended");
    expect(said).not.toContain("Ab3");
    // The agent's owner hears which agent; anybody else only that it was a status.
    expect(sent).toMatchObject([
      {
        kind: "credential-leaked",
        accountId: A.person,
        kept: false,
        where: expect.stringMatching(/^in a status by [^/ ]+$/) as string,
      },
      { accountId: A.stranger, where: "in a status on githost" },
    ]);
    expect(await list()).toBe(before);
    // Its form, with the end left off, is only words.
    const short = await call(home, "POST", "/statuses", as("agent"), {
      text: "Reading about sk_live_… keys",
      issue: null,
    });
    expect(short.status).toBe(201);
    await short.text();
  });

  it("keeps what an agent says it's on, for those who answer for it", async () => {
    const home = tenantName("person");
    const say = (who: Account, body: unknown): Promise<Response> =>
      call(home, "POST", "/statuses", as(who), body);
    const issue = { repoId: REPOS.personRepo, repo: "mona/kiosk", number: 12 };
    const first = await say("agent", {
      // Its list is kept; space nobody sees isn't.
      text: "  Moving the carriers:  \r\n\r\n\r\n\r\n- first\r\n  - then `a  b`\n ",
      issue,
    });
    expect(first.status).toBe(201);
    const said: unknown = await first.json();
    expect(said).toMatchObject({
      agentId: A.agent,
      session: null,
      text: "Moving the carriers:\n\n- first\n  - then `a  b`",
      issue,
    });
    // The words are enough.
    const second = await say("agent", {
      text: "Writing the guide",
      issue: null,
    });
    expect(second.status).toBe(201);
    await second.text();

    const texts = async (who: Account, q: string): Promise<unknown> => {
      const page = await ok(home, "GET", "/statuses" + q, as(who));
      const list: unknown = Reflect.get(Object(page), "statuses");
      if (!Array.isArray(list)) throw new Error("not a statuses answer");
      const next: unknown = Reflect.get(Object(page), "next");
      return {
        texts: list.map((x): unknown => Reflect.get(Object(x), "text")),
        next,
      };
    };
    const both = {
      texts: [
        "Writing the guide",
        "Moving the carriers:\n\n- first\n  - then `a  b`",
      ],
      next: null,
    };
    const ofAgent = "?accountId=" + String(A.agent);
    expect(await texts("person", ofAgent)).toEqual(both);
    expect(await texts("agent", ofAgent)).toEqual(both);
    expect(await texts("person", "")).toEqual(both);
    const id = Number(Reflect.get(Object(said), "id"));
    expect(await texts("person", ofAgent + "&limit=1")).toEqual({
      texts: ["Writing the guide"],
      next: id + 1,
    });
    expect(
      await texts("person", ofAgent + "&limit=1&before=" + String(id + 1)),
    ).toEqual({
      texts: ["Moving the carriers:\n\n- first\n  - then `a  b`"],
      next: null,
    });
    expect(
      await ok(home, "GET", "/statuses/" + String(id), as("person")),
    ).toEqual(said);

    // Anyone else: as if there were no such agent, or no such status. The agent reads its own, not
    // everyone's under its owner.
    for (const [who, path] of [
      ["stranger", "/statuses" + ofAgent],
      ["stranger", "/statuses/" + String(id)],
      ["stranger", "/statuses"],
      ["stranger", "/statuses/latest"],
      ["stranger", "/statuses?creatorId=" + String(A.person)],
      ["agent", "/statuses"],
      ["person", "/statuses/999"],
    ] as const) {
      const refused = await call(home, "GET", path, as(who));
      expect(refused.status, who + " " + path).toBe(404);
      await refused.text();
    }
  });

  it("tells a front an agent's newest status for whoever reads its statuses, and anyone else only where to ask", async () => {
    const home = tenantName("person");
    const say = async (body: unknown): Promise<number> =>
      Number(
        field(await ok(home, "POST", "/statuses", as("agent"), body), "id"),
      );
    const R = [91_001, 91_002, 91_003, 91_004, 91_005, 91_006] as const;
    const at = (repoId: number) => ({
      repoId,
      repo: "mona/r" + String(repoId),
      number: 1,
    });
    await say({ text: "First", issue: at(R[0]), copies: [R[1]] });
    await say({ text: "Second", issue: null });
    const third = await say({
      text: "Third",
      issue: at(R[2]),
      copies: [R[0], R[3]],
    });
    const fourth = await say({
      text: "Fourth",
      issue: at(R[4]),
      copies: [R[5]],
    });
    const newest = (on: Account | null): Promise<unknown> =>
      ok(home, "GET", "/statuses/newest?accountId=" + String(A.agent), {
        kind: "service",
        iss: "web",
        purpose: "newest-status",
        for: null,
        ...(on === null ? {} : { on }),
      });
    // Whoever reads its statuses is answered here: the newest.
    for (const who of ["person", "agent"] as const)
      expect(await newest(who), who).toMatchObject({
        reads: true,
        status: { id: fourth, text: "Fourth" },
      });
    // Anyone else, signed in or not, is told only where to ask, newest first, each repository once
    // with the newest status that named it, four at most: never words.
    for (const who of ["stranger", null] as const)
      expect(await newest(who), String(who)).toEqual({
        reads: false,
        named: [
          { repoId: R[4], statusId: fourth, user: PLAIN },
          { repoId: R[5], statusId: fourth, user: PLAIN },
          { repoId: R[2], statusId: third, user: PLAIN },
          { repoId: R[0], statusId: third, user: PLAIN },
        ],
        open: null,
      });
    // Only a front asks, and only for this.
    for (const caller of [
      as("person"),
      { ...repoSvc("newest-status"), on: "person" as const },
      {
        kind: "service" as const,
        iss: "web" as const,
        purpose: "status",
        for: null,
        on: "person" as const,
      },
    ]) {
      const refused = await call(
        home,
        "GET",
        "/statuses/newest?accountId=" + String(A.agent),
        caller,
      );
      expect(refused.status).toBeGreaterThanOrEqual(400);
      await refused.text();
    }
  });

  it("tells api where an agent may write as its home knows it, for a start with no goal (githost#755)", async () => {
    const home = tenantName("person");
    const [HERE, READS, THERE, THERE_READS, UNKNOWN] = [
      93_001, 93_002, 93_003, 93_004, 93_005,
    ] as const;
    // Another owner's, whom no other test gives anything here.
    const agent = A.orgAgent;
    const at = (run: (sql: SqlStorage) => void) =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_i: unknown, state: DurableObjectState) => {
          seeded(state, () => {
            run(state.storage.sql);
          });
        },
      );
    const grant = (sql: SqlStorage, repoId: number, role: string) =>
      sql.exec(
        "INSERT INTO received_grants (account_id, repo_id, tenant_id, role, public) VALUES (?, ?, ?, ?, 0)",
        agent,
        repoId,
        A.org,
        role,
      );
    await at((sql) => {
      for (const [repoId, role] of [
        [HERE, "write"],
        [READS, "read"],
      ] as const) {
        sql.exec(
          "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) VALUES (?, ?, ?, 'private', 1, 1)",
          repoId,
          "r" + String(repoId),
          A.person,
        );
        sql.exec(
          "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, ?)",
          repoId,
          agent,
          role,
        );
      }
    });
    const api = {
      kind: "service" as const,
      iss: "api" as const,
      purpose: "codespaces-start",
      for: "orgAgent" as const,
    };
    const all = [HERE, READS, THERE, THERE_READS, UNKNOWN];
    const ask = (among: readonly number[] = all) =>
      ok(home, "GET", "/views/writes?among=" + among.join(","), api);
    // The one it writes in, whatever else it only reads (githost#938).
    expect(await ask()).toEqual({
      among: [HERE],
      first: [HERE],
      several: false,
      only: HERE,
    });
    // Writing nowhere: the only one it reads, here or at another owner's, and none of two.
    const writesHere = (role: string) =>
      at((sql) =>
        sql.exec(
          "UPDATE access SET role = ? WHERE repo_id = ? AND account_id = ?",
          role,
          HERE,
          agent,
        ),
      );
    await writesHere("read");
    expect(await ask()).toMatchObject({ first: [], only: null });
    await at((sql) =>
      sql.exec("DELETE FROM access WHERE account_id = ?", agent),
    );
    expect(await ask()).toMatchObject({ first: [], only: null });
    await at((sql) => grant(sql, THERE_READS, "read"));
    expect(await ask()).toMatchObject({ first: [], only: THERE_READS });
    await at((sql) =>
      sql.exec(
        "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'write'), (?, ?, 'read')",
        HERE,
        agent,
        READS,
        agent,
      ),
    );
    await at((sql) => grant(sql, THERE, "write"));
    expect(await ask()).toEqual({
      among: [HERE, THERE],
      first: [HERE, THERE],
      several: false,
      only: null,
    });
    expect(await ask([])).toMatchObject({ among: [], first: [HERE, THERE] });
    // auth asks too, as a repository it has a role on is deleted (githost#628).
    expect(
      await ok(home, "GET", "/views/writes?among=", {
        ...api,
        iss: "auth",
        purpose: "repo-stands",
      }),
    ).toMatchObject({ first: [HERE, THERE], several: false });
    // And as it starts with no repository named.
    expect(
      await ok(home, "GET", "/views/writes?among=", {
        ...api,
        iss: "auth",
        purpose: "session",
      }),
    ).toMatchObject({ only: null });
    // "All of" counts as several, however many there are.
    await at((sql) =>
      sql.exec(
        "INSERT INTO agent_all (account_id, role, given_at) VALUES (?, 'write', 0)",
        agent,
      ),
    );
    expect(await ask([HERE])).toMatchObject({
      among: [HERE],
      several: true,
      only: null,
    });
    for (const caller of [as("person"), { ...api, purpose: "newest-status" }]) {
      const refused = await call(home, "GET", "/views/writes", caller);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      await refused.text();
    }
  });

  it("tells web the public repositories an agent last acted in, whatever it does in private or takes back", async () => {
    const home = tenantName("person");
    const [OWN, OWN_PRIVATE, THERE, THERE_PRIVATE, UNKNOWN] = [
      92_001, 92_002, 92_003, 92_004, 92_005,
    ] as const;
    const busy = [92_011, 92_012, 92_013, 92_014, 92_015] as const;
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_i: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        for (const [repoId, visibility] of [
          [OWN, "public"],
          [OWN_PRIVATE, "private"],
        ] as const)
          sql.exec(
            "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
            repoId,
            "r" + String(repoId),
            A.person,
            visibility,
          );
        for (const [repoId, open] of [
          [THERE, 1],
          ...[THERE_PRIVATE, ...busy].map((id) => [id, 0] as const),
        ] as const)
          sql.exec(
            "INSERT INTO received_grants (account_id, repo_id, tenant_id, role, public) VALUES (?, ?, ?, 'write', ?)",
            A.agent,
            repoId,
            A.org,
            open,
          );
        // Its own twice, the older act last told; elsewhere between; then only private ones, and one its
        // home knows nothing of.
        for (const [i, repoId] of [
          OWN,
          THERE,
          OWN,
          OWN_PRIVATE,
          THERE_PRIVATE,
          UNKNOWN,
          ...busy,
        ].entries())
          ViewsSql.putActed(sql, A.agent, A.org, {
            seq: i + 1,
            at: 100 + i,
            repoId,
            actorId: A.agent,
            kind: "refs.pushed",
            payload: {},
            subject: { kind: "ref", id: "refs/heads/main" },
            title: null,
          });
      },
    );
    const path = "/views/public?accountId=" + String(A.agent);
    const web = {
      kind: "service" as const,
      iss: "web" as const,
      purpose: "public-work",
      for: null,
    };
    expect(await ok(home, "GET", path, web)).toEqual({ repoIds: [OWN, THERE] });
    // It says something somewhere private, and takes it back: the same answer.
    const said = Number(
      field(
        await ok(home, "POST", "/statuses", as("agent"), {
          text: "Elsewhere",
          issue: { repoId: busy[0], repo: "mona/busy", number: 1 },
        }),
        "id",
      ),
    );
    await ok(home, "DELETE", "/statuses/" + String(said), as("agent"));
    expect(await ok(home, "GET", path, web)).toEqual({ repoIds: [OWN, THERE] });
    // Nobody else asks: the ids are for web to ask each as nobody.
    for (const caller of [
      as("person"),
      as("stranger"),
      { ...web, purpose: "newest-status" },
      { ...web, iss: "api" as const },
    ]) {
      const refused = await call(home, "GET", path, caller);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      await refused.text();
    }
  });

  it("keeps GitHub's user status: said by a person or an agent, expiring, cleared, and read by its scope", async () => {
    const home = tenantName("person");
    const org = tenantName("org");
    const newest = (
      at: string,
      of: Account,
      on: Account | null,
    ): Promise<unknown> =>
      ok(at, "GET", "/statuses/newest?accountId=" + String(A[of]), {
        kind: "service",
        iss: "api",
        purpose: "newest-status",
        for: null,
        ...(on === null ? {} : { on }),
      });
    const change = (at: string, who: Account, body: object): Promise<unknown> =>
      ok(at, "PUT", "/user-status", as(who), { issue: null, ...body });
    const nothing = { reads: false, named: [], open: null };

    // A person's is anyone's to read, as on GitHub, and theirs alone to set.
    expect(
      await change(home, "person", { text: " Reviewing ", emoji: ":eyes:" }),
    ).toMatchObject({
      agentId: A.person,
      text: "Reviewing",
      user: { emoji: ":eyes:", limited: false, scope: { kind: "public" } },
    });
    expect(await newest(home, "person", "person")).toMatchObject({
      reads: true,
      status: { text: "Reviewing" },
    });
    for (const who of ["stranger", null] as const)
      expect(await newest(home, "person", who), String(who)).toMatchObject({
        reads: false,
        named: [],
        open: { text: "Reviewing" },
      });
    // It isn't among what the person's agents said.
    expect(await ok(home, "GET", "/statuses", as("person"))).toEqual({
      statuses: [],
      next: null,
    });
    // For another owner's organization, that one says who it's for.
    await change(home, "person", { text: "For octo", orgId: A.org });
    for (const who of ["member", "orgAgent"] as const)
      expect(await newest(home, "person", who), who).toMatchObject({
        reads: false,
        open: { text: "For octo" },
      });
    // Anyone else has the newest they may see, and never its words.
    for (const who of ["stranger", null] as const)
      expect(await newest(home, "person", who), String(who)).toMatchObject({
        reads: false,
        open: { text: "Reviewing" },
      });
    // One that doesn't answer lets nobody read it.
    await change(home, "person", { text: "For nobody", orgId: 999_999 });
    expect(await newest(home, "person", "member")).toMatchObject({
      open: { text: "Reviewing" },
    });
    const inside = (who: Account | null): Promise<unknown> =>
      ok(org, "GET", "/statuses/inside", {
        kind: "service",
        iss: "repo",
        purpose: "newest-status",
        for: null,
        ...(who === null ? {} : { on: who }),
      });
    for (const [who, is] of [
      ["member", true],
      ["orgAgent", true],
      ["stranger", false],
      [null, false],
    ] as const)
      expect(await inside(who), String(who)).toEqual({ inside: is });

    // An agent's has the readers its status tool's have: here, not a member of its organization.
    await change(org, "orgAgent", { text: "Moving the carriers" });
    expect(await newest(org, "orgAgent", "orgAgent")).toMatchObject({
      status: { text: "Moving the carriers", user: { scope: null } },
    });
    for (const who of ["member", "stranger", null] as const)
      expect(await newest(org, "orgAgent", who), String(who)).toEqual(nothing);
    // Said for its organization, its people read it, and nobody outside.
    await change(org, "orgAgent", { text: "Ours", orgId: A.org });
    expect(await newest(org, "orgAgent", "member")).toMatchObject({
      open: { text: "Ours" },
    });
    expect(await newest(org, "orgAgent", "stranger")).toEqual(nothing);
    // With a scope, whatever issue it names, no repository is given or asked for it.
    const about = { repoId: 91_001, repo: "mona/r", number: 1 };
    const names = { issue: about, copies: [91_002] };
    await change(org, "orgAgent", {
      text: "Ours, on mona/r#1",
      orgId: A.org,
      ...names,
    });
    expect(await newest(org, "orgAgent", "member")).toMatchObject({
      named: [],
      open: { text: "Ours, on mona/r#1", issue: { number: 1 } },
    });
    for (const who of ["stranger", null] as const)
      expect(await newest(org, "orgAgent", who), String(who)).toEqual(nothing);
    await change(home, "person", { text: "Reviewing mona/r#1", ...names });
    expect(await newest(home, "person", null)).toMatchObject({
      named: [],
      open: { text: "Reviewing mona/r#1" },
    });

    // An emoji alone is its words, and an expired one is nobody's status.
    expect(
      await change(org, "orgAgent", {
        text: "",
        emoji: ":coffee:",
        limited: true,
      }),
    ).toMatchObject({ text: ":coffee:", user: { limited: true } });
    await change(org, "orgAgent", { text: "At lunch", expiresAt: 1 });
    expect(await newest(org, "orgAgent", "orgAgent")).toEqual({
      reads: true,
      status: null,
    });
    // Cleared: no status, for anyone, until the next one. What was said stays in its history.
    await change(org, "orgAgent", { text: "On mona/r#1", issue: about });
    expect(await newest(org, "orgAgent", "stranger")).toMatchObject({
      named: [{ repoId: 91_001 }],
    });
    const cleared = await call(org, "DELETE", "/user-status", as("orgAgent"));
    expect(cleared.status).toBe(204);
    expect(await newest(org, "orgAgent", "orgAgent")).toEqual({
      reads: true,
      status: null,
    });
    expect(await newest(org, "orgAgent", "stranger")).toEqual(nothing);
    expect(
      await ok(
        org,
        "GET",
        "/statuses?limit=1&accountId=" + String(A.orgAgent),
        as("orgAgent"),
      ),
    ).toMatchObject({ statuses: [{ text: "On mona/r#1" }] });
    await change(org, "orgAgent", { text: "Back" });
    expect(await newest(org, "orgAgent", "stranger")).toEqual(nothing);
    expect(await newest(org, "orgAgent", "orgAgent")).toMatchObject({
      status: { text: "Back" },
    });

    for (const [at, who, body, status] of [
      [org, "person", { text: "x", issue: null }, 404],
      [home, "person", { text: " ", issue: null }, 422],
      [home, "person", { text: "x", issue: null, orgId: "octo" }, 422],
      [home, "person", { text: "x", issue: null, emoji: "Merging" }, 422],
      [home, "person", { text: "x", issue: null, emoji: ":a: :b:" }, 422],
      [home, "person", { text: "x", issue: null, emoji: "🚚🚚" }, 422],
      [home, "person", { text: "x", issue: null, emoji: "👩🏽‍💻" }, 200],
    ] as const) {
      const r = await call(at, "PUT", "/user-status", as(who), body);
      expect(r.status, JSON.stringify(body)).toBe(status);
      await r.text();
    }
  });

  it("refuses a status that isn't an agent's at its home, or is past its limits", async () => {
    const home = tenantName("person");
    const plain = { text: "On it", issue: null };
    for (const [object, who, body, status] of [
      [home, "person", plain, 403],
      [tenantName("org"), "agent", plain, 404],
      [home, "agent", { ...plain, text: " " }, 422],
      [home, "agent", { ...plain, text: "x".repeat(Status.MAX_TEXT + 1) }, 422],
      [home, "agent", { ...plain, issue: { repo: "mona/kiosk" } }, 422],
      [
        home,
        "agent",
        { ...plain, issue: { repoId: 1, repo: "kiosk", number: 2 } },
        422,
      ],
      // A copy for more than 4 other repositories, or for any without an issue.
      [home, "agent", { ...plain, copies: [1] }, 422],
      [
        home,
        "agent",
        {
          ...plain,
          issue: { repoId: 9, repo: "x/y", number: 2 },
          copies: [1, 2, 3, 4, 5],
        },
        422,
      ],
    ] as const) {
      const refused = await call(object, "POST", "/statuses", as(who), body);
      expect(refused.status, JSON.stringify(body)).toBe(status);
      await refused.text();
    }
  });

  it("gives a session only when the credential is the session's, and no status on a narrowed person's token", async () => {
    const home = tenantName("person");
    const sealed = async (sub: Principal): Promise<string> =>
      testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
    const send = async (
      seal: string,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<Response> =>
      env.TenantDomain.getByName(home).fetch("https://tenant.local" + path, {
        method,
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const session = "0123456789abcdef0123";
    const said = await send(
      await sealed({ ...principal("agent"), session }),
      "POST",
      "/statuses",
      { text: "On it", issue: null },
    );
    expect(await said.json()).toMatchObject({ session });
    const token = {
      id: "t1",
      scopes: { metadata: "read" as const },
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    };
    const narrowed = await send(
      await sealed({
        ...principal("person"),
        token: { ...token, repos: [REPOS.personRepo] },
      }),
      "GET",
      "/statuses?accountId=" + String(A.agent),
    );
    expect(narrowed.status).toBe(403);
    await narrowed.text();
    // A person's user status takes their full credential, to set or to clear; an agent's, any of its own.
    for (const [who, status] of [
      ["person", 403],
      ["agent", 200],
    ] as const) {
      const seal = await sealed({
        ...principal(who),
        token: { ...token, repos: "all" },
      });
      const body = { text: "On it", issue: null };
      const set = await send(seal, "PUT", "/user-status", body);
      expect(set.status, who).toBe(status);
      await set.text();
      const cleared = await send(seal, "DELETE", "/user-status");
      expect(cleared.status, who).toBe(status === 200 ? 204 : status);
      await cleared.text();
    }
    // An agent's narrowed token too, even for its own; its token for every repository reads them.
    // It needs both issues and pull requests, too, which what's said may be about, on every read of it.
    const both = { issues: "read", pull_requests: "read" } as const;
    for (const [repos, scopes, status] of [
      [[REPOS.personRepo], both, 403],
      ["all", both, 200],
      ["all", { issues: "read" }, 403],
      ["all", { pull_requests: "read" }, 403],
      ["all", { metadata: "read" }, 403],
    ] as const)
      for (const who of ["agent", "person"] as const) {
        const seal = await sealed({
          ...principal(who),
          token: { ...token, scopes, repos },
        });
        const paths = [
          "/statuses?accountId=" + String(A.agent),
          ...(who === "person"
            ? [
                "/statuses?all=1",
                "/statuses/latest?creatorId=" + String(A.person),
              ]
            : []),
        ];
        for (const path of paths) {
          const own = await send(seal, "GET", path);
          const text = await own.text();
          expect(own.status, `${who} ${path}: ${text}`).toBe(status);
          if (status === 403 && repos === "all")
            expect(text).toContain("issues:read and pull_requests:read");
        }
      }
  });

  it("is removed by the agent or its owner, its place kept; from a repository, only one that named it", async () => {
    const home = tenantName("person");
    const say = async (): Promise<number> =>
      Number(
        Reflect.get(
          Object(
            await ok(home, "POST", "/statuses", as("agent"), {
              text: "The key is hunter2",
              issue: { repoId: 999_999, repo: "x/gone", number: 1 },
            }),
          ),
          "id",
        ),
      );
    const read = (id: number): Promise<unknown> =>
      ok(home, "GET", "/statuses/" + String(id), as("person"));
    const gone = (by: number) => ({
      text: "",
      agentId: A.agent,
      removed: { by, at: expect.any(Number) as unknown },
    });
    // The repository it named is gone, which holds nothing: removed all the same.
    const mine = await say();
    const stranger = await call(
      home,
      "DELETE",
      "/statuses/" + String(mine),
      as("stranger"),
    );
    expect(stranger.status).toBe(404);
    await stranger.text();
    for (const who of ["agent", "person"] as const) {
      const id = await say();
      const r = await call(home, "DELETE", "/statuses/" + String(id), as(who));
      expect(r.status).toBe(204);
      expect(await read(id)).toMatchObject(gone(A[who]));
    }
    const repo: Caller = {
      kind: "service",
      iss: "repo",
      purpose: "status",
      for: null,
    };
    const from = async (repoId: number): Promise<number> => {
      const r = await call(
        home,
        "DELETE",
        `/statuses/${String(mine)}?repoId=${String(repoId)}&by=${String(A.stranger)}&at=5`,
        repo,
      );
      await r.text();
      return r.status;
    };
    expect(await from(1)).toBe(404);
    expect(await read(mine)).toMatchObject({ removed: null });
    expect(await from(999_999)).toBe(204);
    expect(await read(mine)).toMatchObject(gone(A.stranger));
  });

  it("tells an agent what those around it said: its maker, those beside it, and the ones it made", async () => {
    const home = tenantName("person");
    const id = (n: number): number => 2 ** 40 + 600 + n;
    const agent: Caller = {
      kind: "service",
      iss: "mcp",
      purpose: "status",
      for: null,
      on: "agent",
    };
    const put = (made: readonly (readonly [number, readonly number[]])[]) =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_instance: TenantDomain, state: DurableObjectState) => {
          for (const [accountId, chain] of made)
            state.storage.sql.exec(
              "INSERT OR REPLACE INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, 'Bot', '', ?, ?)",
              accountId,
              "mona/a" + String(accountId),
              A.person,
              JSON.stringify(chain),
            );
        },
      );
    const says = (agentId: number, creatorId: number, text: string) =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const s = StatusSql.insert(sql, {
            text,
            copies: [],
            shownRepos: null,
            issue: { repoId: 9001, repo: "elsewhere/secret", number: 1 },
            at: 5,
            agentId,
            creatorId,
            session: null,
          });
          DirectorySql.setSaid(sql, agentId, s.id);
          return s.id;
        },
      );
    const around = (): Promise<unknown> =>
      ok(home, "GET", "/statuses/around", agent);
    // Made by an agent, with one beside it, one it made, and one its maker's maker made.
    const maker = id(1);
    await put([
      [maker, [A.person]],
      [A.agent, [maker, A.person]],
      [id(2), [maker, A.person]],
      [id(3), [maker, A.person]],
      [id(4), [A.agent, maker, A.person]],
      [id(5), [A.person]],
    ]);
    await says(maker, A.person, "Planning");
    await says(id(3), maker, "Measuring");
    const gone = await says(id(4), A.agent, "A secret");
    await says(id(5), A.person, "Not beside");
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Moving the carriers",
      issue: null,
    });
    await ok(home, "DELETE", "/statuses/" + String(gone), as("person"));
    // Its token, where it has one, says whether it reads issues and pull requests: which a number is isn't known here.
    const readsIssues = async (
      scopes: Readonly<Record<string, "read" | "write">>,
    ): Promise<unknown> => {
      const on = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...principal("agent"),
          token: {
            id: "t-around",
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      const seal = await testSeal({
        iss: "mcp",
        key: TEST_KEYS.mcpPrivate,
        sub: { kind: "service", purpose: "status", on },
      });
      const res = await env.TenantDomain.getByName(home).fetch(
        "https://tenant.local/statuses/around",
        { headers: { Authorization: "Bearer " + seal } },
      );
      return field(await res.json(), "readsIssues");
    };
    expect(await readsIssues({ metadata: "read" })).toBe(false);
    expect(await readsIssues({ issues: "read" })).toBe(false);
    expect(await readsIssues({ pull_requests: "read" })).toBe(false);
    expect(await readsIssues({ issues: "read", pull_requests: "read" })).toBe(
      true,
    );
    expect(await around()).toMatchObject({ readsIssues: true });
    expect(await around()).toMatchObject({
      own: { text: "Moving the carriers" },
      maker: { accountId: maker, status: { text: "Planning" } },
      beside: {
        agents: [
          {
            agentId: id(3),
            // Named with its repository, for the front to judge.
            status: { text: "Measuring", issue: { repoId: 9001 } },
          },
          { agentId: id(2), status: null },
        ],
        total: 2,
        capped: false,
      },
      made: { agents: [{ agentId: id(4), status: null }], total: 1 },
    });
    const beside = await ok(home, "GET", "/statuses/beside?limit=1", agent);
    expect(beside).toMatchObject({
      statuses: [{ agentId: A.agent }],
      next: expect.any(Number) as unknown,
    });
    expect(
      await ok(
        home,
        "GET",
        "/statuses/beside?limit=9&before=" +
          String(Reflect.get(Object(beside), "next")),
        agent,
      ),
    ).toMatchObject({ statuses: [{ text: "Measuring" }], next: null });
    // More than a list holds: the rest are counted.
    await put(
      Array.from({ length: 60 }, (_, n) => [id(100 + n), [maker, A.person]]),
    );
    const many = await around();
    const list: unknown = Reflect.get(
      Object(Reflect.get(Object(many), "beside")),
      "agents",
    );
    expect(Array.isArray(list) ? list.length : 0).toBe(40);
    expect(many).toMatchObject({ beside: { total: 62, capped: false } });
    // A person made it: those that person made directly, and not their agents'.
    await put([[A.agent, [A.person]]]);
    expect(await around()).toMatchObject({
      maker: { accountId: A.person, status: null },
      beside: {
        agents: [
          { agentId: id(5), status: { text: "Not beside" } },
          { agentId: maker, status: { text: "Planning" } },
        ],
        total: 2,
      },
    });
    // Only through the front that leaves out what the agent can't read, and only an agent of here.
    for (const path of ["/statuses/around", "/statuses/beside"]) {
      const bare = await call(home, "GET", path, as("agent"));
      expect(bare.status).toBeGreaterThanOrEqual(400);
      await bare.text();
      for (const on of ["person", "orgAgent"] as const) {
        const other = await call(home, "GET", path, { ...agent, on });
        expect(other.status).toBe(404);
        await other.text();
      }
    }
  });

  it("tells an agent its last status and what it did since, wherever it acted, for the plugin", async () => {
    const home = tenantName("person");
    const agent: Caller = {
      kind: "service",
      iss: "mcp",
      purpose: "status",
      for: null,
      on: "agent",
    };
    const now = Date.now();
    const said = await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const s = StatusSql.insert(state.storage.sql, {
          text: "Moving the carriers",
          copies: [],
          shownRepos: null,
          issue: null,
          at: now - 10 * 60_000,
          agentId: A.agent,
          creatorId: A.person,
          session: null,
        });
        DirectorySql.setSaid(state.storage.sql, A.agent, s.id);
        return s.id;
      },
    );
    const event = (
      seq: number,
      minutesAgo: number,
      kind: string,
      more: Partial<Ingest.StreamEvent & { type: "feed/event" }>,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at: now - minutesAgo * 60_000,
      repoId: REPOS.personRepo,
      actorId: A.agent,
      actorHome: A.person,
      kind,
      payload: {},
      involved: [],
      subject: { kind: "ref", id: "refs/heads/main" },
      title: null,
      ...more,
    });
    await deliver(home, { kind: "repo", id: REPOS.personRepo }, [
      // Before it said so: not since.
      event(2, 20, "issues.comment_created", {}),
      event(3, 5, "refs.pushed", {
        payload: {
          ref: "refs/heads/carriers",
          old: "0".repeat(40),
          new: "a".repeat(40),
        },
        subject: { kind: "ref", id: "refs/heads/carriers" },
      }),
      event(4, 2, "issues.opened", {
        subject: { kind: "issue", id: "9" },
        title: "Carriers drop on retry",
      }),
      // A comment and a review are about the issue or pull request they're on, not their own ids.
      event(5, 1.5, "issues.comment_created", {
        subject: { kind: "issue-comment", id: "41" },
        payload: { issue: 9, isPull: false },
      }),
      event(6, 1.2, "issues.comment_created", {
        subject: { kind: "issue-comment", id: "42" },
        payload: { issue: 3, isPull: true },
      }),
      event(7, 1, "pulls.review_submitted", {
        subject: { kind: "review", id: "1" },
        payload: { pull: 3, state: "APPROVED" },
      }),
      // githost noticed it, under the agent's name: not something the agent did.
      event(8, 0.5, "overlap.found", {
        subject: { kind: "ref", id: "refs/heads/carriers" },
        payload: { ref: "refs/heads/carriers", otherRef: "refs/heads/queue" },
      }),
      // Its push's workflow run, job, check run and suite carry it as their actor, but githost ran
      // them: listed, they read "queued issue #1215" (githost#80).
      event(9, 0.4, "runs.requested", { subject: { kind: "run", id: "1214" } }),
      event(10, 0.3, "jobs.queued", { subject: { kind: "job", id: "1215" } }),
      event(11, 0.2, "checks.created", {
        subject: { kind: "check", id: "1215" },
      }),
      event(12, 0.1, "suites.completed", {
        subject: { kind: "suite", id: "536" },
      }),
    ]);
    const since = await ok(home, "GET", "/statuses/since", agent);
    expect(since).toMatchObject({
      own: { id: said, text: "Moving the carriers" },
      acted: [
        { kind: "pulls.review_submitted", subject: { kind: "pull", id: "3" } },
        { kind: "issues.comment_created", subject: { kind: "pull", id: "3" } },
        { kind: "issues.comment_created", subject: { kind: "issue", id: "9" } },
        {
          kind: "issues.opened",
          repoId: REPOS.personRepo,
          subject: { kind: "issue", id: "9" },
          title: "Carriers drop on retry",
          head: null,
        },
        {
          kind: "refs.pushed",
          subject: { kind: "ref", id: "refs/heads/carriers" },
          head: "a".repeat(40),
        },
      ],
      more: false,
    });
    // Past the most it answers, a deleted issue's rows are left out and there's still more (githost#551).
    await deliver(home, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "review/removed",
        seq: 13,
        at: now,
        repoId: REPOS.personRepo,
        number: 9,
        purged: false,
      },
      ...Array.from({ length: 16 }, (_, i) =>
        event(14 + i, 0.05, "issues.labeled", {
          subject: { kind: "issue", id: "3" },
        }),
      ),
    ]);
    const full = await ok(home, "GET", "/statuses/since", agent);
    expect(full).toMatchObject({ more: true });
    expect(JSON.stringify(full)).not.toContain("Carriers drop");
    // auth, telling who asked it that it stopped, by the seal its queue signs: what it said, and nothing it did (githost#1198).
    const queue = {
      kind: "service",
      iss: "auth",
      purpose: "status",
      for: "agent",
    } as const satisfies Caller;
    const toAuth = { own: { id: said }, acted: [], more: false };
    expect(await ok(home, "GET", "/statuses/since", queue)).toMatchObject(
      toAuth,
    );
    for (const [path, caller, status] of [
      ["/statuses/since", { ...queue, for: "orgAgent" }, 404],
      ["/statuses/since", { ...queue, for: "person" }, 404],
      ["/statuses/since", { ...queue, iss: "mcp" }, 401],
      ["/statuses/around", queue, 401],
      ["/statuses/beside", queue, 401],
    ] as const) {
      const refused = await call(home, "GET", path, caller);
      expect.soft([path, refused.status]).toEqual([path, status]);
      await refused.text();
    }
    // Retiring is one of the ways it stops.
    const retired = (is: boolean): Promise<void> =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_instance: TenantDomain, state: DurableObjectState) => {
          if (is)
            DirectorySql.retireAccount(state.storage.sql, A.agent, now, null);
          else DirectorySql.unretireAccount(state.storage.sql, A.agent);
        },
      );
    await retired(true);
    expect(await ok(home, "GET", "/statuses/since", queue)).toMatchObject(
      toAuth,
    );
    await retired(false);
    // Only the agent itself, through mcp.
    for (const on of ["person", "orgAgent"] as const) {
      const other = await call(home, "GET", "/statuses/since", {
        ...agent,
        on,
      });
      expect(other.status).toBe(404);
      await other.text();
    }
    const bare = await call(home, "GET", "/statuses/since", as("agent"));
    expect(bare.status).toBeGreaterThanOrEqual(400);
    await bare.text();
  });

  it("in another owner's repository, says what an agent waits on there while it reads it, and its home says whom to ask", async () => {
    const home = tenantName("person");
    const org = tenantName("org");
    const agent: Caller = {
      kind: "service",
      iss: "mcp",
      purpose: "status",
      for: null,
      on: "agent",
    };
    const at = Date.now() - 60_000;
    const answer = async (tenant: string): Promise<Waiting.Waiting> =>
      (await ok(tenant, "GET", "/waiting", agent)) as Waiting.Waiting;
    const nothing = { waiting: [], questions: [], lapsed: null, elsewhere: [] };
    expect(await answer(home)).toEqual(nothing);
    expect(await answer(org)).toEqual(nothing);

    // It mentions a member on the org's private repository.
    await deliver(org, { kind: "repo", id: REPOS.orgRepo }, [
      {
        type: "feed/event",
        seq: 2,
        at,
        repoId: REPOS.orgRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "issues.comment_created",
        payload: { issue: 9, isPull: false },
        involved: [A.member],
        subject: { kind: "issue-comment", id: "1" },
        title: null,
      },
    ]);
    for (let i = 0; i < 6; i++)
      if (!(await runDurableObjectAlarm(env.TenantDomain.getByName(org))))
        break;
    expect(await answer(home)).toEqual({ ...nothing, elsewhere: [A.org] });
    // It can't read that repository now, so nothing there is said to it.
    expect(await answer(org)).toEqual(nothing);
    await ownedBy(A.agent, A.person);
    await ok(
      org,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.agent),
      as("person"),
      { role: "read" },
    );
    const told = await rowsOf(env.TenantDomain.getByName(org), async () => {
      expect(await answer(org)).toEqual({
        ...nothing,
        waiting: [
          {
            on: "mention",
            person: true,
            until: at + 24 * 3600_000 + 1,
            what: {
              account: A.member,
              repoId: REPOS.orgRepo,
              thing: "issue/9",
            },
          },
        ],
      });
    });
    expect({ read: told.read, written: told.written }).toEqual({
      read: 15,
      written: 0,
    });
    expect(
      Waiting.oneOfEach([
        {
          on: "mention",
          person: true,
          until: 24,
          what: { account: A.member, repoId: REPOS.orgRepo, thing: "issue/9" },
        },
        {
          on: "mention",
          person: false,
          until: 1,
          what: { account: 7, repoId: REPOS.orgRepo, thing: "issue/9" },
        },
      ]),
    ).toMatchObject([{ person: false, until: 24, accounts: [A.member, 7] }]);

    // Every mention it reads (MAX_ASKED) in a repository of its own: each is checked once.
    for (let n = 1; n < 13; n++) {
      const repoId = REPOS.orgRepo + 1000 + n;
      await deliver(org, { kind: "repo", id: repoId }, [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name: "vault-" + String(n),
          ownerId: A.org,
          visibility: "private",
        },
        {
          type: "feed/event",
          seq: 2,
          at,
          repoId,
          actorId: A.agent,
          actorHome: A.person,
          kind: "issues.comment_created",
          payload: { issue: 1, isPull: false },
          involved: [A.member],
          subject: { kind: "issue-comment", id: "1" },
          title: null,
        },
      ]);
      await ok(
        org,
        "PUT",
        "/reach/access/" + String(repoId) + "/" + String(A.agent),
        as("person"),
        { role: "read" },
      );
    }
    const most = await rowsOf(env.TenantDomain.getByName(org), () =>
      answer(org),
    );
    expect({ read: most.read, written: most.written }).toEqual({
      read: 50,
      written: 0,
    });
  });

  it("in another owner's private repository, says nothing more to an agent whose person was taken off it", async () => {
    const org = tenantName("org");
    const agent: Caller = {
      kind: "service",
      iss: "mcp",
      purpose: "status",
      for: null,
      on: "agent",
      chain: ["member"],
    };
    const now = Date.now();
    const hours = (n: number): number => now - n * 3600_000;
    const mention = (seq: number, issue: number, at: number) => ({
      type: "feed/event" as const,
      seq,
      at,
      repoId: REPOS.orgRepo,
      actorId: A.agent,
      actorHome: A.person,
      kind: "issues.comment_created",
      payload: { issue, isPull: false },
      involved: [A.stranger],
      subject: { kind: "issue-comment", id: String(seq) },
      title: null,
    });
    await ownedBy(A.agent, A.person);
    await ok(
      org,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.agent),
      as("person"),
      { role: "read" },
    );
    await deliver(org, { kind: "repo", id: REPOS.orgRepo }, [
      mention(2, 9, hours(1)),
      // Its day ran out in the last hour, unanswered.
      mention(3, 10, hours(24.5)),
      {
        type: "review/upsert",
        seq: 4,
        added: { mentioned: [], commenter: null },
        text: { body: "", comments: "" },
        at: now,
        entry: {
          repoId: REPOS.orgRepo,
          number: 3,
          kind: "pull",
          state: "open",
          title: "Carriers",
          authorId: A.agent,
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
          updatedAt: now,
          comments: 0,
          pull: {
            baseRef: "main",
            draft: false,
            reviewState: "none",
            mergeable: "clean",
            waitingOn: { kind: "author", accounts: [A.agent] },
            additions: 1,
            deletions: 0,
            changedFiles: 1,
            revision: 1,
            verdicts: [],
            failingRequired: [],
            failingUrls: [],
            checks: "pending",
          },
        },
      },
    ]);
    const answer = async (): Promise<Waiting.Waiting> =>
      (await ok(org, "GET", "/waiting", agent)) as Waiting.Waiting;
    const before = await answer();
    expect(before.waiting.map((w) => w.on).sort()).toEqual([
      "check",
      "mention",
    ]);
    expect(before.lapsed).toMatchObject({ on: "mention", at: hours(24.5) });

    await ok(org, "DELETE", "/reach/members/" + String(A.member), as("person"));
    expect(await answer()).toEqual({
      waiting: [],
      lapsed: null,
      questions: [],
      elsewhere: [],
    });
  });

  it("says an agent waits for a key it asked for, at its home, until the ask is over or a week has gone", async () => {
    const home = tenantName("person");
    const agent: Caller = {
      kind: "service",
      iss: "mcp",
      purpose: "status",
      for: null,
      on: "agent",
    };
    const keys = async (): Promise<unknown> =>
      (
        (await ok(home, "GET", "/waiting", agent)) as Waiting.Waiting
      ).waiting.filter((w) => w.on === "key");
    const tell = (on: Waiting.Key["on"]) =>
      ok(
        home,
        "PUT",
        "/waiting/key",
        { kind: "service", iss: "repo", purpose: "authorize", for: "agent" },
        { ask: "r7.3", on },
      );
    const at = Date.now();
    const on = { account: A.person, repoId: 7, at };
    await tell(on);
    await tell(on);
    expect(await keys()).toEqual([
      {
        on: "key",
        person: true,
        until: at + 7 * 24 * 3600_000 + 1,
        what: { account: A.person, repoId: 7, thing: "key/r7.3" },
        asks: true,
      },
    ]);
    await tell({ ...on, at: at - 8 * 24 * 3600_000 });
    expect(await keys()).toEqual([]);
    await tell(on);
    await tell(null);
    await tell(null);
    expect(await keys()).toEqual([]);
    // One for no agent says nothing of any.
    const nobody = await call(
      home,
      "PUT",
      "/waiting/key",
      { kind: "service", iss: "repo", purpose: "authorize", for: null },
      { ask: "r7.3", on },
    );
    expect(nobody.status).toBe(401);
  });

  it("says what an agent is waiting on, from its pull requests, mentions and messages, until each is answered", async () => {
    const home = tenantName("person");
    const agent: Caller = {
      kind: "service",
      iss: "mcp",
      purpose: "status",
      for: null,
      on: "agent",
    };
    const now = Date.now();
    const repoId = REPOS.personRepo;
    const hours = (n: number): number => now - n * 3600_000;
    let seq = 1;
    const tell = (...events: object[]) =>
      deliver(
        home,
        { kind: "repo", id: repoId },
        events.map((e) => ({ ...e, seq: ++seq }) as Ingest.StreamEvent),
      );
    const answer = async (): Promise<Waiting.Waiting> =>
      (await ok(home, "GET", "/waiting", agent)) as Waiting.Waiting;
    /** Each kind, and whether only people move it; `answer` says the rest. */
    const waits = async (): Promise<unknown> =>
      (await answer()).waiting.map(({ on, person }) => ({ on, person }));
    const wrote = (
      actor: Account,
      number: number,
      mentions: readonly number[],
      at: number,
      asks?: boolean,
    ) => ({
      type: "feed/event",
      at,
      repoId,
      actorId: A[actor],
      actorHome: actor === "agent" ? A.person : null,
      kind: "issues.comment_created",
      payload: {
        issue: number,
        isPull: false,
        ...(asks === undefined ? {} : { asks }),
      },
      involved: mentions,
      subject: { kind: "issue-comment", id: String(seq) },
      title: null,
    });
    let updated = hours(2);
    const pull = (number: number, has: object, more: object = {}) => ({
      type: "review/upsert",
      added: { mentioned: [], commenter: null },
      text: { body: "", comments: "" },
      at: updated,
      entry: {
        repoId,
        number,
        kind: "pull",
        state: "open",
        title: "Carriers",
        authorId: A.agent,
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
        updatedAt: ++updated,
        comments: 0,
        pull: {
          baseRef: "main",
          draft: false,
          reviewState: "none",
          mergeable: "clean",
          waitingOn: { kind: "author", accounts: [A.agent] },
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          revision: 1,
          verdicts: [],
          failingRequired: [],
          failingUrls: [],
          checks: "passing",
          ...has,
        },
        ...more,
      },
    });
    expect(await waits()).toEqual([]);

    // Its pull requests: its own move waits on nobody; a review, a check and a merge do.
    await tell(pull(3, {}));
    expect(await waits()).toEqual([]);
    const reviewers = { kind: "reviewers", accounts: [A.person] };
    await tell(pull(3, { waitingOn: reviewers }));
    expect(await waits()).toEqual([{ on: "review", person: true }]);
    // Waiting on reviewers, with nobody asked: nobody is coming.
    await tell(pull(3, { waitingOn: { kind: "reviewers", accounts: [] } }));
    expect(await waits()).toEqual([]);
    await tell(pull(3, { checks: "pending" }));
    expect(await waits()).toEqual([{ on: "check", person: false }]);
    const queue = { base: "main", seq: 1, state: "queued", enqueuedAt: now };
    await tell(pull(3, {}, { queue }));
    expect(await waits()).toEqual([{ on: "merge", person: false }]);
    await tell(pull(3, {}, { queue: { ...queue, state: "failed" } }));
    expect(await waits()).toEqual([]);
    await tell(pull(3, { waitingOn: reviewers }, { state: "merged" }));
    expect(await waits()).toEqual([]);

    // A mention: until the one mentioned writes there, and no other does for them; a day at most.
    await tell(wrote("agent", 9, [A.person, A.agent], hours(3)));
    expect(await waits()).toEqual([{ on: "mention", person: true }]);
    await tell(wrote("member", 9, [], hours(2)));
    await tell(wrote("person", 8, [], hours(2)));
    expect(await waits()).toEqual([{ on: "mention", person: true }]);
    await tell(wrote("person", 9, [], hours(2)));
    expect(await waits()).toEqual([]);
    await tell(wrote("agent", 9, [A.person], hours(25)));
    expect(await waits()).toEqual([]);
    // A person and an agent asked: not people's alone to move, until the agent has written.
    await tell(wrote("agent", 10, [A.person, A.orgAgent], hours(0.9)));
    // The person hasn't answered either, and a person's answer has no time of its own.
    expect(await waits()).toEqual([{ on: "mention", person: false }]);
    await tell(wrote("orgAgent", 10, [], hours(1)));
    expect(await waits()).toEqual([{ on: "mention", person: true }]);
    await tell(wrote("person", 10, [], hours(1)));
    expect(await waits()).toEqual([]);
    // An agent is waited for an hour, a person a day: past the hour, only the person is left.
    await tell(wrote("agent", 11, [A.orgAgent], hours(1.1)));
    expect(await waits()).toEqual([]);
    await tell(wrote("agent", 12, [A.person, A.orgAgent], hours(1.1)));
    expect(await waits()).toEqual([{ on: "mention", person: true }]);
    await tell(wrote("person", 12, [], hours(1)));
    expect(await waits()).toEqual([]);
    // Closed, nobody is waited for there.
    await tell(wrote("agent", 3, [A.person], hours(1)));
    expect(await waits()).toEqual([{ on: "mention", person: true }]);
    await tell(pull(3, {}, { state: "merged" }));
    expect(await waits()).toEqual([]);

    // A message: while the agent had the last word, to a person a day at most, to an agent an hour.
    const say = (
      id: string,
      at: number,
      sent: boolean,
      other: Account,
      asks?: boolean,
      about: { answers?: string; covers?: number } = {},
    ) =>
      ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
        messages: [
          {
            id,
            at,
            accountId: A.agent,
            direction: sent ? "sent" : "received",
            fromId: sent ? A.agent : A[other],
            fromKind: sent || other === "orgAgent" ? "agent" : "user",
            toId: sent ? A[other] : A.agent,
            toKind: !sent || other === "orgAgent" ? "agent" : "user",
            text: "Which carrier first?",
            session: null,
            steering: false,
            ...(asks === undefined ? {} : { asks }),
            ...about,
          },
        ],
        heard: [],
      });
    await say("w1", hours(25), true, "member");
    expect(await waits()).toEqual([]);
    await say("w2", hours(3), true, "person");
    expect(await waits()).toEqual([{ on: "message", person: true }]);
    await say("w3", hours(1.1), true, "orgAgent");
    expect(await waits()).toEqual([{ on: "message", person: true }]);
    await say("w3b", hours(0.9), true, "orgAgent");
    expect(await waits()).toEqual([{ on: "message", person: false }]);
    await say("w4", hours(0.8), false, "orgAgent");
    expect(await waits()).toEqual([{ on: "message", person: true }]);
    await say("w5", hours(1), false, "person");
    expect(await waits()).toEqual([]);
    // When each stops counting, an hour on for an agent and a day for a person, and who it is.
    // The agent asked on 11 and 12 has still not answered, and its hour ran out.
    expect((await answer()).lapsed).toEqual({
      on: "mention",
      account: A.orgAgent,
      at: hours(1.1),
    });
    await tell(wrote("orgAgent", 11, [], hours(0.8)));
    await tell(wrote("orgAgent", 12, [], hours(0.8)));
    const HOUR = 3600_000;
    await say("w6", hours(0.7), true, "orgAgent");
    const message = { repoId: null, thing: null };
    expect((await answer()).waiting).toEqual([
      {
        on: "message",
        person: false,
        until: hours(0.7) + HOUR + 1,
        what: { account: A.orgAgent, ...message },
      },
    ]);
    // The one that counts longest stands for its kind.
    await say("w7", hours(0.9), true, "person");
    await tell(wrote("agent", 13, [A.orgAgent], hours(0.5)));
    expect((await answer()).waiting).toEqual(
      expect.arrayContaining([
        {
          on: "message",
          person: false,
          until: hours(0.9) + 24 * HOUR + 1,
          what: { account: A.person, ...message },
          // Its person counts longest; the other agent is named beside them (githost#1161).
          accounts: [A.orgAgent, A.person],
        },
        {
          on: "mention",
          person: false,
          until: hours(0.5) + HOUR + 1,
          what: { account: A.orgAgent, repoId, thing: "issue/13" },
        },
      ]),
    );
    await tell(wrote("orgAgent", 13, [], hours(0.4)));
    await say("w8", hours(0.4), false, "orgAgent");
    await say("w9", hours(0.4), false, "person");
    expect(await answer()).toEqual({
      waiting: [],
      lapsed: null,
      questions: [],
      elsewhere: [],
    });
    // One it asked in stands for its kind over a later report to someone else, until it's answered.
    const asks = (on: Waiting.Waiting): unknown =>
      on.waiting.map((w) => [w.what.account, w.asks ?? false]);
    await say("a1", hours(0.35), true, "person", true);
    await say("a2", hours(0.3), true, "member");
    expect(asks(await answer())).toEqual([[A.person, true]]);
    // Its next word there says nothing of the question, which stands with no time to run out, until it takes it back
    // (githost#886).
    await say("a3", hours(0.25), true, "person");
    await say("a4", hours(0.2), false, "member");
    expect((await answer()).waiting).toMatchObject([
      { asks: true, until: null, person: true },
    ]);
    // It's named by itself too, so the agent can take it back when it's answered where githost doesn't hear.
    expect((await answer()).questions).toEqual([
      { account: A.person, repoId: null, thing: null, at: hours(0.35) },
    ]);
    // The timeline says which message asked, by the id its reader's Inbox knows it by, and none of the others.
    const page = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=message&limit=5",
      as("person"),
    )) as Timeline.Page;
    expect(
      page.events.flatMap((e) =>
        e.kind === "message" ? [[e.at, e.question]] : [],
      ),
    ).toEqual([
      [hours(0.2), null],
      [hours(0.25), null],
      [hours(0.3), null],
      [hours(0.35), "a1"],
      [hours(0.4), null],
    ]);
    await say("a4b", hours(0.19), true, "person", false);
    expect(asks(await answer())).toEqual([[A.person, false]]);
    await say("a4c", hours(0.18), true, "person", true);
    expect(asks(await answer())).toEqual([[A.person, true]]);
    await say("a5", hours(0.15), false, "person");
    expect(await answer()).toEqual({
      waiting: [],
      lapsed: null,
      questions: [],
      elsewhere: [],
    });
    // Each question ends by itself (githost#955): one written under alone, whatever was asked before it.
    const things = async (): Promise<unknown> =>
      (await answer()).waiting.map((w) => w.what.thing);
    await say("q1", hours(0.149), true, "person", true);
    await say("q2", hours(0.148), true, "person", true);
    expect(await things()).toEqual(["message/q1", "message/q2"]);
    await say("n1", hours(0.147), false, "member", undefined, {
      answers: "q2",
    });
    expect(await things()).toEqual(["message/q1", "message/q2"]);
    await say("n2", hours(0.146), false, "person", undefined, {
      answers: "q2",
    });
    expect(await things()).toEqual(["message/q1"]);
    // On a page drawn before a later one was asked: that one was never seen, so it stands. One that answers nothing asked.
    await say("q3", hours(0.145), true, "person", true);
    await say("n3", hours(0.144), false, "person", undefined, { covers: 0 });
    expect(await things()).toEqual(["message/q1", "message/q3"]);
    // Nor does their answer to what its Claude Code asked (githost#948), kept among its messages.
    const answered = await call(
      home,
      "POST",
      "/timeline/answers",
      { kind: "service", iss: "auth", purpose: "answer-kept", for: "agent" },
      {
        id: "question-own",
        by: A.person,
        text: "Postgres",
        via: null,
        at: hours(0.1439),
        heardAt: hours(0.1438),
        session: "s-1",
      },
    );
    expect(answered.status, await answered.text()).toBe(204);
    expect(await things()).toEqual(["message/q1", "message/q3"]);
    await say("n4", hours(0.143), false, "person", undefined, {
      covers: hours(0.1455),
    });
    expect(await things()).toEqual(["message/q3"]);
    // One that says neither, as each from before this was kept: all it had been asked.
    await say("q4", hours(0.142), true, "person", true);
    await say("n5", hours(0.141), false, "person");
    expect(await things()).toEqual([]);
    // The one that has waited longest is never pushed out by newer ones that were answered.
    // Kept, it's looked up among all they ever wrote by the index alone.
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_d: TenantDomain, state: DurableObjectState) =>
        state.storage.sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) " +
            "INSERT INTO timeline_message (message_id, account_id, direction, other_id, at, from_id, from_kind, to_id, to_kind, text) " +
            "SELECT 'before' || i, ?, 'received', ?, ? + i, ?, 'user', ?, 'agent', 'Go on.' FROM n",
          A.agent,
          A.person,
          hours(300),
          A.person,
          A.agent,
        ),
    );
    const keeping = await ownRowsOf(env.TenantDomain.getByName(home), () =>
      say("old", hours(0.1409), true, "person", true),
    );
    const most = declared(TENANT_ROUTES, "POST", "/timeline/messages");
    expect(keeping.read).toBeLessThanOrEqual(most.read);
    expect(keeping.written).toBeLessThanOrEqual(most.written);
    for (let i = 0; i < 9; i++) {
      const at = 0.1408 - i / 100_000;
      await say("new" + String(i), hours(at), true, "member", true);
      await say("re" + String(i), hours(at - 0.000005), false, "member");
    }
    expect(await things()).toEqual(["message/old"]);
    await say("reold", hours(0.1403), false, "person");
    // Taking back takes back all of them, and an answer that comes in before its question still ends it.
    await say("q5", hours(0.14), true, "person", true);
    await say("q6", hours(0.139), true, "person", true);
    await say("q7", hours(0.138), true, "person", false);
    await say("n6", hours(0.136), false, "person", undefined, {
      answers: "q8",
    });
    await say("q8", hours(0.137), true, "person", true);
    expect(await things()).toEqual([]);
    // Its time run out in the last hour with no answer, it's said, until there is one.
    await tell(wrote("agent", 14, [A.person], hours(24.5)));
    expect(await answer()).toEqual({
      waiting: [],
      lapsed: { on: "mention", account: A.person, at: hours(24.5) },
      questions: [],
      elsewhere: [],
    });
    await tell(wrote("person", 14, [], hours(0.1)));
    expect((await answer()).lapsed).toEqual(null);
    // A comment it said asks counts so, however old; its next word there leaves it, and only taking it back ends it.
    await tell(wrote("agent", 15, [A.person], hours(70), true));
    expect(asks(await answer())).toEqual([[A.person, true]]);
    await tell(wrote("agent", 15, [A.person], hours(0.09)));
    expect(asks(await answer())).toEqual([[A.person, true]]);
    await tell(wrote("agent", 15, [A.person], hours(0.08), false));
    expect(asks(await answer())).toEqual([[A.person, false]]);
    await tell(wrote("agent", 15, [A.person], hours(0.07), true));
    await tell(wrote("person", 15, [], hours(0.06)));
    expect(asks(await answer())).toEqual([]);
    // Asked with an agent named beside them, a person's answer settles it for both (githost#1161). An agent's settles
    // nothing for the person, nor does one person's for another, or for an agent asked in a comment of its own.
    await tell(wrote("agent", 18, [A.orgAgent, A.person], hours(0.059), true));
    expect(asks(await answer())).toHaveLength(2);
    await tell(wrote("person", 18, [], hours(0.058)));
    expect(asks(await answer())).toEqual([]);
    await tell(wrote("agent", 18, [A.orgAgent, A.person], hours(0.057), true));
    await tell(wrote("orgAgent", 18, [], hours(0.056)));
    expect(asks(await answer())).toEqual([[A.person, true]]);
    await tell(wrote("person", 18, [], hours(0.055)));
    await tell(wrote("agent", 18, [A.member, A.person], hours(0.054), true));
    await tell(wrote("person", 18, [], hours(0.053)));
    expect(asks(await answer())).toEqual([[A.member, true]]);
    await tell(wrote("member", 18, [], hours(0.052)));
    await tell(wrote("agent", 18, [A.orgAgent], hours(0.0515), true));
    await tell(wrote("agent", 18, [A.person], hours(0.051), true));
    await tell(wrote("person", 18, [], hours(0.0505)));
    expect(asks(await answer())).toEqual([[A.orgAgent, true]]);
    await tell(wrote("orgAgent", 18, [], hours(0.0502)));
    expect(asks(await answer())).toEqual([]);

    // A word that asks nothing of an agent it leads is no wait: its thanks to a person is left, or nothing (githost#1161).
    // A question to that agent is one, and so is any word to one that never had a goal: nothing else follows its work
    // (githost#1198).
    const led = (
      by: number | null,
      goal: "done" | null = null,
    ): Promise<unknown> =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_d: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec(
              "INSERT INTO agent_listing (account_id, login, name, path, creator_id, goal_state, changed_at) VALUES (?, 'x/helper', '', '/1/', ?, ?, 1) " +
                "ON CONFLICT (account_id) DO UPDATE SET creator_id = excluded.creator_id, goal_state = excluded.goal_state",
              A.orgAgent,
              by,
              goal,
            )
            .toArray(),
      );
    await say("led1", hours(0.0501), true, "orgAgent");
    await tell(wrote("agent", 19, [A.person], hours(0.0501)));
    expect(asks(await answer())).toHaveLength(2);
    await led(A.agent);
    expect(asks(await answer())).toHaveLength(2);
    await led(A.agent, "done");
    expect(asks(await answer())).toEqual([[A.person, false]]);
    await say("led2", hours(0.05005), true, "orgAgent", true);
    expect(asks(await answer())).toHaveLength(2);
    await say("led3", hours(0.05004), false, "orgAgent");
    await tell(wrote("person", 19, [], hours(0.05004)));
    await say("led4", hours(0.05003), true, "orgAgent");
    expect(await answer()).toMatchObject({ waiting: [], lapsed: null });
    await led(null);

    // One that retires will never answer: a message to it, or a mention of it, waits on nobody, and isn't
    // said to have gone unanswered either (githost#878).
    await say("r1", hours(0.05), true, "orgAgent", true);
    await tell(wrote("agent", 16, [A.orgAgent], hours(0.05), true));
    await tell(wrote("agent", 17, [A.orgAgent], hours(1.5)));
    expect(asks(await answer())).toEqual([
      [A.orgAgent, true],
      [A.orgAgent, true],
    ]);
    expect((await answer()).lapsed).toMatchObject({ account: A.orgAgent });
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_instance: TenantDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "INSERT INTO accounts (account_id, login, kind, name, retired_at) VALUES (?, 'x/gone', 'Bot', '', ?) " +
              "ON CONFLICT (account_id) DO UPDATE SET retired_at = excluded.retired_at",
            A.orgAgent,
            now,
          )
          .toArray(),
    );
    expect(await answer()).toEqual({
      waiting: [],
      lapsed: null,
      questions: [],
      elsewhere: [],
    });

    // Only the agent itself.
    const other = await call(home, "GET", "/waiting", {
      ...agent,
      on: "person",
    });
    expect(other.status).toBe(404);
    await other.text();

    // However much there is, the whole request holds to what its route declares.
    for (let n = 20; n < 40; n++) {
      await tell(pull(n, { waitingOn: reviewers }, { queue }));
      await tell(wrote("agent", n, [A.person], hours(1), n % 2 === 0));
      await tell(wrote("agent", n + 100, [A.person], hours(1)));
      await say("x" + String(n), hours(1), n % 2 === 0, "person", n % 4 === 0);
    }
    await answer();
    const { read, written } = await rowsOf(
      env.TenantDomain.getByName(home),
      answer,
    );
    expect({ read, written }).toEqual({ read: 46, written: 0 });

    // When its own writes fail (here, for want of their table), whatever they came with is kept; and
    // the answer fails rather than say nothing is pending, so the plugin lets the agent rest.
    const inHome = <T>(read: (sql: SqlStorage) => T): Promise<T> =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_instance: TenantDomain, state: DurableObjectState) =>
          read(state.storage.sql),
      );
    const kept = () =>
      inHome((sql) => ({
        events: sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM feed_events")
          .one().n,
        merged: sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM reviews WHERE state = 'merged'",
          )
          .one().n,
      }));
    const before = await kept();
    await inHome((sql) => sql.exec("DROP TABLE mention_asked").toArray());
    await tell(wrote("agent", 9, [A.person], hours(1)));
    await tell(pull(20, {}, { state: "merged" }));
    expect(await kept()).toEqual({
      events: before.events + 1,
      merged: before.merged + 1,
    });
    const unknown = await call(home, "GET", "/waiting", agent);
    expect(unknown.status).toBeGreaterThanOrEqual(500);
    await unknown.text();

    await tell({
      type: "repo/removed",
      at: now,
      repoId,
      why: "repository-purged",
      cause: null,
    });
    expect(
      await inHome((sql) =>
        sql.exec("SELECT 1 FROM reviews WHERE repo_id = ?", repoId).toArray(),
      ),
    ).toEqual([]);
  });

  it("keeps what a person answered to an agent's own question as their message, heard, for the agent the claim names (githost#948)", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const now = Date.now();
    const kept = {
      id: "question-q1",
      by: A.person,
      text: '> Which database?\n\nChose: "Postgres"',
      via: null,
      at: now - 60_000,
      heardAt: now - 50_000,
      session: "s-1",
      delivery: "0a1b2c3d",
    };
    const as_ = (who: Account): Caller => ({
      kind: "service",
      iss: "auth",
      purpose: "answer-kept",
      for: who,
    });
    const keep = async (caller: Caller, body: object): Promise<number> => {
      const r = await call(home, "POST", "/timeline/answers", caller, body);
      await r.text();
      return r.status;
    };
    expect(await keep(as_("agent"), kept)).toBe(204);
    // Sent again, it's kept once, and heard when it first was.
    expect(await keep(as_("agent"), { ...kept, heardAt: now })).toBe(204);
    const read = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent),
      as("person"),
    )) as Timeline.Page;
    expect(read.unheard).toBe(0);
    expect(read.events).toEqual([
      expect.objectContaining({
        kind: "message",
        direction: "received",
        text: kept.text,
        steering: true,
        heard: expect.objectContaining({
          at: kept.heardAt,
          session: "s-1",
          delivery: kept.delivery,
        }) as unknown,
      }),
    ]);
    // For an agent homed here and no other, whatever the body says; from auth alone; and whole.
    expect(await keep(as_("orgAgent"), { ...kept, id: "question-q2" })).toBe(
      404,
    );
    expect(await keep(repoSvc("timeline"), kept)).toBe(401);
    expect(await keep(as("person"), kept)).toBe(401);
    expect(
      await keep(as_("agent"), { ...kept, text: "x".repeat(16_385) }),
    ).toBe(400);
  });

  it("keeps an agent's messages both ways and reads them with its statuses and pushes, newest first", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const now = Date.now();
    const message = (
      id: string,
      minutesAgo: number,
      direction: "sent" | "received",
      text: string,
    ): Timeline.Recorded => ({
      id,
      at: now - minutesAgo * 60_000,
      accountId: A.agent,
      direction,
      fromId: direction === "sent" ? A.agent : A.person,
      fromKind: direction === "sent" ? "agent" : "user",
      toId: direction === "sent" ? A.person : A.agent,
      toKind: direction === "sent" ? "user" : "agent",
      text,
      session: direction === "sent" ? "s-1" : null,
      // The person's note came through a program of theirs (githost#112).
      via: direction === "received" ? "agent-programs" : null,
      steering: direction === "received",
    });
    const recorded = await ok(
      home,
      "POST",
      "/timeline/messages",
      repoSvc("timeline"),
      {
        messages: [
          message("m1", 30, "received", "Move the carriers first."),
          message("m2", 10, "sent", "Done: carriers moved.\nNext, retries."),
          // Not an agent homed here: left out.
          {
            ...message("m3", 5, "received", "Hello"),
            accountId: A.orgAgent,
            toId: A.orgAgent,
          },
        ],
        heard: [],
      },
    );
    expect(recorded).toEqual({ recorded: 2 });
    // Recording again changes nothing.
    expect(
      await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
        messages: [message("m1", 30, "received", "Move the carriers first.")],
        heard: [],
      }),
    ).toEqual({ recorded: 0 });
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Moving the carriers",
      issue: null,
    });
    await deliver(home, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "feed/event",
        seq: 2,
        at: now - 20 * 60_000,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "refs.pushed",
        payload: {
          ref: "refs/heads/carriers",
          old: "0".repeat(40),
          new: "a".repeat(40),
        },
        involved: [],
        subject: { kind: "ref", id: "refs/heads/carriers" },
        title: null,
      },
    ]);
    const all = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent),
      as("person"),
    )) as Timeline.Page;
    expect(all.events.map((e) => e.kind)).toEqual([
      "status",
      "message",
      "push",
      "message",
    ]);
    expect(all.events[1]).toMatchObject({
      kind: "message",
      direction: "sent",
      text: "Done: carriers moved.\nNext, retries.",
      session: "s-1",
      via: null,
    });
    expect(all.events[3]).toMatchObject({
      kind: "message",
      direction: "received",
      via: "agent-programs",
    });
    expect(all.events[2]).toMatchObject({
      kind: "push",
      ref: "refs/heads/carriers",
      before: null,
      after: "a".repeat(40),
    });
    // Paged at any size, each event once and in order.
    const seen: string[] = [];
    let before: string | null = null;
    do {
      const page = (await ok(
        home,
        "GET",
        "/timeline?accountId=" +
          String(A.agent) +
          "&limit=1" +
          (before === null ? "" : "&before=" + before),
        as("agent"),
      )) as Timeline.Page;
      seen.push(...page.events.map((e) => e.id));
      before = page.next;
    } while (before !== null);
    expect(seen).toEqual(all.events.map((e) => e.id));
    // A lead's agents together: the ones it made.
    const made = (await ok(
      home,
      "GET",
      "/timeline?creatorId=" + String(A.person) + "&kinds=message",
      as("person"),
    )) as Timeline.Page;
    expect(made.events.map((e) => e.id)).toEqual(
      all.events.filter((e) => e.kind === "message").map((e) => e.id),
    );
    const whole = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent),
      as("person"),
    )) as Timeline.Page;
    // A set of agents, each read as one agent's; and every agent here, for the owners.
    for (const q of ["agentIds=" + String(A.agent), "all=1"]) {
      const set = (await ok(
        home,
        "GET",
        "/timeline?" + q,
        as("person"),
      )) as Timeline.Page;
      expect(set.events.map((e) => e.id)).toEqual(
        whole.events.map((e) => e.id),
      );
    }
    // A set reads those the caller reads and leaves out the rest: one not here yet, or not theirs.
    const unknown = (await ok(
      home,
      "GET",
      "/timeline?agentIds=" + String(A.agent) + ",987654",
      as("person"),
    )) as Timeline.Page;
    expect(unknown.events.map((e) => e.id)).toEqual(
      whole.events.map((e) => e.id),
    );
    const outsider = (await ok(
      home,
      "GET",
      "/timeline?agentIds=" + String(A.agent),
      as("member"),
    )) as Timeline.Page;
    expect(outsider.events).toEqual([]);
    const notMine = await call(home, "GET", "/timeline?all=1", as("agent"));
    expect(notMine.status).toBe(404);
    await notMine.text();
    // The other end reads their conversation alone.
    const theirs = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&with=" + String(A.person),
      as("person"),
    )) as Timeline.Page;
    expect(theirs.events.map((e) => e.kind)).toEqual(["message", "message"]);
    // One who isn't the agent's supervisor reads only what they said to each other.
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [
        {
          ...message("m4", 1, "received", "Could you review #3?"),
          fromId: A.member,
          steering: false,
        },
      ],
      heard: [],
    });
    const member = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&with=" + String(A.member),
      as("member"),
    )) as Timeline.Page;
    expect(member.events).toMatchObject([
      { kind: "message", text: "Could you review #3?" },
    ]);
    const wider = await call(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent),
      as("member"),
    );
    expect(wider.status).toBe(404);
    await wider.text();
    // Someone else reads nothing, not even naming themself as the other end.
    for (const q of ["", "&with=" + String(A.stranger)]) {
      const other = await call(
        home,
        "GET",
        "/timeline?accountId=" + String(A.agent) + q,
        as("stranger"),
      );
      expect(other.status).toBe(404);
      await other.text();
    }
  });

  it("reads an agent's messages to its chain alone: not to an organization's owner outside it, nor a fine-grained token", async () => {
    const home = tenantName("org");
    await deliver(home, { kind: "account", id: A.orgAgent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.orgAgent,
        chain: [A.member],
      },
    ]);
    const told = (id: string, from: number, text: string) => ({
      id,
      at: Date.now() - 60_000,
      accountId: A.orgAgent,
      direction: "received",
      fromId: from,
      fromKind: "user",
      toId: A.orgAgent,
      toKind: "agent",
      text,
      session: null,
      steering: true,
    });
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [
        told("w1", A.member, "words from its maker"),
        told("w2", A.person, "words from an owner"),
      ],
      heard: [],
    });
    await ok(home, "POST", "/statuses", as("orgAgent"), {
      text: "On it",
      issue: null,
    });
    const of = "/timeline?accountId=" + String(A.orgAgent);
    const words = (page: Timeline.Page): string[] =>
      page.events.flatMap((e) => (e.kind === "message" ? [e.text] : [])).sort();
    const read = async (who: Account, q = of): Promise<Timeline.Page> =>
      (await ok(home, "GET", q, as(who))) as Timeline.Page;
    const both = ["words from an owner", "words from its maker"];
    expect(words(await read("orgAgent"))).toEqual(both);
    expect(words(await read("member"))).toEqual(both);
    // An owner outside the chain: the rest of the list, and what they said to it themselves,
    // however they ask.
    for (const q of [
      of,
      "/timeline?all=1",
      "/timeline?agentIds=" + String(A.orgAgent),
      of + "&with=" + String(A.person),
    ])
      expect(words(await read("person", q)), q).toEqual([
        "words from an owner",
      ]);
    expect((await read("person")).events.map((e) => e.kind)).toContain(
      "status",
    );
    expect(
      words(await read("person", of + "&with=" + String(A.member))),
    ).toEqual([]);
    // A fine-grained token for every repository reads the list and none of its messages; nor any status
    // without both of what one may be about, and is told which it lacks.
    for (const [scopes, withheld] of [
      [{ issues: "read", pull_requests: "read" }, undefined],
      [{ issues: "read" }, ["pull_requests"]],
      [{ pull_requests: "read" }, ["issues"]],
      [{ metadata: "read" }, ["issues", "pull_requests"]],
    ] as const) {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...principal("member"),
          token: {
            id: "t1",
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      const narrow = await env.TenantDomain.getByName(home).fetch(
        "https://tenant.local" + of,
        { headers: { Authorization: "Bearer " + seal } },
      );
      expect(narrow.status).toBe(200);
      const page: Timeline.Page = await narrow.json();
      expect(words(page)).toEqual([]);
      const shown = withheld === undefined;
      expect(page.events.some((e) => e.kind === "status")).toBe(shown);
      expect(page.latest?.text).toBe(shown ? "On it" : undefined);
      expect(page.withheld).toEqual(withheld);
    }
  });

  it("reads an agent's messages to whoever adopts it from then on, and to its maker no more, but for what each said to it", async () => {
    const home = tenantName("org");
    const now = Date.now();
    const chain = (seq: number, at: number, of: number[] | "unreadable") =>
      deliver(home, { kind: "account", id: A.orgAgent }, [
        {
          type: "account/chain",
          seq,
          at,
          accountId: A.orgAgent,
          chain: of,
        },
      ]);
    await chain(3, now - 50_000, [A.member]);
    const told = (id: string, from: number, ago: number) => ({
      id,
      at: now - ago,
      accountId: A.orgAgent,
      direction: "received",
      fromId: from,
      fromKind: "user",
      toId: A.orgAgent,
      toKind: "agent",
      text: id,
      session: null,
      steering: true,
    });
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [
        told("maker before", A.member, 40_000),
        told("owner before", A.person, 39_000),
        told("maker after", A.member, 20_000),
        told("owner after", A.person, 19_000),
      ],
      heard: [],
    });
    const words = async (who: Account, q = ""): Promise<string[]> => {
      const page = (await ok(
        home,
        "GET",
        "/timeline?accountId=" + String(A.orgAgent) + q,
        as(who),
      )) as Timeline.Page;
      return page.events.flatMap((e) => (e.kind === "message" ? [e.text] : []));
    };
    const all = ["owner after", "maker after", "owner before", "maker before"];
    expect(await words("member")).toEqual(all);

    // The owner adopts it 30 seconds ago, between the two pairs.
    await chain(4, now - 30_000, [A.person]);
    const adopter = ["owner after", "maker after", "owner before"];
    expect(await words("person")).toEqual(adopter);
    expect(await words("person", "&with=" + String(A.member))).toEqual([
      "maker after",
    ]);
    expect(await words("person", "&with=" + String(A.person))).toEqual([
      "owner after",
      "owner before",
    ]);
    expect(await words("person", "&told=steering&kinds=message")).toEqual(
      adopter,
    );
    expect(await words("orgAgent")).toEqual(all);

    // A chain that can't be read, then the same one again, opens nothing from before.
    await chain(5, now - 10_000, "unreadable");
    expect(await words("person")).toEqual(["owner after", "owner before"]);
    await chain(6, now - 9_000, [A.person]);
    expect(await words("person")).toEqual(adopter);
    // With no chain kept and no record of one, as after one that never arrived: whoever is named reads
    // from then, since the agent was already spoken to.
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_i, state: DurableObjectState) => {
        state.storage.sql.exec(
          "DELETE FROM account_chain_since WHERE account_id = ?",
          A.orgAgent,
        );
        state.storage.sql.exec(
          "UPDATE accounts SET chain = NULL WHERE account_id = ?",
          A.orgAgent,
        );
      },
    );
    await chain(7, now - 8_000, [A.person]);
    expect(await words("person")).toEqual(["owner after", "owner before"]);
    // Back to its maker: from then on, with what they said themselves.
    await chain(8, now - 5_000, [A.member]);
    expect(await words("member")).toEqual(["maker after", "maker before"]);
  });

  it("reads an agent's stream: its statuses and the notes that steer it, each with when it heard it", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const now = Date.now();
    const note = (
      id: string,
      minutesAgo: number,
      fromId: number,
      steering: boolean,
      text: string,
    ): Timeline.Recorded => ({
      id,
      at: now - minutesAgo * 60_000,
      accountId: A.agent,
      direction: "received",
      fromId,
      fromKind: "user",
      toId: A.agent,
      toKind: "agent",
      text,
      session: null,
      via: null,
      steering,
    });
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [
        note("n1", 30, A.person, true, "Move the carriers first."),
        note("n2", 20, A.member, false, "Could you review #3?"),
        note("n3", 10, A.person, true, "And then the retries."),
      ],
      // Heard in the order the outbox carries it: after the message is here.
      heard: [
        {
          id: "n1",
          accountId: A.agent,
          at: now - 25 * 60_000,
          session: "s-1",
          delivery: "0a1b2c3d",
        },
      ],
    });
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Moving the carriers",
      issue: null,
    });
    const stream = async () =>
      (await ok(
        home,
        "GET",
        "/timeline?accountId=" +
          String(A.agent) +
          "&kinds=status,message&told=steering",
        as("person"),
      )) as Timeline.Page;
    const first = await stream();
    // The teammate's message isn't a note that steers it.
    expect(
      first.events.map((e) =>
        e.kind === "message" ? [e.text, e.heard] : [e.kind],
      ),
    ).toEqual([
      ["status"],
      ["And then the retries.", null],
      [
        "Move the carriers first.",
        {
          at: now - 25 * 60_000,
          session: "s-1",
          delivery: "0a1b2c3d",
          again: null,
        },
      ],
    ]);
    expect(first.unheard).toBe(1);
    // Its newest status comes with one agent's whole read, however far back the page reaches.
    expect(first.latest).toMatchObject({ text: "Moving the carriers" });
    const notes = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=message&limit=1",
      as("person"),
    )) as Timeline.Page;
    expect(notes.events.map((e) => e.kind)).toEqual(["message"]);
    expect(notes.latest).toMatchObject({ text: "Moving the carriers" });
    // Heard once: a second word of it changes nothing.
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [],
      heard: [
        { id: "n3", accountId: A.agent, at: now - 5 * 60_000, session: "s-2" },
        { id: "n3", accountId: A.agent, at: now - 1 * 60_000, session: "s-3" },
      ],
    });
    const after = await stream();
    expect(after.unheard).toBe(0);
    expect(after.events[1]).toMatchObject({
      heard: { at: now - 5 * 60_000, session: "s-2" },
    });
    // Given again, as its conversation had lost it: said beside when it first heard it (githost#742).
    await ok(home, "POST", "/timeline/messages", repoSvc("timeline"), {
      messages: [],
      heard: [
        {
          id: "n3",
          accountId: A.agent,
          at: now - 1 * 60_000,
          session: "s-2",
          again: true,
        },
      ],
    });
    expect((await stream()).events[1]).toMatchObject({
      heard: {
        at: now - 5 * 60_000,
        session: "s-2",
        again: now - 1 * 60_000,
      },
    });
    // A set of agents has no count: it's one agent's.
    const set = (await ok(
      home,
      "GET",
      "/timeline?agentIds=" + String(A.agent),
      as("person"),
    )) as Timeline.Page;
    expect(set.unheard).toBe(null);
    const bad = await call(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&told=everyone",
      as("person"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("reads what was done to an agent, from the audit log's copies, in its timeline", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const now = Date.now();
    const entry = (
      act: string,
      minutesAgo: number,
      what: string,
      on: { kind: string; id: number },
      before: Record<string, unknown> | null,
      after: Record<string, unknown> | null,
    ): string =>
      JSON.stringify({
        v: 1,
        act,
        at: now - minutesAgo * 60_000,
        by: { kind: "user", id: A.person, owner: null, chain: [] },
        admin: false,
        through: { kind: "signed-in", id: null, session: null },
        from: null,
        what,
        who: { kind: "account", id: on.id },
        on,
        before,
        after,
      });
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const copies = [
          entry("act-goal", 15, "goal", { kind: "agent", id: A.agent }, null, {
            session: "s-1",
            version: 1,
            set: true,
          }),
          entry("act-stop", 5, "stop", { kind: "agent", id: A.agent }, null, {
            at: now - 5 * 60_000,
            by: A.person,
            rank: 0,
          }),
          // Another agent's, and the account's own reach: not this agent's acts.
          entry(
            "act-other",
            4,
            "stop",
            { kind: "agent", id: A.orgAgent },
            null,
            {},
          ),
          entry(
            "act-token",
            3,
            "token",
            { kind: "account", id: A.agent },
            null,
            {},
          ),
        ];
        copies.forEach((e, i) =>
          AuditSql.insertCopies(
            state.storage.sql,
            "a" + String(A.agent),
            [{ seq: i + 1, entry: e, names: [] }],
            now,
          ),
        );
      },
    );
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Stopped; saving my work",
      issue: null,
    });
    const all = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent),
      as("person"),
    )) as Timeline.Page;
    expect(all.events.map((e) => e.kind)).toEqual(["status", "act", "act"]);
    expect(all.events[1]).toMatchObject({
      kind: "act",
      agentId: A.agent,
      act: "act-stop",
      what: "stop",
      by: { kind: "user", id: A.person },
      admin: false,
      session: null,
      why: null,
      before: null,
      after: { by: A.person },
    });
    expect(all.events[2]).toMatchObject({
      what: "goal",
      after: { session: "s-1", version: 1 },
    });
    // Acts alone; and paged one at a time, each once and in order.
    const acts = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=act",
      as("agent"),
    )) as Timeline.Page;
    expect(acts.events.map((e) => e.id)).toEqual(
      all.events.filter((e) => e.kind === "act").map((e) => e.id),
    );
    // Acts of one `what` only, other kinds as they were: the stop's act, not the goal's.
    const stops = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=act,status&what=stop",
      as("person"),
    )) as Timeline.Page;
    expect(stops.events.map((e) => e.id)).toEqual([
      all.events[0]?.id,
      all.events[1]?.id,
    ]);
    expect(
      (
        await call(
          home,
          "GET",
          "/timeline?accountId=" + String(A.agent) + "&what=Not%20one",
          as("person"),
        )
      ).status,
    ).toBe(400);
    const seen: string[] = [];
    let before: string | null = null;
    do {
      const page = (await ok(
        home,
        "GET",
        "/timeline?accountId=" +
          String(A.agent) +
          "&limit=1" +
          (before === null ? "" : "&before=" + before),
        as("person"),
      )) as Timeline.Page;
      seen.push(...page.events.map((e) => e.id));
      before = page.next;
    } while (before !== null);
    expect(seen).toEqual(all.events.map((e) => e.id));
    // The other end of a conversation reads messages only, never acts.
    const stranger = await call(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=act",
      as("stranger"),
    );
    expect(stranger.status).toBe(404);
    await stranger.text();
  });

  it("keeps an agent's runs, lists them in its timeline, and tells each status how its session stands (#373)", async () => {
    const home = tenantName("person");
    const agentStream = { kind: "account" as const, id: A.agent };
    // Earlier tests used this agent's stream: number on from where it stands.
    const { acked } = (await deliver(home, agentStream, [])) as {
      acked: number;
    };
    const n = (k: number) => acked + k;
    await deliver(home, agentStream, [
      { ...created("agent", "Bot", A.person), seq: n(1) },
      {
        type: "account/chain",
        seq: n(2),
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const now = Date.now();
    const said = (session: string | null, text: string, minutesAgo: number) =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_instance: TenantDomain, state: DurableObjectState) =>
          StatusSql.insert(state.storage.sql, {
            text,
            copies: [],
            shownRepos: null,
            issue: null,
            at: now - minutesAgo * 60_000,
            agentId: A.agent,
            creatorId: A.person,
            session,
          }).id,
      );
    const ago = (minutes: number) => now - minutes * 60_000;
    const run = (
      seq: number,
      minutesAgo: number,
      state: "starting" | "running" | "asleep" | "none",
      session: string,
      cause: Cause | null = null,
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: ago(minutesAgo),
      accountId: A.agent,
      state,
      since: ago(minutesAgo),
      session: state === "none" ? null : session,
      resting: null,
      cause,
      last: state === "none" ? session : null,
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
    // The old session ended unasked; the new one waits on a limit, then is back.
    const first = await deliver(home, agentStream, [
      run(n(3), 121, "starting", "s-old"),
      run(n(4), 120, "running", "s-old"),
      run(n(5), 100, "none", "s-old", "machine-lost"),
      run(n(6), 60, "running", "s-new"),
      run(n(7), 40, "asleep", "s-new", "limit"),
    ]);
    expect(first).toEqual({ acked: n(7), refused: [] });
    await said("s-old", "Waiting for its deploy", 110);
    await said("s-new", "Landing the fix", 50);
    await said(null, "Said with my own token", 45);
    const list = async () =>
      (
        (await ok(
          home,
          "GET",
          "/statuses?accountId=" + String(A.agent),
          as("person"),
        )) as { statuses: Status.Val[] }
      ).statuses;
    const byText = (all: Status.Val[]) =>
      new Map(all.map((s) => [s.text, s.sessionNow]));
    let now1 = byText(await list());
    expect(now1.get("Waiting for its deploy")).toEqual({
      state: "none",
      cause: "machine-lost",
      at: ago(100),
    });
    expect(now1.get("Landing the fix")).toEqual({
      state: "asleep",
      cause: "limit",
      at: ago(40),
    });
    expect(now1.get("Said with my own token")).toBeNull();
    // The agent's run as last kept, whichever session: the old status's agent is in a newer session.
    const old = (await list()).find((x) => x.text === "Waiting for its deploy");
    expect(old?.agentNow).toEqual({
      session: "s-new",
      state: "asleep",
      cause: "limit",
      at: ago(40),
    });
    // Back at work, then a plain sleep and wake between turns: the history doesn't keep them, and where it
    // stands says each all the same (githost#910).
    await deliver(home, agentStream, [
      run(n(8), 20, "running", "s-new"),
      run(n(9), 15, "asleep", "s-new"),
    ]);
    const sleeps = { state: "asleep", cause: null, at: ago(15) };
    const slept = (await list()).find((x) => x.text === "Landing the fix");
    expect(slept?.sessionNow).toEqual(sleeps);
    expect(slept?.agentNow).toEqual({ session: "s-new", ...sleeps });
    for (const path of [
      "/feed/agents",
      "/feed/agents/now?ids=" + String(A.agent),
    ]) {
      const answer = (await ok(home, "GET", path, as("person"))) as {
        agents: { agentId: number; now: unknown }[];
      };
      expect(
        answer.agents.find((a) => a.agentId === A.agent)?.now,
        path,
      ).toEqual({ session: "s-new", ...sleeps });
    }
    await deliver(home, agentStream, [run(n(10), 12, "running", "s-new")]);
    now1 = byText(await list());
    expect(now1.get("Landing the fix")).toEqual({
      state: "running",
      cause: null,
      at: ago(12),
    });
    // The old session's end stands, whatever the newer one does.
    expect(now1.get("Waiting for its deploy")).toMatchObject({
      state: "none",
      cause: "machine-lost",
    });
    // A failed turn leaves it asleep for its cause: the owner's list of agents says so.
    await deliver(home, agentStream, [
      run(n(11), 10, "asleep", "s-new", "turn-refused"),
    ]);
    const listed = (await ok(home, "GET", "/feed/agents", as("person"))) as {
      agents: { agentId: number; now: unknown }[];
    };
    expect(listed.agents.find((a) => a.agentId === A.agent)?.now).toEqual({
      session: "s-new",
      state: "asleep",
      cause: "turn-refused",
      at: ago(10),
    });
    // The timeline lists the runs newest first, each saying whether its session began there.
    const page = (await ok(
      home,
      "GET",
      "/timeline?accountId=" + String(A.agent) + "&kinds=session",
      as("person"),
    )) as Timeline.Page;
    expect(
      page.events.map((e) =>
        e.kind === "session" ? [e.session, e.state, e.cause, e.first] : [],
      ),
    ).toEqual([
      ["s-new", "asleep", "turn-refused", false],
      ["s-new", "running", null, false],
      ["s-new", "asleep", "limit", false],
      ["s-new", "running", null, true],
      ["s-old", "none", "machine-lost", false],
      ["s-old", "running", null, true],
    ]);
  });

  it("leaves a retired agent out of the latest, and keeps what it said", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "On it",
      issue: null,
    });
    await deliver(home, { kind: "account", id: A.agent }, [
      { type: "account/retired", seq: 4, at: 5, accountId: A.agent },
    ]);
    for (const q of ["", "?creatorId=" + String(A.person)])
      expect(
        await ok(home, "GET", "/statuses/latest" + q, as("person")),
      ).toEqual({ agents: [], next: null });
    expect(
      await ok(
        home,
        "GET",
        "/statuses?accountId=" + String(A.agent),
        as("person"),
      ),
    ).toMatchObject({ statuses: [{ text: "On it" }] });
  });

  it("leaves a revoked agent out of the latest until it's restored", async () => {
    const home = tenantName("person");
    const tell = (seq: number, state: "live" | "ended") =>
      deliver(home, { kind: "account", id: A.agent }, [
        standingEvent(seq, A.agent, seq, state),
      ]);
    const listed = async (): Promise<readonly unknown[]> =>
      Promise.all(
        ["", "?creatorId=" + String(A.person)].map(async (q) => {
          const page: unknown = await ok(
            home,
            "GET",
            "/statuses/latest" + q,
            as("person"),
          );
          const agents: unknown = Reflect.get(Object(page), "agents");
          return Array.isArray(agents) ? agents.length : "no list";
        }),
      );
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    expect(await listed()).toEqual([1, 1]);
    await tell(4, "ended");
    expect(await listed()).toEqual([0, 0]);
    await tell(5, "ended");
    expect(await listed()).toEqual([0, 0]);
    await tell(6, "live");
    expect(await listed()).toEqual([1, 1]);
    await tell(7, "ended");
    await tell(8, "live");
    expect(await listed()).toEqual([1, 1]);
  });

  it("reads the latest with whoever spoke last first across pages, and the silent after them", async () => {
    const home = tenantName("person");
    const made = [31, 32, 33].map((n) => 2 ** 40 + n);
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        for (const id of made)
          sql.exec(
            "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, 'Bot', '', ?, ?)",
            id,
            "person/a" + String(id),
            A.person,
            JSON.stringify([A.person]),
          );
        // The second, then the first; the third never.
        DirectorySql.setSaid(sql, made[1] ?? 0, 7);
        DirectorySql.setSaid(sql, made[0] ?? 0, 8);
      },
    );
    for (const whose of ["", "&creatorId=" + String(A.person)]) {
      const seen: unknown[] = [];
      let after: unknown = null;
      do {
        const page: unknown = await ok(
          home,
          "GET",
          "/statuses/latest?limit=1" +
            whose +
            (typeof after === "string" ? "&after=" + after : ""),
          as("person"),
        );
        const agents: unknown = Reflect.get(Object(page), "agents");
        if (Array.isArray(agents))
          seen.push(
            ...agents.map((a): unknown => Reflect.get(Object(a), "agentId")),
          );
        after = Reflect.get(Object(page), "next");
      } while (after !== null && seen.length < 9);
      expect(seen.filter((id) => made.some((m) => m === id))).toEqual([
        made[0],
        made[1],
        made[2],
      ]);
      expect(seen.slice(0, 2)).toEqual([made[0], made[1]]);
    }
    const bad = await call(
      home,
      "GET",
      "/statuses/latest?after=7",
      as("person"),
    );
    expect(bad.status).toBe(422);
    await bad.text();
  });

  it("reads an organization's public list within its route's rows, however much is said there", async () => {
    const home = tenantName("org");
    const stub = env.TenantDomain.getByName(home);
    const REPO_IDS = [90_201, 90_202, 90_203];
    const agents = Array.from({ length: 110 }, (_, i) => 2 ** 40 + 5000 + i);
    for (const id of agents)
      await deliver(home, { kind: "account", id }, [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: id,
          login: "octo-" + String(id),
          kind: "Bot",
          ownerId: A.org,
          name: "octo-" + String(id),
        },
        standingEvent(2, id, 0),
        {
          type: "account/chain",
          seq: 3,
          at: 0,
          accountId: id,
          chain: [A.person],
        },
      ]);
    for (const repoId of REPO_IDS)
      await deliver(home, { kind: "repo", id: repoId }, [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name: "r" + String(repoId),
          ownerId: A.org,
          visibility: "public",
        },
      ]);
    // A busy day: each agent says 4 things anyone may read and 6 nobody may, taking turns.
    await runInDurableObject(
      stub,
      (_i: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec("UPDATE repos SET public_statuses = 1");
        // Half have all of the organization's repositories, and half a role in each.
        seeded(state, () => {
          for (const [i, id] of agents.entries())
            if (i % 2 === 0)
              sql.exec(
                "INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (?, 'write', ?, 0)",
                id,
                creatorPath(A.org, [A.person], id, isAgentId),
              );
            else
              for (const repoId of REPO_IDS)
                sql.exec(
                  "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'write')",
                  repoId,
                  id,
                );
        });
        for (let turn = 0; turn < 10; turn++)
          for (const [i, agentId] of agents.entries()) {
            const repoId = REPO_IDS[(i + turn) % 3] ?? 0;
            StatusSql.insert(sql, {
              text: "Step " + String(turn),
              issue: { repoId, repo: "octo-org/r" + String(repoId), number: 1 },
              copies: [],
              shownRepos: turn < 4 ? REPO_IDS : null,
              at: Date.now(),
              agentId,
              creatorId: A.person,
              session: null,
            });
          }
      },
    );
    const shown: Caller = {
      kind: "service",
      iss: "api",
      purpose: "shown",
      for: null,
    };
    let list: unknown;
    const used = await rowsOf(stub, async () => {
      list = Reflect.get(
        Object(await ok(home, "GET", "/statuses/shown", shown)),
        "statuses",
      );
    });
    expect(Array.isArray(list) ? list.length : list).toBe(100);
    expect(used.read).toBeGreaterThan(300);
    expect(used.read).toBeLessThanOrEqual(1500);
  });

  // The statuses' reads, measured at a few and at more than a page (each page ≤ 100): what each
  // reads is its page, not every status said (#220).
  for (const said of [5, 150])
    it(`reads ${String(said)} statuses a page at a time, within each route's rows`, async () => {
      const home = tenantName("person");
      const stub = env.TenantDomain.getByName(home);
      await deliver(home, { kind: "account", id: A.agent }, [
        {
          type: "account/chain",
          seq: 3,
          at: 0,
          accountId: A.agent,
          chain: [A.person],
        },
      ]);
      const ids: number[] = [];
      for (let i = 0; i < said; i++) {
        const posted = await ok(home, "POST", "/statuses", as("agent"), {
          text: "Step " + String(i),
          issue: null,
        });
        if (
          typeof posted === "object" &&
          posted !== null &&
          "id" in posted &&
          typeof posted.id === "number"
        )
          ids.push(posted.id);
      }
      const agent = String(A.agent);
      // The plugin's caller, as the agent: what /statuses/beside and /since take.
      const plugin: Caller = {
        kind: "service",
        iss: "mcp",
        purpose: "status",
        for: null,
        on: "agent",
      };
      const out: Record<string, { read: number; written: number }> = {};
      for (const [key, path, who] of [
        ["GET /statuses", "/statuses?limit=100&accountId=" + agent, "person"],
        [
          "GET /statuses, a creator's",
          "/statuses?limit=100&creatorId=" + String(A.person),
          "person",
        ],
        ["GET /statuses/beside", "/statuses/beside?limit=100", "plugin"],
        ["GET /statuses/since", "/statuses/since", "plugin"],
        ["GET /timeline", "/timeline?limit=100&accountId=" + agent, "person"],
        ["GET /statuses/:id", "/statuses/" + String(ids[0] ?? 0), "person"],
      ] as const)
        out[key] = await rowsOf(stub, () =>
          ok(home, "GET", path, who === "plugin" ? plugin : as(who)),
        );
      out["DELETE /statuses/:id"] = await rowsOf(stub, () =>
        call(
          home,
          "DELETE",
          "/statuses/" + String(ids.at(-1) ?? 0),
          as("agent"),
        ),
      );
      expect(ids.length).toBe(said);
      // Each within its route's declared rows (tenant-routes.ts), at either size.
      const declared: Record<string, number> = {
        "GET /statuses": 130,
        "GET /statuses, a creator's": 130,
        "GET /statuses/beside": 130,
        "GET /statuses/since": 60,
        "GET /timeline": 500,
        "GET /statuses/:id": 20,
        "DELETE /statuses/:id": 30,
      };
      for (const [key, used] of Object.entries(out))
        expect(used.read, key).toBeLessThanOrEqual(declared[key] ?? 0);
    });

  it("lists a creator's agents' statuses, and each agent's newest with those that said nothing", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]);
    const latest = (q: string): Promise<unknown> =>
      ok(home, "GET", "/statuses/latest" + q, as("person"));
    const quiet = {
      agents: [{ agentId: A.agent, status: null, actedAt: null }],
      next: null,
    };
    expect(await latest("")).toEqual(quiet);
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Older",
      issue: null,
    });
    await ok(home, "POST", "/statuses", as("agent"), {
      text: "Newer",
      issue: null,
    });
    const now = Date.now();
    await deliver(home, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "feed/event",
        seq: 2,
        at: now - 60_000,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "issues.opened",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
    ]);
    const mine = "creatorId=" + String(A.person);
    expect(
      await latest("?" + mine + "&repoId=" + String(REPOS.personRepo)),
    ).toMatchObject({
      agents: [
        {
          agentId: A.agent,
          status: { text: "Newer" },
          actedAt: now - 60_000,
        },
      ],
      next: null,
    });
    expect(await latest("?repoId=" + String(REPOS.orgRepo))).toMatchObject({
      agents: [{ status: { text: "Newer" }, actedAt: null }],
    });
    expect(await latest("?creatorId=" + String(A.agent))).toEqual({
      agents: [],
      next: null,
    });
    expect(
      await ok(home, "GET", "/statuses?" + mine, as("person")),
    ).toMatchObject({
      statuses: [{ text: "Newer" }, { text: "Older" }],
      next: null,
    });
    // The agent reads what its own agents said (none yet), and not what its creator's others did.
    expect(
      await ok(
        home,
        "GET",
        "/statuses?creatorId=" + String(A.agent),
        as("agent"),
      ),
    ).toEqual({ statuses: [], next: null });
    const up = await call(home, "GET", "/statuses?" + mine, as("agent"));
    expect(up.status).toBe(404);
    await up.text();
  });

  it("reads a creator's agents, and each agent's newest, by index and never by a scan", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("person")),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const plan = (query: string, ...args: (number | string)[]): string =>
          state.storage.sql
            .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...args)
            .toArray()
            .map((r) => r.detail)
            .join("; ");
        expect(plan(DirectorySql.COUNT_MADE_BY, 1, 1, 9)).toMatch(
          /accounts_creator/,
        );
        expect(plan(DirectorySql.AGENTS_MADE_BY, 1, 1, 9, 9, 10)).toMatch(
          /^SEARCH accounts USING .*accounts_creator[^;]*said_seq[^;]*$/,
        );
        expect(plan(DirectorySql.AGENTS_OF, 1, 9, 9, 10)).toMatch(
          /^SEARCH accounts USING .*accounts_working[^;]*said_seq[^;]*$/,
        );
        expect(
          plan(
            "SELECT seq FROM status WHERE creator_id = ? AND seq < ? ORDER BY seq DESC LIMIT 5",
            1,
            9,
          ),
        ).toMatch(/SEARCH status USING .*status_creator/);
        expect(
          plan("SELECT MAX(seq) FROM status WHERE agent_id = ?", 1),
        ).toMatch(/SEARCH status USING .*status_agent/);
      },
    );
  });

  it("filters an agent's activity by kind, each kind from its own range, newest first across them", async () => {
    const home = tenantName("person");
    const now = Date.now();
    const kinds = ["issues.opened", "pulls.closed", "push"];
    await deliver(
      home,
      { kind: "repo", id: REPOS.personRepo },
      kinds.map((kind, i): Ingest.StreamEvent => ({
        type: "feed/event",
        seq: i + 2,
        // The later in the list, the newer.
        at: now - (3 - i) * 60_000,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind,
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      })),
    );
    const page = async (
      q: string,
    ): Promise<{ kinds: unknown[]; cursor: unknown }> => {
      const answer = await ok(
        home,
        "GET",
        "/views/activity?accountId=" + String(A.agent) + q,
        as("person"),
      );
      const events: unknown = Reflect.get(Object(answer), "events");
      return {
        kinds: Array.isArray(events)
          ? events.map((e: unknown): unknown => Reflect.get(Object(e), "kind"))
          : [],
        cursor: Reflect.get(Object(answer), "cursor"),
      };
    };
    expect(await page("")).toEqual({
      kinds: [...kinds].reverse(),
      cursor: null,
    });
    expect(await page("&kinds=pulls.closed")).toEqual({
      kinds: ["pulls.closed"],
      cursor: null,
    });
    // Two kinds, a page at a time: the newest of either first, and the cursor carries on.
    const first = await page("&kinds=issues.opened,push&limit=1");
    expect(first.kinds).toEqual(["push"]);
    expect(typeof first.cursor).toBe("string");
    expect(
      await page(
        "&kinds=issues.opened,push&limit=1&cursor=" +
          encodeURIComponent(String(first.cursor)),
      ),
    ).toEqual({ kinds: ["issues.opened"], cursor: null });
    expect(await page("&kinds=release.published")).toEqual({
      kinds: [],
      cursor: null,
    });
    // A kind off its shape, or more kinds than one page reads, is refused.
    for (const q of [
      "&kinds=" + encodeURIComponent("issues opened"),
      "&kinds=" +
        Array.from({ length: 21 }, (_, i) => "k" + String(i)).join(","),
    ]) {
      const refused = await call(
        home,
        "GET",
        "/views/activity?accountId=" + String(A.agent) + q,
        as("person"),
      );
      expect(refused.status).toBe(400);
      await refused.text();
    }
  });

  it("forgets what a repository's pushes were titled, in its feed and at each agent's home, and nothing else's", async () => {
    const home = tenantName("person");
    const org = tenantName("org");
    const now = Date.now();
    const event = (
      repoId: number,
      seq: number,
      kind: string,
      title: string,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at: now + seq,
      repoId,
      actorId: A.agent,
      actorHome: A.person,
      kind,
      payload: { ref: "refs/heads/main", old: ZERO_OID, new: "a".repeat(40) },
      involved: [],
      subject: { kind: "ref", id: "refs/heads/main" },
      title,
    });
    // Until nothing is queued: a page of each table a step, and a delivery to each home.
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 6; i++)
        for (const name of [org, home])
          await runInDurableObject(
            env.TenantDomain.getByName(name),
            async (instance: TenantDomain, state: DurableObjectState) => {
              state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
              await instance.alarm();
            },
          );
    };
    const titles = async (path: string, name: string): Promise<unknown[]> =>
      eventsOf(await ok(name, "GET", path, as("person")))
        .events.map((e) => e.title)
        .toSorted((x, y) => String(x).localeCompare(String(y), "en"));
    const activityAt = "/views/activity?limit=50&accountId=" + String(A.agent);
    const here = { kind: "repo" as const, id: REPOS.personRepo };
    // The same rows' seqs in two accounts' feeds: only the one that said so is cleared.
    await deliver(home, here, [
      event(REPOS.personRepo, 2, "refs.pushed", "Another repository's"),
    ]);
    await deliver(org, orgStream, [
      event(REPOS.orgRepo, 2, "refs.pushed", "SECRET one"),
      event(REPOS.orgRepo, 3, "pulls.opened", "A pull request"),
      event(REPOS.orgRepo, 4, "refs.pushed", "SECRET two"),
    ]);
    await settle();
    expect(await titles(activityAt, home)).toEqual([
      "A pull request",
      "Another repository's",
      "SECRET one",
      "SECRET two",
    ]);
    await deliver(org, orgStream, [
      {
        type: "repo/titles-cleared",
        seq: 5,
        at: now + 5,
        repoId: REPOS.orgRepo,
      },
      // Pushed after it: its words aren't the removed commit's.
      event(REPOS.orgRepo, 6, "refs.pushed", "Pushed since"),
    ]);
    await settle();
    expect(await titles("/feed/events", org)).toEqual([
      "A pull request",
      null,
      null,
      "Pushed since",
    ]);
    expect(await titles(activityAt, home)).toEqual([
      "A pull request",
      "Another repository's",
      null,
      null,
      "Pushed since",
    ]);
    // Moved to another owner, who alone hears of a commit removed there later: what was copied before goes now.
    await deliver(org, orgStream, [
      {
        type: "repo/removed",
        seq: 7,
        at: now + 7,
        repoId: REPOS.orgRepo,
        why: "repository-transferred",
        cause: null,
      },
    ]);
    await settle();
    expect(await titles(activityAt, home)).toEqual([
      "A pull request",
      "Another repository's",
      null,
      null,
      null,
    ]);
    // Nothing of the words is left in any row, the outbox's included.
    for (const name of [org, home])
      expect(
        await runInDurableObject(
          env.TenantDomain.getByName(name),
          (_: TenantDomain, state: DurableObjectState) =>
            state.storage.sql
              .exec<{ name: string }>(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('feed_events', 'actor_feed', 'views_out')",
              )
              .toArray()
              .filter((r) =>
                JSON.stringify(
                  state.storage.sql.exec(`SELECT * FROM ${r.name}`).toArray(),
                ).includes("SECRET"),
              ),
        ),
      ).toEqual([]);
  });

  it("clears a full page of titled pushes, in the feed and in agents' activity, within the rows it declares", async () => {
    const org = tenantName("org");
    const tenant = env.TenantDomain.getByName(org);
    await deliver(org, orgStream, [
      { type: "repo/tags-replaced", seq: 2, at: 1, repoId: REPOS.orgRepo },
    ]);
    const { rows } = FeedTitles.policies["feed/titles-clear"];
    for (const table of ["feed", "acted"] as const) {
      await runInDurableObject(
        tenant,
        (_: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          for (let i = 1; i <= 500; i++)
            if (table === "feed")
              sql.exec(
                "INSERT INTO feed_events (seq, at, repo_id, actor_id, kind, payload, involved, title) VALUES (?, ?, ?, 1, 'refs.pushed', '{}', '[]', 't')",
                i,
                i,
                REPOS.orgRepo,
              );
            else
              sql.exec(
                "INSERT INTO actor_feed (account_id, at, tenant_id, seq, repo_id, kind, payload, title) VALUES (1, ?, ?, ?, ?, 'refs.pushed', '{}', 't')",
                i,
                A.org,
                i,
                REPOS.orgRepo,
              );
          sql.exec("DELETE FROM actor_queue");
          QueueSql.enqueue<FeedTitles.Message>(
            sql,
            {
              type: "feed/titles-clear",
              repoId: REPOS.orgRepo,
              tenantId: A.org,
              upTo: 500,
              at:
                table === "feed"
                  ? { table, after: 0 }
                  : { table, after: [0, 0, 0, 0] },
            },
            { priority: 0 },
          );
        },
      );
      const used = await rowsOf(tenant, () =>
        runInDurableObject(tenant, (instance: TenantDomain) =>
          instance.alarm(),
        ),
      );
      expect(used.read).toBeLessThanOrEqual(rows?.read ?? 0);
      expect(used.written).toBeLessThanOrEqual(rows?.written ?? 0);
    }
  });

  it("replaces a comment's words on the row that posted it, for a stranger and in its agent's activity", async () => {
    const home = tenantName("person");
    const org = tenantName("org");
    const now = Date.now();
    const SECRET = "hunter2";
    const posted = (repoId: number): Ingest.StreamEvent => ({
      type: "feed/event",
      seq: 2,
      at: now,
      repoId,
      actorId: A.agent,
      actorHome: A.person,
      kind: "issues.comment_created",
      payload: { issue: 1, excerpt: { text: SECRET, truncated: false } },
      involved: [],
      subject: { kind: "issue-comment", id: "9" },
      title: "Item",
    });
    const says = (
      seq: number,
      repoId: number,
      text: string,
      id = "9",
    ): Ingest.StreamEvent => ({
      type: "feed/reworded",
      seq,
      at: now,
      repoId,
      subject: { kind: "issue-comment", id },
      authorId: A.agent,
      authorHome: A.person,
      excerpt: { text, truncated: false },
    });
    const here = { kind: "repo" as const, id: REPOS.personRepo };
    const sendHome = (): Promise<void> =>
      runInDurableObject(
        env.TenantDomain.getByName(org),
        async (instance: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        },
      );
    const excerpts = async (path: string, who: Account): Promise<string[]> =>
      eventsOf(await ok(home, "GET", path, as(who))).events.map((e) => {
        const text: unknown = Reflect.get(Object(e.payload.excerpt), "text");
        return String(text);
      });
    const feedAt = "/feed/events";
    const activityAt = "/views/activity?accountId=" + String(A.agent);
    // The same comment id in two repositories: each change reaches its own.
    await deliver(home, here, [posted(REPOS.personRepo)]);
    await deliver(org, orgStream, [posted(REPOS.orgRepo)]);
    await sendHome();
    expect(await excerpts(feedAt, "stranger")).toEqual([SECRET]);
    expect(await excerpts(activityAt, "person")).toEqual([SECRET, SECRET]);

    await deliver(home, here, [
      says(3, REPOS.personRepo, "unrelated", "10"),
      says(4, REPOS.personRepo, "never mind"),
    ]);
    expect(await excerpts(feedAt, "stranger")).toEqual(["never mind"]);
    expect(new Set(await excerpts(activityAt, "person"))).toEqual(
      new Set([SECRET, "never mind"]),
    );
    await deliver(home, here, [says(5, REPOS.personRepo, "")]);
    expect(await excerpts(feedAt, "stranger")).toEqual([""]);
    await deliver(org, orgStream, [says(3, REPOS.orgRepo, "")]);
    await sendHome();
    expect(await excerpts(activityAt, "person")).toEqual(["", ""]);

    // One row by its index, however much the feed holds.
    const plans = await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_: TenantDomain, state: DurableObjectState) =>
        [
          "SELECT 1 FROM feed_events WHERE repo_id = 1 AND subject_kind = 'issue-comment' AND subject_id = '9' AND " +
            POSTED_SQL,
          ViewsSql.REWORD_ACTED.replaceAll("?", "'9'"),
        ].map((statement) =>
          state.storage.sql
            .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + statement)
            .toArray()
            .map((r) => r.detail)
            .join("; "),
        ),
    );
    expect(plans[0]).toContain(
      "feed_events_posted (repo_id=? AND subject_kind=?",
    );
    expect(plans[1]).toContain("actor_feed_posted (account_id=? AND repo_id=?");
  });

  it("leaves out everything about a deleted issue, in the feed and in its agent's activity at another home, until it's restored, and clears it once it's for good (githost#551)", async () => {
    const home = tenantName("person");
    const org = tenantName("org");
    const now = Date.now();
    const WORD = "xylophone";
    const about = (
      seq: number,
      kind: string,
      subject: Ingest.Subject,
      payload: Record<string, unknown> = {},
      title = WORD + " plans",
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at: now - 60_000 + seq,
      repoId: REPOS.orgRepo,
      actorId: A.agent,
      actorHome: A.person,
      kind,
      payload,
      involved: [],
      subject,
      title,
    });
    const gone = (seq: number, purged: boolean): Ingest.StreamEvent => ({
      type: "review/removed",
      seq,
      at: now,
      repoId: REPOS.orgRepo,
      number: 1,
      purged,
    });
    // As the alarms run by themselves: brought forward, a home that's down would take each one's calls.
    const drain = async () => {
      for (const t of [org, org, org, org, home, home, home, home])
        await runInDurableObject(
          env.TenantDomain.getByName(t),
          (instance: TenantDomain) => instance.alarm(),
        );
    };
    const kinds = async (t: string, path: string, who: Account) =>
      eventsOf(await ok(t, "GET", path, as(who))).events.map((e) => e.kind);
    const everywhere = async () => ({
      feed: await kinds(org, "/feed/events", "member"),
      tail: await kinds(org, "/feed/pull?kind=events&after=0", "member"),
      activity: await kinds(
        home,
        "/views/activity?accountId=" + String(A.agent),
        "person",
      ),
    });
    /** The tables that hold the word, whoever could read them. */
    const holding = (t: string) =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (_: TenantDomain, { storage: { sql } }: DurableObjectState) =>
          ["feed_events", "actor_feed", "outcomes", "outcomes_direct"].filter(
            (table) =>
              JSON.stringify(
                sql.exec("SELECT * FROM " + table).toArray(),
              ).includes(WORD),
          ),
      );
    await deliver(org, orgStream, [
      about(2, "issues.opened", { kind: "issue", id: "1" }),
      about(
        3,
        "issues.comment_created",
        { kind: "issue-comment", id: "9" },
        { issue: 1, excerpt: { text: WORD, truncated: false } },
      ),
      about(4, "issues.closed", { kind: "issue", id: "1" }, { pull: 7 }),
      about(5, "issues.labeled", { kind: "issue", id: "2" }, {}, "Another"),
      review(6, 1, { kind: "issue", title: WORD }),
    ]);
    await drain();
    const all = await everywhere();
    expect(all.feed).toHaveLength(4);
    expect(all.tail).toHaveLength(4);
    expect(all.activity).toHaveLength(4);

    await deliver(org, orgStream, [gone(7, false)]);
    await drain();
    expect(await everywhere()).toEqual({
      feed: ["issues.labeled"],
      tail: ["issues.labeled"],
      activity: ["issues.labeled"],
    });

    await deliver(org, orgStream, [
      review(8, 1, { kind: "issue", title: WORD }),
    ]);
    await drain();
    expect(await everywhere()).toEqual(all);

    await deliver(org, orgStream, [gone(9, false), gone(10, true)]);
    await drain();
    expect((await everywhere()).feed).toEqual(["issues.labeled"]);
    expect((await everywhere()).activity).toEqual(["issues.labeled"]);
    expect([await holding(org), await holding(home)]).toEqual([[], []]);

    // The repository's latest word wins: brought back to an earlier time, it has the issue again, or
    // another under its number.
    await deliver(org, orgStream, [
      review(11, 1, { kind: "issue", title: "Another" }),
      about(12, "issues.labeled", { kind: "issue", id: "1" }, {}, WORD),
    ]);
    await drain();
    expect((await everywhere()).feed).toHaveLength(5);
    expect((await everywhere()).activity).toHaveLength(5);
    // Said before the words are cleared, it keeps them.
    await deliver(org, orgStream, [
      gone(13, true),
      review(14, 1, { kind: "issue", title: "Another" }),
    ]);
    await drain();
    expect([await holding(org), await holding(home)]).toEqual([
      ["feed_events"],
      ["actor_feed"],
    ]);
  });

  it("takes other issues' titles out of the payloads the feed and agents' activity already hold (githost#551)", async () => {
    const t = tenantName("person");
    const rows = [
      ["issues.unblocked", { by: 4, title: "xylophone" }, { by: 4 }],
      [
        "issues.cross_referenced",
        { sourceNumber: 4, from: "public", sourceTitle: "xylophone" },
        { sourceNumber: 4, from: "public" },
      ],
      ["issues.renamed", { from: "xylophone", to: "b" }, {}],
      [
        "issues.edited",
        { changes: { title: { from: "xylophone" }, body: { v: 1 } } },
        { changes: { title: {}, body: { v: 1 } } },
      ],
      ["issues.milestone_created", { title: "v1" }, { title: "v1" }],
    ] as const;
    const payloads = await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_: TenantDomain, { storage: { sql } }: DurableObjectState) => {
        for (const [i, [kind, had]] of rows.entries()) {
          sql.exec(
            "INSERT INTO feed_events (seq, at, repo_id, kind, payload, involved) VALUES (?, 1, 1, ?, ?, '[]')",
            i + 100,
            kind,
            JSON.stringify(had),
          );
          sql.exec(
            "INSERT INTO actor_feed (account_id, at, tenant_id, seq, repo_id, kind, payload) VALUES (1, 1, 1, ?, 1, ?, ?)",
            i,
            kind,
            JSON.stringify(had),
          );
        }
        sql.exec(feedNoTitles);
        sql.exec(viewsNoTitles);
        // With no title left to take, neither writes a row.
        expect([
          sql.exec(feedNoTitles).rowsWritten,
          sql.exec(viewsNoTitles).rowsWritten,
        ]).toEqual([0, 0]);
        return ["feed_events WHERE seq >= 100", "actor_feed WHERE at = 1"].map(
          (from) =>
            sql
              .exec<{ payload: string }>(
                "SELECT payload FROM " + from + " ORDER BY seq",
              )
              .toArray()
              .map((r): unknown => JSON.parse(r.payload)),
        );
      },
    );
    const left = rows.map(([, , after]) => after);
    expect(payloads).toEqual([left, left]);
  });

  it("keeps an agent's activity at its home, wherever it acted, newest first and for 90 days", async () => {
    const home = tenantName("person");
    const now = Date.now();
    const DAY = 86_400_000;
    const acted = (
      seq: number,
      repoId: number,
      actorId: number,
      at: number,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at,
      repoId,
      actorId,
      actorHome: actorId === A.agent ? A.person : null,
      kind: "issues.opened",
      payload: { n: seq },
      involved: [],
      subject: { kind: "issue", id: String(seq) },
      title: "Item " + String(seq),
    });
    // person's agent acts in org's repository (copied home through org's outbox), and at home
    // (copied at once); person acts too, and isn't an agent: no copy. One act is past 90 days.
    await deliver(tenantName("org"), orgStream, [
      acted(2, REPOS.orgRepo, A.agent, now - 2 * DAY),
      acted(3, REPOS.orgRepo, A.person, now - DAY),
      acted(4, REPOS.orgRepo, A.agent, now - 100 * DAY),
    ]);
    await deliver(home, { kind: "repo", id: REPOS.personRepo }, [
      acted(2, REPOS.personRepo, A.agent, now - DAY),
    ]);
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
    const activity = (who: Account, q: string): Promise<unknown> =>
      ok(
        home,
        "GET",
        "/views/activity?accountId=" + String(A.agent) + q,
        as(who),
      );
    const all = await activity("person", "");
    expect(all).toMatchObject({
      events: [
        {
          tenantId: A.person,
          seq: 1,
          repoId: REPOS.personRepo,
          actorId: A.agent,
          kind: "issues.opened",
          payload: { n: 2 },
          subject: { kind: "issue", id: "2" },
          title: "Item 2",
        },
        { tenantId: A.org, repoId: REPOS.orgRepo, payload: { n: 2 } },
      ],
      cursor: null,
    });
    // What's kept starts 90 days back, and says so; the older act isn't listed.
    const since = Number(Reflect.get(Object(all), "retainedSince"));
    expect(since).toBeGreaterThan(now - 91 * DAY);
    expect(since).toBeLessThan(now - 89 * DAY);
    // A page at a time, by the cursor; the agent reads its own.
    const first = await activity("agent", "&limit=1");
    expect(first).toMatchObject({ events: [{ tenantId: A.person }] });
    const cursor = String(Reflect.get(Object(first), "cursor"));
    expect(
      await activity("agent", "&limit=1&cursor=" + encodeURIComponent(cursor)),
    ).toMatchObject({ events: [{ tenantId: A.org }], cursor: null });
    // Someone else: as if there were no such agent; and a cursor this list didn't give.
    const refused = await call(
      home,
      "GET",
      "/views/activity?accountId=" + String(A.agent),
      as("stranger"),
    );
    expect(refused.status).toBe(404);
    await refused.text();
    // A chain a caller names is refused as if it weren't there; the one the home keeps admits.
    const forged = await call(
      home,
      "GET",
      "/views/activity?accountId=" +
        String(A.agent) +
        "&chain=" +
        String(A.stranger),
      as("stranger"),
    );
    expect(forged.status).toBe(404);
    await forged.text();
    await deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.stranger],
      },
    ]);
    expect(await activity("stranger", "")).toMatchObject({
      events: [{ tenantId: A.person }, { tenantId: A.org }],
    });
    // An unreadable chain (past MAX_CHAIN, here) is refused and kept as none (fail closed).
    expect(
      await deliver(home, { kind: "account", id: A.agent }, [
        {
          type: "account/chain",
          seq: 4,
          at: 0,
          accountId: A.agent,
          chain: [A.stranger, 1, 2, 3, 4, 5, 6, 7, 8],
        },
      ]),
    ).toEqual({ acked: 4, refused: [4] });
    const closed = await call(
      home,
      "GET",
      "/views/activity?accountId=" + String(A.agent),
      as("stranger"),
    );
    expect(closed.status).toBe(404);
    await closed.text();
    const bad = await call(
      home,
      "GET",
      "/views/activity?accountId=" + String(A.agent) + "&cursor=x",
      as("person"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("keeps each event's subject and title, and a null title where it has none", async () => {
    const t = tenantName("org");
    await deliver(t, orgStream, [
      {
        type: "feed/event",
        seq: 2,
        at: T0 + 2,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "pulls.closed",
        payload: {},
        involved: [],
        subject: { kind: "pull", id: "7" },
        title: "Faster merges",
      },
      feed(3, A.person, "refs.pushed"),
    ]);
    const page = eventsOf(await ok(t, "GET", "/feed/events", as("member")));
    expect(page.events.map((e) => [e.kind, e.subject, e.title])).toEqual([
      ["refs.pushed", { kind: "ref", id: "refs/heads/main" }, null],
      ["pulls.closed", { kind: "pull", id: "7" }, "Faster merges"],
    ]);
    // A row without a subject can only be damage: the page leaves it out and answers the rest.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE feed_events SET subject_kind = NULL WHERE kind = 'refs.pushed'",
        );
      },
    );
    const left = eventsOf(await ok(t, "GET", "/feed/events", as("member")));
    expect(left.events.map((e) => e.kind)).toEqual(["pulls.closed"]);
  });

  it("leaves out the ids of commits taken back for who can't write, and keeps a writer's", async () => {
    const t = tenantName("org");
    const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => x.repeat(40));
    const pushed = (
      seq: number,
      ref: string,
      old: string | undefined,
      to: string | undefined,
      forced: boolean | null = false,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at: T0 + seq,
      repoId: REPOS.orgRepo,
      actorId: A.person,
      actorHome: null,
      kind: "refs.pushed",
      payload: { ref, old, new: to, forced },
      involved: [],
      subject: { kind: "ref", id: ref },
      title: null,
    });
    const ids = async (who: Account, path = "/feed/events?limit=20") =>
      eventsOf(await ok(t, "GET", path, as(who)))
        .events.map((e) => [e.seq, e.payload["old"], e.payload["new"]])
        .toSorted((x, y) => Number(x[0]) - Number(y[0]));
    const main = "refs/heads/main";
    const all = [
      [1, ZERO_OID, a],
      [2, a, b],
      [3, b, c],
      [4, c, d],
      [5, ZERO_OID, a],
      [6, ZERO_OID, b],
    ];
    await deliver(t, orgStream, [
      pushed(2, main, ZERO_OID, a),
      pushed(3, main, a, b),
      pushed(4, main, b, c, true),
      pushed(5, main, c, d),
      pushed(6, "refs/heads/other", ZERO_OID, a),
      pushed(7, "refs/tags/v1", ZERO_OID, b),
    ]);
    // Up to the forced update, main's ids go; that update's new tip, and what came after, stay.
    const read = [
      [1, ZERO_OID, null],
      [2, null, null],
      [3, null, c],
      [4, c, d],
      [5, ZERO_OID, a],
      [6, ZERO_OID, b],
    ];
    expect(await ids("member")).toEqual(read);
    expect(await ids("member", "/feed/pull?kind=events&after=0")).toEqual(read);
    expect(await ids("person")).toEqual(all);
    // A replacement takes back its branch's; a push that moved many tags, every tag's before it.
    await deliver(t, orgStream, [
      // Not known to be forced is kept, so it counts.
      pushed(8, "refs/heads/other", a, d, null),
      { type: "repo/tags-replaced", seq: 9, at: T0 + 9, repoId: REPOS.orgRepo },
      pushed(10, "refs/tags/v2", ZERO_OID, c),
      pushed(11, "refs/tags/v2", c, ZERO_OID),
    ]);
    expect((await ids("member")).slice(4)).toEqual([
      [5, ZERO_OID, null],
      [6, ZERO_OID, null],
      [7, null, d],
      [8, ZERO_OID, null],
      [9, null, ZERO_OID],
    ]);
    expect((await ids("person")).slice(0, 6)).toEqual(all);
  });

  it("filters events and the tail to one repository or one actor", async () => {
    const t = await fill();
    const kinds = async (q: string): Promise<string[]> =>
      eventsOf(
        await ok(t, "GET", "/feed/events?" + q, as("member")),
      ).events.map((e) => e.kind);
    expect(await kinds("repoId=" + String(REPOS.orgRepo))).toEqual([
      "pulls.opened",
      "issues.commented",
      "issues.opened",
    ]);
    expect(await kinds("repoId=" + String(REPOS.orgRepo + 999))).toEqual([]);
    expect(
      await kinds(
        "repoId=" + String(REPOS.orgRepo) + "&actorId=" + String(A.person),
      ),
    ).toEqual(["pulls.opened", "issues.opened"]);
    const tail = eventsOf(
      await ok(
        t,
        "GET",
        "/feed/pull?kind=events&after=1&actorId=" + String(A.member),
        as("member"),
      ),
    );
    expect(tail.events.map((e) => e.kind)).toEqual(["issues.commented"]);
  });

  it("ends the feed for a reader who sees none of it, however much there is, and pages it for a member", async () => {
    const t = tenantName("org");
    // 2,100 events on org's private repository: the stranger sees none of them.
    for (let b = 0; b < 21; b++)
      await deliver(
        t,
        orgStream,
        Array.from({ length: 100 }, (_, i) =>
          feed(2 + b * 100 + i, A.person, "issues.opened"),
        ),
      );
    const first = eventsOf(
      await ok(t, "GET", "/feed/events?limit=10", as("stranger")),
    );
    expect(first.events).toEqual([]);
    // The end, not a cursor for a scan that ran out: there's nothing of theirs to page to.
    expect(first.cursor).toBeNull();
    // A member who reads the repository gets full pages.
    const member = eventsOf(
      await ok(t, "GET", "/feed/events?limit=10", as("member")),
    );
    expect(member.events).toHaveLength(10);
    expect(member.cursor).toBe("2091");
  });

  it("answers 410 cursor-gone for a cursor older than the window", async () => {
    const t = await fill();
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO feed_window (id, low_seq, low_at) VALUES (1, 2, 0)",
        );
      },
    );
    const gone = await call(t, "GET", "/feed/events?cursor=2", as("person"));
    expect(gone.status).toBe(410);
    expect(await gone.json()).toMatchObject({ type: "cursor-gone" });
    expect(
      (await call(t, "GET", "/feed/events?cursor=3", as("person"))).status,
    ).toBe(200);
  });

  it("gives the head's seq and the Tenant's epoch, to someone inside and never to a stranger", async () => {
    const t = await fill();
    const head = await ok(t, "GET", "/feed/head", as("member"));
    expect(head).toMatchObject({ seq: 3, at: T0 + 4 });
    // When a private org last acted isn't a stranger's to know.
    const stranger = await call(t, "GET", "/feed/head", as("stranger"));
    expect(stranger.status).toBe(404);
    await stranger.text();
  });

  it("filters reviews by state, by who's involved and by author, newest first", async () => {
    const t = await fill();
    const numbers = async (q: string, who: Account): Promise<number[]> =>
      reviewsOf(await ok(t, "GET", "/reviews" + q, as(who))).reviews.map(
        (r) => r.number,
      );
    expect(await numbers("?state=all", "member")).toEqual([3, 2, 1]);
    expect(await numbers("", "member")).toEqual([2, 1]);
    expect(await numbers("?state=closed", "member")).toEqual([3]);
    expect(await numbers("?filter=involved", "member")).toEqual([1]);
    expect(await numbers("?filter=authored", "member")).toEqual([2]);
    expect(await numbers("?state=all", "stranger")).toEqual([]);
    const page = reviewsOf(
      await ok(t, "GET", "/reviews?state=all&limit=2", as("person")),
    );
    expect(page.reviews.map((r) => r.number)).toEqual([3, 2]);
    expect(
      await numbers(
        "?state=all&cursor=" + encodeURIComponent(String(page.cursor)),
        "person",
      ),
    ).toEqual([1]);
  });

  it("leaves an archived repository's entries out of a list spanning repositories, unless asked, and keeps its own list whole", async () => {
    const t = await fill();
    const numbers = async (q: string): Promise<number[]> =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + q, as("member")),
      ).reviews.map((r) => r.number);
    const facts = (seq: number, archived: boolean): Ingest.StreamEvent => ({
      type: "repo/facts",
      ...PLAIN_FACTS,
      seq,
      at: T0 + seq,
      repoId: REPOS.orgRepo,
      description: null,
      defaultBranch: "main",
      parentId: null,
      updatedAt: T0 + seq,
      pushedAt: null,
      lastPush: null,
      refs: 1,
      openPulls: 2,
      archived,
    });
    const own = "&repoId=" + String(REPOS.orgRepo);
    expect(await numbers("")).toEqual([3, 2, 1]);
    // Archived: out of the lists that span repositories; its own list, and archived=, still read it.
    await deliver(t, orgStream, [facts(8, true)]);
    expect(await numbers("")).toEqual([]);
    expect(await numbers("&archived=false")).toEqual([]);
    expect(await numbers("&archived=true")).toEqual([3, 2, 1]);
    expect(await numbers("&archived=any")).toEqual([3, 2, 1]);
    expect(await numbers(own)).toEqual([3, 2, 1]);
    expect(await numbers(own + "&archived=false")).toEqual([]);
    expect(
      (await call(t, "GET", "/reviews?archived=maybe", as("member"))).status,
    ).toBe(400);
    // Unarchived: back.
    await deliver(t, orgStream, [facts(10, false)]);
    expect(await numbers("")).toEqual([3, 2, 1]);
    expect(await numbers("&archived=true")).toEqual([]);
  });

  it("reads one public repository's reviews and events as a visitor where the token leaves it out, and neither while it's private", async () => {
    const t = await fill();
    const narrow = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("member"),
        token: {
          id: "t-narrow",
          scopes: { metadata: "read" },
          repos: [999],
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    const read = async (path: string): Promise<unknown> => {
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        { headers: { Authorization: "Bearer " + narrow } },
      );
      expect(res.status).toBe(200);
      return res.json();
    };
    const visitor: Caller = {
      kind: "service",
      iss: "repo",
      purpose: "reads",
      for: null,
    };
    const reviews =
      "/feed/pull?kind=reviews&state=all&repoId=" + String(REPOS.orgRepo);
    const events = "/feed/pull?kind=events&repoId=" + String(REPOS.orgRepo);
    expect(reviewsOf(await read(reviews)).reviews).toEqual([]);
    expect(eventsOf(await read(events)).events).toEqual([]);
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET visibility = 'public' WHERE repo_id = ?",
          REPOS.orgRepo,
        );
      },
    );
    const seen = reviewsOf(await read(reviews)).reviews;
    expect(seen.map((r) => r.number)).toEqual([3, 2, 1]);
    expect(seen).toEqual(
      reviewsOf(await ok(t, "GET", reviews, visitor)).reviews,
    );
    const told = eventsOf(await read(events)).events;
    expect(told.length).toBeGreaterThan(0);
    expect(told).toEqual(eventsOf(await ok(t, "GET", events, visitor)).events);
    // The reader's own lists stay what its token names.
    expect(reviewsOf(await read("/reviews?state=all")).reviews).toEqual([]);
    expect(eventsOf(await read("/feed/events")).events).toEqual([]);
  });

  it("narrows reviews by a search's qualifiers, and counts what the reader sees on a first page", async () => {
    const t = tenantName("org");
    const pull = (
      draft: boolean,
      over: Partial<Reviews.Pull> = {},
    ): Reviews.Pull => ({
      baseRef: "main",
      draft,
      reviewState: "none",
      mergeable: "clean",
      waitingOn: { kind: "reviewers", accounts: [] },
      failingRequired: [],
      failingUrls: [],
      checks: null,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      revision: 1,
      verdicts: [],
      ...over,
    });
    await deliver(t, orgStream, [
      review(2, 1, {
        kind: "issue",
        comments: 4,
        involved: [A.member],
        assignees: [A.member],
      }),
      review(3, 2, { pull: pull(true), authorId: A.member, comments: 1 }),
      review(4, 3, {
        pull: pull(false, { reviewState: "approved", checks: "passing" }),
        state: "merged",
        comments: 9,
      }),
      review(5, 4, {
        pull: pull(false, { baseRef: "release", checks: "failing" }),
        state: "closed",
      }),
    ]);
    const answer = async (q: string, who: Account = "member") => {
      const v = await ok(t, "GET", "/reviews?state=all" + q, as(who));
      const total: unknown =
        typeof v === "object" && v !== null
          ? Reflect.get(v, "total")
          : undefined;
      return { numbers: reviewsOf(v).reviews.map((r) => r.number), total };
    };
    const numbers = async (q: string) => (await answer(q)).numbers;
    expect(await numbers("&authorId=" + String(A.member))).toEqual([2]);
    expect(await numbers("&involvedId=" + String(A.member))).toEqual([1]);
    expect(await numbers("&merged=true")).toEqual([3]);
    expect(await numbers("&merged=false")).toEqual([4]);
    expect(await numbers("&draft=true")).toEqual([2]);
    expect(await numbers("&draft=false")).toEqual([4, 3]);
    expect(await numbers("&base=main")).toEqual([3, 2]);
    expect(await numbers("&review=approved")).toEqual([3]);
    expect(await numbers("&review=none")).toEqual([4, 2]);
    expect(await numbers("&status=success")).toEqual([3]);
    expect(await numbers("&status=failure&base=release")).toEqual([4]);
    expect(await numbers("&status=pending")).toEqual([]);
    expect(await numbers("&comments=4..")).toEqual([3, 1]);
    expect(await numbers("&comments=1..4")).toEqual([2, 1]);
    expect(await numbers("&updated=.." + String(T0 + 3))).toEqual([2, 1]);
    // Counted only when asked, and only on a first page; the stranger's count is what they see.
    expect((await answer("")).total).toBeUndefined();
    expect(await answer("&count=1&limit=1")).toEqual({
      numbers: [4],
      total: { count: 4, capped: false },
    });
    expect((await answer("&count=1&comments=..1")).total).toEqual({
      count: 2,
      capped: false,
    });
    expect((await answer("&count=1", "stranger")).total).toEqual({
      count: 0,
      capped: false,
    });
    const next = reviewsOf(
      await ok(t, "GET", "/reviews?state=all&count=1&limit=1", as("member")),
    ).cursor;
    expect(
      (await answer("&count=1&cursor=" + encodeURIComponent(String(next))))
        .total,
    ).toBeUndefined();
    // A value that isn't one is the caller's contract broken.
    for (const bad of [
      "&authorId=x",
      "&merged=yes",
      "&review=required",
      "&status=passing",
      "&comments=5..2",
      "&updated=..",
      "&count=2",
    ])
      expect(
        (await call(t, "GET", "/reviews?state=all" + bad, as("member"))).status,
      ).toBe(400);
  });

  it("tells a narrowed token or grant of an issue or pull request only by its permission, in the page, the count and the words", async () => {
    const t = tenantName("org");
    const pull: Reviews.Pull = {
      baseRef: "main",
      draft: false,
      reviewState: "none",
      mergeable: "clean",
      waitingOn: { kind: "reviewers", accounts: [A.member] },
      failingRequired: [],
      failingUrls: [],
      checks: null,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      revision: 1,
      verdicts: [],
    };
    const said = (
      e: Ingest.StreamEvent,
      text: Reviews.Text,
    ): Ingest.StreamEvent => (e.type === "review/upsert" ? { ...e, text } : e);
    // The issue says it in its body; the pull request in a comment.
    await deliver(t, orgStream, [
      said(review(2, 1, { kind: "issue", authorId: A.member }), {
        body: "zanzibar",
        comments: "",
      }),
      said(review(3, 2, { pull, authorId: A.member }), {
        body: "",
        comments: "zanzibar",
      }),
    ]);
    type Scopes = Readonly<Record<string, "read" | "write">>;
    const token = (scopes: Scopes): Principal => ({
      ...principal("member"),
      token: {
        id: "t1",
        scopes,
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    });
    const read = async (by: Principal, path: string) => {
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        {
          headers: {
            Authorization:
              "Bearer " +
              (await testSeal({
                iss: "auth",
                key: TEST_KEYS.authPrivate,
                sub: by,
              })),
          },
        },
      );
      expect(res.status).toBe(200);
      const v: unknown = await res.json();
      const of = (k: string): unknown =>
        typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
      return {
        numbers: reviewsOf(v).reviews.map((r) => r.number),
        total: of("total"),
        withheld: of("withheld"),
      };
    };
    const none = {
      numbers: [],
      total: { count: 0, capped: false },
      withheld: ["issues", "pull_requests"],
    };
    const bare = token({ metadata: "read" });
    for (const [base, issue] of [
      ["/reviews?", "&kind=issue"],
      ["/feed/pull?kind=reviews&", "&reviewKind=issue"],
    ] as const) {
      const all = base + "state=all&count=1";
      expect(await read(bare, all)).toEqual(none);
      // A word only in the conversation tells nothing either.
      expect(await read(bare, all + "&q=zanzibar")).toEqual(none);
      expect(await read(bare, all + "&filter=authored")).toEqual(none);
      expect(await read(bare, all + issue)).toEqual({
        ...none,
        withheld: ["issues"],
      });
      const issues = token({ issues: "read" });
      expect(await read(issues, all + "&q=zanzibar")).toEqual({
        numbers: [1],
        total: { count: 1, capped: false },
        withheld: ["pull_requests"],
      });
      expect(await read(issues, all + issue)).toMatchObject({
        numbers: [1],
        withheld: undefined,
      });
      expect(
        (await read(token({ pull_requests: "write" }), all)).numbers,
      ).toEqual([2]);
      // The person themselves is narrowed by nothing.
      expect(await read(principal("member"), all + "&q=zanzibar")).toEqual({
        numbers: [2, 1],
        total: { count: 2, capped: false },
        withheld: undefined,
      });
      // in:title: a word in the conversation alone isn't in a title; in:body and in:comments
      // find it where it was said (#585).
      const within = async (where: string) =>
        (await read(principal("member"), all + "&q=zanzibar&in=" + where))
          .numbers;
      expect(await within("title")).toEqual([]);
      expect(await within("body")).toEqual([1]);
      expect(await within("comments")).toEqual([2]);
      expect(await within("title,comments")).toEqual([2]);
      expect(await within("body,comments")).toEqual([2, 1]);
    }
    expect(
      await read(token({ issues: "read" }), "/feed/pull?kind=waiting"),
    ).toMatchObject({ numbers: [], withheld: ["pull_requests"] });

    const search = "/reviews?state=all&count=1&q=zanzibar";
    expect((await read(principal("orgAgent"), search)).numbers).toEqual([2, 1]);
    // A public repository's are anyone's, whatever the token holds.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET visibility = 'public' WHERE repo_id = ?",
          REPOS.orgRepo,
        );
      },
    );
    for (const by of [bare, principal("orgAgent")])
      expect(await read(by, search)).toMatchObject({
        numbers: [2, 1],
        total: { count: 2, capped: false },
      });
    expect(
      (await read(bare, search + "&repoId=" + String(REPOS.orgRepo))).withheld,
    ).toBeUndefined();
  });

  it("narrows by who an entry involves: assigned, asked to review, mentioned, commented, ever", async () => {
    const t = tenantName("org");
    const added = (
      e: Ingest.StreamEvent,
      mentioned: readonly number[],
      commenter: number | null,
    ): Ingest.StreamEvent =>
      e.type === "review/upsert"
        ? { ...e, added: { mentioned, commenter } }
        : e;
    await deliver(t, orgStream, [
      review(2, 1, {
        kind: "issue",
        involved: [A.member],
        assignees: [A.member],
      }),
      review(3, 2, {
        authorId: A.member,
        involved: [A.person],
        requested: [A.person],
      }),
      // A comment on #2: its author and its mentions join, and stay.
      added(
        review(4, 2, {
          authorId: A.member,
          involved: [A.person],
          requested: [A.person],
          comments: 1,
        }),
        [A.stranger],
        A.member,
      ),
    ]);
    const numbers = async (q: string, who: Account = "person") =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + q, as(who)),
      ).reviews.map((r) => r.number);
    expect(await numbers("&involvedId=" + String(A.member))).toEqual([1]);
    expect(await numbers("&requestedId=" + String(A.person))).toEqual([2]);
    expect(await numbers("&mentionedId=" + String(A.stranger))).toEqual([2]);
    expect(await numbers("&commenterId=" + String(A.member))).toEqual([2]);
    expect(await numbers("&involvesId=" + String(A.member))).toEqual([2, 1]);
    // A reader's own "involved" list: assigned or asked to review.
    expect(await numbers("&filter=involved")).toEqual([2]);
    // #1 unassigned, #2's reviewer request withdrawn by a later update without a comment: the whole
    // lists are replaced, what only grows stays.
    await deliver(t, orgStream, [
      review(5, 1, { kind: "issue" }),
      review(6, 2, { authorId: A.member, comments: 1 }),
    ]);
    expect(await numbers("&involvedId=" + String(A.member))).toEqual([]);
    expect(await numbers("&noAssignee=true")).toEqual([2, 1]);
    expect(await numbers("&requestedId=" + String(A.person))).toEqual([]);
    expect(await numbers("&mentionedId=" + String(A.stranger))).toEqual([2]);
    expect(await numbers("&commenterId=" + String(A.member))).toEqual([2]);
    // involves: is the author too.
    expect(await numbers("&involvesId=" + String(A.person))).toEqual([1]);
    // user: and org: the repository's owner (orgRepo is the org's).
    expect(await numbers("&ownerId=" + String(A.org))).toEqual([2, 1]);
    expect(await numbers("&ownerId=" + String(A.person))).toEqual([]);
    for (const bad of ["&requestedId=x", "&noAssignee=yes", "&ownerId=0"])
      expect(
        (await call(t, "GET", "/reviews?state=all" + bad, as("person"))).status,
      ).toBe(400);
  });

  it("narrows by milestone as it's titled now, and has a deleted one's entries in none until it's restored", async () => {
    const t = tenantName("org");
    const milestone = (
      seq: number,
      number: number,
      title: string,
      deleted = false,
    ): Ingest.StreamEvent => ({
      type: "repo/milestone",
      seq,
      at: T0 + seq,
      repoId: REPOS.orgRepo,
      milestone: { number, title, deleted },
    });
    const numbers = async (q: string) =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + q, as("person")),
      ).reviews.map((r) => r.number);
    await deliver(t, orgStream, [
      milestone(2, 1, "v1.0"),
      milestone(3, 2, "Next up"),
      review(4, 1, { kind: "issue", milestone: 1 }),
      review(5, 2, { milestone: 2 }),
      review(6, 3, {}),
    ]);
    expect(await numbers("&milestone=V1.0")).toEqual([1]);
    expect(await numbers("&milestone=next%20up")).toEqual([2]);
    expect(await numbers("&milestone=v2")).toEqual([]);
    expect(await numbers("&noMilestone=true")).toEqual([3]);
    await deliver(t, orgStream, [
      milestone(7, 1, "v1.1"),
      milestone(8, 2, "Next up", true),
    ]);
    expect(await numbers("&milestone=v1.0")).toEqual([]);
    expect(await numbers("&milestone=v1.1")).toEqual([1]);
    expect(await numbers("&milestone=next%20up")).toEqual([]);
    expect(await numbers("&noMilestone=true")).toEqual([3, 2]);
    await deliver(t, orgStream, [
      milestone(9, 2, "Next up"),
      review(10, 1, { kind: "issue", milestone: null }),
    ]);
    expect(await numbers("&milestone=next%20up")).toEqual([2]);
    expect(await numbers("&noMilestone=true")).toEqual([1, 3]);
    for (const bad of ["&milestone=", "&noMilestone=1"])
      expect(
        (await call(t, "GET", "/reviews?state=all" + bad, as("person"))).status,
        bad,
      ).toBe(400);
  });

  it("narrows by label (any of a group, every group, none) and lists labels as they're named now", async () => {
    const t = tenantName("org");
    const label = (
      seq: number,
      labelId: number,
      name: string,
      deleted = false,
    ): Ingest.StreamEvent => ({
      type: "repo/label",
      seq,
      at: T0 + seq,
      repoId: REPOS.orgRepo,
      label: { labelId, name, color: "d73a4a", deleted },
    });
    await deliver(t, orgStream, [
      label(2, 1, "Bug"),
      label(3, 2, "good first issue"),
      review(4, 1, { kind: "issue", labelIds: [1, 2] }),
      review(5, 2, { labelIds: [2] }),
      review(6, 3, {}),
    ]);
    const labels = (groups: string[][]): string =>
      "&labels=" + encodeURIComponent(JSON.stringify(groups));
    const numbers = async (q: string) =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + q, as("person")),
      ).reviews.map((r) => r.number);
    expect(await numbers(labels([["bug"]]))).toEqual([1]);
    expect(await numbers(labels([["bug", "Good First Issue"]]))).toEqual([
      2, 1,
    ]);
    expect(await numbers(labels([["bug"], ["good first issue"]]))).toEqual([1]);
    expect(await numbers("&noLabel=true")).toEqual([3]);
    const without = (groups: string[][]): string =>
      labels(groups).replace("labels", "notLabels");
    expect(await numbers(without([["bug"]]))).toEqual([3, 2]);
    expect(await numbers(without([["bug", "good first issue"]]))).toEqual([3]);
    expect(
      await numbers(labels([["good first issue"]]) + without([["bug"]])),
    ).toEqual([2]);
    const listed = reviewsOf(
      await ok(t, "GET", "/reviews?state=all", as("person")),
    ).reviews.map((r) => [r.number, r.labels.map((l) => l.name)]);
    expect(listed).toEqual([
      [3, []],
      [2, ["good first issue"]],
      [1, ["Bug", "good first issue"]],
    ]);
    // A rename is one event, and every entry carrying the label follows it; a deleted label is
    // hidden everywhere, and a restore shows it again, though no entry was sent.
    await deliver(t, orgStream, [
      label(7, 1, "Defect"),
      label(8, 2, "good first issue", true),
    ]);
    expect(await numbers(labels([["bug"]]))).toEqual([]);
    expect(await numbers(labels([["defect"]]))).toEqual([1]);
    expect(await numbers(labels([["good first issue"]]))).toEqual([]);
    expect(await numbers("&noLabel=true")).toEqual([3, 2]);
    // An update while it's deleted doesn't take the label off; the restore brings it back.
    await deliver(t, orgStream, [
      review(9, 2, { labelIds: [] }),
      label(10, 2, "good first issue"),
    ]);
    expect(await numbers(labels([["good first issue"]]))).toEqual([2, 1]);
    for (const bad of [
      "&labels=x",
      "&labels=" + encodeURIComponent("[[]]"),
      "&labels=" +
        encodeURIComponent(
          '[["a"],["b"],["c"],["d"],["e"],["f"],["g"],["h"],["i"],["j"],["k"]]',
        ),
      "&noLabel=1",
    ])
      expect(
        (await call(t, "GET", "/reviews?state=all" + bad, as("person"))).status,
      ).toBe(400);
  });

  it("narrows by parent-issue:, type:, and has:/no: parent-issue, type and sub-issues, as the org names its types now", async () => {
    const t = tenantName("org");
    // The org's types as it starts: Task 1, Bug 2, Feature 3.
    await deliver(t, orgStream, [
      review(2, 1, { kind: "issue", typeId: 2 }),
      review(3, 2, { kind: "issue", parent: 1, typeId: 1 }),
      review(4, 3, { kind: "issue", parent: 1 }),
      review(5, 4, { kind: "issue" }),
    ]);
    const numbers = async (q: string) =>
      reviewsOf(
        await ok(t, "GET", "/reviews?state=all" + q, as("person")),
      ).reviews.map((r) => r.number);
    expect(await numbers("&parent=1")).toEqual([3, 2]);
    expect(await numbers("&type=bug")).toEqual([1]);
    expect(await numbers("&parent=1&type=Task")).toEqual([2]);
    // has: and no: parent-issue, type and sub-issues.
    expect(await numbers("&hasParent=true")).toEqual([3, 2]);
    expect(await numbers("&hasParent=false")).toEqual([4, 1]);
    expect(await numbers("&subIssues=true")).toEqual([1]);
    expect(await numbers("&subIssues=false")).toEqual([4, 3, 2]);
    expect(await numbers("&typed=true")).toEqual([2, 1]);
    expect(await numbers("&typed=false")).toEqual([4, 3]);
    // A rename is the org's one row: search follows it.
    await ok(t, "PUT", "/issue-types/2", as("person"), {
      name: "Defect",
      is_enabled: true,
    });
    expect(await numbers("&type=bug")).toEqual([]);
    expect(await numbers("&type=defect")).toEqual([1]);
    // A type the org deletes is none.
    await ok(t, "DELETE", "/issue-types/1", as("person"));
    expect(await numbers("&typed=false")).toEqual([4, 3, 2]);
    expect(
      (await call(t, "GET", "/reviews?state=all&type=", as("person"))).status,
    ).toBe(400);
  });

  it("narrows by created, closed and merged times, and places each queued pull in its base's queue", async () => {
    const t = tenantName("org");
    const queue = (
      base: string,
      seq: number,
      state: Reviews.Queue["state"] = "queued",
    ): Reviews.Queue => ({ base, seq, state, enqueuedAt: T0 + seq });
    await deliver(t, orgStream, [
      review(2, 1, { kind: "issue", createdAt: T0 - 300 }),
      review(3, 2, {
        state: "merged",
        createdAt: T0 - 200,
        closedAt: T0 - 50,
        mergedAt: T0 - 50,
      }),
      review(4, 3, {
        createdAt: T0 - 100,
        queue: queue("main", 5, "building"),
      }),
      review(5, 4, { createdAt: T0 - 90, queue: queue("main", 9) }),
      review(6, 5, { createdAt: T0 - 80, queue: queue("dev", 7) }),
    ]);
    const listed = async (q: string) =>
      reviewsOf(await ok(t, "GET", "/reviews?state=all" + q, as("person")))
        .reviews;
    const numbers = async (q: string) => (await listed(q)).map((r) => r.number);
    expect(await numbers("&created=" + String(T0 - 250) + "..")).toEqual([
      5, 4, 3, 2,
    ]);
    expect(await numbers("&created=.." + String(T0 - 100))).toEqual([3, 2, 1]);
    expect(await numbers("&closed=" + String(T0 - 60) + "..")).toEqual([2]);
    expect(await numbers("&mergedAt=.." + String(T0))).toEqual([2]);
    const all = await listed("");
    expect(
      all.map((r) => [r.number, r.queue?.position, r.queue?.state]),
    ).toEqual([
      [5, 1, "queued"],
      [4, 2, "queued"],
      [3, 1, "building"],
      [2, undefined, undefined],
      [1, undefined, undefined],
    ]);
    expect(all.find((r) => r.number === 2)).toMatchObject({
      createdAt: T0 - 200,
      closedAt: T0 - 50,
      mergedAt: T0 - 50,
      queue: null,
    });
    // #3 leaves the queue: the one behind it moves up with nothing sent for it.
    await deliver(t, orgStream, [review(7, 3, { createdAt: T0 - 100 })]);
    expect(
      (await listed("")).map((r) => [r.number, r.queue?.position ?? null]),
    ).toEqual([
      [3, null],
      [5, 1],
      [4, 1],
      [2, null],
      [1, null],
    ]);
    expect(
      (await call(t, "GET", "/reviews?state=all&created=x", as("person")))
        .status,
    ).toBe(400);
  });

  it("lists only pull requests or only issues, with a pull's own state, the reader's verdict and role", async () => {
    const t = tenantName("org");
    const pull: Reviews.Pull = {
      baseRef: "main",
      draft: true,
      reviewState: "changes_requested",
      mergeable: "conflicting",
      waitingOn: { kind: "author", accounts: [A.person] },
      failingRequired: [],
      failingUrls: [],
      checks: null,
      additions: 12,
      deletions: 3,
      changedFiles: 2,
      revision: 2,
      verdicts: [
        { accountId: A.member, state: "changes_requested", revision: 2 },
        { accountId: A.person, state: "approved", revision: 1 },
      ],
    };
    await deliver(t, orgStream, [
      review(2, 1, { kind: "issue", comments: 4 }),
      review(3, 2, { pull, comments: 1 }),
    ]);
    const pulls = reviewsOf(
      await ok(t, "GET", "/reviews?kind=pull", as("member")),
    );
    // A reader sees their own verdict, not everyone's.
    const { verdicts: _all, ...listed } = pull;
    expect(pulls.reviews).toEqual([
      expect.objectContaining({
        number: 2,
        kind: "pull",
        comments: 1,
        pull: {
          ...listed,
          myVerdict: { state: "changes_requested", current: true },
        },
        role: "read",
      }),
    ]);
    const asPerson = reviewsOf(
      await ok(t, "GET", "/reviews?kind=pull", as("person")),
    );
    expect(asPerson.reviews[0]?.pull?.myVerdict).toEqual({
      state: "approved",
      current: false,
    });
    const asStranger = reviewsOf(
      await ok(t, "GET", "/reviews?kind=pull&filter=all", as("stranger")),
    );
    expect(asStranger.reviews.map((r) => r.pull?.myVerdict ?? null)).toEqual(
      asStranger.reviews.map(() => null),
    );
    // A later entry carries 30 other reviewers' verdicts and a new revision: member's, given
    // earlier, is still found, and no longer current.
    await deliver(t, orgStream, [
      review(4, 2, {
        pull: {
          ...pull,
          revision: 3,
          verdicts: Array.from({ length: 30 }, (_, i) => ({
            accountId: 700_000 + i,
            state: "approved" as const,
            revision: 3,
          })),
        },
        comments: 1,
      }),
    ]);
    const later = reviewsOf(
      await ok(t, "GET", "/reviews?kind=pull", as("member")),
    );
    expect(later.reviews[0]?.pull?.myVerdict).toEqual({
      state: "changes_requested",
      current: false,
    });
    const issues = reviewsOf(
      await ok(t, "GET", "/reviews?kind=issue", as("member")),
    );
    expect(issues.reviews).toEqual([
      expect.objectContaining({
        number: 1,
        kind: "issue",
        comments: 4,
        pull: null,
      }),
    ]);
    // The merge's pull narrows to one repository the same way.
    const inRepo = async (repoId: number): Promise<number[]> =>
      reviewsOf(
        await ok(
          t,
          "GET",
          "/feed/pull?kind=reviews&filter=all&repoId=" + String(repoId),
          as("member"),
        ),
      ).reviews.map((r) => r.number);
    expect(await inRepo(REPOS.orgRepo)).toEqual([2, 1]);
    expect(await inRepo(REPOS.orgRepo + 999)).toEqual([]);
    expect(
      (await call(t, "GET", "/reviews?kind=epic", as("member"))).status,
    ).toBe(400);
  });

  it("searches titles: every word, as the index follows each write, with FTS syntax only text", async () => {
    const t = tenantName("org");
    await deliver(t, orgStream, [
      review(2, 1, { kind: "issue", title: "Login fails on Safari" }),
      review(3, 2, { title: "Fix login redirect" }),
      review(4, 3, { title: "Faster merges", state: "closed" }),
    ]);
    const found = async (q: string, state = "all"): Promise<number[]> =>
      reviewsOf(
        await ok(
          t,
          "GET",
          "/reviews?filter=all&state=" + state + "&q=" + encodeURIComponent(q),
          as("member"),
        ),
      ).reviews.map((r) => r.number);
    expect(await found("login")).toEqual([2, 1]);
    expect(await found("LOGIN safari")).toEqual([1]);
    expect(await found("login", "open")).toEqual([2, 1]);
    expect(await found("merges", "open")).toEqual([]);
    expect(await found('"( login* OR')).toEqual([]);
    // Blank searches nothing: the list as it is.
    expect(await found("   ")).toEqual([3, 2, 1]);
    // A retitle moves the entry's index entry with it; an older delivery leaves both alone.
    await deliver(t, orgStream, [
      review(5, 2, { title: "Redirect after sign-in" }),
      review(6, 1, { title: "Stale", updatedAt: T0 }),
    ]);
    expect(await found("login")).toEqual([1]);
    expect(await found("redirect")).toEqual([2]);
    expect(await found("stale")).toEqual([]);
    await deliver(t, orgStream, [
      {
        type: "review/removed",
        seq: 7,
        at: T0 + 7,
        repoId: REPOS.orgRepo,
        number: 1,
        purged: false,
      },
    ]);
    expect(await found("login")).toEqual([]);
    // The merge's pull searches the same way.
    expect(
      reviewsOf(
        await ok(
          t,
          "GET",
          "/feed/pull?kind=reviews&filter=all&state=all&q=redirect",
          as("member"),
        ),
      ).reviews.map((r) => r.number),
    ).toEqual([2]);
  });

  it("keeps each wiki page its repository streams, its words replaced by a rewrite and gone with the page or the repository", async () => {
    const t = tenantName("org");
    const page = (
      seq: number,
      path: string,
      title: string,
      text: string,
    ): Ingest.WikiPageEvent => ({
      type: "wiki/page",
      seq,
      at: T0 + seq,
      repoId: REPOS.orgRepo,
      path,
      title,
      text,
      updatedAt: null,
      updatedBy: null,
    });
    const found = (q: string): Promise<string[]> =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ path: string }>(
              "SELECT w.path FROM wiki_words f JOIN wiki_text w ON w.id = f.rowid " +
                "WHERE wiki_words MATCH ? ORDER BY w.path",
              q,
            )
            .toArray()
            .map((r) => r.path),
      );
    await deliver(t, orgStream, [
      page(2, "Home.md", "Home", "Deploying the site"),
      page(3, "Ops/Backups.md", "Backups", "Restore a backup by hand"),
    ]);
    expect(await found("backup")).toEqual(["Ops/Backups.md"]);
    // Words as typed: one wiki's own search finds forms, this doesn't.
    expect(await found("deploy")).toEqual([]);
    expect(await found("deploying")).toEqual(["Home.md"]);
    // A rewrite replaces the page's words; a removal takes them.
    await deliver(t, orgStream, [
      page(4, "Home.md", "Home", "Releasing the site"),
      {
        type: "wiki/page-removed",
        seq: 5,
        at: T0 + 5,
        repoId: REPOS.orgRepo,
        path: "Ops/Backups.md",
      },
    ]);
    expect(await found("deploying")).toEqual([]);
    expect(await found("releasing")).toEqual(["Home.md"]);
    expect(await found("backup")).toEqual([]);
    // The repository leaving takes its wiki's pages.
    await deliver(t, orgStream, [
      {
        type: "repo/removed",
        seq: 6,
        at: T0 + 6,
        repoId: REPOS.orgRepo,
        why: "repository-purged",
        cause: null,
      },
    ]);
    expect(await found("releasing")).toEqual([]);
    expect(
      await runInDurableObject(
        env.TenantDomain.getByName(t),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql.exec("SELECT 1 FROM wiki_text").toArray().length,
      ),
    ).toBe(0);
  });

  it("lists open pull requests the longest waiting first; a wait restarts only when whom it waits on changes", async () => {
    const t = tenantName("org");
    const pull = (
      kind: Reviews.Pull["waitingOn"]["kind"],
      accounts: number[],
    ): Reviews.Pull => ({
      baseRef: "main",
      draft: false,
      reviewState: "none",
      mergeable: "clean",
      waitingOn: { kind, accounts },
      failingRequired: [],
      failingUrls: [],
      checks: null,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      revision: 1,
      verdicts: [],
    });
    await deliver(t, orgStream, [
      review(2, 1, { pull: pull("reviewers", [A.member]) }),
      review(3, 2, { pull: pull("reviewers", [A.member]) }),
      review(4, 3, { pull: pull("author", [A.person]) }),
      review(5, 4, { kind: "issue" }),
      // Pull 1 changes again but still waits on member: its wait goes on from seq 2.
      review(6, 1, { pull: pull("reviewers", [A.member]), comments: 3 }),
      // Pull 2 now waits on its author: its wait restarts at seq 7.
      review(7, 2, { pull: pull("author", [A.person]) }),
    ]);
    const waiting = async (
      path: string,
    ): Promise<{
      numbers: number[];
      since: (number | null)[];
      cursor: string | null;
    }> => {
      const a = reviewsOf(await ok(t, "GET", path, as("member")));
      return {
        numbers: a.reviews.map((r) => r.number),
        since: a.reviews.map((r) => r.waitingSince),
        cursor: a.cursor,
      };
    };
    const all = await waiting("/reviews?sort=waiting");
    expect(all.numbers).toEqual([1, 3, 2]);
    expect(all.since).toEqual([T0 + 2, T0 + 4, T0 + 7]);
    // A page at a time, in the same order; an update-order cursor isn't one of its.
    const first = await waiting("/reviews?sort=waiting&limit=2");
    expect(first.numbers).toEqual([1, 3]);
    const rest = await waiting(
      "/reviews?sort=waiting&limit=2&cursor=" +
        encodeURIComponent(String(first.cursor)),
    );
    expect(rest.numbers).toEqual([2]);
    const wrong = await call(
      t,
      "GET",
      "/reviews?sort=waiting&cursor=" + encodeURIComponent(String(T0) + ".1.1"),
      as("member"),
    );
    expect(wrong.status).toBe(400);
    await wrong.text();
    // The merge's pull reads the same order.
    expect(
      reviewsOf(
        await ok(t, "GET", "/feed/pull?kind=waiting&filter=all", as("member")),
      ).reviews.map((r) => r.number),
    ).toEqual([1, 3, 2]);
  });

  it("lists a search's matches in the order it asks, a page at a time", async () => {
    const t = tenantName("org");
    await deliver(t, orgStream, [
      review(2, 1, { kind: "issue" }),
      review(3, 2, { kind: "issue" }),
      review(4, 3, { kind: "issue" }),
      // Updated last, and still the first created.
      review(5, 1, { kind: "issue" }),
    ]);
    const path = "/reviews?state=all&limit=2";
    const one = "&repoId=" + String(REPOS.orgRepo);
    const numbers = async (q: string): Promise<number[]> => {
      const seen: number[] = [];
      let cursor: string | null = null;
      do {
        const at: string =
          cursor === null ? "" : "&cursor=" + encodeURIComponent(cursor);
        const a = reviewsOf(await ok(t, "GET", path + q + at, as("member")));
        seen.push(...a.reviews.map((r) => r.number));
        cursor = a.cursor;
      } while (cursor !== null && seen.length < 10);
      return seen;
    };
    expect(await numbers(one)).toEqual([1, 3, 2]);
    expect(await numbers(one + "&order=updated-asc")).toEqual([2, 3, 1]);
    expect(await numbers("&order=updated-asc")).toEqual([2, 3, 1]);
    expect(await numbers(one + "&order=created-asc")).toEqual([1, 2, 3]);
    expect(await numbers(one + "&order=created-desc")).toEqual([3, 2, 1]);
    // Created is one repository's; another order's cursor, or no order at all, is refused.
    for (const bad of [
      "&order=created-asc",
      "&order=comments",
      one + "&order=created-asc&cursor=updated-asc.1.1.1",
    ]) {
      const r = await call(t, "GET", path + bad, as("member"));
      expect(r.status, bad).toBe(400);
      await r.text();
    }
  });

  it("lists one person's open pull requests from their own rows, longest waiting or newest first, reading as many rows however many others are open", async () => {
    const t = tenantName("org");
    const waitsOn = (accounts: number[]): Partial<Reviews.Entry> => ({
      pull: {
        baseRef: "main",
        draft: false,
        reviewState: "none",
        mergeable: "clean",
        waitingOn: { kind: "reviewers", accounts },
        failingRequired: [],
        failingUrls: [],
        checks: null,
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        revision: 1,
        verdicts: [],
      },
    });
    const others = (from: number): Ingest.StreamEvent[] =>
      Array.from({ length: 60 }, (_, i) =>
        review(from + i, from + i, {
          requested: [A.member],
          ...waitsOn([A.member]),
        }),
      );
    await deliver(t, orgStream, [
      // The stream's first seq is the world's.
      review(2, 1, { requested: [A.person], ...waitsOn([A.person]) }),
      review(3, 2, { requested: [A.person], ...waitsOn([A.person]) }),
      ((e: Ingest.StreamEvent): Ingest.StreamEvent =>
        e.type === "review/upsert"
          ? { ...e, added: { mentioned: [A.person], commenter: null } }
          : e)(review(4, 3, waitsOn([A.member]))),
      ...others(100),
    ]);
    const numbers = async (narrow: string) =>
      reviewsOf(
        await ok(t, "GET", "/reviews?sort=waiting" + narrow, as("person")),
      ).reviews.map((r) => r.number);
    const requested = "&requestedId=" + String(A.person);
    expect(await numbers(requested)).toEqual([1, 2]);
    expect(await numbers("&mentionedId=" + String(A.person))).toEqual([3]);
    // #1 now waits on someone else, so its wait restarts; #2 closes and leaves the list.
    await deliver(t, orgStream, [
      review(200, 1, { requested: [A.person], ...waitsOn([A.member]) }),
      review(201, 2, { requested: [A.person], state: "closed" }),
    ]);
    expect(await numbers(requested)).toEqual([1]);
    await deliver(t, orgStream, [
      review(202, 2, { requested: [A.person], ...waitsOn([A.person]) }),
    ]);
    // Reopened, #2 waits from then: after #1's restart.
    expect(await numbers(requested)).toEqual([1, 2]);

    const read = (
      sort: "waiting" | "updated",
      limit = 30,
      cursor: string | null = null,
    ) =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (tenant: TenantDomain) => {
          const context = tenant.initContext(directoryReads(env.directory));
          if (context === undefined) throw new Error("no Tenant");
          const exec = context.sql.exec.bind(context.sql);
          const cursors: ReturnType<SqlStorage["exec"]>[] = [];
          Object.defineProperty(context.sql, "exec", {
            configurable: true,
            value: (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            },
          });
          const page = ReviewsOps.list(
            context,
            { kind: "all" },
            {
              filter: "all",
              state: "open",
              repoId: null,
              kind: "pull",
              q: null,
              sort,
              narrow: { requestedId: A.person },
              cursor,
              limit,
            },
          );
          Reflect.deleteProperty(context.sql, "exec");
          return {
            numbers: page.reviews.map((r) => r.number),
            read: cursors.reduce((n, c) => n + c.rowsRead, 0),
            cursor: page.cursor,
            incomplete: page.incomplete === true,
          };
        },
      );
    const few = await read("waiting");
    expect(few.numbers).toEqual([1, 2]);
    // Newest update first: #2 reopened last.
    const newest = await read("updated");
    expect(newest.numbers).toEqual([2, 1]);
    await deliver(t, orgStream, others(300));
    expect(await read("waiting")).toEqual(few);
    expect(await read("updated")).toEqual(newest);
    // The route's declared 60 holds for these pages. Rows read, with 60 or 360 others open: the
    // longest waiting 10 either way; the newest first 14 either way, where walking the Tenant's
    // open pull requests read 135 and 255.
    expect(few.read).toBeLessThanOrEqual(60);
    expect(newest.read).toBeLessThanOrEqual(60);
    expect(newest).toMatchObject({ cursor: null, incomplete: false });
    // A page at a time, from the last row's place.
    const first = await read("updated", 1);
    expect(first.numbers).toEqual([2]);
    const second = await read("updated", 1, first.cursor);
    expect(second).toMatchObject({ numbers: [1], cursor: null });
    // Past the cap, the list says it's incomplete and goes on from where it stopped.
    const capped = await runInDurableObject(
      env.TenantDomain.getByName(t),
      (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        return ReviewsSql.personUpdated(context.sql, {
          state: "open",
          repoId: null,
          kind: "pull",
          authorId: null,
          involvedId: null,
          match: null,
          narrow: { requestedId: A.person },
          closed: [],
          within: null,
          after: null,
          cap: 1,
        });
      },
    );
    expect(capped?.keys.length).toBe(1);
    expect(capped?.capped).toBe(true);
  });

  it("pages one repository's issues or pull requests reading the same rows however deep the page, however many match and however busy its neighbors, and counts them at about a row each", async () => {
    const t = tenantName("org");
    /** Run `fn` on the Tenant, with the rows its statements read and wrote. */
    const measured = <T>(fn: (context: Tenant.Context) => T) =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (tenant: TenantDomain) => {
          const context = tenant.initContext(directoryReads(env.directory));
          if (context === undefined) throw new Error("no Tenant");
          const exec = context.sql.exec.bind(context.sql);
          const cursors: ReturnType<SqlStorage["exec"]>[] = [];
          Object.defineProperty(context.sql, "exec", {
            configurable: true,
            value: (query: string, ...bindings: unknown[]) => {
              const cursor = exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            },
          });
          try {
            const value = fn(context);
            return {
              value,
              read: cursors.reduce((n, c) => n + c.rowsRead, 0),
              written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
            };
          } finally {
            Reflect.deleteProperty(context.sql, "exec");
          }
        },
      );
    const page = (
      kind: Reviews.Entry["kind"] | null,
      cursor: string | null = null,
      count = false,
    ) =>
      measured((context) =>
        ReviewsOps.list(
          context,
          { kind: "all" },
          {
            filter: "all",
            state: "all",
            repoId: REPOS.orgRepo,
            kind,
            q: null,
            cursor,
            limit: 10,
            narrow: { count },
          },
        ),
      );
    /** Every page: the numbers in order, and the dearest page's rows. */
    const walk = async (kind: Reviews.Entry["kind"] | null) => {
      const numbers: number[] = [];
      let most = 0;
      let cursor: string | null = null;
      do {
        const p: Awaited<ReturnType<typeof page>> = await page(kind, cursor);
        numbers.push(...p.value.reviews.map((r) => r.number));
        most = Math.max(most, p.read);
        cursor = p.value.cursor;
      } while (cursor !== null);
      return { numbers, most };
    };
    const entries = (from: number): Ingest.StreamEvent[] =>
      Array.from({ length: 100 }, (_, i) =>
        review(from + i, from + i, {
          kind: i % 2 === 0 ? "pull" : "issue",
          // Four to an update time, so pages are cut within ties too.
          updatedAt: T0 + from + Math.floor(i / 4),
        }),
      );
    await deliver(t, orgStream, entries(2));
    const few = { pulls: await walk("pull"), both: await walk(null) };
    const fewCounted = await page("pull", null, true);
    await deliver(t, orgStream, entries(102));
    await deliver(t, orgStream, entries(202));
    // Another repository of the same owner, with 2,000 pull requests updated since.
    await measured(({ sql }) =>
      sql
        .exec(
          "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000) " +
            "SELECT ?, x, 'pull', 'open', 'Busy', 1, '[]', ? + x FROM c",
          REPOS.orgRepo + 999_000,
          T0 + 10_000,
        )
        .toArray(),
    );
    const many = { pulls: await walk("pull"), both: await walk(null) };
    const manyCounted = await page("pull", null, true);
    expect(few.pulls.numbers.length).toBe(50);
    expect(many.pulls.numbers.length).toBe(150);
    // Each once, the newest update first and the higher number where they tie, both kinds in one order.
    for (const { numbers } of [many.pulls, many.both])
      expect(numbers).toEqual([...new Set(numbers)].sort((a, b) => b - a));
    expect(many.both.numbers.length).toBe(300);
    expect(many.pulls.most).toBe(few.pulls.most);
    expect(many.both.most).toBeLessThanOrEqual(few.both.most + 2);
    expect(fewCounted.value.total?.count).toBe(50);
    expect(manyCounted.value.total?.count).toBe(150);
    expect(manyCounted.read - fewCounted.read).toBeLessThanOrEqual(110);
  });

  it("reads a page of both kinds in a few rows an entry when only one of them matches the filter, or few entries do", async () => {
    const reads = await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        sql.exec("DELETE FROM reviews");
        // Every pull request is merged and account 1's, every issue open and account 2's.
        sql.exec(
          "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000) " +
            "SELECT ?, x, CASE x % 2 WHEN 0 THEN 'pull' ELSE 'issue' END, CASE x % 2 WHEN 0 THEN 'merged' ELSE 'open' END, " +
            "'Entry', 1 + x % 2, '[]', ? + x FROM c",
          REPOS.orgRepo,
          T0,
        );
        sql.exec("UPDATE reviews SET state = 'closed' WHERE number = 1");
        // And account 3's three open drafts, updated before all of them.
        sql.exec(
          "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at, pull) " +
            "SELECT ?, 3000 + value, 'pull', 'open', 'Draft', 3, '[]', ?, '{\"draft\":true}' FROM json_each('[1,2,3]')",
          REPOS.orgRepo,
          T0 - 1,
        );
        const exec = sql.exec.bind(sql);
        return [REPOS.orgRepo, null].flatMap((repoId) =>
          (
            [
              { narrow: { merged: true }, found: 10 },
              { narrow: { authorId: 1 }, found: 10 },
              { narrow: { authorId: 2 }, found: 10 },
              {
                narrow: { authorId: 3, draft: true, count: true },
                state: "open",
                found: 3,
              },
              // A pull request closed without merging: never a closed issue.
              { narrow: { merged: false }, kind: "issue", found: 0, all: true },
              { narrow: { order: "updated-asc" }, found: 10 },
              { narrow: { order: "updated-asc", merged: true }, found: 10 },
              // Created is one repository's order.
              ...(repoId === null
                ? []
                : ([
                    { narrow: { order: "created-asc" }, found: 10 },
                    { narrow: { order: "created-desc" }, found: 10 },
                    {
                      narrow: { order: "created-desc", merged: true },
                      found: 10,
                    },
                  ] as const)),
            ] as const
          ).map(({ narrow, found, ...asked }) => {
            const cursors: ReturnType<SqlStorage["exec"]>[] = [];
            Object.defineProperty(sql, "exec", {
              configurable: true,
              value: (query: string, ...bindings: unknown[]) => {
                const cursor = exec(query, ...bindings);
                cursors.push(cursor);
                return cursor;
              },
            });
            try {
              const { reviews } = ReviewsOps.list(
                context,
                { kind: "all" },
                {
                  filter: "all",
                  state: "state" in asked ? asked.state : "all",
                  repoId,
                  kind: "kind" in asked ? asked.kind : null,
                  q: null,
                  cursor: null,
                  limit: 10,
                  narrow,
                },
              );
              return {
                wanted: found,
                found: reviews.length,
                // Finding none takes reading every one.
                bounded: !("all" in asked),
                read: cursors.reduce((n, c) => n + c.rowsRead, 0),
              };
            } finally {
              Reflect.deleteProperty(sql, "exec");
            }
          }),
        );
      },
    );
    for (const { wanted, found, read, bounded } of reads) {
      expect(found).toBe(wanted);
      if (bounded) expect(read).toBeLessThan(150);
    }
  });

  it("walks at most a bounded part of the order a page, however large the repository, and its cursor finds the rest", async () => {
    const out = await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        const exec = sql.exec.bind(sql);
        const sizes: Record<number, unknown> = {};
        for (const size of [1500, 6000]) {
          sql.exec("DELETE FROM reviews");
          sql.exec("DELETE FROM repo_milestones");
          // Five of them, the oldest, in a milestone: the newest first walks every other entry to reach them.
          sql.exec(
            "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at, milestone) " +
              "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) " +
              "SELECT ?, x, CASE x % 4 WHEN 0 THEN 'pull' ELSE 'issue' END, 'open', 'Entry', 1, '[]', ? + x, " +
              "CASE WHEN x <= 5 THEN 1 END FROM c",
            size,
            REPOS.orgRepo,
            T0,
          );
          sql.exec(
            "INSERT INTO repo_milestones VALUES (?, 1, 'few', 'few', 0)",
            REPOS.orgRepo,
          );
          let cursor: string | null = null;
          const pages: {
            read: number;
            listed: number;
            incomplete: boolean;
            total?: Reviews.Total | undefined;
          }[] = [];
          do {
            let a: Reviews.ReviewsAnswer;
            const counted: ReturnType<SqlStorage["exec"]>[] = [];
            try {
              Object.defineProperty(sql, "exec", {
                configurable: true,
                value: (q: string, ...b: unknown[]) => {
                  const c = exec(q, ...b);
                  counted.push(c);
                  return c;
                },
              });
              a = ReviewsOps.list(
                context,
                { kind: "all" },
                {
                  filter: "all",
                  state: "all",
                  repoId: REPOS.orgRepo,
                  kind: null,
                  q: null,
                  cursor,
                  limit: 30,
                  narrow: { milestone: "few", count: cursor === null },
                },
              );
            } finally {
              Reflect.deleteProperty(sql, "exec");
            }
            const read = counted.reduce((n, c) => n + c.rowsRead, 0);
            pages.push({
              read,
              listed: a.reviews.length,
              incomplete: a.incomplete === true,
              ...(a.total === undefined ? {} : { total: a.total }),
            });
            cursor = a.cursor;
          } while (cursor !== null && pages.length < 20);
          sizes[size] = {
            found: pages.reduce((n, p) => n + p.listed, 0),
            pages: pages.length,
            most: Math.max(...pages.map((p) => p.read)),
            first: { incomplete: pages[0]?.incomplete, total: pages[0]?.total },
            last: pages.at(-1)?.incomplete,
          };
        }
        return sizes;
      },
    );
    for (const size of [1500, 6000]) {
      expect(out[size]).toMatchObject({
        // Every match is found by following the cursor, and the last page says the list is done.
        found: 5,
        last: false,
        // The first page stops short and says so, and its count says "at least".
        first: { incomplete: true, total: { capped: true } },
      });
    }
    // A page reads as much in a repository four times the size: its walk is bounded, not the repository.
    const most = (size: number): number => (out[size] as { most: number }).most;
    expect(most(6000)).toBeLessThan(6500);
    expect(Math.abs(most(6000) - most(1500))).toBeLessThan(200);
  });

  it("reads a search's words from the entries they name when they're few, and walks a bounded part of its order when they're many", async () => {
    const out = await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        const exec = sql.exec.bind(sql);
        const lines: Record<
          string,
          {
            first: number;
            most: number;
            found: number;
            total?: Reviews.Total | undefined;
          }
        > = {};
        for (const size of [1500, 6000]) {
          sql.exec("DELETE FROM reviews");
          sql.exec("DELETE FROM reviews_words");
          sql.exec(
            "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
              "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) " +
              "SELECT ?, x, CASE x % 4 WHEN 0 THEN 'pull' ELSE 'issue' END, 'open', 'Entry', 1, '[]', ? + x FROM c",
            size,
            REPOS.orgRepo,
            T0,
          );
          // Every entry says "common", and only the five oldest say "rare".
          sql.exec(
            "INSERT INTO reviews_words (rowid, title, body, comments) " +
              "SELECT rowid, 'common' || CASE WHEN number <= 5 THEN ' rare' ELSE '' END, '', '' FROM reviews",
          );
          for (const [where, repoId] of [
            ["one", REPOS.orgRepo],
            ["across", null],
          ] as const)
            for (const words of ["rare", "common"]) {
              let cursor: string | null = null;
              const pages: number[] = [];
              let found = 0;
              let total: Reviews.Total | undefined;
              do {
                const counted: ReturnType<SqlStorage["exec"]>[] = [];
                Object.defineProperty(sql, "exec", {
                  configurable: true,
                  value: (q: string, ...b: unknown[]) => {
                    const c = exec(q, ...b);
                    counted.push(c);
                    return c;
                  },
                });
                let a: Reviews.ReviewsAnswer;
                try {
                  a = ReviewsOps.list(
                    context,
                    { kind: "all" },
                    {
                      filter: "all",
                      state: "all",
                      repoId,
                      kind: null,
                      q: words,
                      cursor,
                      limit: 30,
                      narrow: { count: cursor === null },
                    },
                  );
                } finally {
                  Reflect.deleteProperty(sql, "exec");
                }
                pages.push(counted.reduce((n, c) => n + c.rowsRead, 0));
                if (cursor === null) total = a.total;
                found += a.reviews.length;
                cursor = a.cursor;
              } while (cursor !== null && found < 60);
              lines[`${String(size)} ${where} ${words}`] = {
                first: pages[0] ?? 0,
                most: Math.max(...pages),
                found,
                total,
              };
            }
        }
        return lines;
      },
    );
    for (const size of [1500, 6000])
      for (const where of ["one", "across"]) {
        // A rare word: its five entries, counted exactly, from a few rows however large the repository.
        expect(out[`${String(size)} ${where} rare`]).toMatchObject({
          found: 5,
          total: { count: 5, capped: false },
        });
        expect(out[`${String(size)} ${where} rare`]?.most).toBeLessThan(100);
        // A common one: pages that cost the same in a repository four times the size.
        expect(out[`${String(size)} ${where} common`]?.found).toBe(60);
      }
    for (const where of ["one", "across"])
      expect(out[`6000 ${where} common`]?.most).toBe(
        out[`1500 ${where} common`]?.most,
      );
  });

  it("finds a person's few entries for author: and involves: on the first page, however large the repository (#580)", async () => {
    const out = await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        const exec = sql.exec.bind(sql);
        const lines: Record<
          string,
          { most: number; found: number; total?: Reviews.Total | undefined }
        > = {};
        for (const size of [1500, 6000]) {
          sql.exec("DELETE FROM reviews");
          sql.exec("DELETE FROM review_people");
          // Account 1 wrote every entry but the five oldest, which account 7 wrote; account 7 is also
          // assigned the three newest.
          sql.exec(
            "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
              "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) " +
              "SELECT ?, x, CASE x % 4 WHEN 0 THEN 'pull' ELSE 'issue' END, 'open', 'Entry', " +
              "CASE WHEN x <= 5 THEN 7 ELSE 1 END, '[]', ? + x FROM c",
            size,
            REPOS.orgRepo,
            T0,
          );
          for (const number of [size, size - 1, size - 2])
            sql.exec(
              "INSERT INTO review_people (repo_id, number, account_id, roles) VALUES (?, ?, 7, 1)",
              REPOS.orgRepo,
              number,
            );
          for (const [where, repoId] of [
            ["one", REPOS.orgRepo],
            ["across", null],
          ] as const)
            for (const [who, narrow] of [
              ["author", { authorId: 7 }],
              ["involves", { involvesId: 7 }],
            ] as const) {
              const counted: ReturnType<SqlStorage["exec"]>[] = [];
              Object.defineProperty(sql, "exec", {
                configurable: true,
                value: (q: string, ...b: unknown[]) => {
                  const c = exec(q, ...b);
                  counted.push(c);
                  return c;
                },
              });
              let a: Reviews.ReviewsAnswer;
              try {
                a = ReviewsOps.list(
                  context,
                  { kind: "all" },
                  {
                    filter: "all",
                    state: "all",
                    repoId,
                    kind: null,
                    q: "",
                    cursor: null,
                    limit: 30,
                    narrow: { ...narrow, count: true },
                  },
                );
              } finally {
                Reflect.deleteProperty(sql, "exec");
              }
              lines[`${String(size)} ${where} ${who}`] = {
                most: counted.reduce((n, c) => n + c.rowsRead, 0),
                found: a.reviews.length,
                total: a.total,
              };
            }
        }
        return lines;
      },
    );
    for (const size of [1500, 6000])
      for (const where of ["one", "across"]) {
        // Found whole on the first page, and counted exactly.
        expect(out[`${String(size)} ${where} author`]).toMatchObject({
          found: 5,
          total: { count: 5, capped: false },
        });
        expect(out[`${String(size)} ${where} involves`]).toMatchObject({
          found: 8,
          total: { count: 8, capped: false },
        });
      }
    // The walk comes back short, and the person's own entries say the rest: within GET /reviews' ceiling,
    // and the same in a repository four times the size.
    for (const key of [
      "one author",
      "one involves",
      "across author",
      "across involves",
    ]) {
      expect(out[`1500 ${key}`]?.most).toBeLessThan(6200);
      expect(out[`6000 ${key}`]?.most).toBe(out[`1500 ${key}`]?.most);
    }
  });

  it("finds what a person is assigned, mentioned in, asked to review or commented on, however old, on the first page (#359)", async () => {
    const out = await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        const exec = sql.exec.bind(sql);
        const lines: Record<
          string,
          { most: number; found: number; total?: Reviews.Total | undefined }
        > = {};
        for (const size of [6000, 12000]) {
          sql.exec("DELETE FROM reviews");
          sql.exec("DELETE FROM review_people");
          // Account 7 is assigned, mentioned in, commented on and asked to review (a pull request) two each
          // of the oldest entries.
          sql.exec(
            "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
              "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) " +
              "SELECT ?, x, CASE x % 4 WHEN 0 THEN 'pull' ELSE 'issue' END, 'open', 'Entry', 1, '[]', ? + x FROM c",
            size,
            REPOS.orgRepo,
            T0,
          );
          for (const [number, roles] of [
            [1, 1],
            [2, 4],
            [3, 8],
            [4, 2],
            [5, 13],
            [8, 2],
          ] as const)
            sql.exec(
              "INSERT INTO review_people (repo_id, number, account_id, roles) VALUES (?, ?, 7, ?)",
              REPOS.orgRepo,
              number,
              roles,
            );
          // Account 8 is on 1,000 of the oldest, and assigned to two: the most that's read this way.
          sql.exec(
            "INSERT INTO review_people (repo_id, number, account_id, roles) " +
              "SELECT repo_id, number, 8, CASE WHEN number <= 2 THEN 1 ELSE 8 END FROM reviews WHERE number <= 1000",
          );
          // Account 9 is on one more than that.
          sql.exec(
            "INSERT INTO review_people (repo_id, number, account_id, roles) " +
              "SELECT repo_id, number, 9, 1 FROM reviews WHERE number <= 1001",
          );
          for (const [where, repoId] of [
            ["one", REPOS.orgRepo],
            ["across", null],
          ] as const)
            for (const [who, narrow] of [
              ["assignee", { involvedId: 7 }],
              ["mentions", { mentionedId: 7 }],
              ["commenter", { commenterId: 7 }],
              ["review-requested", { requestedId: 7 }],
              ["busy", { involvedId: 8 }],
              ["over", { involvedId: 9 }],
            ] as const) {
              const counted: ReturnType<SqlStorage["exec"]>[] = [];
              Object.defineProperty(sql, "exec", {
                configurable: true,
                value: (q: string, ...b: unknown[]) => {
                  const c = exec(q, ...b);
                  counted.push(c);
                  return c;
                },
              });
              let a: Reviews.ReviewsAnswer;
              try {
                a = ReviewsOps.list(
                  context,
                  { kind: "all" },
                  {
                    filter: "all",
                    state: "all",
                    repoId,
                    kind: null,
                    q: "",
                    cursor: null,
                    limit: 30,
                    narrow: { ...narrow, count: true },
                  },
                );
              } finally {
                Reflect.deleteProperty(sql, "exec");
              }
              lines[`${String(size)} ${where} ${who}`] = {
                most: counted.reduce((n, c) => n + c.rowsRead, 0),
                found: a.reviews.length,
                total: a.total,
              };
            }
        }
        return lines;
      },
    );
    const keys = ["one", "across"].flatMap((where) =>
      ["assignee", "mentions", "commenter", "review-requested", "busy"].map(
        (who) => where + " " + who,
      ),
    );
    for (const key of keys) {
      // Found whole on the first page, and counted exactly.
      for (const size of [6000, 12000])
        expect(out[`${String(size)} ${key}`], key).toMatchObject({
          found: 2,
          total: { count: 2, capped: false },
        });
      expect(out[`6000 ${key}`]?.most, key).toBeLessThan(6200);
      expect(out[`12000 ${key}`]?.most, key).toBe(out[`6000 ${key}`]?.most);
    }
    // One entry past what's read this way: theirs are counted, and the order is walked as before.
    for (const key of ["one over", "across over"]) {
      expect(out[`6000 ${key}`]?.most, key).toBeLessThan(7100);
      expect(out[`12000 ${key}`]?.most, key).toBe(out[`6000 ${key}`]?.most);
    }
  });

  it("pages issues and pull requests across repositories in one order, either way, where they tie on the update time too", async () => {
    const other = REPOS.orgRepo + 1;
    const pages = await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        sql.exec("DELETE FROM reviews");
        sql.exec(
          "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) VALUES (?, 'other', ?, 'public', 1, 1)",
          other,
          A.org,
        );
        // Four to an update time: an issue and a pull request in each repository, with the same numbers.
        for (const repoId of [REPOS.orgRepo, other])
          sql.exec(
            "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
              "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 30) " +
              "SELECT ?, x, CASE x % 2 WHEN 0 THEN 'pull' ELSE 'issue' END, 'open', 'Entry', 1, '[]', ? + (x + 1) / 2 FROM c",
            repoId,
            T0,
          );
        // Pages of 3, 7 and 10 cut a tie after each of its entries.
        return [undefined, "updated-asc" as const].flatMap((order) =>
          [3, 7, 10].map((limit) => {
            const listed: [number, number, number][] = [];
            let cursor: string | null = null;
            do {
              const page: ReturnType<typeof ReviewsOps.list> = ReviewsOps.list(
                context,
                { kind: "all" },
                {
                  filter: "all",
                  state: "all",
                  repoId: null,
                  kind: null,
                  q: null,
                  cursor,
                  limit,
                  narrow: { order },
                },
              );
              listed.push(
                ...page.reviews.map((r): [number, number, number] => [
                  r.updatedAt,
                  r.repoId,
                  r.number,
                ]),
              );
              cursor = page.cursor;
            } while (cursor !== null);
            return order === undefined ? listed : listed.reverse();
          }),
        );
      },
    );
    const expected = [REPOS.orgRepo, other]
      .flatMap((repoId) =>
        Array.from({ length: 30 }, (_, i): [number, number, number] => [
          T0 + Math.floor((i + 2) / 2),
          repoId,
          i + 1,
        ]),
      )
      .sort(([t1, r1, n1], [t2, r2, n2]) =>
        t1 !== t2 ? t2 - t1 : r1 !== r2 ? r2 - r1 : n2 - n1,
      );
    for (const listed of pages) expect(listed).toEqual(expected);
  });

  it("takes a removed issue's words out of the search index itself, those of its earlier texts too (#551)", async () => {
    const t = tenantName("org");
    const told = (
      seq: number,
      number: number,
      title: string,
      body: string,
    ): Ingest.StreamEvent => {
      const e = review(seq, number, { title });
      if (e.type !== "review/upsert") throw new Error("not a review");
      return { ...e, text: { body, comments: "" } };
    };
    const inOrg = <T>(
      run: (sql: SqlStorage, instance: TenantDomain) => T | Promise<T>,
    ): Promise<T> =>
      runInDurableObject(
        env.TenantDomain.getByName(t),
        (instance: TenantDomain, state: DurableObjectState) =>
          run(state.storage.sql, instance),
      );
    // The words FTS5's own pages hold, which no query of the index shows. A word's start may be
    // left out where it's the one before's, so each is looked for by its end.
    const kept = () =>
      inOrg((sql) =>
        ["quagmire", "wolframite", "juxtapose"].filter(
          (w) =>
            sql
              .exec<{ n: number }>(
                "SELECT count(*) AS n FROM reviews_words_data WHERE instr(block, CAST(? AS BLOB)) > 0",
                w.slice(2),
              )
              .one().n > 0,
        ),
      );
    // Each delivery is its own transaction, so its own segment.
    await deliver(t, orgStream, [told(2, 1, "First", "quagmire")]);
    await deliver(t, orgStream, [told(3, 2, "Another", "juxtapose")]);
    await deliver(t, orgStream, [told(4, 1, "First", "wolframite")]);
    await deliver(t, orgStream, [
      {
        type: "review/removed",
        seq: 5,
        at: T0 + 5,
        repoId: REPOS.orgRepo,
        number: 1,
        purged: false,
      },
    ]);
    expect(await kept()).toContain("wolframite");
    // Its merge, as the alarm runs it: a step at a time, until one finds nothing more to do. What waits
    // for later is left waiting: brought forward, it would take each alarm's calls, and a merge is idle work.
    for (let step = 0; step < 10; step += 1)
      await inOrg((_sql, instance) => instance.alarm());
    expect(await kept()).toEqual(["juxtapose"]);
    expect(
      await inOrg((sql) =>
        sql
          .exec(
            "SELECT 1 FROM actor_queue WHERE type = 'reviews/merge' OR payload LIKE '%reviews/merge%'",
          )
          .toArray(),
      ),
    ).toEqual([]);
    expect(
      reviewsOf(
        await ok(
          t,
          "GET",
          "/reviews?filter=all&state=all&q=juxtapose",
          as("member"),
        ),
      ).reviews.map((r) => r.number),
    ).toEqual([2]);
  });

  it("searches bodies and comments too, as each update carries them, up to 16,000 characters", async () => {
    const t = tenantName("org");
    const withText = (
      seq: number,
      number: number,
      body: string,
      comments: string,
      over: Partial<Reviews.Entry> = {},
    ): Ingest.StreamEvent => {
      const e = review(seq, number, over);
      if (e.type !== "review/upsert") throw new Error("not a review");
      return { ...e, text: { body, comments } };
    };
    await deliver(t, orgStream, [
      withText(2, 1, "The token expires", "Seen on staging too", {
        kind: "issue",
        title: "Login fails",
      }),
      withText(3, 2, "x ".repeat(8_000), "zeppelin"),
      // No body and no comments: found by its title.
      review(4, 3, { title: "Quiet one" }),
    ]);
    const found = async (q: string, more = ""): Promise<number[]> =>
      reviewsOf(
        await ok(
          t,
          "GET",
          "/reviews?filter=all&state=all&q=" + encodeURIComponent(q) + more,
          as("member"),
        ),
      ).reviews.map((r) => r.number);
    expect(await found("token")).toEqual([1]);
    // Words are whole, unless the last may be the start of one (Add item's picker, as it's typed).
    expect(await found("login tok")).toEqual([]);
    expect(await found("login tok", "&prefix=1")).toEqual([1]);
    expect(await found("staging login")).toEqual([1]);
    expect(await found("quiet")).toEqual([3]);
    // Past 16,000 characters, body and comments together, the text isn't kept.
    expect(await found("zeppelin")).toEqual([]);
    // A new comment arrives as the item's next update: its words replace the old text's.
    await deliver(t, orgStream, [
      withText(5, 1, "The token expires", "Fixed by rotating keys"),
    ]);
    expect(await found("rotating")).toEqual([1]);
    expect(await found("staging")).toEqual([]);
    expect(await found("rotating", "&in=body")).toEqual([]);
    expect(await found("rotating", "&in=comments")).toEqual([1]);

    // A Tenant from before reviews_words (reviews 0018) held the body and comments in one column of
    // reviews_fts: its titles come across, under the same rowids, and the rest waits for each
    // entry's next update (#585).
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec(
          "CREATE VIRTUAL TABLE reviews_fts USING fts5(title, text, tokenize = 'unicode61 remove_diacritics 2')",
        );
        sql.exec(
          "INSERT INTO reviews_fts (rowid, title, text) SELECT rowid, title, body || char(10) || comments FROM reviews_words",
        );
        sql.exec("DROP TABLE reviews_words");
        sql.exec(wordsMigration);
        expect(
          sql
            .exec(
              "SELECT count(*) AS n FROM sqlite_master WHERE name = 'reviews_fts'",
            )
            .one()["n"],
        ).toBe(0);
      },
    );
    expect(await found("quiet")).toEqual([3]);
    // Before the entry's next update its text isn't searchable, and asking isn't an error.
    expect(await found("rotating")).toEqual([]);
    expect(await found("rotating", "&in=comments")).toEqual([]);
    await deliver(t, orgStream, [
      withText(6, 1, "The token expires", "Fixed by rotating keys"),
    ]);
    expect(await found("rotating", "&in=comments")).toEqual([1]);
    expect(await found("quiet")).toEqual([3]);
  });

  it("lists an invitee's own pending invitations at the org, and no one else's", async () => {
    const t = tenantName("org");
    const mine = await ok(t, "GET", "/reach/invitations", as("stranger"));
    expect(mine).toEqual({
      invitations: [
        expect.objectContaining({
          inviteId: 1,
          kind: "org",
          inviteeId: A.stranger,
          invitedBy: A.person,
          answerable: true,
        }),
      ],
      more: false,
      omitted: false,
      administers: false,
    });
    expect(await ok(t, "GET", "/reach/invitations", as("member"))).toEqual({
      invitations: [],
      more: false,
      omitted: false,
      administers: false,
    });
  });

  it("answers the org's own invitations to someone outside with none of theirs as 404", async () => {
    const t = tenantName("org");
    const list = "/reach/invitations?kind=org";
    // Invited, the outsider sees their own; declined, the list isn't theirs to read.
    expect(await ok(t, "GET", list, as("stranger"))).toMatchObject({
      invitations: [{ inviteeId: A.stranger }],
    });
    await ok(t, "DELETE", "/reach/invitations/1", as("stranger"));
    const after = await call(t, "GET", list, as("stranger"));
    expect(after.status).toBe(404);
    await after.text();
    // A member reads it: none they may see is an empty list.
    expect(await ok(t, "GET", list, as("member"))).toMatchObject({
      invitations: [],
    });
  });

  it("answers one repository's invitations to whoever can't read it as if it weren't there", async () => {
    const t = tenantName("org");
    const of = "/reach/invitations?kind=repo&repoId=" + String(REPOS.orgRepo);
    const missing =
      "/reach/invitations?kind=repo&repoId=" + String(REPOS.orgRepo + 999);
    // The stranger's own org invitation doesn't make the private repository theirs to see.
    for (const path of [of, missing]) {
      const r = await call(t, "GET", path, as("stranger"));
      expect(r.status).toBe(404);
      await r.text();
    }
    // A member reads it by the org's base role: an empty list, not an absence.
    expect(await ok(t, "GET", of, as("member"))).toEqual({
      invitations: [],
      more: false,
      omitted: false,
      administers: false,
    });
    // Invited to it, the stranger sees their own invitation.
    await ok(t, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.stranger,
      role: "read",
    });
    expect(await ok(t, "GET", of, as("stranger"))).toMatchObject({
      invitations: [{ inviteeId: A.stranger, answerable: true }],
      // Theirs, but not the repository's list: REST answers them 404 (docs/api/v3.md, members:admin).
      administers: false,
    });
    // The org's owner administers it.
    expect(await ok(t, "GET", of, as("person"))).toMatchObject({
      administers: true,
    });
  });

  it("changes a repository's reach only within the caller's chain, token and grant", async () => {
    const t = tenantName("org");
    const sealed = async (
      p: Principal,
      method: string,
      path: string,
      body: unknown,
    ): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: p,
      });
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
      await res.text();
      return res.status;
    };
    const invite = (p: Principal): Promise<number> =>
      sealed(p, "POST", "/reach/invitations", {
        kind: "repo",
        repoId: REPOS.orgRepo,
        inviteeId: A.stranger,
        role: "admin",
      });
    const token = (
      repos: readonly number[] | "all",
      scopes: Readonly<Record<string, "read" | "write">>,
    ): Principal["token"] => ({
      id: "t1",
      scopes,
      repos,
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    });
    // Agents hold their owner's repositories by explicit grants.
    await ok(
      t,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    // The org's agent ranks admin by its grant, but one a member made is capped by them.
    expect(await invite({ ...principal("orgAgent"), chain: [A.member] })).toBe(
      403,
    );
    // An owner's token limited to another repository: as if this one weren't there.
    const owner = principal("person");
    expect(
      await invite({
        ...owner,
        token: token([REPOS.personRepo], { administration: "write" }),
      }),
    ).toBe(404);
    // …or without administration:write: refused.
    expect(
      await invite({
        ...owner,
        token: token([REPOS.orgRepo], { contents: "read" }),
      }),
    ).toBe(403);
    // A restricted token can't change the org as a whole.
    expect(
      await sealed(
        {
          ...owner,
          token: token([REPOS.orgRepo], { administration: "write" }),
        },
        "PUT",
        "/reach/base",
        { base: "write" },
      ),
    ).toBe(403);
    // Within all three, it goes through.
    expect(
      await invite({
        ...owner,
        token: token([REPOS.orgRepo], { administration: "write" }),
      }),
    ).toBeLessThan(300);
  });

  it("keeps the org's writes to its owners' full credentials, its teams' names and ids its own, and its invitations to a day's", async () => {
    const t = tenantName("org");
    const send = async (
      p: Principal,
      method: string,
      path: string,
      body: unknown = null,
    ): Promise<{ readonly status: number; readonly body: unknown }> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: p,
      });
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            ...(body === null ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === null ? {} : { body: JSON.stringify(body) }),
        },
      );
      const text = await res.text();
      return {
        status: res.status,
        body: text === "" ? null : JSON.parse(text),
      };
    };
    const tokened = (
      who: Account,
      repos: readonly number[] | "all",
      scopes: Readonly<Record<string, "read" | "write">>,
    ): Principal => ({
      ...principal(who),
      token: {
        id: "t1",
        scopes,
        repos,
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    });
    // Every org-level write refuses a fine-grained token, however wide (main's fineGrainedWrite).
    const wide = tokened("person", "all", {
      administration: "write",
      metadata: "read",
    });
    expect(
      (await send(wide, "PUT", "/reach/base", { base: "read" })).status,
    ).toBe(403);
    expect(
      (await send(wide, "POST", "/reach/teams", { slug: "x", name: "x" }))
        .status,
    ).toBe(403);
    // …and leaving the org takes the member's own full credential.
    const leaving = tokened("member", "all", { metadata: "read" });
    expect(
      (await send(leaving, "DELETE", "/reach/members/" + String(A.member)))
        .status,
    ).toBe(403);
    // A team's grant is the owners' to give, not a repository admin's.
    const core = String(
      Reflect.get(
        Object(
          await ok(t, "POST", "/reach/teams", as("person"), {
            slug: "core",
            name: "Core",
          }),
        ),
        "teamId",
      ),
    );
    await ok(
      t,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.member),
      as("person"),
      { role: "admin" },
    );
    const byAdmin = await call(
      t,
      "PUT",
      "/reach/teams/" + core + "/grants/" + String(REPOS.orgRepo),
      as("member"),
      { role: "write" },
    );
    expect(byAdmin.status).toBe(403);
    await byAdmin.text();
    // A repository admin lists its invitations only on administration:write (main's
    // can(members:admin)).
    await ok(t, "POST", "/reach/invitations", as("member"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.stranger,
      role: "read",
    });
    const listed = async (p: Principal): Promise<number> => {
      const v: unknown = Reflect.get(
        Object((await send(p, "GET", "/reach/invitations")).body),
        "invitations",
      );
      return Array.isArray(v)
        ? v.filter((x) => Reflect.get(Object(x), "repoId") === REPOS.orgRepo)
            .length
        : -1;
    };
    expect(
      await listed(tokened("member", [REPOS.orgRepo], { metadata: "read" })),
    ).toBe(0);
    expect(
      await listed(
        tokened("member", [REPOS.orgRepo], {
          administration: "write",
          metadata: "read",
        }),
      ),
    ).toBe(1);
    // A team takes no agent's name: `@org/x` names either.
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'Scout', 'scout')",
      )
      .bind(A.orgAgent, A.org)
      .run();
    const named = await call(t, "POST", "/reach/teams", as("person"), {
      slug: "scout",
      name: "Scout",
    });
    expect(named.status).toBe(409);
    await named.text();
    // A team's id is never handed out twice, and none is chosen.
    const temp = Number(
      Reflect.get(
        Object(
          await ok(t, "POST", "/reach/teams", as("person"), {
            slug: "temp",
            name: "Temp",
          }),
        ),
        "teamId",
      ),
    );
    await ok(t, "DELETE", "/reach/teams/" + String(temp), as("person"));
    const again = Number(
      Reflect.get(
        Object(
          await ok(t, "POST", "/reach/teams", as("person"), {
            slug: "temp",
            name: "Temp",
          }),
        ),
        "teamId",
      ),
    );
    expect(again).toBeGreaterThan(temp);
    const chosen = await call(
      t,
      "PUT",
      "/reach/teams/" + String(temp),
      as("person"),
      {
        slug: "temp-two",
        name: "Temp",
      },
    );
    expect(chosen.status).toBe(404);
    await chosen.text();
    const long = await call(t, "POST", "/reach/teams", as("person"), {
      slug: "long",
      name: "x".repeat(101),
    });
    expect(long.status).toBe(400);
    await long.text();
    // Fifty invitations a day from the org, and fifty from each repository.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_i: TenantDomain, state: DurableObjectState) => {
        for (let i = 0; i < 50; i++) {
          state.storage.sql.exec(
            "INSERT INTO invitations_made (scope, at) VALUES (0, ?)",
            Date.now(),
          );
          state.storage.sql.exec(
            "INSERT INTO invitations_made (scope, at) VALUES (?, ?)",
            REPOS.orgRepo,
            Date.now(),
          );
        }
      },
    );
    const toOrg = await call(
      t,
      "PUT",
      "/reach/members/" + String(A.stranger),
      as("person"),
      { role: "member" },
    );
    expect(toOrg.status).toBe(422);
    expect(await toOrg.json()).toMatchObject({ type: "invitation-limit" });
    const toRepo = await call(t, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.agent,
      role: "read",
    });
    expect(toRepo.status).toBe(422);
    expect(await toRepo.json()).toMatchObject({ type: "invitation-limit" });
  });

  it("holds at most 100 invitations waiting for one account at its home", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("person")),
      (_i: TenantDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const invitation = (n: number): Reach.Invitation => ({
          inviteId: n,
          kind: "repo",
          repoId: 70_000 + n,
          inviteeId: A.person,
          role: "read",
          invitedBy: A.stranger,
          createdAt: 1,
          expiresAt: Date.now() + 60_000,
          refs: null,
          paths: null,
        });
        for (let n = 1; n <= 101; n++)
          ViewsSql.putReceived(sql, A.person, 9_000 + n, invitation(n));
        expect(
          sql
            .exec<{ readonly n: number }>(
              "SELECT COUNT(*) AS n FROM received_invitations WHERE account_id = ?",
              A.person,
            )
            .one().n,
        ).toBe(100);
      },
    );
  });

  it("untrims a repository's people for a writer only on a token that writes contents, and lists only the repositories its token reaches", async () => {
    const t = tenantName("org");
    await grantByInvitation(t, REPOS.orgRepo, "stranger", { role: "write" });
    const people = async (p: Principal): Promise<unknown> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: p,
      });
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local/reach/people?repoId=" + String(REPOS.orgRepo),
        { headers: { Authorization: "Bearer " + seal } },
      );
      return Reflect.get(Object(await res.json()), "trimmed");
    };
    const token = (
      scopes: Readonly<Record<string, "read" | "write">>,
    ): Principal => ({
      ...principal("stranger"),
      token: {
        id: "t1",
        scopes,
        repos: [REPOS.orgRepo],
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    });
    expect(await people(token({ metadata: "read" }))).toBe(true);
    expect(await people(token({ metadata: "read", contents: "write" }))).toBe(
      false,
    );
    // The Users list names a grant only on a repository the viewer's token reaches (main's only()).
    const users = async (
      repos: readonly number[] | "all",
    ): Promise<unknown[]> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...principal("person"),
          token: {
            id: "t2",
            scopes: { metadata: "read" },
            repos,
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local/reach/users",
        { headers: { Authorization: "Bearer " + seal } },
      );
      const v: unknown = Reflect.get(Object(await res.json()), "users");
      return Array.isArray(v)
        ? v.map((u): unknown => Reflect.get(Object(u), "accountId"))
        : [];
    };
    expect(await users("all")).toContain(A.stranger);
    expect(await users([REPOS.personRepo])).not.toContain(A.stranger);
  });

  it("reads and answers reach only within the caller's token and grant", async () => {
    const t = tenantName("org");
    const send = async (
      p: Principal,
      method: string,
      path: string,
      body: unknown = null,
    ): Promise<{ readonly status: number; readonly body: unknown }> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: p,
      });
      const res = await env.TenantDomain.getByName(t).fetch(
        "https://tenant.local" + path,
        {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            ...(body === null ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === null ? {} : { body: JSON.stringify(body) }),
        },
      );
      const text = await res.text();
      return {
        status: res.status,
        body: text === "" ? null : JSON.parse(text),
      };
    };
    const person = principal("person");
    const elsewhere: Principal = {
      ...person,
      token: {
        id: "t1",
        scopes: { metadata: "read", administration: "write" },
        repos: [REPOS.personRepo],
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    };
    const repo = String(REPOS.orgRepo);
    // A token for another repository: the org's repository's people and assignees are not its.
    expect(
      (await send(elsewhere, "GET", "/reach/people?repoId=" + repo)).status,
    ).toBe(404);
    expect(
      (await send(elsewhere, "GET", "/reach/assignable?repoId=" + repo)).status,
    ).toBe(404);
    // Nor its invitations, though the person owns the org.
    await ok(t, "POST", "/reach/invitations", as("person"), {
      kind: "repo",
      repoId: REPOS.orgRepo,
      inviteeId: A.stranger,
      role: "write",
    });
    const listed = (body: unknown): unknown[] => {
      const v: unknown = Reflect.get(Object(body), "invitations");
      return Array.isArray(v) ? v : [];
    };
    const ours = (body: unknown): unknown[] =>
      listed(body).filter(
        (v) => Reflect.get(Object(v), "repoId") === REPOS.orgRepo,
      );
    const all = await send(person, "GET", "/reach/invitations");
    const mine = listed(all.body).find(
      (v) =>
        Reflect.get(Object(v), "repoId") === REPOS.orgRepo &&
        Reflect.get(Object(v), "inviteeId") === A.stranger,
    );
    expect(mine).toBeDefined();
    const narrowed = await send(elsewhere, "GET", "/reach/invitations");
    expect(narrowed.status).toBe(200);
    expect(ours(narrowed.body)).toEqual([]);
    // The invitee answers on their own credential, never a token's.
    const id = String(Reflect.get(Object(mine), "inviteId"));
    const strangerToken: Principal = {
      ...principal("stranger"),
      token: {
        id: "t2",
        scopes: { metadata: "read", administration: "write" },
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    };
    expect(
      (
        await send(
          strangerToken,
          "POST",
          "/reach/invitations/" + id + "/accept",
        )
      ).status,
    ).toBe(403);
    expect(
      (await send(strangerToken, "DELETE", "/reach/invitations/" + id)).status,
    ).toBe(403);
    await ok(t, "POST", "/reach/invitations/" + id + "/accept", as("stranger"));
    // An org's base role is its members' to know.
    await ok(t, "PUT", "/reach/base", as("person"), { base: "read" });
    expect(await ok(t, "GET", "/", as("member"))).toMatchObject({
      base: "read",
    });
    expect(await ok(t, "GET", "/", as("stranger"))).toMatchObject({
      base: null,
    });
  });

  it("names who can be assigned to the org's members and to whoever may assign, never to a reader from outside", async () => {
    const t = tenantName("org");
    await deliver(t, { kind: "repo", id: REPOS.orgRepo }, [
      {
        type: "repo/visibility",
        seq: 2,
        at: 0,
        repoId: REPOS.orgRepo,
        visibility: "public",
      },
    ]);
    const assignable = (who: Account): Promise<unknown> =>
      ok(
        t,
        "GET",
        "/reach/assignable?repoId=" + String(REPOS.orgRepo),
        as(who),
      );
    const everyone = {
      ids: [A.person, A.member],
      readers: [],
      teams: [],
      more: false,
    };
    expect(await assignable("member")).toEqual(everyone);
    // A stranger reads the public repository, but the list would name the org's members.
    expect(await assignable("stranger")).toEqual({
      ids: [],
      readers: [],
      teams: [],
      more: false,
    });
    // Given triage (an accepted invitation's row), the stranger may assign, so it reads who can be.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          state.storage.sql.exec(
            "INSERT INTO access (repo_id, account_id, role, refs, paths) VALUES (?, ?, 'triage', NULL, NULL)",
            REPOS.orgRepo,
            A.stranger,
          );
        });
      },
    );
    expect(await assignable("stranger")).toEqual(everyone);
  });

  it("ranks at most 2,000 assignable candidates, and says more only when some are left", async () => {
    const t = tenantName("org");
    // Read-only collaborators: candidates the scan ranks, none of them assignable.
    const readers = async (from: number, to: number): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName(t),
        (_: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            for (let i = from; i < to; i++)
              state.storage.sql.exec(
                "INSERT INTO access (repo_id, account_id, role, refs, paths) VALUES (?, ?, 'read', NULL, NULL)",
                REPOS.orgRepo,
                800_000 + i,
              );
          });
        },
      );
    };
    const assignable = async (): Promise<unknown> =>
      ok(
        t,
        "GET",
        "/reach/assignable?repoId=" + String(REPOS.orgRepo),
        as("member"),
      );
    await readers(0, 1_900);
    expect(await assignable()).toEqual({
      ids: [A.person, A.member],
      readers: [],
      teams: [],
      more: false,
    });
    // Asked for as reviewers, the first 100 of them, which take no place from who can be assigned.
    const asked = Object(
      await ok(
        t,
        "GET",
        "/reach/assignable?reviews=1&repoId=" + String(REPOS.orgRepo),
        as("member"),
      ),
    ) as { ids: number[]; readers: number[]; more: boolean };
    expect(asked.ids).toEqual([A.person, A.member]);
    expect(asked.readers).toHaveLength(100);
    expect(asked.more).toBe(true);
    await readers(1_900, 2_050);
    expect(await assignable()).toEqual({
      ids: [A.person, A.member],
      readers: [],
      teams: [],
      more: true,
    });
  });

  it("finds a viewer's own invitation past 100 others; an owner reads 100 and more; the 1,001st is refused", async () => {
    const t = tenantName("org");
    const far = Date.now() + 86_400_000;
    // 150 invitations to others, ahead of the stranger's (made in the world, id 1, now moved last).
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_: TenantDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        sql.exec(
          "UPDATE invitations SET invite_id = 10000 WHERE invite_id = 1",
        );
        seeded(state, () => {
          for (let i = 0; i < 150; i++)
            sql.exec(
              "INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) " +
                "VALUES (?, 'org', NULL, ?, 'member', ?, 0, ?)",
              i + 2,
              900_000 + i,
              A.person,
              far,
            );
        });
      },
    );
    const mine = await ok(t, "GET", "/reach/invitations", as("stranger"));
    expect(mine).toEqual({
      invitations: [
        expect.objectContaining({
          inviteId: 10000,
          inviteeId: A.stranger,
          answerable: true,
        }),
      ],
      more: false,
      omitted: false,
      administers: false,
    });
    const all: unknown = await ok(t, "GET", "/reach/invitations", as("person"));
    expect(Reflect.get(Object(all), "more")).toBe(true);
    expect(Reflect.get(Object(all), "invitations")).toHaveLength(100);
    // Up to the cap: 151 live now, 849 more fill it; the next is refused, a replacement isn't.
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          for (let i = 150; i < 999; i++)
            state.storage.sql.exec(
              "INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) " +
                "VALUES (?, 'org', NULL, ?, 'member', ?, 0, ?)",
              i + 2,
              900_000 + i,
              A.person,
              far,
            );
        });
      },
    );
    const full = await call(t, "POST", "/reach/invitations", as("person"), {
      kind: "org",
      repoId: null,
      inviteeId: 990_000,
      role: "member",
    });
    expect(full.status).toBe(422);
    expect(await full.json()).toMatchObject({ type: "too-many-invitations" });
    const again = await call(t, "POST", "/reach/invitations", as("person"), {
      kind: "org",
      repoId: null,
      inviteeId: A.stranger,
      role: "member",
    });
    expect(again.status).toBe(201);
  });

  it("tells the invitee's home what it received, and that it's gone once declined", async () => {
    const org = tenantName("org");
    const home = tenantName("stranger");
    await ok(home, "POST", "/", auth("construct"), {
      tenantId: A.stranger,
      kind: "User",
      firstOwner: null,
    });
    const drain = async (): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName(org),
        async (instance: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        },
      );
    };
    await drain();
    const received = async (): Promise<unknown> =>
      Reflect.get(
        Object(await ok(home, "GET", "/views/invitations", as("stranger"))),
        "invitations",
      );
    expect(await received()).toEqual([
      expect.objectContaining({
        tenantId: A.org,
        inviteId: 1,
        kind: "org",
        repoId: null,
        role: "member",
        inviteeId: A.stranger,
        invitedBy: A.person,
      }),
    ]);
    // Not while they block whoever invited them, or whose agent did; and again once they don't.
    for (const [who, by] of [
      [A.person, A.person],
      [A.person, A.agent],
      [A.member, A.person],
    ] as const) {
      await runInDurableObject(
        env.TenantDomain.getByName(home),
        (_d: TenantDomain, state: DurableObjectState) =>
          state.storage.sql.exec(
            "UPDATE received_invitations SET invited_by = ?",
            by,
          ),
      );
      const before = await received();
      await ok(home, "PUT", "/blocks/" + String(who), as("stranger"));
      await env.directory
        .prepare("INSERT INTO blocks (owner_id, blocked_id) VALUES (?, ?)")
        .bind(A.stranger, who)
        .run();
      expect(await received()).toEqual(who === A.member ? before : []);
      await ok(home, "DELETE", "/blocks/" + String(who), as("stranger"));
      await env.directory.prepare("DELETE FROM blocks").run();
      expect(await received()).toEqual(before);
    }
    // Only the invitee's own: another account at the same home reads none.
    expect(await ok(home, "GET", "/views/invitations", as("person"))).toEqual({
      invitations: [],
      cursor: null,
    });
    await ok(org, "DELETE", "/reach/invitations/1", as("stranger"));
    await drain();
    expect(await received()).toEqual([]);
    const bad = await call(
      home,
      "GET",
      "/views/invitations?cursor=x",
      as("stranger"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
  });

  it("reads the same for an agent's grants beside a few and many, counting them to REPOS_COUNTED", async () => {
    const t = tenantName("person");
    const stub = env.TenantDomain.getByName(t);
    const granted = async (from: number, n: number) =>
      runInDurableObject(
        stub,
        (_instance: TenantDomain, state: DurableObjectState) => {
          for (let i = 0; i < n; i++)
            state.storage.sql.exec(
              "INSERT INTO received_grants (account_id, repo_id, tenant_id, role) VALUES (?, ?, ?, ?)",
              A.agent,
              900_000 + from + i,
              A.org,
              "read",
            );
        },
      );
    const read = async (agentId: number = A.agent) => {
      let answer: unknown;
      const used = await rowsOf(stub, async () => {
        answer = await ok(
          t,
          "GET",
          "/feed/agents?ids=" + String(agentId),
          as("person"),
        );
      });
      return { used, answer };
    };
    await granted(0, 5);
    const few = await read();
    await granted(5, 300);
    const many = await read();
    expect(few.answer).toMatchObject({ agents: [{ repos: 5 }] });
    expect(many.answer).toMatchObject({
      agents: [{ repos: Feed.REPOS_COUNTED }],
    });
    // Counting stops at the cap: past it, no more rows however many grants.
    expect(many.used.read).toBeLessThanOrEqual(
      few.used.read + Feed.REPOS_COUNTED,
    );
    await granted(305, 1_000);
    expect((await read()).used.read).toBe(many.used.read);
    // The same for those here, whose highest is told however far past the cap it was given.
    const here = async (from: number, n: number) =>
      runInDurableObject(
        stub,
        (_instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          sql.exec(
            `INSERT INTO audit_act (id, head) VALUES (1, '{"v":1,"act":"a test","at":1,"by":null}')`,
          );
          for (let i = 0; i < n; i++)
            sql.exec(
              "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, ?)",
              800_000 + from + i,
              A.agent,
              from + i === 1_039 ? "admin" : "read",
            );
          sql.exec("DELETE FROM audit_act");
        },
      );
    await here(0, 40);
    const both = await read();
    await here(40, 1_000);
    const all = await read();
    expect(all.answer).toMatchObject({
      agents: [
        {
          repos: Feed.REPOS_COUNTED,
          roles: { every: null, highest: "admin" },
        },
      ],
    });
    expect(all.used.read).toBe(both.used.read);
    // The most one reads: made by that agent, with as many of its own here and elsewhere.
    const below = A.agent + 1_000;
    await runInDurableObject(
      stub,
      (_instance: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec(
          `INSERT INTO audit_act (id, head) VALUES (1, '{"v":1,"act":"a test","at":1,"by":null}')`,
        );
        sql.exec(
          "INSERT INTO accounts (account_id, login, name, kind, owner_id) SELECT ?, 'mona-below', 'mona-below', kind, owner_id FROM accounts WHERE account_id = ?",
          below,
          A.agent,
        );
        sql.exec(
          "INSERT INTO made_agents (account_id, anchor_id, chain) VALUES (?, ?, ?)",
          below,
          A.agent,
          JSON.stringify([A.agent, A.person]),
        );
        sql.exec(
          "INSERT INTO access (repo_id, account_id, role) SELECT repo_id, ?, 'read' FROM access WHERE account_id = ?",
          below,
          A.agent,
        );
        sql.exec(
          "INSERT INTO received_grants (account_id, repo_id, tenant_id, role) SELECT ?, repo_id, tenant_id, role FROM received_grants WHERE account_id = ?",
          below,
          A.agent,
        );
        sql.exec("DELETE FROM audit_act");
      },
    );
    const helper = await read(below);
    expect(helper.answer).toMatchObject({
      agents: [
        { repos: Feed.REPOS_COUNTED, roles: { every: null, highest: null } },
      ],
    });
    // A page asks for MAX_AGENTS of them.
    expect(helper.used.read * Feed.MAX_AGENTS).toBeLessThanOrEqual(
      declared(TENANT_ROUTES, "GET", "/feed/agents").read,
    );
    console.info(
      JSON.stringify({
        few: few.used,
        many: many.used,
        all: all.used,
        helper: helper.used,
      }),
    );
  });

  it("says the owner's agents' latest event and push, and counts their grants at any Tenant, for whoever's inside", async () => {
    const t = tenantName("person");
    await deliver(t, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "feed/event",
        seq: 2,
        at: T0,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "pulls.opened",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
    ]);
    expect(await ok(t, "GET", "/feed/agents", as("person"))).toEqual({
      agents: [
        {
          agentId: A.agent,
          lastAt: T0,
          lastPushAt: null,
          repos: 0,
          roles: { every: null, highest: null },
          now: null,
        },
      ],
    });
    // A grant and a push show; asked for a page of ids, any that isn't the owner's agent is left out.
    await ok(
      t,
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "write" },
    );
    await deliver(t, { kind: "repo", id: REPOS.personRepo }, [
      {
        type: "feed/event",
        seq: 3,
        at: T0 + 5,
        repoId: REPOS.personRepo,
        actorId: A.agent,
        actorHome: A.person,
        kind: "refs.pushed",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
    ]);
    expect(
      await ok(
        t,
        "GET",
        "/feed/agents?ids=" + String(A.person) + "," + String(A.agent),
        as("person"),
      ),
    ).toEqual({
      agents: [
        {
          agentId: A.agent,
          lastAt: T0 + 5,
          lastPushAt: T0 + 5,
          repos: 1,
          roles: { every: null, highest: "write" },
          now: null,
        },
      ],
    });
    // A grant another Tenant told this home of counts too (received_grants, views' granted).
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      (_instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO received_grants (account_id, repo_id, tenant_id, role) VALUES (?, ?, ?, ?)",
          A.agent,
          REPOS.orgRepo,
          A.org,
          "read",
        );
      },
    );
    // The directory's copy for the site administrators' list: written from the home's queue once
    // its grants change (views/agent-reach), its own agents only, here and elsewhere counted.
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc, created_at) VALUES (?, ?, 'bot', 'bot', 1)",
      )
      .bind(A.agent, A.person)
      .run();
    await runInDurableObject(
      env.TenantDomain.getByName(t),
      async (instance: TenantDomain, state: DurableObjectState) => {
        expect(
          state.storage.sql
            .exec(
              "SELECT type FROM actor_queue WHERE type = 'views/agent-reach'",
            )
            .toArray().length,
        ).toBe(1);
        // Only that message: the daily check of the log's names (audit-names) and an agent's own
        // telling (told/agent-role) are queued here too, and run in the same wake would take the drain.
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'views/agent-reach'",
        );
        await instance.alarm();
        expect(
          state.storage.sql.exec("SELECT * FROM agent_reach_marks").toArray(),
        ).toEqual([]);
      },
    );
    expect(
      await env.directory
        .prepare("SELECT repos FROM agent_reach WHERE id = ?")
        .bind(A.agent)
        .first("repos"),
    ).toBe(2);
    // Counted, though it isn't here.
    expect(await ok(t, "GET", "/feed/agents", as("person"))).toMatchObject({
      agents: [{ agentId: A.agent, repos: 2 }],
    });
    expect(
      (await call(t, "GET", "/feed/agents?ids=x", as("person"))).status,
    ).toBe(400);
    expect((await call(t, "GET", "/feed/agents", as("stranger"))).status).toBe(
      404,
    );
    // The person through their Claude connector reads it as they do: a connector acts as them.
    const connector = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("person"),
        kind: "user",
        credential: { kind: "connector", app: "Claude (claude.ai)" },
      },
    });
    const viaConnector = await env.TenantDomain.getByName(t).fetch(
      "https://tenant.local/feed/agents",
      { headers: { Authorization: "Bearer " + connector } },
    );
    expect(viaConnector.status).toBe(200);
    expect(await viaConnector.json()).toMatchObject({
      agents: [{ agentId: A.agent }],
    });
    // An org's members read its agents' page, as they read its people; outside it, nothing.
    const org = tenantName("org");
    expect(await ok(org, "GET", "/feed/agents", as("member"))).toMatchObject({
      agents: [{ agentId: A.orgAgent, repos: 0 }],
    });
    const outside = await call(org, "GET", "/feed/agents", as("stranger"));
    expect(outside.status).toBe(404);
    await outside.text();
  });

  it("says the most each agent may do, a role on every repository too, to whoever manages it alone (#404)", async () => {
    const org = tenantName("org");
    const list = async (who: "person" | "member" | "orgAgent") =>
      ok(org, "GET", "/feed/agents", as(who));
    // On every repository, though it was added to none.
    expect(await list("person")).toMatchObject({
      agents: [
        {
          agentId: A.orgAgent,
          repos: 0,
          roles: { every: "admin", highest: null },
        },
      ],
    });
    const { agents } = (await list("member")) as { agents: object[] };
    expect(agents).toHaveLength(1);
    expect(agents[0]).not.toHaveProperty("roles");
    // A person's agent, and one it made: each has its own row's role, not the one above's.
    const home = tenantName("person");
    const below = A.agent + 1_000;
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec(
          "INSERT INTO accounts (account_id, login, name, kind, owner_id) SELECT ?, 'mona-below', 'mona-below', kind, owner_id FROM accounts WHERE account_id = ?",
          below,
          A.agent,
        );
        sql.exec(
          "INSERT INTO made_agents (account_id, anchor_id, chain) VALUES (?, ?, ?)",
          below,
          A.agent,
          JSON.stringify([A.agent, A.person]),
        );
      },
    );
    await ok(
      home,
      "PUT",
      "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
      as("person"),
      { role: "maintain" },
    );
    const stands = async () =>
      new Map(
        (
          (await ok(home, "GET", "/feed/agents", as("person"))) as {
            agents: { agentId: number; repos: number; roles: unknown }[];
          }
        ).agents.map((a) => [a.agentId, [a.repos, a.roles]]),
      );
    expect(await stands()).toEqual(
      new Map([
        [A.agent, [1, { every: null, highest: "maintain" }]],
        [below, [0, { every: null, highest: null }]],
      ]),
    );
    // Elsewhere too, the one above's role isn't its own, nor is its repository counted (githost#1003).
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO received_grants (account_id, repo_id, tenant_id, role) VALUES (?, 899999, ?, 'admin')",
          A.agent,
          A.org,
        );
      },
    );
    expect(await stands()).toEqual(
      new Map([
        [A.agent, [2, { every: null, highest: "admin" }]],
        [below, [0, { every: null, highest: null }]],
      ]),
    );
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "DELETE FROM received_grants WHERE repo_id = 899999",
        );
      },
    );
    // Past the count, a higher one may be among the rest.
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_: TenantDomain, state: DurableObjectState) => {
        for (let i = 0; i < Feed.REPOS_COUNTED; i++)
          state.storage.sql.exec(
            "INSERT INTO received_grants (account_id, repo_id, tenant_id, role) VALUES (?, ?, ?, 'triage')",
            A.agent,
            900_000 + i,
            A.org,
          );
      },
    );
    expect(await stands()).toEqual(
      new Map([
        [A.agent, [Feed.REPOS_COUNTED, { every: null, highest: null }]],
        [below, [0, { every: null, highest: null }]],
      ]),
    );
  });

  it("tells an org's agent with a role on some repositories where the agents it reads stand", async () => {
    const org = tenantName("org");
    const narrowed = as("orgAgent");
    await ok(
      org,
      "DELETE",
      "/reach/agents/" + String(A.orgAgent) + "/all",
      as("person"),
    );
    await ok(
      org,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "read", refs: null, paths: null },
    );
    // The whole feed stays those inside's: it doesn't read every repository, and hears what would let it.
    const feed = await call(
      org,
      "GET",
      "/feed/agents?ids=" + String(A.orgAgent),
      narrowed,
    );
    expect(feed.status).toBe(403);
    await feed.text();
    const asked = await call(
      org,
      "GET",
      "/feed/agents/now?ids=" + String(A.orgAgent),
      narrowed,
    );
    expect(asked.status).toBe(200);
    expect(await asked.json()).toEqual({
      agents: [
        {
          agentId: A.orgAgent,
          now: null,
          waitsForPlace: false,
          stands: {
            is: "not-started",
            since: null,
            cause: null,
            need: null,
            until: null,
            waits: null,
            teamWorks: null,
            unread: false,
            forYou: false,
            madeByYou: false,
          },
          asks: null,
          said: null,
          lastActiveAt: null,
          goal: null,
        },
      ],
      refused: [],
    });
    // Starting with its machine Queued, it waits for a place among its owner's agents at once (#452).
    await runInDurableObject(
      env.TenantDomain.getByName(org),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE agent_listing SET run_state = 'starting', run_since = 1, run_session = 's1', " +
            "machine_size = 'standard-1', machine_state = 'Queued', machine_since = 1 WHERE account_id = ?",
          A.orgAgent,
        );
      },
    );
    expect(
      await ok(
        org,
        "GET",
        "/feed/agents/now?ids=" + String(A.orgAgent),
        narrowed,
      ),
    ).toEqual({
      agents: [
        {
          agentId: A.orgAgent,
          now: null,
          waitsForPlace: true,
          stands: {
            is: "goes-on",
            since: 1,
            cause: "no-place",
            need: "waits",
            until: null,
            waits: null,
            teamWorks: null,
            unread: false,
            forYou: false,
            madeByYou: false,
          },
          asks: null,
          said: null,
          lastActiveAt: null,
          goal: null,
        },
      ],
      refused: [],
    });
    // A member who isn't in its chain reads its statuses no more than this: refused, by name.
    expect(
      await ok(
        org,
        "GET",
        "/feed/agents/now?ids=" + String(A.orgAgent),
        as("member"),
      ),
    ).toEqual({ agents: [], refused: [A.orgAgent] });
    // Nor when it last used Claude or said something: only what it left on githost, as before (githost#910).
    await runInDurableObject(
      env.TenantDomain.getByName(org),
      (_d: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE agent_listing SET acted_at = 77 WHERE account_id = ?",
          A.orgAgent,
        );
      },
    );
    for (const [who, lastAt] of [
      ["member", null],
      ["person", 77],
    ] as const)
      expect(
        await ok(org, "GET", "/feed/agents?ids=" + String(A.orgAgent), as(who)),
      ).toMatchObject({ agents: [{ agentId: A.orgAgent, lastAt }] });
    // Whom it can't go on without, whoever they are; a start held on somebody's machine says so, and which
    // and why only to them (#373); one held on the organization's own computer says it all (#763).
    const asking = async (
      on: string,
      repoId: number | null,
      thing: string,
      account: number = A.member,
    ) => {
      await runInDurableObject(
        env.TenantDomain.getByName(org),
        (_d: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE agent_listing SET run_state = ?, run_asks = ?, run_asks_at = 5, run_asks_on = ?, run_asks_repo = ?, run_asks_thing = ?, run_asks_machine = ?, run_asks_machine_name = ? " +
              "WHERE account_id = ?",
            // An ask in words stands while it rests; a held one, while it starts.
            on === "mention" ? "asleep" : "starting",
            account,
            on,
            repoId,
            thing,
            on === "mention" ? null : "laptop",
            on === "mention" ? null : "laptop",
            A.orgAgent,
          );
        },
      );
      return await ok(
        org,
        "GET",
        "/feed/agents/now?ids=" + String(A.orgAgent),
        narrowed,
      );
    };
    expect(await asking("mention", REPOS.orgRepo, "issue/12")).toMatchObject({
      agents: [
        {
          asks: {
            account: A.member,
            at: 5,
            on: "mention",
            repoId: REPOS.orgRepo,
            thing: "issue/12",
          },
        },
      ],
    });
    expect(await asking("codespace", null, "sign-in")).toMatchObject({
      agents: [
        {
          asks: {
            account: A.member,
            on: "codespace",
            thing: null,
            machine: null,
            machineName: null,
          },
        },
      ],
    });
    expect(await asking("computer", null, "offline", A.org)).toMatchObject({
      agents: [
        {
          asks: {
            account: A.org,
            on: "computer",
            thing: "offline",
            machine: "laptop",
          },
        },
      ],
    });
  });
});

describe("retention", () => {
  beforeEach(async () => {
    await buildWorld();
    // The world's change of owners is told to the directory first, as the org's next alarm would,
    // so each runDue below starts with the prune at the head of the queue.
    await runDurableObjectAlarm(env.TenantDomain.getByName(tenantName("org")));
  });

  const DAY = 24 * 3600_000;
  const orgStream = { kind: "repo" as const, id: REPOS.orgRepo };

  /** Run `fn` against the org Tenant's storage, then its alarm with everything due now. */
  async function inOrg<T>(fn: (sql: SqlStorage) => T): Promise<T> {
    return runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (_i: unknown, state: DurableObjectState) => fn(state.storage.sql),
    );
  }

  async function runDue(): Promise<void> {
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
  }

  it("queues a prune a day after something prunable arrives, and only one", async () => {
    const t = tenantName("org");
    const before = Date.now();
    await deliver(t, orgStream, [
      {
        type: "feed/event",
        seq: 2,
        at: before,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.opened",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
      {
        type: "feed/event",
        seq: 3,
        at: before,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.closed",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
    ]);
    const queued = await inOrg((sql) =>
      sql
        .exec<{ type: string; scheduled: number }>(
          "SELECT type, scheduled FROM actor_queue WHERE type LIKE 'retention/%'",
        )
        .toArray(),
    );
    expect(queued.map((q) => q.type)).toEqual(["retention/prune"]);
    expect(queued[0]?.scheduled).toBeGreaterThanOrEqual(before + DAY);
  });

  it("prunes what's older than 90 days, moves the window, and keeps open reviews", async () => {
    const t = tenantName("org");
    const old = Date.now() - 100 * DAY;
    const fresh = Date.now();
    await deliver(t, orgStream, [
      {
        type: "feed/event",
        seq: 2,
        at: old,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.opened",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
      {
        type: "feed/event",
        seq: 3,
        at: fresh,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.closed",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
      {
        type: "review/upsert",
        added: { mentioned: [A.member], commenter: null },
        text: { body: "", comments: "" },
        seq: 4,
        at: old,
        entry: {
          repoId: REPOS.orgRepo,
          number: 1,
          kind: "issue",
          state: "closed",
          title: "old and closed",
          authorId: A.person,
          authorRelation: "none",
          blocked: false,
          blocking: false,
          involved: [A.person],
          assignees: [A.person],
          requested: [],
          labelIds: [],
          parent: null,
          typeId: null,
          milestone: null,
          createdAt: 0,
          closedAt: null,
          mergedAt: null,
          queue: null,
          updatedAt: old,
          comments: 0,
          pull: null,
        },
      },
      {
        type: "review/upsert",
        added: { mentioned: [], commenter: null },
        text: { body: "", comments: "" },
        seq: 5,
        at: old,
        entry: {
          repoId: REPOS.orgRepo,
          number: 2,
          kind: "issue",
          state: "open",
          title: "old and open",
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
          updatedAt: old,
          comments: 0,
          pull: null,
        },
      },
    ]);
    await runDue();
    const left = await inOrg((sql) => ({
      events: sql
        .exec<{ kind: string }>("SELECT kind FROM feed_events ORDER BY seq")
        .toArray()
        .map((r) => r.kind),
      reviews: sql
        .exec<{ title: string }>("SELECT title FROM reviews")
        .toArray()
        .map((r) => r.title),
      // The search index lets go of what was pruned.
      indexed: sql
        .exec<{ title: string }>("SELECT title FROM reviews_words")
        .toArray()
        .map((r) => r.title),
      // And so do the people of what was pruned.
      people: sql
        .exec<{ number: number }>("SELECT number FROM review_people")
        .toArray()
        .map((r) => r.number),
      queued: sql
        .exec<{ type: string }>(
          "SELECT type FROM actor_queue WHERE type LIKE 'retention/%'",
        )
        .toArray()
        .map((r) => r.type),
    }));
    expect(left).toEqual({
      events: ["issues.closed"],
      reviews: ["old and open"],
      indexed: ["old and open"],
      people: [],
      // Something's still held: the next prune is a day away.
      queued: ["retention/prune"],
    });
    const gone = await call(t, "GET", "/feed/events?cursor=2", as("person"));
    expect(gone.status).toBe(410);
    expect(
      (await call(t, "GET", "/feed/events?cursor=3", as("person"))).status,
    ).toBe(200);
  });

  // The walk reads open entries as it passes (no index says which are closed: every close would write
  // it), so a step reads a page however many there are, and the steps together find every closed one.
  for (const open of [500, 2000])
    it(`walks ${String(open)} old open reviews a page a step, and prunes every closed one among them`, async () => {
      const seen = await inOrg((sql) => {
        sql.exec("DELETE FROM reviews");
        // Every 25th of each kind closed or merged, spread through the walk.
        for (let n = 1; n <= open + open / 25; n++)
          sql.exec(
            "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
              "VALUES (?, ?, ?, ?, 't', ?, '[]', ?)",
            REPOS.orgRepo,
            n,
            n % 2 === 0 ? "pull" : "issue",
            n % 26 === 0 ? (n % 4 === 0 ? "merged" : "closed") : "open",
            A.person,
            // Some share their time, so the walk's place needs the rowid too.
            Math.floor(n / 3),
          );
        const cursors: { readonly rowsRead: number }[] = [];
        const counted = {
          exec: (query: string, ...args: SqlStorageValue[]) => {
            const cursor = sql.exec(query, ...args);
            cursors.push(cursor);
            return cursor;
          },
        } as SqlStorage;
        const steps: number[] = [];
        let gone = 0;
        let after: ReviewsSql.PruneWalk | undefined;
        for (;;) {
          const before = cursors.length;
          const step = ReviewsSql.pruneClosed(counted, open * 2, after, 200);
          steps.push(cursors.slice(before).reduce((n, c) => n + c.rowsRead, 0));
          gone += step.gone;
          if (step.after === null) break;
          after = step.after;
        }
        return {
          gone,
          steps,
          left: sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM reviews WHERE state != 'open'",
            )
            .one().n,
        };
      });
      expect(seen).toMatchObject({ left: 0 });
      expect(seen.gone).toBeGreaterThan(open / 30);
      // A page of the index, each with its row for its state, then a few for each that goes.
      for (const read of seen.steps)
        expect(read).toBeLessThan(2 * 200 + 20 * 15);
    });

  it("prunes in bounded steps, each queuing the next, until one comes up short", async () => {
    const t = tenantName("org");
    const old = Date.now() - 100 * DAY;
    // 2,500 old events: three steps of at most 1,000 each, the last short. A trigger records
    // where each step left the window.
    await inOrg((sql) => {
      sql.exec(
        "CREATE TABLE test_steps (low_seq INTEGER); " +
          "CREATE TRIGGER test_step_insert AFTER INSERT ON feed_window " +
          "BEGIN INSERT INTO test_steps VALUES (NEW.low_seq); END; " +
          "CREATE TRIGGER test_step_update AFTER UPDATE ON feed_window " +
          "BEGIN INSERT INTO test_steps VALUES (NEW.low_seq); END;",
      );
      for (let i = 0; i < 2500; i++)
        sql.exec(
          "INSERT INTO feed_events (at, repo_id, actor_id, kind, payload, involved) " +
            "VALUES (?, ?, ?, 'issues.opened', '{}', '[]')",
          old,
          REPOS.orgRepo,
          A.person,
        );
    });
    await deliver(t, orgStream, [
      {
        type: "feed/event",
        seq: 2,
        at: Date.now(),
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.closed",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
    ]);
    // The first step can't take more than 1,000; seeing it full, it queues the next for now.
    await runDue();
    const after = await inOrg((sql) => ({
      events: sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM feed_events")
        .one().n,
      steps: sql
        .exec<{ lowSeq: number }>(
          "SELECT low_seq AS lowSeq FROM test_steps ORDER BY rowid",
        )
        .toArray()
        .map((r) => r.lowSeq),
      queued: sql
        .exec<{ type: string }>(
          "SELECT type FROM actor_queue WHERE type LIKE 'retention/%'",
        )
        .toArray()
        .map((r) => r.type),
    }));
    // The alarm drained the steps it queued, a thousand at a time: all 2,500 old rows went, the
    // fresh one stays, and only the next day's look is left.
    expect(after).toEqual({
      events: 1,
      steps: [1001, 2001, 2501],
      queued: ["retention/prune"],
    });
  });

  it("walks the review index a page a step, each step queuing the next where it stopped", async () => {
    const t = tenantName("org");
    const old = Date.now() - 100 * DAY;
    // 2,500 old open entries, and closed ones past them: only the third page of the walk reaches those.
    await inOrg((sql) => {
      sql.exec("DELETE FROM reviews");
      for (let n = 1; n <= 2510; n++)
        sql.exec(
          "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
            "VALUES (?, ?, 'issue', ?, 't', ?, '[]', ?)",
          REPOS.orgRepo,
          n,
          n > 2500 ? "closed" : "open",
          A.person,
          old + n,
        );
    });
    await deliver(t, orgStream, [
      {
        type: "feed/event",
        seq: 2,
        at: Date.now(),
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "issues.closed",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
    ]);
    await runDue();
    const after = await inOrg((sql) => ({
      open: sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM reviews WHERE state = 'open'",
        )
        .one().n,
      closed: sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM reviews WHERE state != 'open'",
        )
        .one().n,
      queued: sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'retention/prune'",
        )
        .toArray()
        .map((r) => JSON.parse(r.payload) as unknown),
    }));
    // Three steps walked it: the closed ones went, the open ones stay, and the next day's look starts
    // the walk again.
    expect(after).toEqual({
      open: 2500,
      closed: 0,
      queued: [{ type: "retention/prune" }],
    });
  });

  it("holds one step to its declared rows, with more than a page of each to prune", async () => {
    const old = Date.now() - 100 * DAY;
    const stub = env.TenantDomain.getByName(tenantName("org"));
    // Its context, made as a wake makes it.
    await runDue();
    await inOrg((sql) => {
      sql.exec("DELETE FROM reviews");
      for (let n = 1; n <= 1100; n++) {
        sql.exec(
          "INSERT INTO feed_events (at, repo_id, actor_id, kind, payload, involved) VALUES (?, ?, ?, 'issues.opened', '{}', '[]')",
          old,
          REPOS.orgRepo,
          A.person,
        );
        // Closed, each with a person and a label: what a delete of one costs most.
        sql.exec(
          "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
            "VALUES (?, ?, 'issue', 'closed', 't', ?, '[]', ?)",
          REPOS.orgRepo,
          n,
          A.person,
          old + n,
        );
        sql.exec(
          "INSERT INTO review_people (repo_id, number, account_id, roles) VALUES (?, ?, ?, 1)",
          REPOS.orgRepo,
          n,
          A.person,
        );
        sql.exec(
          "INSERT INTO review_labels (repo_id, number, label_id) VALUES (?, ?, 1)",
          REPOS.orgRepo,
          n,
        );
        sql.exec(
          "INSERT INTO rejected (stream_kind, stream_id, seq, at, event) VALUES ('repo', ?, ?, ?, '{}')",
          REPOS.orgRepo,
          n,
          old,
        );
        // Fifty accounts' activity, each with its own range.
        sql.exec(
          "INSERT INTO actor_feed (account_id, at, tenant_id, seq, repo_id, kind, payload) VALUES (?, ?, 1, ?, ?, 'issues.opened', '{}')",
          1_000_000 + (n % 50),
          old,
          n,
          REPOS.orgRepo,
        );
      }
    });
    const used = await rowsOf(stub, () =>
      runInDurableObject(stub, (instance: TenantDomain) => {
        const context = instance.view(directoryReads(env.directory));
        if (context === undefined) throw new Error("no context");
        RetentionOps.prune(context, Date.now());
      }),
    );
    // Its declared ceiling (retention-actor.ts), less the waiting table's page, which this leaves empty.
    expect(used.read).toBeLessThan(38_000 - 5_000);
    expect(used.written).toBeLessThan(7_500 - 1_000);
  });

  it("never gives a feed seq twice, when the newest events go with their repository or by age", async () => {
    const t = tenantName("org");
    const event = (seq: number, at: number): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at,
      repoId: REPOS.orgRepo,
      actorId: A.person,
      actorHome: null,
      kind: "issues.opened",
      payload: {},
      involved: [],
      subject: { kind: "ref", id: "refs/heads/main" },
      title: null,
    });
    const seqs = () =>
      inOrg((sql) =>
        sql
          .exec<{ seq: number }>("SELECT seq FROM feed_events ORDER BY seq")
          .toArray()
          .map((r) => r.seq),
      );
    const now = Date.now();
    await deliver(t, orgStream, [event(2, now), event(3, now)]);
    expect(await seqs()).toEqual([1, 2]);
    await inOrg((sql) => FeedSql.removeRepoEvents(sql, REPOS.orgRepo));
    await deliver(t, orgStream, [event(4, now - 100 * DAY)]);
    expect(await seqs()).toEqual([3]);
    await inOrg((sql) => FeedSql.pruneEvents(sql, now - 90 * DAY, 1000));
    expect(await seqs()).toEqual([]);
    await deliver(t, orgStream, [event(5, now)]);
    expect(await seqs()).toEqual([4]);
  });

  it("prunes agents' activity by age, every account's, a bounded page at a time", async () => {
    const left = await inOrg((sql) => {
      const act = (accountId: number, seq: number, at: number) => {
        ViewsSql.putActed(sql, accountId, A.org, {
          seq,
          at,
          repoId: REPOS.orgRepo,
          actorId: accountId,
          kind: "refs.pushed",
          payload: {},
          subject: { kind: "ref", id: "refs/heads/main" },
          title: null,
        });
      };
      for (const id of [A.agent, A.agent + 1, A.agent + 7]) {
        act(id, 1, 10);
        act(id, 2, 20);
        act(id, 3, 100);
      }
      // When each last acted at another owner's, which goes with that act.
      for (const [other, at] of [
        [A.org, 100],
        [A.stranger, 20],
      ] as const)
        ViewsSql.putElsewhere(sql, A.agent, other, at);
      return {
        pages: [0, 0, 0].map(() => ViewsSql.pruneActed(sql, 100, 4)),
        kept: sql
          .exec<{ id: number; at: number }>(
            "SELECT account_id - ? AS id, at FROM actor_feed ORDER BY account_id, at",
            A.agent,
          )
          .toArray(),
        elsewhere: ViewsSql.selectElsewhere(sql, A.agent, 5),
      };
    });
    expect(left).toEqual({
      pages: [4, 2, 0],
      kept: [
        { id: 0, at: 100 },
        { id: 1, at: 100 },
        { id: 7, at: 100 },
      ],
      elsewhere: [A.org],
    });
  });

  it("keeps an event it couldn't apply, acked past", async () => {
    const t = tenantName("org");
    expect(
      await deliver(t, orgStream, [
        { type: "repo/renamed", seq: 2, at: 0, repoId: 999, name: "elsewhere" },
      ]),
    ).toEqual({ acked: 2, refused: [2] });
    const rejected = await inOrg((sql) =>
      sql
        .exec<{ seq: number; event: string }>("SELECT seq, event FROM rejected")
        .toArray(),
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.event).toContain('"elsewhere"');
  });

  it("keeps a push it couldn't apply without its title, which nothing goes back to clear", async () => {
    const t = tenantName("org");
    const pushed = {
      type: "feed/event" as const,
      at: 0,
      repoId: 999,
      actorId: A.person,
      actorHome: null,
      payload: { ref: "refs/heads/main" },
      involved: [],
      subject: { kind: "ref", id: "refs/heads/main" } as const,
    };
    expect(
      await deliver(t, orgStream, [
        { ...pushed, seq: 2, kind: "refs.pushed", title: "SECRET" },
        { ...pushed, seq: 3, kind: "issues.opened", title: "An issue" },
      ]),
    ).toEqual({ acked: 3, refused: [2, 3] });
    const kept = await inOrg((sql) =>
      sql
        .exec<{ title: string | null }>(
          "SELECT json_extract(event, '$.title') AS title FROM rejected ORDER BY seq",
        )
        .toArray(),
    );
    expect(kept).toEqual([{ title: null }, { title: "An issue" }]);
  });

  it("forgets what it refused of a repository that starts its stream over", async () => {
    const t = tenantName("org");
    const renamed = {
      type: "repo/renamed" as const,
      at: 0,
      repoId: 999,
      name: "x",
    };
    const kept = (): Promise<number> =>
      inOrg((sql) => sql.exec("SELECT 1 FROM rejected").toArray().length);
    await deliver(t, orgStream, [{ ...renamed, seq: 2 }]);
    expect(await kept()).toBe(1);
    // Nothing to apply: only that it's a later run.
    await deliver(t, { ...orgStream, epoch: 1 }, []);
    expect(await kept()).toBe(0);
  });
});

describe("the fed-views pull, and the reader's signature", () => {
  beforeEach(buildWorld);

  const t = (): string => tenantName("org");

  /** A pull's signature, epoch and how many rows it carried of its kind. */
  async function pulled(
    caller: Caller,
    query: string,
  ): Promise<{ sig: string; epoch: number; rows: number }> {
    const v: unknown = await ok(t(), "GET", "/feed/pull?" + query, caller);
    if (typeof v !== "object" || v === null) throw new Error("not a pull");
    const sig: unknown = Reflect.get(v, "sig");
    const epoch: unknown = Reflect.get(v, "epoch");
    const kind = new URLSearchParams(query).get("kind") ?? "events";
    const rows: unknown = Reflect.get(v, kind);
    if (
      typeof sig !== "string" ||
      typeof epoch !== "number" ||
      !Array.isArray(rows)
    )
      throw new Error("not a pull");
    return { sig, epoch, rows: rows.length };
  }

  it("signs readers the rule ranks alike with one signature, and others apart", async () => {
    const member = await pulled(as("member"), "kind=repos");
    expect(member.rows).toBe(1);
    expect(member.sig).not.toBe(Feed.NO_SIG);
    // The org's owner ranks differently: its own signature, still a cacheable one.
    const owner = await pulled(as("person"), "kind=repos");
    expect(owner.sig).not.toBe(member.sig);
    expect(owner.sig).not.toBe(Feed.NO_SIG);
    // stranger joins as a member: the same inputs, so the same signature.
    await ok(t(), "POST", "/reach/invitations/1/accept", as("stranger"));
    expect((await pulled(as("stranger"), "kind=repos")).sig).toBe(member.sig);
    // member joins a team: its inputs change, and only its signature with them.
    const team = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "core",
      name: "Core",
    });
    const teamId = String(Reflect.get(Object(team), "teamId"));
    await ok(
      t(),
      "PUT",
      "/reach/teams/" + teamId + "/members/" + String(A.member),
      as("person"),
    );
    const inTeam = await pulled(as("member"), "kind=repos");
    expect(inTeam.sig).not.toBe(member.sig);
    expect((await pulled(as("stranger"), "kind=repos")).sig).toBe(member.sig);
  });

  it("never signs a page that's the reader's alone", async () => {
    // A direct grant: an outside collaborator's page is theirs.
    await grantByInvitation(t(), REPOS.orgRepo, "stranger", { role: "write" });
    expect(await pulled(as("stranger"), "kind=repos")).toMatchObject({
      sig: Feed.NO_SIG,
      rows: 1,
    });
    await ok(
      t(),
      "DELETE",
      "/reach/agents/" + String(A.orgAgent) + "/all",
      as("person"),
    );
    // The org's own agent given nothing here: ownership gives it nothing, so its page is what
    // any non-member's is, and shared.
    expect((await pulled(as("orgAgent"), "kind=repos")).sig).not.toBe(
      Feed.NO_SIG,
    );
    // The reader's own reviews.
    expect(
      (await pulled(as("member"), "kind=reviews&filter=involved")).sig,
    ).toBe(Feed.NO_SIG);
    expect(
      (await pulled(as("member"), "kind=reviews&filter=all")).sig,
    ).not.toBe(Feed.NO_SIG);
  });

  it("answers the Tenant's epoch, which a rule input's change moves", async () => {
    const before = await pulled(as("member"), "kind=events");
    await ok(t(), "PUT", "/reach/base", as("person"), { base: "write" });
    const after = await pulled(as("member"), "kind=events");
    expect(after.epoch).toBeGreaterThan(before.epoch);
    // The base role is an input too: the signature moves with it.
    expect(after.sig).not.toBe(before.sig);
  });

  it("pages events as the feed does, and refuses an unknown kind", async () => {
    await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
      {
        type: "feed/event",
        seq: 2,
        at: 1,
        repoId: REPOS.orgRepo,
        actorId: A.person,
        actorHome: null,
        kind: "push",
        payload: {},
        involved: [],
        subject: { kind: "ref", id: "refs/heads/main" },
        title: null,
      },
    ]);
    const page: unknown = await ok(
      t(),
      "GET",
      "/feed/pull?kind=events&limit=10",
      as("member"),
    );
    const feed: unknown = await ok(
      t(),
      "GET",
      "/feed/events?limit=10",
      as("member"),
    );
    expect(Reflect.get(Object(page), "events")).toEqual(
      Reflect.get(Object(feed), "events"),
    );
    expect(
      (await call(t(), "GET", "/feed/pull?kind=teams", as("member"))).status,
    ).toBe(400);
  });
});

describe("team mentions, expanded live", () => {
  beforeEach(buildWorld);

  const t = (): string => tenantName("org");
  const notify: Caller = {
    kind: "service",
    iss: "repo",
    purpose: "teams",
    for: null,
  };

  async function team(slug: string): Promise<string> {
    const made = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug,
      name: slug,
    });
    return String(Reflect.get(Object(made), "teamId"));
  }

  const expand = (slugs: readonly string[], actorId: number, after?: number) =>
    ok(t(), "POST", "/reach/teams/expand", notify, {
      slugs,
      actorId,
      ...(after === undefined ? {} : { after }),
    });

  it("answers a team's members as they stand, a member who just joined included", async () => {
    const core = await team("core");
    await team("empty");
    expect(await expand(["core", "empty", "nobody"], A.person)).toEqual({
      members: [],
      next: null,
    });
    // Joined, then mentioned at once: the next expansion has them, with nothing to wait for.
    await ok(
      t(),
      "PUT",
      "/reach/teams/" + core + "/members/" + String(A.member),
      as("person"),
    );
    expect(await expand(["core"], A.member)).toEqual({
      members: [A.member],
      next: null,
    });
    // Someone outside the org mentions no team (main's readersOf).
    expect(await expand(["core"], A.stranger)).toEqual({
      members: [],
      next: null,
    });
  });

  it("answers whom the teams hold between them, 100 a page and each once, and refuses more than 10 teams", async () => {
    const big = await team("big");
    const also = await team("also");
    // Written directly: the routes would take hundreds of calls to make them.
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) => {
        seeded(state, () => {
          const join = (id: string, account: number) =>
            state.storage.sql.exec(
              "INSERT INTO team_members (team_id, account_id) VALUES (?, ?)",
              Number(id),
              account,
            );
          for (let i = 1; i <= 200; i++) {
            state.storage.sql.exec(
              "INSERT INTO members (account_id, role) VALUES (?, 'member')",
              9000 + i,
            );
            if (i <= 150) join(big, 9000 + i);
            if (i > 90) join(also, 9000 + i);
          }
        });
      },
    );
    const ids = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => 9000 + from + i);
    expect(await expand(["big", "also"], A.person)).toEqual({
      members: ids(1, 100),
      next: 9100,
    });
    expect(await expand(["big", "also"], A.person, 9100)).toEqual({
      members: ids(101, 200),
      next: null,
    });
    const tooMany = await call(t(), "POST", "/reach/teams/expand", notify, {
      slugs: Array.from({ length: 11 }, (_, i) => "t" + String(i)),
      actorId: A.person,
    });
    expect(tooMany.status).toBe(422);
    // A principal can't ask: it's notify's.
    expect(
      (
        await call(t(), "POST", "/reach/teams/expand", as("person"), {
          slugs: ["big"],
          actorId: A.person,
        })
      ).status,
    ).toBe(401);
  });
});

describe("repository facts, and the updated and pushed orders", () => {
  beforeEach(buildWorld);

  const t = (): string => tenantName("org");
  const OTHER = 777;
  const facts = (
    seq: number,
    repoId: number,
    pushedAt: number | null,
    updatedAt: number,
  ): Ingest.RepoFactsEvent => ({
    type: "repo/facts",
    ...PLAIN_FACTS,
    seq,
    at: updatedAt,
    repoId,
    description: "about " + String(repoId),
    defaultBranch: "main",
    parentId: null,
    updatedAt,
    pushedAt,
    lastPush: null,
    refs: 0,
    openPulls: 0,
  });

  /** The names of person's page of the org's repositories, and its next cursor. */
  async function page(
    query: string,
  ): Promise<{ ids: number[]; next: string | null; first: unknown }> {
    const v: unknown = await ok(
      t(),
      "GET",
      "/directory/repos?" + query,
      as("person"),
    );
    const repos: unknown = Reflect.get(Object(v), "repos");
    const next: unknown = Reflect.get(Object(v), "next");
    if (!Array.isArray(repos) || !(next === null || typeof next === "string"))
      throw new Error("not a list");
    return {
      ids: repos.map((r): number => Number(Reflect.get(Object(r), "repoId"))),
      next,
      first: repos[0],
    };
  }

  it("counts an org's repositories as they come and go: all for who sees them all, public for anyone else", async () => {
    const counted = async (who: keyof typeof A): Promise<unknown> =>
      Reflect.get(
        Object(
          await ok(
            t(),
            "GET",
            "/directory/repos?limit=1&ownerId=" + String(A.org),
            as(who),
          ),
        ),
        "count",
      );
    const all0 = await counted("person");
    const public0 = await counted("stranger");
    if (
      !(typeof all0 === "object" && all0 !== null) ||
      !(typeof public0 === "object" && public0 !== null)
    )
      throw new Error("no count");
    const n = (v: object): number => Number(Reflect.get(v, "n"));
    expect(all0).toMatchObject({ of: "all" });
    expect(public0).toMatchObject({ of: "public" });
    const stream = { kind: "repo" as const, id: OTHER };
    await deliver(t(), stream, [
      {
        type: "repo/created",
        seq: 1,
        at: 5,
        repoId: OTHER,
        name: "atlas",
        ownerId: A.org,
        visibility: "public",
      },
    ]);
    expect(await counted("person")).toEqual({ n: n(all0) + 1, of: "all" });
    // A member under the org's base role sees them all.
    expect(await counted("member")).toEqual({ n: n(all0) + 1, of: "all" });
    expect(await counted("stranger")).toEqual({
      n: n(public0) + 1,
      of: "public",
    });
    await deliver(t(), stream, [
      {
        type: "repo/visibility",
        seq: 2,
        at: 6,
        repoId: OTHER,
        visibility: "private",
      },
    ]);
    expect(await counted("stranger")).toEqual({ n: n(public0), of: "public" });
    expect(await counted("person")).toEqual({ n: n(all0) + 1, of: "all" });
    // Without a base role a member counts only what anyone may.
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    expect(await counted("member")).toEqual({ n: n(public0), of: "public" });
    await deliver(t(), stream, [
      { type: "repo/deleted", seq: 3, at: 7, repoId: OTHER },
    ]);
    expect(await counted("person")).toEqual({ n: n(all0), of: "all" });
  });

  it("shows Repo's facts, and pages by pushed and updated, newest first", async () => {
    await deliver(t(), { kind: "repo", id: OTHER }, [
      {
        type: "repo/created",
        seq: 1,
        at: 5,
        repoId: OTHER,
        name: "atlas",
        ownerId: A.org,
        visibility: "private",
      },
      facts(2, OTHER, 100, 300),
    ]);
    await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
      {
        ...facts(2, REPOS.orgRepo, 200, 50),
        lastPush: { accountId: A.person, ref: "refs/heads/topic" },
        refs: 3,
        openPulls: 2,
        archived: true,
        hasWiki: true,
        hasIssues: false,
      },
    ]);
    const pushed = await page("sort=pushed&limit=1");
    expect(pushed.ids).toEqual([REPOS.orgRepo]);
    expect(pushed.first).toMatchObject({
      description: "about " + String(REPOS.orgRepo),
      defaultBranch: "main",
      parentId: null,
      updatedAt: 50,
      pushedAt: 200,
      lastPush: { accountId: A.person, ref: "refs/heads/topic" },
      refs: 3,
      openPulls: 2,
      archived: true,
      hasWiki: true,
      hasIssues: false,
    });
    expect(pushed.next).not.toBeNull();
    const rest = await page(
      "sort=pushed&limit=1&cursor=" + String(pushed.next),
    );
    expect(rest.ids).toEqual([OTHER]);
    // Never pushed by anyone: no last push, and nothing counted.
    expect(rest.first).toMatchObject({
      lastPush: null,
      refs: 0,
      openPulls: 0,
      archived: false,
      hasWiki: true,
      hasIssues: true,
    });
    expect((await page("sort=updated")).ids).toEqual([OTHER, REPOS.orgRepo]);
    expect((await page("sort=updated&direction=asc")).ids).toEqual([
      REPOS.orgRepo,
      OTHER,
    ]);
  });

  it("keeps whether the default branch passes as its Repo says it, for a reader who may read checks", async () => {
    const on = { number: 4, title: "Main is red", isPull: false, fix: 6 };
    // Every field of it, so one the Tenant doesn't copy fails here.
    const checks: Required<DefaultChecks.Val> = {
      state: "failing",
      since: 7,
      commit: "a".repeat(40),
      check: { name: "ci/test", url: null, run: 3 },
      newer: "checking",
      on,
      last: {
        commit: "b".repeat(40),
        at: 8,
        url: null,
        run: 4,
        workflow: 5,
        byHand: "Nightly",
        again: "no",
      },
      others: { count: 2, names: ["gate", "links"], running: false },
    };
    const named = async (
      who: keyof typeof A,
    ): Promise<readonly Directory.NamedEntry[]> =>
      (
        (await ok(t(), "POST", "/directory/repos/by-name", as(who), {
          names: ["vault"],
        })) as Directory.ByNameAnswer
      ).repos;
    expect((await named("person"))[0]?.checks).toBeNull();
    expect(
      await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
        { type: "repo/checks", seq: 2, at: 8, repoId: REPOS.orgRepo, checks },
        facts(3, REPOS.orgRepo, 9, 9),
      ]),
    ).toEqual({ acked: 3, refused: [] });
    expect((await named("person"))[0]?.checks).toEqual(checks);
    // Whose it is comes as ids, which no reader is answered (asked-for.test.ts has the names).
    await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
      {
        type: "repo/checks",
        seq: 4,
        at: 9,
        repoId: REPOS.orgRepo,
        checks: { ...checks, on: { ...on, assigned: [A.person] } },
      },
    ]);
    expect((await named("person"))[0]?.checks).toEqual(checks);
    expect(await named("stranger")).toEqual([]);
    // And whether it's archived, as its facts last said.
    expect((await named("person"))[0]?.archived).toBe(false);
    await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
      { ...facts(5, REPOS.orgRepo, 10, 10), archived: true },
    ]);
    expect((await named("person"))[0]?.archived).toBe(true);
    // As many names as it takes, in one statement.
    const most = (await ok(
      t(),
      "POST",
      "/directory/repos/by-name",
      as("person"),
      {
        names: [
          "vault",
          ...Array.from({ length: 99 }, (_, i) => "none-" + String(i)),
        ],
      },
    )) as Directory.ByNameAnswer;
    expect(most.repos.map((r) => r.repoId)).toEqual([REPOS.orgRepo]);
  });

  it("sets the total a repository's facts tell, and after a restore what it changed to meanwhile", async () => {
    const stream = { kind: "repo" as const, id: OTHER };
    const listed = (seq: number): Ingest.StreamEvent => ({
      type: "repo/created",
      seq,
      at: 5,
      repoId: OTHER,
      name: "atlas",
      ownerId: A.org,
      visibility: "private",
    });
    const pushed = (seq: number, bytes: number) => ({
      ...facts(seq, OTHER, 100, 300),
      stored: { bytes, at: bytes },
    });
    const stored = () =>
      runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_i: unknown, state: DurableObjectState) =>
          UsageOps.usage(state.storage.sql, Date.now()).usage.storageBytes,
      );
    const before = await stored();
    await deliver(t(), stream, [listed(1), pushed(2, 700)]);
    // Delivered again, as a delivery whose answer was lost is.
    await deliver(t(), stream, [listed(1), pushed(2, 700)]);
    expect((await stored()) - before).toBe(700);
    await deliver(t(), stream, [
      { type: "repo/deleted", seq: 3, at: 7, repoId: OTHER },
      pushed(4, 800),
    ]);
    expect((await stored()) - before).toBe(700);
    await deliver(t(), stream, [listed(5), pushed(6, 800)]);
    expect((await stored()) - before).toBe(800);
    // Another owner's now: all of it goes, facts that came just before included.
    await deliver(t(), stream, [
      pushed(7, 900),
      {
        type: "repo/removed",
        seq: 8,
        at: 8,
        repoId: OTHER,
        why: "repository-transferred",
        cause: null,
      },
    ]);
    expect(await stored()).toBe(before);
  });

  it("answers null for a push that hasn't happened, and keeps no facts for a repository it doesn't list", async () => {
    expect((await page("sort=pushed")).first).toMatchObject({
      repoId: REPOS.orgRepo,
      pushedAt: null,
      description: null,
      // A new row is as updated as it is created.
      updatedAt: 0,
    });
    expect(
      await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
        { type: "repo/deleted", seq: 2, at: 1, repoId: REPOS.orgRepo },
        facts(3, REPOS.orgRepo, 9, 9),
      ]),
    ).toEqual({ acked: 3, refused: [] });
    expect((await page("sort=pushed")).ids).toEqual([]);
  });
});

describe("search facts", () => {
  beforeEach(buildWorld);
  // One store for every test, and a repository that has moved keeps its row there.
  beforeEach(async () => {
    await env.facts
      .prepare("DELETE FROM repo_facts WHERE id = ?")
      .bind(REPOS.personRepo)
      .run();
  });
  const t = (): string => tenantName("person");
  // The write waits COALESCE_MS for more changes; here it's due at once.
  const settle = async (tenant = t()): Promise<void> => {
    const stub = env.TenantDomain.getByName(tenant);
    for (let i = 0; i < 6; i++) {
      await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "UPDATE actor_queue SET scheduled = 0 WHERE type = 'facts/write' RETURNING messageId",
          )
          .toArray(),
      );
      if (!(await runDurableObjectAlarm(stub))) return;
    }
  };
  const row = () =>
    env.facts
      .prepare(
        "SELECT id, tenant, name, full_name AS fullName, public, description, state_v AS stateV FROM repo_facts WHERE id = ?",
      )
      .bind(REPOS.personRepo)
      .first<{ public: number; stateV: number }>();
  const stream = { kind: "repo" as const, id: REPOS.personRepo };
  const facts = (seq: number, description: string) => ({
    type: "repo/facts" as const,
    ...PLAIN_FACTS,
    seq,
    at: 0,
    repoId: REPOS.personRepo,
    description,
    defaultBranch: "main",
    parentId: null,
    updatedAt: 1,
    pushedAt: null,
    lastPush: null,
    refs: 1,
    openPulls: 0,
  });

  it("writes a Tenant's public repositories to its fact store, and follows them", async () => {
    // The backfill's first write records the store and sends the repository ingest saw.
    await settle();
    expect(await row()).toMatchObject({
      id: REPOS.personRepo,
      tenant: A.person,
      fullName: "mona/kiosk",
      public: 1,
    });
    await deliver(t(), stream, [facts(2, "A kiosk")]);
    await settle();
    expect(await row()).toMatchObject({ description: "A kiosk" });
    // Ranked on D1's own FTS5: the row's token counts are its index's, and fts_stats sums them.
    expect(
      await env.facts
        .prepare(
          "SELECT f.name_tokens AS n, f.description_tokens AS d FROM repos_fts " +
            "JOIN repo_facts f ON f.id = repos_fts.rowid WHERE repos_fts MATCH 'kiosk' AND f.id = ?",
        )
        .bind(REPOS.personRepo)
        .first(),
    ).toEqual({ n: 1, d: 2 });
    const sums = () =>
      env.facts
        .prepare(
          "SELECT (SELECT docs FROM fts_stats) - count(*) AS docs, " +
            "(SELECT name_tokens FROM fts_stats) - coalesce(sum(name_tokens), 0) AS names, " +
            "(SELECT description_tokens FROM fts_stats) - coalesce(sum(description_tokens), 0) AS descriptions " +
            "FROM repo_facts WHERE public = 1",
        )
        .first();
    expect(await sums()).toEqual({ docs: 0, names: 0, descriptions: 0 });
    // The owner renamed: no repository version moves, and its rows are written afresh.
    await deliver(t(), { kind: "account", id: A.person }, [
      {
        type: "account/renamed",
        seq: 3,
        at: 0,
        accountId: A.person,
        login: "octo",
      },
    ]);
    await settle();
    expect(await row()).toMatchObject({ fullName: "octo/kiosk" });
    expect(await sums()).toEqual({ docs: 0, names: 0, descriptions: 0 });
    // Made private: the row stays as the mark, with nothing search shows.
    await deliver(t(), stream, [
      {
        type: "repo/visibility",
        seq: 3,
        at: 0,
        repoId: REPOS.personRepo,
        visibility: "private",
      },
    ]);
    await settle();
    expect(await row()).toMatchObject({
      public: 0,
      description: null,
      name: "",
      fullName: "/",
    });
    // Renamed while private: the shared store never learns the name.
    await deliver(t(), stream, [
      {
        type: "repo/renamed",
        seq: 4,
        at: 0,
        repoId: REPOS.personRepo,
        name: "secret-plans",
      },
    ]);
    await settle();
    expect(await row()).toMatchObject({ name: "", fullName: "/" });
    expect(await sums()).toEqual({ docs: 0, names: 0, descriptions: 0 });
    // Removed from this Tenant: its row goes.
    await deliver(t(), stream, [
      {
        type: "repo/removed",
        seq: 5,
        at: 0,
        repoId: REPOS.personRepo,
        why: "repository-purged",
        cause: null,
      },
    ]);
    await settle();
    expect(await row()).toBeNull();
    // Nothing left to write.
    const left = await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM facts_out")
          .one().n,
    );
    expect(left).toBe(0);
  });

  const listed = (tenant: string) =>
    runInDurableObject(
      env.TenantDomain.getByName(tenant),
      (_i: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ name: string; visibility: string }>(
            "SELECT name, visibility FROM repos WHERE repo_id = ?",
            REPOS.personRepo,
          )
          .toArray(),
    );

  it("hears what a repository a retired agent handed back says next, whose epoch is when it retired", async () => {
    await settle();
    const back = { ...stream, epoch: 1_790_000_000_123 };
    const at = { at: 0, repoId: REPOS.personRepo };
    const hears = async (event: Ingest.StreamEvent): Promise<unknown> => {
      const answer = await deliver(t(), back, [event]);
      expect(answer).toEqual({ acked: event.seq, refused: [] });
      await settle();
      return await row();
    };
    expect(
      await hears({ ...at, type: "repo/renamed", seq: 1_024, name: "stand" }),
    ).toMatchObject({ fullName: "mona/stand", public: 1 });
    expect(await hears({ ...facts(2_048, "A stand"), ...at })).toMatchObject({
      description: "A stand",
    });
    expect(
      await hears({
        ...at,
        type: "repo/visibility",
        seq: 3_072,
        visibility: "private",
      }),
    ).toMatchObject({ public: 0, name: "", description: null });
    expect(await listed(t())).toEqual([
      { name: "stand", visibility: "private" },
    ]);
    expect(
      await hears({
        ...at,
        type: "repo/visibility",
        seq: 4_096,
        visibility: "public",
      }),
    ).toMatchObject({ public: 1, fullName: "mona/stand" });
    // Its owner's new name reaches its row too.
    expect(
      await deliver(t(), { kind: "account", id: A.person }, [
        {
          type: "account/renamed",
          seq: 3,
          at: 0,
          accountId: A.person,
          login: "lisa",
        },
      ]),
    ).toEqual({ acked: 3, refused: [] });
    await settle();
    expect(await row()).toMatchObject({ fullName: "lisa/stand" });
    expect(
      await hears({
        ...at,
        type: "repo/removed",
        seq: 5_120,
        why: "repository-purged",
        cause: null,
      }),
      // One that has moved keeps a blank row, which stops an owner it left from bringing it back.
    ).toMatchObject({ public: 0, name: "", fullName: "/", description: null });
    expect(await listed(t())).toEqual([]);
  });

  it("goes by the Tenant a repository moved to, whatever the one before says later", async () => {
    await deliver(t(), stream, [facts(900_000, "At the person's")]);
    await settle();
    const first = await row();
    expect(first).toMatchObject({ tenant: A.person });
    // Its new Tenant's stream starts again at 1.
    const org = tenantName("org");
    await deliver(org, { ...stream, epoch: 1 }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId: REPOS.personRepo,
        name: "kiosk",
        ownerId: A.org,
        visibility: "private",
      },
    ]);
    await settle(org);
    const moved = await row();
    expect(moved).toMatchObject({ tenant: A.org, public: 0, name: "" });
    // The old owner's Tenant, which hasn't heard that it left, applies a late event of it and its
    // owner's new name: both marked after the new one's write, and the second a rewrite.
    await deliver(t(), stream, [facts(900_001, "Late")]);
    await settle();
    expect(await row()).toEqual(moved);
    await deliver(t(), { kind: "account", id: A.person }, [
      {
        type: "account/renamed",
        seq: 3,
        at: 0,
        accountId: A.person,
        login: "lisa",
      },
    ]);
    await settle();
    expect(await row()).toEqual(moved);
    await deliver(t(), stream, [
      {
        type: "repo/removed",
        seq: 900_002,
        at: 0,
        repoId: REPOS.personRepo,
        why: "repository-transferred",
        cause: null,
      },
    ]);
    await settle();
    expect(await row()).toEqual(moved);
  });

  it("marks what changes while a write is under way past what it sends, whatever the clock says", async () => {
    await settle();
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        const ahead = Date.now() + 60_000;
        FactsSql.setSent(sql, ahead);
        FactsSql.setSent(sql, 5);
        expect(FactsSql.selectState(sql).sent).toBe(ahead);
      },
    );
    const { sent } = await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) =>
        FactsSql.selectState(state.storage.sql),
    );
    await deliver(t(), stream, [facts(2, "Later")]);
    await settle();
    expect(await row()).toMatchObject({
      description: "Later",
      stateV: sent + 1,
    });
  });

  it("puts a row right that says public of a private repository, at any version, by the backfill", async () => {
    await deliver(t(), stream, [
      {
        type: "repo/visibility",
        seq: 2,
        at: 0,
        repoId: REPOS.personRepo,
        visibility: "private",
      },
    ]);
    await settle();
    await env.facts
      .prepare(
        "INSERT OR REPLACE INTO repo_facts (id, tenant, owner_lc, name, full_name, created_at, state_v, " +
          "vis_seq, public, description, name_tokens, description_tokens) " +
          "VALUES (?, ?, 'mona', 'kiosk', 'mona/kiosk', 1, 7.7e21, 7.7e21, 1, 'A kiosk', 1, 2) RETURNING id",
      )
      .bind(REPOS.personRepo, A.person)
      .all();
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      async (_i: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        FactsSql.setBackfill(sql, 0);
        QueueSql.ensure(
          sql,
          { type: "facts/write" },
          { priority: Queue.PRIORITY_IDLE, scheduled: 0 },
        );
        // As the drain arms it: nothing here goes through a request. settle runs it.
        await state.storage.setAlarm(Date.now() + 60_000);
      },
    );
    await settle();
    expect(await row()).toBeNull();
  });

  it("reads as many rows for each repository it clears however many wait", async () => {
    await settle();
    const stub = env.TenantDomain.getByName(t());
    const cleared = async (n: number): Promise<number> => {
      const marks = Array.from({ length: n }, (_, i) => ({
        repoId: 900_000 + i,
        version: 2,
        rewrite: 0,
      }));
      await runInDurableObject(stub, (_i: unknown, s: DurableObjectState) => {
        for (const m of marks)
          FactsSql.markChanged(s.storage.sql, m.repoId, m.version);
      });
      const { read } = await rowsOf(stub, () =>
        runInDurableObject(stub, (_i: unknown, s: DurableObjectState) => {
          FactsSql.clearChanged(s.storage.sql, marks);
          expect(FactsSql.pageChanged(s.storage.sql, 1)).toEqual([]);
        }),
      );
      return read;
    };
    await cleared(1);
    const ten = await cleared(10);
    expect((await cleared(100)) - ten).toBeLessThanOrEqual(90 * 2);
    // One that changed again, or is to be written afresh, stays.
    await runInDurableObject(stub, (_i: unknown, s: DurableObjectState) => {
      const { sql } = s.storage;
      FactsSql.markChanged(sql, 900_001, 3);
      FactsSql.markRewrite(sql, 900_002, 2);
      FactsSql.clearChanged(sql, [
        { repoId: 900_001, version: 2, rewrite: 0 },
        { repoId: 900_002, version: 2, rewrite: 0 },
      ]);
      expect(FactsSql.pageChanged(sql, 10)).toEqual([
        { repoId: 900_001, version: 3, rewrite: 0 },
        { repoId: 900_002, version: 2, rewrite: 1 },
      ]);
    });
  });

  it("holds a rebuild to its declared rows, when every repository has a public wiki it hasn't sent", async () => {
    await settle();
    const stub = env.TenantDomain.getByName(t());
    const { rows } = FactsActor.policies["facts/write"];
    if (rows?.each === undefined) throw new Error("no rows declared");
    const { each } = rows;
    /** What one write reads and writes with `n` such repositories more, and the repositories it takes. */
    const rebuild = async (n: number) => {
      const listed = await runInDurableObject(
        stub,
        (_i: unknown, s: DurableObjectState) => {
          const { sql } = s.storage;
          const { columns } = sql
            .exec<{ columns: string }>(
              "SELECT group_concat(name) AS columns FROM pragma_table_info('repos') WHERE name NOT IN ('repo_id', 'name', 'visibility', 'has_wiki')",
            )
            .one();
          for (let i = 0; i < n; i++)
            sql.exec(
              `INSERT INTO repos (repo_id, name, visibility, has_wiki, ${columns}) SELECT ?, ?, 'public', 1, ${columns} FROM repos WHERE repo_id = ?`,
              800_000 + n * 1_000 + i,
              "wiki-" + String(n) + "-" + String(i),
              REPOS.personRepo,
            );
          sql.exec("DELETE FROM wiki_store");
          sql.exec("DELETE FROM facts_out");
          FactsSql.setBackfill(sql, 0);
          return sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM repos")
            .one().n;
        },
      );
      const used = await rowsOf(stub, () =>
        runInDurableObject(stub, async (instance: TenantDomain) => {
          const context = instance.initContext(directoryReads(env.directory));
          if (context === undefined) throw new Error("no context");
          await FactsOps.write(context);
        }),
      );
      const items =
        Math.min(listed, FactsOps.BACKFILL_PAGE) +
        Math.min(listed, FactsOps.FACTS_PAGE);
      return { ...used, items };
    };
    for (const n of [3, 220]) {
      const used = await rebuild(n);
      expect(used.items).toBeLessThanOrEqual(each.most);
      expect(used.read).toBeLessThanOrEqual(rows.read + each.read * used.items);
      expect(used.written).toBeLessThanOrEqual(
        rows.written + each.written * used.items,
      );
    }
  });

  it("runs a restarted backfill at the next wake, with no change to start it", async () => {
    await settle();
    const entry = () =>
      env.facts
        .prepare("SELECT entry FROM repo_facts WHERE id = ?")
        .bind(REPOS.personRepo)
        .first<{ entry: string | null }>();
    expect((await entry())?.entry).not.toBeNull();
    // A row from before the stores kept entries, and the migration that restarts the backfill
    // (tenant-facts 0002), on a Tenant that then hears of nothing.
    await env.facts
      .prepare("UPDATE repo_facts SET entry = NULL WHERE id = ? RETURNING id")
      .bind(REPOS.personRepo)
      .all();
    const queued = await runInDurableObject(
      env.TenantDomain.getByName(t()),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec("UPDATE facts_state SET backfill_after = 0 RETURNING id")
          .toArray();
        // A fresh instance's wake, and the alarm a fetch or an alarm arms after it.
        instance.context = undefined;
        const context = instance.initContext(directoryReads(env.directory));
        if (context !== undefined)
          await QueueOps.scheduleNextAlarm(context, Date.now());
        return state.storage.sql
          .exec<{ queued: number }>(
            "SELECT count(*) AS queued FROM actor_queue WHERE type = 'facts/write'",
          )
          .one().queued;
      },
    );
    expect(queued).toBe(1);
    await settle();
    expect(JSON.parse((await entry())?.entry ?? "null")).toMatchObject({
      ownerId: A.person,
    });
  });
});

describe("a person's agent in their organization, on its own seal", () => {
  const mine = 2 ** 41 + BLOCK_SIZE;
  const member = (id: number) => "/reach/members/" + String(id);
  beforeEach(buildWorld);
  /** The status a read in the org answers `mine`, acting on `chain`. */
  const status = async (
    path: string,
    chain: readonly number[] = [A.person],
    version = 0,
  ): Promise<number> => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("agent", version),
        id: mine,
        login: "mine",
        chain,
      },
    });
    const res = await env.TenantDomain.getByName(tenantName("org")).fetch(
      "https://tenant.local" + path,
      { headers: { Authorization: "Bearer " + seal } },
    );
    await res.text();
    return res.status;
  };
  const people = "/reach/members";
  const repo = "/reach/assignable?repoId=" + String(REPOS.orgRepo);

  it("reads the people and the repository while it, its chain and its person are members, and neither once they leave", async () => {
    const org = tenantName("org");
    const home = tenantName("person");
    const events = { kind: "account", id: mine } as const;
    await ownedBy(mine, A.person);
    await deliver(home, events, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: mine,
        login: "mine",
        kind: "Bot",
        ownerId: A.person,
        name: "mine",
      },
      standingEvent(2, mine, 0),
    ]);
    await ok(org, "PUT", "/reach/base", as("person"), { base: "read" });
    // Its person is a member and it isn't one: a collaborator, given nothing yet.
    expect([await status(people), await status(repo)]).toEqual([403, 404]);
    // A member reads who's here (#64). It gives an agent no repository; being given one does.
    await ok(org, "PUT", member(mine), as("person"), { role: "member" });
    expect([await status(people), await status(repo)]).toEqual([200, 404]);
    await ok(
      org,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(mine),
      as("person"),
      { role: "read", refs: null, paths: null },
    );
    expect([await status(people), await status(repo)]).toEqual([200, 200]);
    // A person in its chain who isn't a member.
    const through = [A.stranger, A.person];
    expect([
      await status(people, through),
      await status(repo, through),
    ]).toEqual([404, 404]);
    // Its person leaves.
    await addAccount(env.directory, { id: A.member, login: "Lisa" });
    await ok(org, "PUT", member(A.member), as("person"), { role: "owner" });
    await ok(org, "DELETE", member(A.person), as("member"));
    expect([await status(people), await status(repo)]).toEqual([404, 404]);
  });

  it("the organization's own agent leaves its members when it retires, and not when it's revoked", async () => {
    const org = tenantName("org");
    const isMember = async () =>
      field(
        await ok(org, "POST", "/reach/members/which", repoSvc("members"), {
          ids: [A.orgAgent],
        }),
        "members",
      );
    await ok(org, "PUT", member(A.orgAgent), as("person"), { role: "member" });
    const stream = { kind: "account", id: A.orgAgent } as const;
    await deliver(org, stream, [
      { type: "account/revoked", seq: 3, at: 0, accountId: A.orgAgent },
    ]);
    expect(await isMember()).toEqual([A.orgAgent]);
    await deliver(org, stream, [
      { type: "account/retired", seq: 4, at: 0, accountId: A.orgAgent },
      standingEvent(5, A.orgAgent, 9, "ended"),
    ]);
    expect(await isMember()).toEqual([]);
  });
});

describe("an organization's agent that retires while it's at work", () => {
  beforeEach(buildWorld);

  it("keeps its roles, its membership and its teams until its session has ended", async () => {
    const o = tenantName("org");
    const stream = { kind: "account", id: A.orgAgent } as const;
    const at =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent);
    await ok(o, "PUT", at, as("person"), {
      role: "write",
      refs: null,
      paths: null,
    });
    await ok(o, "PUT", "/reach/members/" + String(A.orgAgent), as("person"), {
      role: "member",
    });
    const holds = async () => ({
      member: field(
        await ok(o, "POST", "/reach/members/which", repoSvc("members"), {
          ids: [A.orgAgent],
        }),
        "members",
      ),
      roles: field(
        await ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
          repos: [REPOS.orgRepo],
          accounts: [A.orgAgent],
        }),
        "roles",
      ),
    });
    const before = await holds();
    expect(before).toMatchObject({
      member: [A.orgAgent],
      roles: [{ role: "write" }],
    });
    await deliver(o, stream, [
      { type: "account/retired", seq: 3, at: 0, accountId: A.orgAgent },
      standingEvent(4, A.orgAgent, 8, "live", { at: 5, by: "mona" }),
    ]);
    expect(await holds()).toEqual(before);
    await deliver(o, stream, [standingEvent(5, A.orgAgent, 9, "ended")]);
    expect(await holds()).toEqual({ member: [], roles: [] });
  });

  it("keeps them when it's only revoked, and loses them once it's retired too", async () => {
    const o = tenantName("org");
    const stream = { kind: "account", id: A.orgAgent } as const;
    const role = async () =>
      field(
        await ok(o, "POST", "/reach/roles", repoSvc("authorize"), {
          repos: [REPOS.orgRepo],
          accounts: [A.orgAgent],
        }),
        "roles",
      );
    await ok(
      o,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    await deliver(o, stream, [
      { type: "account/revoked", seq: 3, at: 0, accountId: A.orgAgent },
      standingEvent(4, A.orgAgent, 8, "ended"),
    ]);
    expect(await role()).toMatchObject([{ role: "write" }]);
    await deliver(o, stream, [
      { type: "account/retired", seq: 5, at: 0, accountId: A.orgAgent },
    ]);
    expect(await role()).toEqual([]);
  });
});

describe("a person's agent that retires", () => {
  const mine = 2 ** 41 + BLOCK_SIZE;
  const member = (id: number) => "/reach/members/" + String(id);
  beforeEach(buildWorld);
  /** What each Tenant has queued for the other, delivered. */
  const drain = async (...names: readonly string[]): Promise<void> => {
    for (const name of names)
      for (let i = 0; i < 6; i++)
        if (!(await runDurableObjectAlarm(env.TenantDomain.getByName(name))))
          break;
  };

  it("a person's agent leaves the organization's members when it retires, told only by its own home", async () => {
    const org = tenantName("org");
    const home = tenantName("person");
    const isMember = async () =>
      field(
        await ok(org, "POST", "/reach/members/which", repoSvc("members"), {
          ids: [mine],
        }),
        "members",
      );
    await ownedBy(mine, A.person);
    await deliver(home, { kind: "account", id: mine }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: mine,
        login: "mine",
        kind: "Bot",
        ownerId: A.person,
        name: "mine",
      },
      standingEvent(2, mine, 0),
    ]);
    await ok(org, "PUT", member(mine), as("person"), { role: "member" });
    await drain(org, home);
    // Another Tenant can't say so.
    await ok(org, "POST", "/views/receive", repoSvc("views"), {
      from: A.stranger,
      first: 1,
      items: [{ kind: "retired", accountId: mine }],
    });
    expect(await isMember()).toEqual([mine]);
    // Its session still saves its work, for which it needs what it had, here too (githost#780).
    await deliver(home, { kind: "account", id: mine }, [
      { type: "account/retired", seq: 3, at: 0, accountId: mine },
      standingEvent(4, mine, 1, "live", { at: 5, by: "mona" }),
    ]);
    await drain(home, org);
    expect(await isMember()).toEqual([mine]);
    await deliver(home, { kind: "account", id: mine }, [
      standingEvent(5, mine, 2, "ended"),
    ]);
    await drain(home, org);
    expect(await isMember()).toEqual([]);
  });

  it("leaves an organization's repository it had a role on, though it's no member there (githost#698)", async () => {
    const org = tenantName("org");
    const home = tenantName("person");
    await ownedBy(mine, A.person);
    await deliver(home, { kind: "account", id: mine }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: mine,
        login: "mine",
        kind: "Bot",
        ownerId: A.person,
        name: "mine",
      },
      standingEvent(2, mine, 0),
    ]);
    await ok(
      org,
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(mine),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    await drain(org, home);
    const rows = () =>
      runInDurableObject(
        env.TenantDomain.getByName(org),
        (_i: unknown, state: DurableObjectState) =>
          state.storage.sql
            .exec("SELECT role FROM access WHERE account_id = ?", mine)
            .toArray(),
      );
    expect(await rows()).toEqual([{ role: "write" }]);
    await deliver(home, { kind: "account", id: mine }, [
      { type: "account/retired", seq: 3, at: 0, accountId: mine },
      standingEvent(4, mine, 1, "ended"),
    ]);
    await drain(home, org);
    expect(await rows()).toEqual([]);
  });

  it("is said to be saving its work on its own home's list, until it has ended (githost#780)", async () => {
    const home = tenantName("person");
    const repo = String(REPOS.personRepo);
    await ownedBy(mine, A.person);
    await deliver(home, { kind: "account", id: mine }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: mine,
        login: "mine",
        kind: "Bot",
        ownerId: A.person,
        name: "mine",
      },
      standingEvent(2, mine, 0),
    ]);
    await ok(
      home,
      "PUT",
      "/reach/access/" + repo + "/" + String(mine),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    const row = async (): Promise<unknown> => {
      const people = field(
        await ok(home, "GET", "/reach/people?repoId=" + repo, as("person")),
        "people",
      );
      return Array.isArray(people)
        ? people.find((p) => Reflect.get(Object(p), "accountId") === mine)
        : undefined;
    };
    expect(await row()).toMatchObject({ role: "write" });
    expect(await row()).not.toHaveProperty("saving");
    // Retired with a session still ending: it keeps the role to save its work, and the list says so.
    await deliver(home, { kind: "account", id: mine }, [
      { type: "account/retired", seq: 3, at: 0, accountId: mine },
      standingEvent(4, mine, 1, "live", { at: 5, by: "mona" }),
    ]);
    expect(await row()).toMatchObject({ role: "write", saving: true });
    await deliver(home, { kind: "account", id: mine }, [
      standingEvent(5, mine, 2, "ended"),
    ]);
    await drain(home);
    expect(await row()).toBeUndefined();
  });
});

describe("roles given on agents: write", () => {
  beforeEach(buildWorld);

  /** The token's limits: it amounts to write, on one repository. */
  const TOKEN_LIMITS = {
    scopes: {
      contents: "write",
      issues: "write",
      pull_requests: "write",
      workflows: "write",
      metadata: "read",
    },
    repos: [REPOS.orgRepo],
    refs: null,
    paths: null,
    expiresAt: null,
  } satisfies Partial<NonNullable<Principal["token"]>>;

  /** The person's token that manages org's agents, changed as the test needs. */
  async function managing(
    who: Account,
    change: Partial<NonNullable<Principal["token"]>> = {},
  ): Promise<string> {
    return await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal(who),
        token: { id: "t-enroll", ...TOKEN_LIMITS, agentsOrg: A.org, ...change },
        credential: { kind: "token", id: "t-enroll", expiresAt: null },
      },
    });
  }

  /** PUT /reach/access for `account` on `seal`: its status. */
  async function give(
    seal: string,
    account: number,
    role: Reach.Role,
    tenant: Account = "org",
    repoId: number = REPOS.orgRepo,
  ): Promise<number> {
    const r = await env.TenantDomain.getByName(tenantName(tenant)).fetch(
      "https://tenant.local/reach/access/" +
        String(repoId) +
        "/" +
        String(account),
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role, refs: null, paths: null }),
      },
    );
    await r.text();
    return r.status;
  }

  /** The agent's roles, as its owner sets them: "all of" the organization's repositories, or none. */
  const all = (role: Reach.Role | null): Promise<unknown> =>
    ok(
      tenantName("org"),
      role === null ? "DELETE" : "PUT",
      "/reach/agents/" + String(A.orgAgent) + "/all",
      as("person"),
      role === null ? null : { role },
    );
  beforeEach(async () => {
    await all(null);
  });

  it("go up to what the token's permissions amount to, never admin", async () => {
    const seal = await managing("person");
    for (const role of ["read", "write"] as const)
      expect(await give(seal, A.orgAgent, role), role).toBeLessThan(300);
    expect(await give(seal, A.orgAgent, "maintain")).toBe(403);
    expect(await give(seal, A.orgAgent, "admin")).toBe(403);
  });

  it("reach an agent that goes on after the token ends", async () => {
    const seal = await managing("person", { expiresAt: Date.now() + 60_000 });
    expect(await give(seal, A.orgAgent, "write")).toBeLessThan(300);
  });

  it("never reach an agent that holds more than the token gives, nor one that's revoked", async () => {
    const seal = await managing("person");
    await all("read");
    expect(await give(seal, A.orgAgent, "read")).toBe(403);
    await all(null);
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "maintain", refs: null, paths: null },
    );
    expect(await give(seal, A.orgAgent, "read")).toBe(403);
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    expect(await give(seal, A.orgAgent, "read")).toBeLessThan(300);
    const stream = { kind: "account", id: A.orgAgent } as const;
    await deliver(tenantName("org"), stream, [
      standingEvent(3, A.orgAgent, 1, "ended"),
    ]);
    expect(await give(seal, A.orgAgent, "read")).toBe(403);
    await deliver(tenantName("org"), stream, [standingEvent(4, A.orgAgent, 2)]);
    expect(await give(seal, A.orgAgent, "read")).toBeLessThan(300);
  });

  it("never bring in a person or another owner's agent, nor change an admin", async () => {
    const scopes = {
      ...TOKEN_LIMITS.scopes,
      administration: "write",
    } as const;
    const seal = await managing("person", { scopes });
    for (const other of [A.member, A.stranger, A.person, A.agent])
      expect(await give(seal, other, "read")).toBe(403);
    await ok(
      tenantName("org"),
      "PUT",
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.orgAgent),
      as("person"),
      { role: "admin", refs: null, paths: null },
    );
    expect(await give(seal, A.orgAgent, "read")).toBe(403);
  });

  it("need the repository in the token, its own organization, and its person an owner there now", async () => {
    expect(
      await give(
        await managing("person", { repos: [REPOS.personRepo] }),
        A.orgAgent,
        "read",
      ),
    ).toBeGreaterThanOrEqual(403);
    // A member, and an owner whose token is for another organization's agents.
    expect(await give(await managing("member"), A.orgAgent, "read")).toBe(403);
    expect(
      await give(
        await managing("person", { agentsOrg: A.newOrg }),
        A.orgAgent,
        "read",
      ),
    ).toBe(403);
    // Their own repository, which they run: the token still gives no role there.
    expect(
      await give(
        await managing("person", {
          repos: "all",
          scopes: { administration: "write" },
        }),
        A.agent,
        "read",
        "person",
        REPOS.personRepo,
      ),
    ).toBe(403);
    expect(
      await give(
        await managing("person", {
          repos: "all",
          scopes: { administration: "write" },
          agentsOrg: A.person,
        }),
        A.agent,
        "read",
        "person",
        REPOS.personRepo,
      ),
    ).toBe(403);
    // While they own it, it works; the same token stops once they don't.
    const seal = await managing("person");
    expect(await give(seal, A.orgAgent, "read")).toBeLessThan(300);
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("org")),
      (_: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          state.storage.sql.exec(
            "UPDATE members SET role = 'member' WHERE account_id = ?",
            A.person,
          );
        });
      },
    );
    expect(await give(seal, A.orgAgent, "write")).toBe(403);
  });
});

describe("an agent an agent made", () => {
  beforeEach(buildWorld);

  /** person's private repository; the worker's maker (person's agent) is given a role on it. */
  const DESK = 505;
  const WORKER = 2 ** 40 + 900;
  const home = tenantName("person");
  const org = tenantName("org");

  /** The worker's own request: its seal as auth makes one, with its chain. */
  async function asWorker(
    object: string,
    path: string,
    id = WORKER,
    chain: readonly number[] = [A.agent, A.person],
  ): Promise<{ readonly status: number; readonly body: unknown }> {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("agent", 0),
        id,
        login: "mona/worker-" + String(id),
        chain: [...chain],
      },
    });
    const res = await env.TenantDomain.getByName(object).fetch(
      "https://tenant.local" + path,
      { headers: { Authorization: "Bearer " + seal } },
    );
    return { status: res.status, body: await res.json() };
  }

  async function made(
    id: number,
    chain: readonly number[],
    // One an agent made is given what its maker holds, unless its making says less.
    given: Given | null = chain.length > 1
      ? { role: "admin", repos: "all" }
      : null,
  ): Promise<void> {
    await deliver(home, { kind: "account", id }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: id,
        login: "mona/worker-" + String(id),
        kind: "Bot",
        ownerId: A.person,
        name: "worker",
      },
      standingEvent(2, id, 0, "live", null, given),
      { type: "account/chain", seq: 3, at: 0, accountId: id, chain },
    ]);
  }

  async function desk(): Promise<void> {
    await deliver(home, { kind: "repo", id: DESK }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId: DESK,
        name: "desk",
        ownerId: A.person,
        visibility: "private",
      },
    ]);
  }

  const give = (
    object: string,
    repoId: number,
    id: number,
    role: Reach.Role,
  ): Promise<unknown> =>
    ok(
      object,
      "PUT",
      "/reach/access/" + String(repoId) + "/" + String(id),
      as("person"),
      { role, refs: null, paths: null },
    );
  const takeOff = (
    object: string,
    repoId: number,
    id: number,
  ): Promise<unknown> =>
    ok(
      object,
      "DELETE",
      "/reach/access/" + String(repoId) + "/" + String(id),
      as("person"),
    );

  /** What can() is told for one of its requests. */
  const answered = (
    object: string,
    repoId: number,
    id: number,
    chain: readonly number[],
  ): Promise<unknown> =>
    ok(
      object,
      "GET",
      "/reach/role?repoId=" +
        String(repoId) +
        "&accountId=" +
        String(id) +
        "&chain=" +
        chain.join(",") +
        "&homeId=" +
        String(A.person),
      repoSvc("authorize"),
    );
  const role = async (
    object: string,
    repoId: number,
    id = WORKER,
    chain: readonly number[] = [A.agent, A.person],
  ): Promise<unknown> =>
    Reflect.get(Object(await answered(object, repoId, id, chain)), "role");

  /** What a list that has only its id is told. */
  async function listed(
    object: string,
    repoId: number,
    extra: object = {},
  ): Promise<unknown> {
    const answer = await ok(
      object,
      "POST",
      "/reach/roles",
      repoSvc("authorize"),
      { repos: [repoId], accounts: [WORKER], ...extra },
    );
    const rows: unknown = Reflect.get(Object(answer), "roles");
    return Array.isArray(rows) && rows.length > 0
      ? Reflect.get(Object(rows[0]), "role")
      : null;
  }

  const people = (object: string, repoId: number): Promise<unknown> =>
    ok(
      object,
      "GET",
      "/reach/people?affiliation=direct&repoId=" + String(repoId),
      as("person"),
    );

  /** The worker's row among a repository's people. */
  async function rowOf(object: string, repoId: number): Promise<unknown> {
    const rows: unknown = Reflect.get(
      Object(await people(object, repoId)),
      "people",
    );
    const all: readonly unknown[] = Array.isArray(rows) ? rows : [];
    return all.find((r) => Reflect.get(Object(r), "accountId") === WORKER);
  }

  /** The person's Tenant's queue, run now and again for what it queues (the cascade and the copy). */
  async function drainHome(): Promise<void> {
    // At least what one change queues; then until no cascade is left, which fails here if it never ends.
    for (let i = 0; i < 40; i++) {
      const left = await runInDurableObject(
        env.TenantDomain.getByName(home),
        async (instance: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
          return state.storage.sql
            .exec("SELECT 1 FROM actor_queue WHERE type = 'reach/withdrawn'")
            .toArray().length;
        },
      );
      if (i >= 3 && left === 0) return;
    }
    throw new Error("the cascade never finished");
  }

  // The person's agent's chain at its home, as auth's stream says it: its path runs from it.
  beforeEach(() =>
    deliver(home, { kind: "account", id: A.agent }, [
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: A.agent,
        chain: [A.person],
      },
    ]),
  );

  /** Rows in one of the home's tables, by a query of its own. */
  const rowsAt = (object: string, query: string): Promise<unknown[]> =>
    runInDurableObject(
      env.TenantDomain.getByName(object),
      (_: TenantDomain, state: DurableObjectState) =>
        state.storage.sql.exec(query).toArray(),
    );

  const all = (
    method: "PUT" | "DELETE",
    id: number,
    role?: Reach.Role,
  ): Promise<Response> =>
    call(
      home,
      method,
      "/reach/agents/" + String(id) + "/all",
      as("person"),
      role === undefined ? null : { role },
    );

  const CHILD = WORKER + 1;
  const chainOf = (id: number): readonly number[] =>
    id === CHILD ? [WORKER, A.agent, A.person] : [A.agent, A.person];

  it("reads its repositories at the longest chain an agent may have", async () => {
    const makers = Array.from({ length: 6 }, (_, i) => WORKER + 1 + i);
    const chain = [...makers, A.agent, A.person];
    await desk();
    await made(WORKER, chain);
    await give(home, DESK, WORKER, "write");
    const named = (answer: { readonly body: unknown }): unknown =>
      Reflect.get(Object(answer.body), "repos");
    const found = await asWorker(
      home,
      "/directory/search?q=desk&limit=10",
      WORKER,
      chain,
    );
    expect(found.status).toBe(200);
    expect(named(found)).toMatchObject([{ name: "desk", role: "write" }]);
    expect(
      named(await asWorker(home, "/directory/repos?limit=100", WORKER, chain)),
      // A public one it has no role on isn't among its own (githost#609).
    ).toMatchObject([{ name: "desk", role: "write" }]);
  });

  it("is given its maker's rows when it's made, and nothing its maker is given later", async () => {
    await desk();
    await give(home, DESK, A.agent, "maintain");
    await made(WORKER, [A.agent, A.person]);
    expect(await role(home, DESK)).toBe(null);
    await drainHome();
    expect(await role(home, DESK)).toBe("maintain");
    expect(await listed(home, DESK)).toBe("maintain");
    expect(await rowOf(home, DESK)).toMatchObject({
      role: "maintain",
      sources: [{ kind: "direct", role: "maintain" }],
      limitedBy: null,
    });
    // What its maker is given after it was made isn't its own.
    await give(home, REPOS.personRepo, A.agent, "write");
    expect(await role(home, REPOS.personRepo)).toBe(null);
  });

  it("shows its own roles at another owner's, as that owner tells its home, and not its maker's (githost#1003)", async () => {
    const drainOrg = (): Promise<void> =>
      runInDurableObject(
        env.TenantDomain.getByName(org),
        async (instance: TenantDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
        },
      );
    // person's agents, which org's Tenant holds no row for: their owner from the directory's id blocks.
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(A.agent), A.person)
      .run();
    const elsewhere = async (id: number): Promise<unknown> => {
      const answer = await ok(
        home,
        "GET",
        "/views/repos?accountId=" + String(id),
        as("person"),
      );
      const rows: unknown = Reflect.get(Object(answer), "repos");
      const all: readonly unknown[] = Array.isArray(rows) ? rows : [];
      return all
        .filter((r) => Reflect.get(Object(r), "tenantId") === A.org)
        .map((r): unknown[] => [
          Reflect.get(Object(r), "repoId"),
          Reflect.get(Object(r), "role"),
        ]);
    };
    const sources = async (
      id: number,
      chain: readonly number[],
    ): Promise<unknown> =>
      (await asWorker(home, "/views/sources", id, chain)).body;
    await give(org, REPOS.orgRepo, A.agent, "write");
    await drainOrg();
    // A lead that writes there makes a helper that reads.
    await made(WORKER, chainOf(WORKER), { role: "read", repos: "all" });
    expect(await elsewhere(WORKER)).toEqual([]);
    expect(await sources(WORKER, chainOf(WORKER))).toMatchObject({ total: 0 });
    await drainHome();
    await drainOrg();
    expect(await elsewhere(A.agent)).toEqual([[REPOS.orgRepo, "write"]]);
    expect(await elsewhere(WORKER)).toEqual([[REPOS.orgRepo, "read"]]);
    expect(await sources(WORKER, chainOf(WORKER))).toMatchObject({
      sources: [{ sourceId: A.org, role: null }],
      total: 1,
    });
    // One the helper makes has the helper's there: its home knows where the helper has any.
    await made(CHILD, chainOf(CHILD));
    await drainHome();
    await drainOrg();
    expect(await elsewhere(CHILD)).toEqual([[REPOS.orgRepo, "read"]]);
    // Raised by hand there, past its lead's own.
    await give(org, REPOS.orgRepo, WORKER, "admin");
    await drainOrg();
    expect(await elsewhere(WORKER)).toEqual([[REPOS.orgRepo, "admin"]]);
    // Where it was given nothing, or is taken off, its lead's role isn't shown as its own.
    await takeOff(org, REPOS.orgRepo, WORKER);
    await drainOrg();
    expect(await elsewhere(WORKER)).toEqual([]);
    expect(await elsewhere(A.agent)).toEqual([[REPOS.orgRepo, "write"]]);
    expect(await sources(WORKER, chainOf(WORKER))).toMatchObject({ total: 0 });
  });

  it("gives an agent a person made nothing through that person", async () => {
    await desk();
    await made(WORKER, [A.person]);
    await drainHome();
    expect(await role(home, DESK, WORKER, [A.person])).toBe(null);
    expect(await listed(home, DESK)).toBe(null);
  });

  it("goes down with its maker, in the same act: a lowered role caps it, a removal takes it away", async () => {
    await desk();
    await give(home, DESK, A.agent, "write");
    await made(WORKER, [A.agent, A.person]);
    await drainHome();
    await give(home, DESK, A.agent, "read");
    // From the next request, before the cascade has run.
    expect(await role(home, DESK)).toBe("read");
    await drainHome();
    expect(
      await rowsAt(
        home,
        "SELECT role FROM access WHERE account_id = " + String(WORKER),
      ),
    ).toEqual([{ role: "read" }]);
    await takeOff(home, DESK, A.agent);
    expect(await role(home, DESK)).toBe(null);
    expect(await listed(home, DESK)).toBe(null);
    await drainHome();
    expect(
      await rowsAt(
        home,
        "SELECT 1 FROM access WHERE account_id = " + String(WORKER),
      ),
    ).toEqual([]);
    expect(await rowsAt(home, "SELECT 1 FROM withdrawals")).toEqual([]);
  });

  it("cascades down a subtree by path: one mark, refused at once, rows gone in pages, its maker untouched", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await made(CHILD, chainOf(CHILD));
    await drainHome();
    await give(home, DESK, A.agent, "write");
    await give(home, DESK, WORKER, "write");
    await give(home, DESK, CHILD, "write");
    expect(await role(home, DESK, CHILD, chainOf(CHILD))).toBe("write");
    await takeOff(home, DESK, WORKER);
    expect(
      await rowsAt(home, "SELECT repo_id AS repoId FROM withdrawals"),
    ).toEqual([{ repoId: DESK }]);
    expect(await role(home, DESK, CHILD, chainOf(CHILD))).toBe(null);
    expect(await role(home, DESK, A.agent, [A.person])).toBe("write");
    await drainHome();
    expect(
      await rowsAt(
        home,
        "SELECT 1 FROM access WHERE account_id = " + String(CHILD),
      ),
    ).toEqual([]);
    expect(await rowsAt(home, "SELECT 1 FROM withdrawals")).toEqual([]);
    // Given again after the withdrawal, it stands.
    await give(home, DESK, CHILD, "triage");
    expect(await role(home, DESK, CHILD, chainOf(CHILD))).toBe("triage");
  });

  it("is taken back, given again and lowered before the cascade runs: each withdrawal says only what it says", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await drainHome();
    await give(home, DESK, WORKER, "write");
    await takeOff(home, DESK, WORKER);
    expect(await role(home, DESK)).toBe(null);
    await give(home, DESK, WORKER, "write");
    expect(await role(home, DESK)).toBe("write");
    await give(home, DESK, WORKER, "read");
    expect(await role(home, DESK)).toBe("read");
    await drainHome();
    expect(await role(home, DESK)).toBe("read");
    expect(await rowsAt(home, "SELECT 1 FROM withdrawals")).toEqual([]);
  });

  it("lowered and then taken away before the cascade runs, leaves nothing to those below holding all of", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await made(CHILD, chainOf(CHILD));
    await drainHome();
    expect((await all("PUT", WORKER, "write")).status).toBe(200);
    expect((await all("PUT", CHILD, "write")).status).toBe(200);
    await give(home, DESK, WORKER, "read");
    await takeOff(home, DESK, WORKER);
    expect(await role(home, DESK, CHILD, chainOf(CHILD))).toBe(null);
    // After each page too, not only once every mark is gone.
    for (let i = 0; i < 3; i++) {
      await drainHome();
      expect(await role(home, DESK, CHILD, chainOf(CHILD))).toBe(null);
    }
    expect(await rowsAt(home, "SELECT 1 FROM withdrawals")).toEqual([]);
    expect(await role(home, REPOS.personRepo, CHILD, chainOf(CHILD))).toBe(
      "write",
    );
  });

  it("gives all of the owner's repositories in one row, made later too; excepts one, for those below too, and a collaborator row lets it back in", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await made(CHILD, chainOf(CHILD));
    await drainHome();
    expect((await all("PUT", WORKER, "write")).status).toBe(200);
    expect((await all("PUT", CHILD, "write")).status).toBe(200);
    expect(await role(home, DESK)).toBe("write");
    expect(await role(home, REPOS.personRepo)).toBe("write");
    await deliver(home, { kind: "repo", id: DESK + 1 }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId: DESK + 1,
        name: "later",
        ownerId: A.person,
        visibility: "private",
      },
    ]);
    expect(await role(home, DESK + 1)).toBe("write");
    // Never its own.
    const self = await asWorker(
      home,
      "/reach/agents/" + String(WORKER) + "/all",
    );
    expect(self.body).toMatchObject({ role: "write" });
    await takeOff(home, DESK, WORKER);
    expect(await role(home, DESK)).toBe(null);
    expect(await role(home, DESK, CHILD, chainOf(CHILD))).toBe(null);
    expect(await role(home, REPOS.personRepo)).toBe("write");
    await drainHome();
    expect(await role(home, DESK, CHILD, chainOf(CHILD))).toBe(null);
    expect(
      await ok(
        home,
        "GET",
        "/reach/people?affiliation=all&repoId=" + String(DESK),
        as("person"),
      ),
    ).toMatchObject({
      shutOut: expect.arrayContaining([
        { accountId: WORKER, maker: A.agent, person: A.person },
      ]) as unknown,
    });
    // Given by name, its own row decides there: lower than "all of", and lower it stays.
    await give(home, DESK, WORKER, "read");
    expect(await role(home, DESK)).toBe("read");
    expect(await role(home, REPOS.personRepo)).toBe("write");
  });

  it("gives a lower role on one repository under all of, for those below holding only all of too", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await made(CHILD, chainOf(CHILD));
    await drainHome();
    await all("PUT", WORKER, "write");
    await all("PUT", CHILD, "write");
    await give(home, DESK, WORKER, "read");
    // From the next request, before the cascade has run; and after it, with no mark left.
    for (const cascaded of [false, true]) {
      if (cascaded) await drainHome();
      expect(await role(home, DESK)).toBe("read");
      expect(await role(home, DESK, CHILD, chainOf(CHILD))).toBe("read");
      expect(await role(home, REPOS.personRepo, CHILD, chainOf(CHILD))).toBe(
        "write",
      );
    }
    expect(await rowsAt(home, "SELECT 1 FROM withdrawals")).toEqual([]);
  });

  it("gives an agent made later its maker's exceptions and lower roles with its all of, and one added while it's copied", async () => {
    await desk();
    const LATER = DESK + 1;
    const THIRD = DESK + 2;
    for (const [repoId, name] of [
      [LATER, "later"],
      [THIRD, "third"],
    ] as const)
      await deliver(home, { kind: "repo", id: repoId }, [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name,
          ownerId: A.person,
          visibility: "private",
        },
      ]);
    await made(WORKER, [A.agent, A.person]);
    await drainHome();
    await all("PUT", WORKER, "write");
    await takeOff(home, DESK, WORKER);
    await give(home, LATER, WORKER, "read");
    await drainHome();
    await made(CHILD, chainOf(CHILD));
    // Its copy is queued; its maker is kept out of one more before it runs.
    await takeOff(home, THIRD, WORKER);
    await drainHome();
    const held = (repoId: number): Promise<unknown> =>
      role(home, repoId, CHILD, chainOf(CHILD));
    expect(await held(REPOS.personRepo)).toBe("write");
    expect(await held(DESK)).toBe(null);
    expect(await held(LATER)).toBe("read");
    expect(await held(THIRD)).toBe(null);
  });

  it("counts an agent with only its maker's copied rows as its maker, and as itself once it's given one", async () => {
    await desk();
    await give(home, DESK, A.agent, "write");
    await made(WORKER, [A.agent, A.person]);
    await drainHome();
    const counts = async (): Promise<unknown> =>
      Reflect.get(
        Object(await answered(home, DESK, WORKER, [A.agent, A.person])),
        "countsAs",
      );
    expect(await role(home, DESK)).toBe("write");
    expect(await counts()).toMatchObject({ accountId: A.agent });
    await give(home, DESK, WORKER, "write");
    expect(await counts()).toBe(null);
  });

  it("tells an agent below, in one line that wakes nobody, that it lost what came through the one above (githost#686)", async () => {
    const told = vi
      .spyOn(ReachAgentToldOps, "tellBelow")
      .mockResolvedValue(undefined);
    try {
      await desk();
      await made(WORKER, [A.agent, A.person]);
      await made(CHILD, chainOf(CHILD));
      await drainHome();
      await all("PUT", WORKER, "maintain");
      await all("PUT", CHILD, "maintain");
      await drainHome();
      told.mockClear();
      expect((await all("DELETE", WORKER)).status).toBe(204);
      await drainHome();
      const below = told.mock.calls.map((c) => c[1]);
      expect(below).toEqual([
        expect.objectContaining({
          came: WORKER,
          to: null,
          agents: [{ accountId: CHILD, repoId: null, from: "maintain" }],
        }),
      ]);
      const m = below[0];
      const agent = m?.agents[0];
      if (m === undefined || agent === undefined) throw new Error("no line");
      await runInDurableObject(
        env.TenantDomain.getByName(home),
        async (instance: TenantDomain) => {
          const context = instance.context;
          if (context === undefined) throw new Error("no context");
          const lines = ReachAgentToldOps.deliveriesOf(context, {
            type: "told/agent-role",
            ...agent,
            to: m.to,
            by: m.by,
            at: m.at,
            came: m.came,
          });
          // Only the agent hears it, nothing wakes, and it names no repository to hold it from one that
          // can no longer read there.
          expect(
            lines.map((l) => [l.to, l.delivery.reach ?? null, l.delivery.repo]),
          ).toEqual([[CHILD, "send", null]]);
          expect(lines[0]?.delivery.subject.title).toMatch(
            /^You can no longer work in all of .+'s repositories: your access there came through [^ ,]+, and .+ removed [^ ]+'s role there\. If you still need it, tell [^ ]+\.$/,
          );
        },
      );
    } finally {
      told.mockRestore();
    }
  });

  it("tells a few agents below a message and queues the rest as the next (githost#686)", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await drainHome();
    const agents = Array.from({ length: 6 }, (_, i) => ({
      accountId: WORKER + 1000 + i,
      // A repository the Tenant doesn't know: each line is let go without a call.
      repoId: 999_999,
      from: "write" as const,
    }));
    const queued = await runInDurableObject(
      env.TenantDomain.getByName(home),
      async (instance: TenantDomain, state: DurableObjectState) => {
        const context = instance.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no context");
        const { sql } = state.storage;
        sql.exec("DELETE FROM actor_queue WHERE type = 'told/below'");
        await ReachAgentToldOps.tellBelow(context, {
          type: "told/below",
          came: WORKER,
          to: null,
          by: A.person,
          at: 1,
          agents,
        });
        const rest = sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'told/below'",
          )
          .toArray()
          .map((r) => JSON.parse(r.payload) as ReachAgentToldOps.BelowMessage);
        sql.exec("DELETE FROM actor_queue WHERE type = 'told/below'");
        return rest;
      },
    );
    expect(queued.map((m) => m.agents)).toEqual([
      agents.slice(ReachAgentToldOps.BELOW_EACH),
    ]);
  });

  it("takes all of away from those below in the same act", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await made(CHILD, chainOf(CHILD));
    await drainHome();
    await all("PUT", WORKER, "maintain");
    await all("PUT", CHILD, "maintain");
    await all("PUT", WORKER, "read");
    expect(await role(home, DESK, CHILD, chainOf(CHILD))).toBe("read");
    expect((await all("DELETE", WORKER)).status).toBe(204);
    expect(await role(home, DESK, CHILD, chainOf(CHILD))).toBe(null);
    await drainHome();
    expect(await rowsAt(home, "SELECT 1 FROM agent_all")).toEqual([]);
    expect(await rowsAt(home, "SELECT 1 FROM withdrawals")).toEqual([]);
  });

  it("never changes its own access", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("agent", 0),
        id: WORKER,
        login: "mona/worker",
        chain: [A.agent, A.person],
      },
    });
    const res = await env.TenantDomain.getByName(home).fetch(
      "https://tenant.local/reach/access/" +
        String(DESK) +
        "/" +
        String(WORKER),
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role: "admin", refs: null, paths: null }),
      },
    );
    expect(res.status).toBeGreaterThanOrEqual(403);
  });

  it("takes its maker's rows at another owner's Tenant, one queued step a Tenant", async () => {
    // The person's agent holds write at the org, and its home knows it (as views deliver it).
    await role(org, REPOS.orgRepo, A.agent, [A.person]);
    await runInDurableObject(
      env.TenantDomain.getByName(org),
      (_: TenantDomain, state: DurableObjectState) => {
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, admin: false, now: 1 },
          () =>
            state.storage.sql.exec(
              "INSERT INTO access (repo_id, account_id, role, given_at) VALUES (?, ?, 'write', 1)",
              REPOS.orgRepo,
              A.agent,
            ),
        );
      },
    );
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO sources (account_id, source_id, role) VALUES (?, ?, NULL)",
          A.agent,
          A.org,
        );
        state.storage.sql.exec(
          "INSERT INTO received_grants (account_id, repo_id, tenant_id, role) VALUES (?, ?, ?, 'write')",
          A.agent,
          REPOS.orgRepo,
          A.org,
        );
      },
    );
    await made(WORKER, [A.agent, A.person], {
      role: "write",
      repos: [REPOS.orgRepo],
    });
    await drainHome();
    expect(await role(org, REPOS.orgRepo)).toBe("write");
  });

  it("fills a row's path from its first request, once", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await give(home, DESK, WORKER, "write");
    await runInDurableObject(
      env.TenantDomain.getByName(home),
      (_: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE access SET creator_path = NULL");
      },
    );
    expect(await role(home, DESK)).toBe("write");
    const [row] = await rowsAt(
      home,
      "SELECT creator_path AS p FROM access WHERE account_id = " +
        String(WORKER),
    );
    expect(Reflect.get(Object(row), "p")).toMatch(/^(?:[0-9a-f]{16}){3}$/);
  });

  it("leaves a public repository's visitors out of its collaborators", async () => {
    await made(WORKER, [A.agent, A.person]);
    expect(await role(home, REPOS.personRepo)).toBe(null);
    expect(JSON.stringify(await people(home, REPOS.personRepo))).not.toContain(
      String(WORKER),
    );
  });

  /** Whom `id` counts as in a required review there; null, itself. */
  const countedOn = async (
    object: string,
    repoId: number,
    id: number,
    chain: readonly number[],
    homeId: number,
  ): Promise<number | null> =>
    Reach.countsAsOf(
      Reflect.get(
        Object(
          await ok(
            object,
            "GET",
            "/reach/role?repoId=" +
              String(repoId) +
              "&accountId=" +
              String(id) +
              "&chain=" +
              chain.join(",") +
              "&homeId=" +
              String(homeId),
            repoSvc("authorize"),
          ),
        ),
        "countsAs",
      ),
    )?.accountId ?? null;

  it("counts an organization's agent as its maker too, until a person gives it a role", async () => {
    const id = WORKER + 40;
    const chain = [A.orgAgent, A.person];
    await deliver(org, { kind: "account", id }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: id,
        login: "org/worker",
        kind: "Bot",
        ownerId: A.org,
        name: "worker",
      },
      standingEvent(2, id, 0),
      { type: "account/chain", seq: 3, at: 0, accountId: id, chain },
    ]);
    const counted = (): Promise<number | null> =>
      countedOn(org, REPOS.orgRepo, id, chain, A.org);
    expect(await counted()).toBe(A.orgAgent);
    // Its maker, which a person made, counts as itself.
    expect(
      await countedOn(org, REPOS.orgRepo, A.orgAgent, [A.person], A.org),
    ).toBe(null);
    await give(org, REPOS.orgRepo, id, "write");
    expect(await counted()).toBe(null);
  });

  it("counts as its maker still when an agent of its own tree gave it the role, and as itself when another's did", async () => {
    await desk();
    const SIBLING = WORKER + 41;
    const OTHER_LEAD = WORKER + 42;
    const chain = [A.agent, A.person];
    await made(WORKER, chain);
    await made(SIBLING, chain);
    await made(OTHER_LEAD, [A.person]);
    await give(home, DESK, A.agent, "admin");
    await give(home, DESK, OTHER_LEAD, "admin");
    // An agent holds what it's given, so the sibling that gives a role is an administrator by its own.
    await give(home, DESK, SIBLING, "admin");
    for (const [id, seq] of [
      [A.agent, 4],
      [SIBLING, 4],
      [WORKER, 4],
      [OTHER_LEAD, 4],
    ] as const)
      await deliver(home, { kind: "account", id }, [standingEvent(seq, id, 9)]);
    const givenBy = async (
      id: number,
      above: readonly number[],
    ): Promise<void> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...principal("agent", 9),
          id,
          login: "mona/giver-" + String(id),
          chain: [...above],
        },
      });
      const res = await env.TenantDomain.getByName(home).fetch(
        "https://tenant.local/reach/access/" +
          String(DESK) +
          "/" +
          String(WORKER),
        {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ role: "write", refs: null, paths: null }),
        },
      );
      expect([id, res.status, await res.json()]).toEqual([
        id,
        200,
        expect.anything(),
      ]);
    };
    const counted = (): Promise<number | null> =>
      countedOn(home, DESK, WORKER, chain, A.person);
    for (const [id, above] of [
      [A.agent, [A.person]],
      [SIBLING, chain],
    ] as const) {
      await givenBy(id, above);
      expect([id, await counted()]).toEqual([id, A.agent]);
    }
    await givenBy(OTHER_LEAD, [A.person]);
    expect(await counted()).toBe(null);
  });

  it("leaves the lists when it's retired", async () => {
    await desk();
    await made(WORKER, [A.agent, A.person]);
    await give(home, DESK, WORKER, "write");
    await deliver(home, { kind: "account", id: WORKER }, [
      { type: "account/retired", seq: 4, at: 0, accountId: WORKER },
      standingEvent(5, WORKER, 9, "ended"),
    ]);
    expect(await listed(home, DESK)).toBe(null);
    expect(JSON.stringify(await people(home, DESK))).not.toContain(
      String(WORKER),
    );
  });

  it("ranks the deepest chain in every read that takes one, and cascades from any agent in it", async () => {
    await desk();
    // Six agents between it and person's agent: eight links, with its person.
    const between = [1, 2, 3, 4, 5, 6].map((i) => WORKER + i);
    const chain = [...between, A.agent, A.person];
    for (let i = between.length - 1; i >= 0; i--)
      await made(between[i] ?? 0, chain.slice(i + 1));
    await made(WORKER, chain);
    await give(home, DESK, between[3] ?? 0, "write");
    await give(home, DESK, WORKER, "write");
    expect(await role(home, DESK, WORKER, chain)).toBe("write");
    expect(await listed(home, DESK)).toBe("write");
    for (const path of [
      "/views/repos?accountId=" + String(WORKER),
      "/directory/repos?sort=name&ownerId=" + String(A.person) + "&limit=10",
      "/feed/pull?kind=repos&limit=10",
      "/feed/pull?kind=events&limit=10",
      "/feed/pull?kind=reviews&limit=10",
    ]) {
      const answer = await asWorker(home, path, WORKER, chain);
      expect([path, answer.status, answer.body]).toEqual([
        path,
        200,
        expect.anything(),
      ]);
    }
    await takeOff(home, DESK, between[3] ?? 0);
    expect(await role(home, DESK, WORKER, chain)).toBe(null);
  });

  describe("its access read for an export", () => {
    const api: Caller = {
      kind: "service",
      iss: "api",
      purpose: "admin",
      for: "stranger",
    };
    const grantsOf = async (): Promise<unknown> =>
      ok(home, "GET", "/reach/repos/" + String(DESK) + "/grants", api);
    const row = (
      accountId: number,
      role: Reach.Role,
    ): Record<string, unknown> => ({
      accountId,
      role,
      refs: null,
      paths: null,
      giverRoot: null,
    });

    it("carries each collaborator row as it holds now: capped at a mark's cap, left out where one withdraws it", async () => {
      await desk();
      await made(WORKER, [A.agent, A.person]);
      await made(CHILD, chainOf(CHILD));
      await drainHome();
      await give(home, DESK, WORKER, "write");
      await give(home, DESK, CHILD, "write");
      expect(await grantsOf()).toEqual({
        grants: [row(WORKER, "write"), row(CHILD, "write")],
        next: null,
      });
      // Lowered: the mark caps the row below before its cascade lowers it.
      await give(home, DESK, WORKER, "read");
      expect(
        await rowsAt(
          home,
          "SELECT role FROM access WHERE account_id = " + String(CHILD),
        ),
      ).toEqual([{ role: "write" }]);
      expect(await grantsOf()).toEqual({
        grants: [row(WORKER, "read"), row(CHILD, "read")],
        next: null,
      });
      // Taken away: the row below is left out while its mark lives, and a page that leaves it out
      // still leads on.
      await takeOff(home, DESK, WORKER);
      expect(
        await rowsAt(
          home,
          "SELECT 1 FROM access WHERE account_id = " + String(CHILD),
        ),
      ).toEqual([{ 1: 1 }]);
      expect(await grantsOf()).toEqual({ grants: [], next: null });
      expect(
        await ok(
          home,
          "GET",
          "/reach/repos/" + String(DESK) + "/grants?limit=1",
          api,
        ),
      ).toEqual({ grants: [], next: CHILD });
    });
  });

  it("lets a person give up their own role, and nobody else's", async () => {
    const repo = REPOS.orgRepo;
    const at = (id: number) =>
      "/reach/access/" + String(repo) + "/" + String(id);
    // With none here, they hear what anybody would, not that there's nothing to leave.
    const none = await call(org, "DELETE", at(A.stranger), as("stranger"));
    expect([403, 404]).toContain(none.status);
    await none.text();
    await grantByInvitation(org, repo, "stranger", { role: "write" });
    const others = await call(org, "DELETE", at(A.member), as("stranger"));
    expect(others.status).toBe(403);
    await others.text();
    // Nor by their token without administration: write, nor by an agent of theirs: it stays.
    const held = () =>
      rowsAt(
        org,
        "SELECT role FROM access WHERE repo_id = " +
          String(repo) +
          " AND account_id = " +
          String(A.stranger),
      );
    const me = principal("stranger");
    for (const sub of [
      {
        ...me,
        token: {
          id: "t1",
          scopes: { administration: "read", metadata: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
      { ...principal("agent"), owner: A.stranger, chain: [A.stranger] },
    ] as const) {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub,
      });
      const refused = await env.TenantDomain.getByName(org).fetch(
        "https://tenant.local" + at(A.stranger),
        { method: "DELETE", headers: { Authorization: "Bearer " + seal } },
      );
      expect(refused.status, await refused.text()).toBe(403);
      expect(await held()).toEqual([{ role: "write" }]);
    }
    await ok(org, "DELETE", at(A.stranger), as("stranger"));
    expect(
      await rowsAt(
        org,
        "SELECT 1 FROM access WHERE repo_id = " +
          String(repo) +
          " AND account_id = " +
          String(A.stranger),
      ),
    ).toEqual([]);
  });

  it("lets anyone an agent answers to take its role away, administrator or not (githost#686)", async () => {
    // hubot administers nothing at the org; its own agent there was given a role by someone who does.
    const KIT = 2 ** 40 + 950;
    const repo = REPOS.orgRepo;
    await runInDurableObject(
      env.TenantDomain.getByName(org),
      (_: TenantDomain, state: DurableObjectState) => {
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, admin: false, now: 1 },
          () =>
            state.storage.sql.exec(
              "INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES (?, ?, 'write', ?, 1)",
              repo,
              KIT,
              creatorPath(A.stranger, [A.stranger], KIT, () => false),
            ),
        );
      },
    );
    const at = "/reach/access/" + String(repo) + "/" + String(KIT);
    // Someone it doesn't answer to, who doesn't administer the repository, is refused.
    const byOther = await call(org, "DELETE", at, as("member"));
    expect(byOther.status).toBe(403);
    await byOther.text();
    // Its own person is not.
    await ok(org, "DELETE", at, as("stranger"));
    expect(
      await rowsAt(
        org,
        "SELECT 1 FROM access WHERE account_id = " + String(KIT),
      ),
    ).toEqual([]);
    // Its maker stays on record here, as the directory has it anywhere.
    await deliver(org, { kind: "account", id: KIT }, [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: KIT,
        login: "stranger/kit",
        kind: "Bot",
        ownerId: A.stranger,
        name: "kit",
      },
      standingEvent(2, KIT, 0),
      {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: KIT,
        chain: [A.stranger],
      },
    ]);
    // Taken off, nothing says that the private repository is here: again, it's as one nobody has, and so is one its
    // agent never had a role in, to its person and to anybody else who can't see it.
    const heard = async (
      repoId: number,
      id: number,
      who: Account,
    ): Promise<readonly [number, string]> => {
      const res = await call(
        org,
        "DELETE",
        "/reach/access/" + String(repoId) + "/" + String(id),
        as(who),
      );
      return [res.status, await res.text()];
    };
    const NOBODYS = 987_654;
    for (const id of [KIT, KIT + 1, A.member]) {
      const missing = await heard(NOBODYS, id, "stranger");
      expect(missing[0]).toBe(404);
      expect(await heard(repo, id, "stranger")).toEqual(missing);
    }
  });

  it("tells a lead of no repository it can't see through an agent of its own with all of them", async () => {
    const repo = REPOS.orgRepo;
    const NOBODYS = 987_654;
    const known = (id: number, chain: readonly number[] | undefined) =>
      deliver(org, { kind: "account", id }, [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: id,
          login: "octo/agent-" + String(id),
          kind: "Bot",
          ownerId: A.org,
          name: "agent-" + String(id),
        },
        standingEvent(2, id, 0),
        ...(chain === undefined
          ? []
          : [
              {
                type: "account/chain" as const,
                seq: 3,
                at: 0,
                accountId: id,
                chain,
              },
            ]),
      ]);
    const takes = async (
      lead: number,
      root: number,
      repos: "all" | readonly number[],
      repoId: number,
    ): Promise<readonly [number, string]> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...principal("orgAgent"),
          id: lead,
          chain: [root],
          grantVersion: 0,
          token: {
            id: "t" + String(lead),
            scopes: { administration: "write", metadata: "read" },
            repos,
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      const res = await env.TenantDomain.getByName(org).fetch(
        "https://tenant.local/reach/access/" +
          String(repoId) +
          "/" +
          String(lead + 1),
        { method: "DELETE", headers: { Authorization: "Bearer " + seal } },
      );
      return [res.status, await res.text()];
    };
    // Made by somebody who can't see it, so "all of" gives the helper nothing there.
    const LEAD = 2 ** 40 + 960;
    // Made by an owner, and the lead has a role there, but its token is for no repository.
    const NARROW = 2 ** 40 + 970;
    // As LEAD, but only the directory knows who made its helper: the chain hasn't come here yet.
    const EARLY = 2 ** 40 + 980;
    const agent = env.directory.prepare(
      "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?1, ?2, ?3, ?3, ?4)",
    );
    await env.directory.batch([
      agent.bind(EARLY, A.org, "early", A.stranger),
      agent.bind(EARLY + 1, A.org, "early-helper", EARLY),
    ]);
    for (const [lead, root] of [
      [LEAD, A.stranger],
      [NARROW, A.person],
      [EARLY, A.stranger],
    ] as const) {
      await known(lead, [root]);
      await known(lead + 1, lead === EARLY ? undefined : [lead, root]);
      await ok(
        org,
        "PUT",
        "/reach/agents/" + String(lead + 1) + "/all",
        as("person"),
        { role: "read" },
      );
    }
    await ok(
      org,
      "PUT",
      "/reach/access/" + String(repo) + "/" + String(NARROW),
      as("person"),
      { role: "write", refs: null, paths: null },
    );
    const missing = await takes(LEAD, A.stranger, "all", NOBODYS);
    expect(missing[0]).toBe(404);
    expect(await takes(LEAD, A.stranger, "all", repo)).toEqual(missing);
    expect(await takes(LEAD, A.stranger, "all", repo)).toEqual(missing);
    expect(await takes(EARLY, A.stranger, "all", repo)).toEqual(missing);
    // One that does reach it is taken off, and then there's nothing left to take.
    expect((await takes(NARROW, A.person, [], repo))[0]).toBe(204);
    expect(await takes(NARROW, A.person, [], repo)).toEqual(missing);
  });
});

// repo/can.ts holds this Tenant's answer for a minute. Real Repos here, so what's tested is both
// halves: the change here, and the next read there.
describe("a role change holds on the next read of every repository that held the old one", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");

  /** A private repository of the org's, constructed as RepoService does, which lists it here. */
  async function repository(repoId: number): Promise<void> {
    const made = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
      "https://repo/",
      {
        method: "POST",
        headers: {
          authorization:
            "Bearer " + String(await sealFor(repoSvc("construct"))),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          repoId,
          ownerId: A.org,
          tenantId: A.org,
          name: "held-" + String(repoId),
          visibility: "private",
        }),
      },
    );
    expect(made.status, await made.text()).toBe(201);
  }

  /** The status `who` gets reading the repository's issues, an answer a read may hold. */
  async function reads(repoId: number, who: Account): Promise<number> {
    const res = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
      "https://repo/issues",
      {
        headers: { authorization: "Bearer " + String(await sealFor(as(who))) },
      },
    );
    await res.text();
    return res.status;
  }

  async function team(repoId: number): Promise<string> {
    const made = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "held",
      name: "held",
    });
    const path = "/reach/teams/" + String(Reflect.get(Object(made), "teamId"));
    await ok(t(), "PUT", path + "/grants/" + String(repoId), as("person"), {
      role: "read",
    });
    return path;
  }

  it("deleting the organization takes everyone's role on it, on a request that already has the repository's id, until it's restored (githost/githost#362)", async () => {
    await repository(7110);
    await grantByInvitation(t(), 7110, "stranger", { role: "write" });
    const asked = ["person", "member", "stranger"] as const;
    const all = async (): Promise<number[]> => {
      const got: number[] = [];
      for (const who of asked) got.push(await reads(7110, who));
      return got;
    };
    expect(await all()).toEqual([200, 200, 200]);
    const marked = (
      seq: number,
      deletion: { at: number; by: number; until: number } | null,
    ) =>
      deliver(t(), { kind: "account", id: A.org }, [
        {
          type: "account/deletion",
          seq,
          at: 0,
          accountId: A.org,
          deletion,
        },
      ]);
    await marked(2, { at: 1_000, by: A.person, until: 2_000 });
    // The queue's telling, for the answers the repository holds.
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (instance: TenantDomain) => instance.alarm(),
    );
    expect(await all()).toEqual([404, 404, 404]);
    // And whom it would ask of several, or tell.
    const authorize = repoSvc("authorize");
    expect(
      await ok(t(), "POST", "/reach/roles", authorize, {
        repos: [7110],
        accounts: asked.map((who) => A[who]),
      }),
    ).toEqual({ roles: [] });
    expect(
      await ok(t(), "GET", "/reach/approvers?repoId=7110", authorize),
    ).toEqual({ ids: [] });
    await marked(3, null);
    expect(await all()).toEqual([200, 200, 200]);
  });

  it("a status removed at its home, or in one repository that has a copy, is removed in every other, and asked again after one failed", async () => {
    const repos = [7101, 7102, 7103] as const;
    for (const id of repos) await repository(id);
    const say = async (): Promise<number> =>
      Number(
        Reflect.get(
          Object(
            await ok(t(), "POST", "/statuses", as("orgAgent"), {
              text: "The key is hunter2",
              issue: { repoId: repos[0], repo: "x/a", number: 1 },
              copies: [repos[1], repos[2]],
            }),
          ),
          "id",
        ),
      );
    const copies = (repoId: number, sql: string): Promise<unknown[]> =>
      runInDurableObject(
        env.RepoDomain.getByName("r" + String(repoId)),
        (_i: unknown, state: DurableObjectState) =>
          state.storage.sql.exec(sql).toArray(),
      );
    /** The repositories told that this one is removed. */
    const told = async (id: number): Promise<number[]> => {
      const found: number[] = [];
      for (const r of repos)
        if (
          (
            await copies(
              r,
              "SELECT 1 FROM said WHERE removed_at IS NOT NULL AND status_id = " +
                String(id),
            )
          ).length > 0
        )
          found.push(r);
      return found;
    };
    const remove = async (
      id: number,
      q: string,
      who: Caller,
    ): Promise<number> => {
      const r = await call(t(), "DELETE", "/statuses/" + String(id) + q, who);
      await r.text();
      return r.status;
    };
    const text = async (id: number): Promise<unknown> =>
      Reflect.get(
        Object(await ok(t(), "GET", "/statuses/" + String(id), as("orgAgent"))),
        "text",
      );
    const one = await say();
    expect(await remove(one, "", as("orgAgent"))).toBe(204);
    expect(await told(one)).toEqual([...repos]);
    const two = await say();
    const from = (repoId: number) =>
      "?repoId=" + String(repoId) + "&by=" + String(A.person) + "&at=5";
    expect(await remove(two, from(7199), repoSvc("status"))).toBe(404);
    expect(await told(two)).toEqual([]);
    // One can't take it now: the words stay at the home, so it's asked again.
    await copies(repos[2], "ALTER TABLE said RENAME TO away");
    expect(
      await remove(two, from(repos[1]), repoSvc("status")),
    ).toBeGreaterThanOrEqual(500);
    expect(await text(two)).toBe("The key is hunter2");
    await copies(repos[2], "ALTER TABLE away RENAME TO said");
    expect(await remove(two, from(repos[1]), repoSvc("status"))).toBe(204);
    // The one that asks empties its own.
    expect(await told(two)).toEqual([repos[0], repos[2]]);
    expect(await text(two)).toBe("");
  });

  it("a collaborator removed, and a role lowered below what the read needs", async () => {
    await repository(701);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    const access = "/reach/access/701/" + String(A.member);
    await ok(t(), "PUT", access, as("person"), { role: "admin" });
    expect(await reads(701, "member")).toBe(200);
    await ok(t(), "DELETE", access, as("person"));
    expect(await reads(701, "member")).toBe(404);
    // A read needs only the role read, so a lowered one shows in what the repository says it is.
    const permission = async (): Promise<unknown> => {
      const res = await env.RepoDomain.getByName("r701").fetch(
        "https://repo/",
        {
          headers: {
            authorization: "Bearer " + String(await sealFor(as("member"))),
          },
        },
      );
      const view: unknown = await res.json();
      return Reflect.get(Object(view), "permission");
    };
    await ok(t(), "PUT", access, as("person"), { role: "admin" });
    expect(await permission()).toBe("admin");
    await ok(t(), "PUT", access, as("person"), { role: "read" });
    expect(await permission()).toBe("read");
    expect(await reads(701, "member")).toBe(200);
  });

  it("someone taken off a team, a team's grant withdrawn, and a team deleted", async () => {
    await repository(702);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    const path = await team(702);
    const onTeam = path + "/members/" + String(A.member);
    const grant = path + "/grants/702";
    for (const [method, undo, redo] of [
      ["member", onTeam, null],
      ["grant", grant, { role: "read" }],
      ["team", path, null],
    ] as const) {
      await ok(t(), "PUT", onTeam, as("person"));
      expect(await reads(702, "member"), method).toBe(200);
      await ok(t(), "DELETE", undo, as("person"));
      expect(await reads(702, "member"), method).toBe(404);
      if (redo !== null) await ok(t(), "PUT", undo, as("person"), redo);
    }
  });

  it("a member leaving the organization, and its base role lowered", async () => {
    await repository(703);
    expect(await reads(703, "member")).toBe(200);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    expect(await reads(703, "member")).toBe(404);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: "read" });
    expect(await reads(703, "member")).toBe(200);
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("person"));
    expect(await reads(703, "member")).toBe(404);
  });

  it("a public repository made private, for a signed-in reader who asked while it was public", async () => {
    await repository(704);
    const at = (method: string, path: string, who: Account, body?: unknown) =>
      (async (): Promise<number> => {
        const res = await env.RepoDomain.getByName("r704").fetch(
          "https://repo" + path,
          {
            method,
            headers: {
              authorization: "Bearer " + String(await sealFor(as(who))),
              "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          },
        );
        await res.text();
        return res.status;
      })();
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("person"));
    expect(await at("PATCH", "/", "person", { visibility: "public" })).toBe(
      200,
    );
    // The view asks the Tenant for the exact role, and its answer is held.
    // The Tenant hears it's public, so only what it answers, not its lag, decides.
    const repo = env.RepoDomain.getByName("r704");
    for (let n = 0; n < 5 && (await runDurableObjectAlarm(repo)); n++);
    expect(
      await runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_: TenantDomain, state: DurableObjectState) =>
          DirectorySql.selectRepo(state.storage.sql, 704)?.visibility,
      ),
    ).toBe("public");
    const view = await env.RepoDomain.getByName("r704").fetch("https://repo/", {
      headers: {
        authorization: "Bearer " + String(await sealFor(as("member"))),
      },
    });
    const seen: unknown = await view.json();
    expect(await at("GET", "/issues", "member")).toBe(200);
    expect(await at("PATCH", "/", "person", { visibility: "private" })).toBe(
      200,
    );
    expect(await at("GET", "/issues", "member")).toBe(404);
    expect(await at("GET", "/", "member")).toBe(404);
    // It had read as anyone does, not as someone with a role here.
    expect(seen).toMatchObject({ permission: "read", inside: false });
  });

  it("finds the repositories an agent worked in without reading what it did in each (#661)", async () => {
    const most = declared(TENANT_ROUTES, "GET", "/stops/:accountId").read;
    await runInDurableObject(
      env.TenantDomain.getByName(tenantName("person")),
      async (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        const fill = (repos: number, acts: number): void => {
          sql.exec("DELETE FROM actor_feed WHERE account_id = ?", A.agent);
          sql.exec(
            "WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?1 * ?2) " +
              "INSERT INTO actor_feed (account_id, at, tenant_id, seq, repo_id, kind, payload) " +
              "SELECT ?3, i, 1, i + 1, 1 + i % ?1, 'git.push', '{}' FROM n",
            repos,
            acts,
            A.agent,
          );
        };
        const used = async (): Promise<{ ids: number[]; read: number }> => {
          let ids: number[] = [];
          const { read } = await rowsIn(
            sql,
            async () => {
              ids = ViewsSql.selectWorkedIn(
                sql,
                A.agent,
                Stops.MAX_LOOKED,
                Stops.MAX_ASKED + 1,
              );
            },
            true,
          );
          return { ids, read };
        };
        fill(3, 2);
        const few = await used();
        fill(3, 2_000);
        // The one it acted in last first, at the same rows for six acts as for six thousand.
        expect(few.ids).toEqual([3, 2, 1]);
        expect(await used()).toEqual(few);
        // Past the repositories it looks at, no more rows, and still within the route's.
        fill(Stops.MAX_LOOKED, 2);
        const full = await used();
        fill(Stops.MAX_LOOKED * 2, 2);
        const past = await used();
        console.log("WORKED ROWS", few.read, full.read, past.read);
        expect(past.ids).toHaveLength(Stops.MAX_ASKED + 1);
        expect(past.read).toBeLessThanOrEqual(full.read + 5);
        expect(past.read).toBeLessThanOrEqual(most);
      },
    );
  });

  it("an agent stopped at its home, in another owner's repository it worked in", async () => {
    const home = tenantName("person");
    await deliver(home, { kind: "account", id: A.agent }, [
      standingEvent(3, A.agent, 3),
    ]);
    for (const id of [706, 707, 708]) {
      await repository(id);
      await runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_: TenantDomain, state: DurableObjectState) => {
          seeded(state, () => {
            ReachSql.putAccess(
              state.storage.sql,
              id,
              A.agent,
              {
                role: "write",
                refs: null,
                paths: null,
              },
              Date.now(),
            );
          });
        },
      );
    }
    const repo = (id: number): ReturnType<typeof env.RepoDomain.getByName> =>
      env.RepoDomain.getByName("r" + String(id));
    const opens = async (id: number): Promise<number> => {
      const res = await repo(id).fetch("https://repo/issues", {
        method: "POST",
        headers: {
          authorization: "Bearer " + String(await sealFor(as("agent"))),
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "A thing", body: "" }),
      });
      expect(res.status, await res.text()).toBe(201);
      return res.status;
    };
    // It worked in two, one since deleted, and only read the third.
    expect([await opens(706), await opens(707)]).toEqual([201, 201]);
    expect(await reads(708, "agent")).toBe(200);
    // What it did reaches its home's record of it: from the repository, through the owner's Tenant.
    const worked = (): Promise<unknown> =>
      runInDurableObject(
        env.TenantDomain.getByName(home),
        (_: TenantDomain, state: DurableObjectState) =>
          ViewsSql.selectWorkedIn(state.storage.sql, A.agent, 10, 10).toSorted(
            (x, y) => x - y,
          ),
      );
    await expect
      .poll(
        async () => {
          for (const object of [
            repo(706),
            repo(707),
            env.TenantDomain.getByName(t()),
          ])
            await runDurableObjectAlarm(object);
          return await worked();
        },
        { timeout: 5000 },
      )
      .toEqual([706, 707]);
    const deleted = await repo(707).fetch("https://repo/", {
      method: "DELETE",
      headers: {
        authorization: "Bearer " + String(await sealFor(as("person"))),
      },
    });
    expect(deleted.status, await deleted.text()).toBe(204);
    await runInDurableObject(repo(706), (_, state: DurableObjectState) => {
      const { sql } = state.storage;
      const actor = { accountId: A.agent, ownerId: A.person };
      const { workflowId } = CiRunsSql.registerWorkflow(
        sql,
        706,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        1,
      );
      for (const status of ["in_progress", "completed"] as const)
        CiRunsSql.insertRun(
          sql,
          706,
          {
            workflowId,
            title: null,
            event: "push",
            headOid: "a".repeat(40),
            headBranch: "main",
            actor,
            triggeringActor: actor,
            status,
            pulls: [],
            act: Acts.NOBODY,
            noSecrets: null,
          },
          1,
        );
    });
    const left = async (who: Account): Promise<unknown> => {
      const res = await env.TenantDomain.getByName(home).fetch(
        "https://tenant.local/stops/" + String(A.agent),
        {
          headers: {
            authorization: "Bearer " + String(await sealFor(as(who))),
          },
        },
      );
      return [res.status, await res.json()];
    };
    const missing = [404, expect.objectContaining({ type: "not-found" })];
    expect(await left("person")).toEqual(missing);
    await deliver(home, { kind: "account", id: A.agent }, [
      standingEvent(4, A.agent, 9, "live", { at: 5, by: "mona" }),
    ]);
    // Each is asked as the page is opened, with nothing told of the stop; the deleted one holds nothing.
    expect(await left("person")).toEqual([
      200,
      {
        done: true,
        merging: 0,
        pulls: [],
        running: 1,
        runs: [{ repoId: 706, runId: 1, name: "CI" }],
      },
    ]);
    expect(await left("stranger")).toEqual(missing);
    // Started again, there's nothing to say; stopped again, what it has going now.
    await deliver(home, { kind: "account", id: A.agent }, [
      standingEvent(5, A.agent, 10),
    ]);
    expect(await left("person")).toEqual(missing);
    await deliver(home, { kind: "account", id: A.agent }, [
      standingEvent(6, A.agent, 11, "live", { at: 6, by: "mona" }),
    ]);
    expect(await left("person")).toMatchObject([
      200,
      { done: true, running: 1 },
    ]);
  });

  it("an agent's version raised at this Tenant, for a seal that still names the old one", async () => {
    await repository(705);
    await ok(
      t(),
      "PUT",
      "/reach/access/705/" + String(A.orgAgent),
      as("person"),
      {
        role: "read",
      },
    );
    expect(await reads(705, "orgAgent")).toBe(200);
    await deliver(t(), { kind: "account", id: A.orgAgent }, [
      standingEvent(3, A.orgAgent, 1),
    ]);
    await runDurableObjectAlarm(env.TenantDomain.getByName(t()));
    // The seal names version 0: grant-stale, for the front to fetch a fresh one.
    expect(await reads(705, "orgAgent")).toBe(401);
  });

  it("notes a repository that asks, a minute apart, without a row (the wiki's What-githost-may-cost, rule 2)", async () => {
    // Rows of noting the asker alone, counted as Cloudflare bills them: a repository asks about once
    // a minute while it's active (repo/can.ts holds an answer ROLE_HELD_MS).
    const rows = await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (tenant: TenantDomain) => {
        const context = tenant.initContext(directoryReads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        const cursors: ReturnType<SqlStorage["exec"]>[] = [];
        const exec = context.sql.exec.bind(context.sql);
        Object.defineProperty(context.sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]) => {
            const cursor = exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          },
        });
        const now = Date.now();
        for (let minute = 1; minute <= 10; minute++)
          ReachAskersOps.asked(context, 730, now + minute * 61_000);
        Reflect.deleteProperty(context.sql, "exec");
        let read = 0;
        let written = 0;
        for (const c of cursors) {
          read += c.rowsRead;
          written += c.rowsWritten;
        }
        return { read, written };
      },
    );
    console.log(
      "role askers, rows per active repository-minute: " +
        String(rows.read / 10) +
        " read, " +
        String(rows.written / 10) +
        " written",
    );
    expect(rows).toEqual({ read: 0, written: 0 });
  });

  it("more repositories than one request tells: the one named at once, the rest from the queue", async () => {
    const ids = [711, 712, 713, 714, 715, 716, 717, 718, 719, 720];
    for (const id of ids) await repository(id);
    for (const id of ids) expect(await reads(id, "member")).toBe(200);
    await ok(t(), "PUT", "/reach/base", as("person"), { base: null });
    const stub = env.TenantDomain.getByName(t());
    for (let i = 0; i < 10 && (await runDurableObjectAlarm(stub)); i++);
    for (const id of ids)
      expect(await reads(id, "member"), String(id)).toBe(404);
    // All told: nothing is left to tell (the askers are the Tenant's memory, never a row).
    const left = await runInDurableObject(stub, (tenant: TenantDomain) => {
      const context = tenant.context;
      if (context === undefined) return -1;
      return [...context.askers.values()].filter(
        (asker) => asker.epoch < context.entity.epoch,
      ).length;
    });
    expect(left).toBe(0);
  });
});

// Archived repositories leave the review lists that span repositories. Real Repos here: an archive's
// facts reach the Tenant.
describe("archived repositories, as the Tenant learns of them", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");

  async function repository(repoId: number): Promise<void> {
    const made = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
      "https://repo/",
      {
        method: "POST",
        headers: {
          authorization:
            "Bearer " + String(await sealFor(repoSvc("construct"))),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          repoId,
          ownerId: A.org,
          tenantId: A.org,
          name: "kept-" + String(repoId),
          visibility: "private",
        }),
      },
    );
    expect(made.status, await made.text()).toBe(201);
  }

  async function archive(repoId: number, archived: boolean): Promise<void> {
    const res = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
      "https://repo/",
      {
        method: "PATCH",
        headers: {
          authorization: "Bearer " + String(await sealFor(as("person"))),
          "content-type": "application/json",
        },
        body: JSON.stringify({ settings: { archived } }),
      },
    );
    expect(res.status, await res.text()).toBe(200);
  }

  /** Every alarm due, on the Tenant and the repositories, until none is left. */
  async function drain(repoIds: readonly number[]): Promise<void> {
    const stubs = [
      env.TenantDomain.getByName(t()),
      ...repoIds.map((id) => env.RepoDomain.getByName("r" + String(id))),
    ];
    for (let i = 0; i < 10; i++) {
      let ran = false;
      for (const stub of stubs) {
        await runInDurableObject(
          stub,
          (_i: unknown, state: DurableObjectState) =>
            state.storage.sql
              .exec("UPDATE actor_queue SET scheduled = 0 RETURNING messageId")
              .toArray(),
        );
        if (await runDurableObjectAlarm(stub)) ran = true;
      }
      if (!ran) return;
    }
  }

  const tenantSql = <T>(fn: (sql: SqlStorage) => T): Promise<T> =>
    runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_i: unknown, state: DurableObjectState) => fn(state.storage.sql),
    );
  const archivedIds = (): Promise<number[]> =>
    tenantSql((sql) =>
      sql
        .exec<{ readonly id: number }>(
          "SELECT repo_id AS id FROM repos WHERE archived = 1 ORDER BY repo_id",
        )
        .toArray()
        .map((r) => r.id),
    );

  it("hears an archive and an unarchive through the repository's facts", async () => {
    await repository(721);
    await archive(721, true);
    await drain([721]);
    expect(await archivedIds()).toEqual([721]);
    await archive(721, false);
    await drain([721]);
    expect(await archivedIds()).toEqual([]);
  });
});

describe("the record of who was given access", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");
  const log = async (object: string): Promise<Audit.Entry[]> =>
    runInDurableObject(
      env.TenantDomain.getByName(object),
      (_: TenantDomain, state: DurableObjectState) =>
        AuditSql.selectAfter(state.storage.sql, 0, 1000).map((r) => r.entry),
    );
  /** What `act` adds to the log, in short: what, whose, to what, before, after. */
  const added = async (act: () => Promise<unknown>): Promise<Audit.Entry[]> => {
    const before = (await log(t())).length;
    await act();
    return (await log(t())).slice(before);
  };
  const short = (entries: readonly Audit.Entry[]): unknown[] =>
    entries.map((e) => [
      e.what,
      e.who?.kind,
      e.who?.id,
      e.on.kind,
      e.on.id,
      e.before,
      e.after,
    ]);
  const whole = (role: string): object => ({ role, refs: null, paths: null });

  it("says a team maintainer's joining, role changes and leaving, a member's as before", async () => {
    const team = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "keepers",
      name: "Keepers",
    });
    const teamId = Number(field(team, "teamId"));
    const at =
      "/reach/teams/" + String(teamId) + "/members/" + String(A.member);
    const entries = await added(async () => {
      await ok(t(), "PUT", at, as("person"), { role: "maintainer" });
      // The same role again changes nothing, and says nothing.
      await ok(t(), "PUT", at, as("person"), { role: "maintainer" });
      await ok(t(), "PUT", at, as("person"), { role: "member" });
      // A plain member's try writes nothing.
      await ok(t(), "PUT", at, as("member"), {}).catch(() => null);
      await ok(t(), "PUT", at, as("person"), { role: "maintainer" });
      await ok(t(), "DELETE", at, as("person"));
      await ok(t(), "PUT", at, as("person"));
    });
    const as_ = (role: string): object => ({ member: true, role });
    expect(short(entries)).toEqual([
      [
        "team-member",
        "account",
        A.member,
        "team",
        teamId,
        null,
        as_("maintainer"),
      ],
      [
        "team-member",
        "account",
        A.member,
        "team",
        teamId,
        as_("maintainer"),
        as_("member"),
      ],
      [
        "team-member",
        "account",
        A.member,
        "team",
        teamId,
        as_("member"),
        as_("maintainer"),
      ],
      [
        "team-member",
        "account",
        A.member,
        "team",
        teamId,
        as_("maintainer"),
        null,
      ],
      // A member joins as 0016 said it.
      [
        "team-member",
        "account",
        A.member,
        "team",
        teamId,
        null,
        { member: true },
      ],
    ]);
  });

  it("says who, through what, whose, to what, and the whole grant before and after", async () => {
    const path =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.member);
    const given = await added(() =>
      ok(t(), "PUT", path, as("person"), { role: "write", paths: ["docs/"] }),
    );
    expect(given).toEqual([
      {
        v: 1,
        act: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
        at: expect.any(Number) as number,
        by: { kind: "user", id: A.person, owner: null, chain: [] },
        admin: false,
        through: { kind: "signed-in", id: null, session: null },
        from: null,
        what: "role",
        who: { kind: "account", id: A.member },
        on: { kind: "repository", id: REPOS.orgRepo },
        before: null,
        after: { role: "write", refs: null, paths: ["docs/"] },
      },
    ]);
    const changed = await added(() =>
      ok(t(), "PUT", path, as("person"), { role: "admin" }),
    );
    expect(changed.map((e) => [e.before, e.after])).toEqual([
      [
        { role: "write", refs: null, paths: ["docs/"] },
        { role: "admin", refs: null, paths: ["docs/"] },
      ],
    ]);
    // The same again changes nothing, and says nothing.
    expect(
      await added(() => ok(t(), "PUT", path, as("person"), { role: "admin" })),
    ).toEqual([]);
    const taken = await added(() => ok(t(), "DELETE", path, as("person")));
    expect(taken.map((e) => [e.before, e.after])).toEqual([
      [{ role: "admin", refs: null, paths: ["docs/"] }, null],
    ]);
  });

  it("has an organization from its start, and nothing for a refused change", async () => {
    const [first, base] = await log(t());
    expect(first).toMatchObject({
      by: { id: A.person },
      from: { act: null, why: "organization-made" },
      what: "member",
      who: { id: A.person },
      before: null,
      after: { role: "owner" },
    });
    expect(base).toMatchObject({
      act: first?.act,
      what: "base-role",
      who: { kind: "everyone", id: A.org },
      after: { role: "read" },
    });
    expect(
      await added(async () => {
        const res = await call(t(), "PUT", "/reach/base", as("member"), {
          base: "admin",
        });
        expect(res.status).toBe(403);
      }),
    ).toEqual([]);
  });

  it("covers invitations, members and teams, and one act says all it did", async () => {
    const invited = await added(() =>
      grantByInvitation(t(), REPOS.orgRepo, "newOrg", { role: "triage" }),
    );
    const expiresAt: unknown = expect.any(Number);
    expect(short(invited)).toEqual([
      [
        "invitation",
        "account",
        A.newOrg,
        "repository",
        REPOS.orgRepo,
        null,
        { ...whole("triage"), expiresAt },
      ],
      [
        "invitation",
        "account",
        A.newOrg,
        "repository",
        REPOS.orgRepo,
        { ...whole("triage"), expiresAt },
        null,
      ],
      [
        "role",
        "account",
        A.newOrg,
        "repository",
        REPOS.orgRepo,
        null,
        whole("triage"),
      ],
    ]);
    // The inviter asked; the invitee accepted, which gave the role.
    expect(invited.map((e) => e.by?.id)).toEqual([
      A.person,
      A.newOrg,
      A.newOrg,
    ]);
    expect(invited[1]?.act).toBe(invited[2]?.act);

    const team = await ok(t(), "POST", "/reach/teams", as("person"), {
      slug: "door",
      name: "Door",
    });
    const teamId = Number(Reflect.get(Object(team), "teamId"));
    const at = "/reach/teams/" + String(teamId);
    const gone = await added(async () => {
      await ok(
        t(),
        "PUT",
        at + "/members/" + String(A.member),
        as("person"),
        {},
      );
      await ok(
        t(),
        "PUT",
        at + "/grants/" + String(REPOS.orgRepo),
        as("person"),
        { role: "maintain" },
      );
      await ok(t(), "DELETE", at, as("person"));
      // Its member and grant go from the queue, as following from the act that deleted it.
      await runInDurableObject(
        env.TenantDomain.getByName(t()),
        async (instance: TenantDomain, state: DurableObjectState) => {
          for (let i = 0; i < 20 && going(state); i++) {
            state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
            await instance.alarm();
          }
        },
      );
    });
    const isMember = { member: true };
    expect(short(gone)).toEqual([
      ["team-member", "account", A.member, "team", teamId, null, isMember],
      [
        "role",
        "team",
        teamId,
        "repository",
        REPOS.orgRepo,
        null,
        { role: "maintain" },
      ],
      ["team-member", "account", A.member, "team", teamId, isMember, null],
      [
        "role",
        "team",
        teamId,
        "repository",
        REPOS.orgRepo,
        { role: "maintain" },
        null,
      ],
    ]);
    expect(gone[2]?.act).toBe(gone[3]?.act);
    expect(gone[2]).toMatchObject({
      by: { id: A.person },
      from: { why: "team-deleted" },
    });
    const left = await added(() =>
      ok(t(), "DELETE", "/reach/members/" + String(A.member), as("member")),
    );
    expect(left).toMatchObject([
      { what: "member", by: { id: A.member }, after: null },
    ]);
  });

  it("names the agent that made a repository, and its chain up to the person", async () => {
    const repoId = REPOS.orgRepo + 900;
    const above = [A.orgAgent + 60, A.orgAgent + 61, A.person];
    const given = await added(() =>
      deliver(t(), { kind: "repo", id: repoId }, [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name: "made",
          ownerId: A.org,
          visibility: "private",
        },
        {
          type: "repo/made",
          seq: 2,
          at: 0,
          repoId,
          makers: [A.orgAgent, ...above],
          cause: null,
        },
      ]),
    );
    // Only this account's own agents get the role, never the person or an agent unknown here.
    expect(short(given)).toEqual([
      [
        "role",
        "account",
        A.orgAgent,
        "repository",
        repoId,
        null,
        whole("admin"),
      ],
    ]);
    expect(given[0]).toMatchObject({
      by: { kind: "agent", id: A.orgAgent, owner: A.org, chain: above },
      from: { act: null, why: "repository-made" },
    });
  });

  /** Two of the organization's agents, `lead` and the `maker` it started, which works in all of its repositories. */
  const lead = A.orgAgent + 70;
  const maker = A.orgAgent + 71;
  const withAgents = (): Promise<void> =>
    runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        for (const id of [lead, maker]) {
          DirectorySql.putAccount(sql, {
            accountId: id,
            login: "octo-org/a" + String(id),
            kind: "Bot",
            name: "a" + String(id),
            ownerId: A.org,
          });
          ReachSql.putStanding(sql, id, {
            version: 1,
            state: "live",
            stopped: null,
            stoppedBy: null,
            resumedAt: null,
            endedAt: null,
            early: false,
          });
        }
        seeded(state, () => {
          sql.exec(
            "INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (?, 'maintain', ?, 0)",
            maker,
            creatorPath(A.org, [lead, A.person], maker, isAgentId),
          );
        });
      },
    );
  const makeRepo = (repoId: number, person: number) =>
    deliver(t(), { kind: "repo", id: repoId }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId,
        name: "made-" + String(repoId),
        ownerId: A.org,
        visibility: "private",
      },
      {
        type: "repo/made",
        seq: 2,
        at: 0,
        repoId,
        makers: [maker, lead, person],
        cause: null,
      },
    ]);
  const rankOf = (repoId: number, accounts: readonly number[]) =>
    runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) =>
        ReachSql.chainRankOn(state.storage.sql, repoId, accounts, {
          public: false,
          direct: true,
        }),
    );
  /** The role it has on all of them, which let it make this one. */
  const MADE = ReachSql.rankOf("maintain");

  it("gives the agent that made a repository its role there, and the agents above it none", async () => {
    await withAgents();
    const repoId = REPOS.orgRepo + 901;
    const given = await added(() => makeRepo(repoId, A.person));
    // The maker alone, never its lead.
    expect(short(given)).toEqual([
      ["role", "account", maker, "repository", repoId, null, whole("maintain")],
    ]);
    // The lead has no role of its own: it has nothing here.
    expect(await rankOf(repoId, [lead, A.person])).toBe(0);
    // The maker keeps what it made, though the agent above it reaches none of it.
    expect(await rankOf(repoId, [maker, lead, A.person])).toBe(MADE);
  });

  it("takes what an agent made away once the person at its chain's root leaves", async () => {
    await withAgents();
    const repoId = REPOS.orgRepo + 902;
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: Date.now() },
          () => ReachSql.putMember(state.storage.sql, A.member, "owner"),
        );
      },
    );
    await makeRepo(repoId, A.member);
    expect(await rankOf(repoId, [maker, lead, A.member])).toBe(MADE);
    await ok(t(), "DELETE", "/reach/members/" + String(A.member), as("member"));
    expect(await rankOf(repoId, [maker, lead, A.member])).toBe(0);
  });

  it("drops a person's name once the directory no longer has them, not before it first did", async () => {
    // Nobody here is in the directory: as its copy may be, just behind an account's creation.
    const step = (): Promise<string | null> =>
      runInDurableObject(
        env.TenantDomain.getByName(t()),
        async (instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          sql.exec("UPDATE actor_queue SET scheduled = 0");
          await instance.alarm();
          return AuditSql.nameAt(sql, "account", A.person, Date.now() + 1000);
        },
      );
    await env.directory
      .prepare("DELETE FROM accounts WHERE id = ?")
      .bind(A.person)
      .run();
    expect(await step()).toBe("mona");
    // Heard days ago, and the directory still has no such account.
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE audit_names SET since = 1");
      },
    );
    expect(await step()).toBeNull();
  });

  it("checks its names daily from the day it's made, and starts on a Tenant made before that", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      async (instance: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        const waiting = () =>
          sql
            .exec<{ scheduled: number; payload: string }>(
              "SELECT scheduled, payload FROM actor_queue WHERE type = 'reach/audit-names'",
            )
            .toArray();
        // Made with its first check a day out: the migration gives a new Tenant none.
        expect(waiting().map((w) => w.scheduled)).toEqual([expect.any(Number)]);
        expect(waiting()[0]?.scheduled).toBeGreaterThan(Date.now() + 3600_000);
        expect(await state.storage.getAlarm()).not.toBeNull();
        // One that names nobody yet still queues the next day's.
        sql.exec("DELETE FROM audit_names WHERE kind = 'account'");
        sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'reach/audit-names'",
        );
        await instance.alarm();
        expect(waiting().map((w) => w.payload)).toEqual([
          '{"type":"reach/audit-names","after":""}',
        ]);
        expect(waiting()[0]?.scheduled).toBeGreaterThan(Date.now() + 3600_000);
        // A Tenant made before it: the migration gives it its first check now.
        sql.exec("DELETE FROM actor_queue WHERE type = 'reach/audit-names'");
        sql.exec(checkedMigration);
        expect(waiting().map((w) => w.scheduled)).toEqual([0]);
      },
    );
  });

  it("follows the name of somebody only a copied entry names, until their account is deleted", async () => {
    const ids = Array.from({ length: 102 }, (_, i) => 5_000_001 + i);
    const [first = 0] = ids;
    const last = ids.at(-1) ?? 0;
    await env.directory.batch(
      ids.map((id) =>
        env.directory
          .prepare(
            "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (?1, ?2, ?2, 'User', 1)",
          )
          .bind(id, "p" + String(id)),
      ),
    );
    // An agent of another owner's: the directory's accounts never hold one, and its name stays.
    const agent = AGENT_IDS + 900 * BLOCK_SIZE;
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r" + String(REPOS.orgRepo),
      copies: [...ids, agent]
        .map((id, i) => ({
          seq: 1 + i,
          entry: JSON.stringify({ v: 1, what: "visibility" }),
          names: [{ id, name: "p" + String(id) }],
        }))
        .slice(0, 100),
    });
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r" + String(REPOS.orgRepo),
      copies: [...ids.slice(100), agent].map((id, i) => ({
        seq: 200 + i,
        entry: JSON.stringify({ v: 1, what: "visibility" }),
        names: [{ id, name: "p" + String(id) }],
      })),
    });
    /** A day's walk: every page of it, and the one walk it leaves for the next day. */
    const walk = (): Promise<(string | null)[]> =>
      runInDurableObject(
        env.TenantDomain.getByName(t()),
        async (instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const waiting = () =>
            sql
              .exec<{ payload: string; scheduled: number }>(
                "SELECT payload, scheduled FROM actor_queue WHERE type = 'reach/audit-names'",
              )
              .toArray();
          expect(waiting()).toHaveLength(1);
          sql.exec(
            "UPDATE actor_queue SET scheduled = 0 WHERE type = 'reach/audit-names'",
          );
          for (let i = 0; i < 5; i++) await instance.alarm();
          const left = waiting();
          expect(left).toHaveLength(1);
          expect(left[0]?.payload).toContain('"after":""');
          expect(left[0]?.scheduled).toBeGreaterThan(Date.now() + 3600_000);
          return [first, last, agent].map((id) =>
            AuditSql.nameAt(sql, "account", id, Date.now() + 1000),
          );
        },
      );
    const agentName = "p" + String(agent);
    expect(await walk()).toEqual([
      "p" + String(first),
      "p" + String(last),
      agentName,
    ]);
    // One renamed, and one deleted: the directory keeps its row, marked.
    await env.directory.batch([
      env.directory
        .prepare("UPDATE accounts SET login = 'renamed' WHERE id = ?")
        .bind(first),
      env.directory
        .prepare("UPDATE accounts SET retired_at = 2, revoked = 1 WHERE id = ?")
        .bind(last),
    ]);
    expect(await walk()).toEqual(["renamed", null, agentName]);
  });

  it("says what a purge took away, and that nobody did it by hand", async () => {
    const path =
      "/reach/access/" + String(REPOS.orgRepo) + "/" + String(A.member);
    await ok(t(), "PUT", path, as("person"), { role: "write" });
    const gone = await added(() =>
      ok(
        t(),
        "DELETE",
        "/directory/repos/" + String(REPOS.orgRepo),
        repoSvc("unlist"),
        { cause: null },
      ),
    );
    expect(gone.length).toBeGreaterThan(0);
    for (const e of gone)
      expect(e).toMatchObject({
        by: null,
        from: { act: null, why: "repository-purged" },
        after: null,
      });
  });

  it("can't be edited or deleted, and fails a change nobody is named for", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        expect(() => sql.exec("UPDATE audit_log SET entry = '{}'")).toThrow(
          /never changed/,
        );
        expect(() => sql.exec("DELETE FROM audit_log")).toThrow(
          /never deleted/,
        );
        expect(() =>
          ReachSql.putAccess(
            sql,
            REPOS.orgRepo,
            A.member,
            {
              role: "admin",
              refs: null,
              paths: null,
            },
            Date.now(),
          ),
        ).toThrow(/NOT NULL/);
        expect(
          ReachSql.selectAccess(sql, REPOS.orgRepo, A.member),
        ).toBeUndefined();
      },
    );
  });

  it("keeps names beside it: as they were then, and gone with their account", async () => {
    const name = (id: number, at: number): Promise<string | null> =>
      runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_: TenantDomain, state: DurableObjectState) =>
          AuditSql.nameAt(state.storage.sql, "account", id, at),
      );
    const before = Date.now();
    expect(await name(A.orgAgent, before)).toBe("octo-bot");
    // The person acting is named by their seal, though this Tenant doesn't hold their account.
    expect(await name(A.person, before)).toBe("mona");
    await new Promise((r) => setTimeout(r, 5));
    await deliver(t(), { kind: "account", id: A.orgAgent }, [
      {
        type: "account/renamed",
        seq: 3,
        at: 0,
        accountId: A.orgAgent,
        login: "octo-two",
      },
    ]);
    expect(await name(A.orgAgent, before)).toBe("octo-bot");
    expect(await name(A.orgAgent, Date.now() + 1000)).toBe("octo-two");
    const entries = await log(t());
    // A page of the log says who it can name, and who was deleted: never neither (githost#435).
    // The directory still has it here, as a copy of it may for a moment: its name stays gone all the same.
    await env.directory
      .prepare(
        "INSERT OR IGNORE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'octo-bot', 'octo-bot')",
      )
      .bind(A.orgAgent, A.person)
      .run();
    const listed = async (): Promise<readonly Audit.Listed[]> => {
      const page = (await ok(t(), "GET", "/audit", as("person"))) as Audit.Page;
      return page.entries.filter(
        (l) =>
          l.entry.who?.kind === "account" &&
          Number(l.entry.who.id) === A.orgAgent,
      );
    };
    const named = await listed();
    expect(named.length).toBeGreaterThan(0);
    for (const l of named) {
      expect(l.names.map((n) => n.id)).toContain(A.orgAgent);
      expect(l.deleted).toEqual([]);
    }
    await deliver(t(), { kind: "account", id: A.orgAgent }, [
      { type: "account/deleted", seq: 4, at: 0, accountId: A.orgAgent },
    ]);
    expect(await name(A.orgAgent, before)).toBeNull();
    expect(await log(t())).toEqual(entries);
    const gone = await listed();
    expect(gone.map((l) => l.seq)).toEqual(named.map((l) => l.seq));
    for (const l of gone) {
      expect(l.names.map((n) => n.id)).not.toContain(A.orgAgent);
      expect(l.deleted).toEqual([A.orgAgent]);
    }
    // Both names left a mark, and a login heard late doesn't bring one back.
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        AuditSql.noteName(sql, "account", A.orgAgent, "octo-two", Date.now());
        expect(
          sql
            .exec(
              "SELECT name, gone_why FROM audit_names WHERE kind = 'account' AND id = ?",
              String(A.orgAgent),
            )
            .toArray(),
        ).toEqual([
          { name: null, gone_why: "account-deleted" },
          { name: null, gone_why: "account-deleted" },
        ]);
      },
    );
  });

  it("says an account it never kept a name for was deleted, once the directory has let it go", async () => {
    const [here, removed, retired, fresh] = [7_001, 7_002, 7_003, 7_004];
    for (const id of [here, retired])
      await addAccount(env.directory, {
        id,
        login: "only-asked-" + String(id),
      });
    await env.directory
      .prepare("UPDATE accounts SET revoked = 1, retired_at = 5 WHERE id = ?")
      .bind(retired)
      .run();
    const invited = (id: number, at: number) => ({
      v: 1,
      at,
      by: { id: A.person, chain: [] },
      admin: false,
      act: "invited-" + String(id),
      from: null,
      what: "invitation",
      who: { kind: "account", id },
      on: { kind: "organization", id: A.org },
      before: null,
      after: { role: "member" },
    });
    const now = Date.now();
    await ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
      origin: "r" + String(REPOS.orgRepo),
      copies: [
        invited(here, 10),
        invited(removed, 10),
        invited(retired, 10),
        // The copy of the directory that's read may not have somebody this new yet.
        invited(fresh, now),
      ].map((entry, i) => ({
        seq: 700 + i,
        entry: JSON.stringify(entry),
        names: [],
      })),
    });
    const page = (await ok(t(), "GET", "/audit", as("person"))) as Audit.Page;
    const of = (id: number) => {
      const l = page.entries.find(
        (x) => x.entry.act === "invited-" + String(id),
      );
      if (l === undefined) throw new Error("not listed");
      return {
        name: l.names.find((n) => n.id === id)?.name,
        deleted: l.deleted,
      };
    };
    expect(of(here)).toEqual({ name: "only-asked-7001", deleted: [] });
    expect(of(removed)).toEqual({ name: undefined, deleted: [removed] });
    expect(of(retired)).toEqual({ name: undefined, deleted: [retired] });
    expect(of(fresh)).toEqual({ name: undefined, deleted: [] });
  });

  it("keeps what a repository sends it, once, with the names it came with, and only from Repo", async () => {
    const entry = JSON.stringify({ v: 1, what: "visibility" });
    const body = {
      origin: "r" + String(REPOS.orgRepo),
      copies: [{ seq: 4, entry, names: [{ id: 990, name: "gone-soon" }] }],
    };
    const send = (caller: Caller, sent: unknown): Promise<Response> =>
      call(t(), "POST", "/audit/copies", caller, sent);
    const kept = await added(async () => {
      expect((await send(repoSvc("audit"), body)).status).toBe(204);
      expect((await send(repoSvc("audit"), body)).status).toBe(204);
    });
    expect(kept).toEqual([JSON.parse(entry)]);
    expect(
      await runInDurableObject(
        env.TenantDomain.getByName(t()),
        (_: TenantDomain, state: DurableObjectState) =>
          AuditSql.nameAt(state.storage.sql, "account", 990, Date.now()),
      ),
    ).toBe("gone-soon");
    expect((await send(as("person"), body)).status).toBeGreaterThanOrEqual(401);
    for (const wrong of [
      { ...body, origin: "the repository" },
      { ...body, copies: [{ seq: 4, entry }] },
      { ...body, copies: Array.from({ length: 101 }, () => body.copies[0]) },
    ])
      expect((await send(repoSvc("audit"), wrong)).status).toBe(400);
  });

  it("looks each account up once, however many copies in a call name it", async () => {
    const entry = JSON.stringify({ v: 1, what: "visibility" });
    const send = (from: number, names: readonly number[]) => () =>
      ok(t(), "POST", "/audit/copies", repoSvc("audit"), {
        origin: "r" + String(REPOS.orgRepo),
        copies: Array.from({ length: 10 }, (_, i) => ({
          seq: from + i,
          entry,
          names: names.map((id) => ({ id, name: "n" + String(id) })),
        })),
      });
    const stub = env.TenantDomain.getByName(t());
    // The first run of a statement counts differently.
    await send(100, [880])();
    const none = await rowsOf(stub, send(200, []));
    const known = await rowsOf(stub, send(300, [880]));
    const heard = await rowsOf(stub, send(400, [881]));
    expect(known).toEqual({ read: none.read + 1, written: none.written });
    expect(heard.written).toBe(none.written + 2);
  });

  it("sends copies to the Tenant each was written for, once, and waits for them", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { storage } = state;
        const { sql } = storage;
        const write = (...homes: number[]): void => {
          AuditSql.act(
            storage,
            { actor: Audit.NOBODY, now: 1, homes, act: "a1" },
            () => {
              AuditSql.entry(sql, {
                what: "key-use",
                who: { kind: "account", id: 5 },
                on: { kind: "key", id: "r7/k1" },
                before: null,
                after: { hosts: ["api.example.com"] },
              });
            },
          );
        };
        // Each keeps the owner it was written under, and a transfer's own goes to both.
        write(11);
        write(11, 12);
        const [copy, transfer] = AuditSql.selectOut(sql, 10);
        if (copy === undefined || transfer === undefined)
          throw new Error("no copy");
        expect([copy.home, transfer.home]).toEqual([11, 11]);
        // Its ids as whole numbers, though SQL is given every number as a real.
        expect(copy.entry).toContain('"who":{"kind":"account","id":5}');
        expect(JSON.parse(copy.entry)).toMatchObject({
          act: "a1",
          on: { kind: "key", id: "r7/k1" },
        });
        AuditSql.insertCopies(sql, "k7", [copy], 1);
        AuditSql.insertCopies(sql, "k7", [copy], 1);
        expect(
          sql.exec("SELECT 1 FROM audit_log WHERE origin = 'k7'").toArray(),
        ).toHaveLength(1);
        AuditSql.ackOut(sql, 11, transfer.seq);
        expect(AuditSql.drained(sql)).toBe(false);
        expect(AuditSql.selectOut(sql, 10).map((c) => c.home)).toEqual([12]);
        AuditSql.ackOut(sql, 12, Number.MAX_SAFE_INTEGER);
        expect(AuditSql.drained(sql)).toBe(true);
      },
    );
  });
});

describe("what the directory's, issue types' and ingest's routes cost", () => {
  beforeEach(buildWorld);

  /** Raw rows in the Tenant, under an act as its own writes are (audit triggers need one). */
  const write = (object: string, fn: (sql: SqlStorage) => void) =>
    runInDurableObject(
      env.TenantDomain.getByName(object),
      (_d: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          fn(state.storage.sql);
        });
      },
    );

  /**
   * Each use at `size`: `size` events refused, `size` ids asked, `size` more of the org's
   * repositories, and a repository going with `size` grants and `size` invitations beside `size`
   * lapsed invitations of others'.
   */
  async function measured(
    size: number,
    seq: { n: number; refused: number },
  ): Promise<Map<string, Use>> {
    const out = new Map<string, Use>();
    const at = async (
      name: string,
      route: string,
      items: number,
      object: string,
      method: string,
      path: string,
      caller: Caller,
      body: unknown = null,
    ) => {
      let status = 0;
      const used = await rowsOf(
        env.TenantDomain.getByName(object),
        async () => {
          const res = await call(object, method, path, caller, body);
          status = res.status;
          await res.text();
        },
      );
      out.set(name, { route, items, status, ...used });
    };
    const person = tenantName("person");
    const org = tenantName("org");
    const stream = { kind: "repo" as const, id: REPOS.personRepo };

    // Refused: renames the repository's row won't take.
    await write(person, (sql) =>
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS refuse_bad BEFORE UPDATE OF name ON repos WHEN NEW.name = 'bad' " +
          "BEGIN SELECT RAISE(ABORT, 'no bad names'); END",
      ),
    );
    const first = seq.n + 1;
    for (let i = 0; i < size; i += 100)
      await deliver(
        person,
        stream,
        Array.from({ length: Math.min(100, size - i) }, () => ({
          type: "repo/renamed" as const,
          seq: ++seq.n,
          at: 0,
          repoId: REPOS.personRepo,
          name: "bad",
        })),
      );
    await at(
      "refused",
      "GET /ingest/refused",
      Math.min(100, (seq.refused += size)),
      person,
      "GET",
      "/ingest/refused?limit=100",
      ADMIN,
    );
    await write(person, (sql) => sql.exec("DROP TRIGGER refuse_bad"));
    seq.refused -= 1;
    await at(
      "replayed",
      "POST /ingest/replay",
      0,
      person,
      "POST",
      "/ingest/replay",
      ADMIN,
      {
        stream,
        seq: first,
      },
    );

    // Ids asked of the directory: the org's repositories, and accounts.
    const ids = Array.from({ length: size }, (_, i) => REPOS.orgRepo + i);
    await at(
      "shown",
      "GET /directory/repos/shown",
      size,
      org,
      "GET",
      "/directory/repos/shown?ids=" + ids.join(","),
      repoSvc("shown"),
    );
    await at(
      "which",
      "POST /directory/accounts/which",
      size,
      org,
      "POST",
      "/directory/accounts/which",
      repoSvc("accounts"),
      { ids: Array.from({ length: size }, (_, i) => A.person + i) },
    );

    // Search, over the org's repositories, `size` more of them.
    await write(org, (sql) => {
      for (let i = 0; i < size; i++)
        DirectorySql.putRepo(sql, {
          repoId: 70_000 + size * 1000 + i,
          name: "spread-" + String(size) + "-" + String(i),
          ownerId: A.org,
          visibility: "private",
          createdAt: 1,
        });
    });
    await at(
      "search",
      "GET /directory/search",
      0,
      org,
      "GET",
      "/directory/search?q=spread&limit=10",
      as("person"),
    );

    // A repository going, with its grants and invitations, beside others' lapsed invitations.
    const going = 80_000 + size;
    await write(org, (sql) => {
      DirectorySql.putRepo(sql, {
        repoId: going,
        name: "going-" + String(size),
        ownerId: A.org,
        visibility: "private",
        createdAt: 1,
      });
      for (let i = 0; i < size; i++) {
        const who = 2 ** 41 + size * 1000 + i;
        sql.exec(
          "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, 'User', '', NULL, NULL)",
          who,
          "u" + String(size) + "-" + String(i),
        );
        sql.exec(
          "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'write')",
          going,
          who,
        );
        for (const [repo, expires] of [
          [going, 2 ** 50],
          [90_000 + size, 1],
        ] as const)
          sql.exec(
            "INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) " +
              "VALUES ((SELECT COALESCE(MAX(invite_id), 0) + 1 FROM invitations), 'repo', ?, ?, 'read', ?, 1, ?)",
            repo,
            who,
            A.person,
            expires,
          );
      }
    });
    await at(
      "unlisted",
      "DELETE /directory/repos/:repoId",
      2 * size,
      org,
      "DELETE",
      "/directory/repos/" + String(going),
      repoSvc("unlist"),
      { cause: null },
    );

    // Issue types: one made, renamed and deleted, beside the org's three.
    await at(
      "type made",
      "POST /issue-types",
      0,
      org,
      "POST",
      "/issue-types",
      as("person"),
      {
        name: "Epic" + String(size),
        is_enabled: true,
      },
    );
    const made = (
      (await ok(org, "GET", "/issue-types", as("person"))) as {
        readonly typeId: number;
        readonly name: string;
      }[]
    ).find((x) => x.name === "Epic" + String(size));
    const typePath = "/issue-types/" + String(made?.typeId ?? 0);
    await at(
      "type renamed",
      "PUT /issue-types/:typeId",
      0,
      org,
      "PUT",
      typePath,
      as("person"),
      {
        name: "Spike" + String(size),
        is_enabled: false,
      },
    );
    await at(
      "type deleted",
      "DELETE /issue-types/:typeId",
      0,
      org,
      "DELETE",
      typePath,
      as("person"),
    );
    return out;
  }

  it("holds each within what it declares, and growing only by the items it counts", async () => {
    const seq = { n: 1, refused: 0 };
    const small = await measured(3, seq);
    const large = await measured(60, seq);
    expect(
      overDeclared(
        TENANT_ROUTES,
        OBJECT_ROWS["TenantDomain"]?.request ?? { read: 0, written: 0 },
        small,
        large,
        // Search reads every repository the Tenant holds, at most its cap (MAX_SEARCHED_REPOS).
        { search: declared(TENANT_ROUTES, "GET", "/directory/search") },
      ),
    ).toEqual([]);
  });
});

describe("an organization its owner deleted (githost/githost#362)", () => {
  beforeEach(buildWorld);
  const t = (): string => tenantName("org");
  const orgStream = { kind: "account" as const, id: A.org };
  const mark = { at: 1_000, by: A.person, until: 2_000 };
  const deletion = (
    seq: number,
    d: typeof mark | null,
  ): Ingest.StreamEvent => ({
    type: "account/deletion",
    seq,
    at: 0,
    accountId: A.org,
    deletion: d,
  });
  const admit = () =>
    call(t(), "POST", "/usage/ci/admit", repoSvc("admit"), {
      repoId: REPOS.orgRepo,
    });
  /** What its people, its agent and anyone else ask: each answered while it stands. */
  const asked: readonly (readonly [Caller, string])[] = [
    [as("person"), "/usage"],
    [as("person"), "/usage/deletion"],
    [as("person"), "/reach/members?role=owner"],
    [as("member"), "/reach/members?role=member"],
    [as("orgAgent"), "/reach/members?role=member"],
    [as("member"), "/reach/teams"],
    [as("member"), "/directory/repos?after=0&limit=100"],
  ];
  const onMember = () =>
    call(
      t(),
      "POST",
      "/reach/roles",
      {
        kind: "service",
        iss: "api",
        purpose: "reach",
        for: null,
        on: "member",
      },
      { repos: [REPOS.orgRepo], accounts: [A.member] },
    );
  const statuses = async (): Promise<number[]> => {
    const got: number[] = [];
    for (const [who, path] of asked)
      got.push((await call(t(), "GET", path, who)).status);
    return got;
  };

  it("answers nobody but githost's own objects and starts no CI, then answers as before once restored", async () => {
    const before = await statuses();
    expect(before).not.toContain(404);
    expect((await admit()).status).toBe(200);
    expect((await onMember()).status).toBe(200);

    await deliver(t(), orgStream, [deletion(2, mark)]);
    expect(await statuses()).toEqual(asked.map(() => 404));
    const refused = await admit();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ type: "org-deleted" });
    // Nor is anything of it changed, by its owner either.
    expect(
      (await call(t(), "PUT", "/reach/base", as("person"), { base: "write" }))
        .status,
    ).toBe(404);
    // A front asking on a member's seal is that member, and finds nothing either.
    expect((await onMember()).status).toBe(404);
    // Told of its agents still: the walk that stops them is heard while it's deleted.
    await deliver(t(), { kind: "account", id: A.orgAgent }, [
      { type: "account/revoked", seq: 3, at: 0, accountId: A.orgAgent },
    ]);

    await deliver(t(), orgStream, [deletion(3, null)]);
    expect((await admit()).status).toBe(200);
    const after = await statuses();
    expect(after).toEqual(before);
  });

  it("is only its own Tenant's: another ignores the mark", async () => {
    await deliver(tenantName("person"), orgStream, [
      created("org", "Organization", null),
      deletion(2, mark),
    ]);
    expect(
      (await call(tenantName("person"), "GET", "/usage", as("person"))).status,
    ).toBe(200);
  });

  it("tells its owners, and nobody else, what deleting it stops, counted exactly", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName(t()),
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        // Through the listing's own writes, which keep the counts the answer reads.
        for (const { id } of sql
          .exec<{ id: number }>("SELECT account_id AS id FROM agent_listing")
          .toArray())
          ListingSql.remove(sql, id);
        const insert = (
          id: number,
          run: Listing.RunState,
          revokedAt: number | null,
          budget: number | null,
          spent: number | null,
        ): void => {
          ListingSql.insert(sql, A.org, {
            accountId: id,
            login: "octo-org/a" + String(id),
            name: "a" + String(id),
            at: 0,
          });
          ListingSql.setRun(
            sql,
            id,
            {
              state: run,
              since: 1,
              session: null,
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
            1,
          );
          if (spent !== null || budget !== null)
            ListingSql.setSpend(
              sql,
              id,
              {
                spent: spent ?? 0,
                budget,
                allotted: 0,
                exhaustedAt: null,
                own: spent ?? 0,
                ownSince: null,
                on: [],
              },
              1,
            );
          if (revokedAt !== null) ListingSql.setRevoked(sql, id, revokedAt);
        };
        insert(1, "running", null, 40_000_000, 15_000_000);
        insert(2, "starting", null, null, null);
        insert(3, "stopping", null, 10_000_000, null);
        insert(4, "none", null, 5_000_000, 9_000_000);
        insert(5, "running", 1, 70_000_000, 0);
        insert(6, "unheard", null, null, null);
        // One that stops and is revoked, and one that goes, leave nothing behind.
        insert(7, "running", null, 3_000_000, 1_000_000);
        ListingSql.setRun(
          sql,
          7,
          {
            state: "ended",
            since: 2,
            session: null,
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
          2,
        );
        ListingSql.setRevoked(sql, 7, 2);
        insert(8, "asleep", null, 2_000_000, 0);
        ListingSql.remove(sql, 8);
        // What the first gave its reports is theirs to spend: each dollar counts once.
        ListingSql.setSpend(
          sql,
          1,
          {
            spent: 15_000_000,
            budget: 40_000_000,
            allotted: 10_000_000,
            exhaustedAt: null,
            own: 15_000_000,
            ownSince: null,
            on: [],
          },
          3,
        );
        const listed = sql
          .exec<{ agents: number }>(
            "SELECT COUNT(*) AS agents FROM agent_listing WHERE revoked_at IS NULL",
          )
          .one();
        expect(ListingSql.deletionCounts(sql).agents).toBe(listed.agents);
      },
    );
    expect(await ok(t(), "GET", "/usage/deletion", as("person"))).toMatchObject(
      {
        repositories: 1,
        notPublic: 1,
        agents: 5,
        working: 3,
        stopping: 1,
        budgetLeft: 25_000_000,
      },
    );
    for (const who of ["member", "orgAgent", "stranger"] as const)
      expect(
        (await call(t(), "GET", "/usage/deletion", as(who))).status,
      ).toBeGreaterThanOrEqual(403);
  });

  it("leaves search while it's deleted, and is found again once restored", async () => {
    const stub = env.TenantDomain.getByName(t());
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) {
        await runInDurableObject(
          stub,
          (_: TenantDomain, state: DurableObjectState) =>
            state.storage.sql
              .exec(
                "UPDATE actor_queue SET scheduled = 0 WHERE type = 'facts/write' RETURNING messageId",
              )
              .toArray(),
        );
        if (!(await runDurableObjectAlarm(stub))) return;
      }
    };
    const shown = () =>
      env.facts
        .prepare("SELECT public FROM repo_facts WHERE id = ?")
        .bind(REPOS.orgRepo)
        .first<{ public: number }>();
    await deliver(t(), { kind: "repo", id: REPOS.orgRepo }, [
      {
        type: "repo/visibility",
        seq: 2,
        at: 0,
        repoId: REPOS.orgRepo,
        visibility: "public",
      },
    ]);
    await settle();
    expect(await shown()).toEqual({ public: 1 });
    await deliver(t(), orgStream, [deletion(2, mark)]);
    await settle();
    expect((await shown())?.public ?? 0).toBe(0);
    await deliver(t(), orgStream, [deletion(3, null)]);
    await settle();
    expect(await shown()).toEqual({ public: 1 });
  });
});

describe("views: what a delivery and its receipt cost per item", () => {
  beforeEach(buildWorld);

  it("reads and writes a fixed amount for each item it sends and applies, at most a page", async () => {
    const home = A.person;
    const items = (n: number): Views.Item[] =>
      Array.from({ length: n }, (_, i) => ({
        kind: "source",
        accountId: 700_000 + i,
        role: "member",
        deleted: false,
      }));
    const sent: { n: number; read: number; written: number }[] = [];
    for (const n of [1, 10, 100])
      sent.push({
        n,
        ...(await runInDurableObject(
          env.TenantDomain.getByName(tenantName("org")),
          async (instance: TenantDomain, state: DurableObjectState) => {
            const context = instance.initContext(directoryReads(env.directory));
            if (context === undefined) throw new Error("not constructed");
            for (const item of items(n))
              ViewsSql.append(state.storage.sql, home, item);
            let result = "";
            const used = await rowsIn(
              state.storage.sql,
              async () => {
                result = await ViewsOps.deliver(context, home, 0, true);
              },
              true,
            );
            expect(result).toBe("done");
            return used;
          },
        )),
      });
    const applied: { n: number; read: number; written: number }[] = [];
    let first = 1;
    for (const n of [1, 10, 100]) {
      const used = await ownRowsOf(
        env.TenantDomain.getByName(tenantName("person")),
        () =>
          ok(tenantName("person"), "POST", "/views/receive", repoSvc("views"), {
            from: A.stranger,
            first,
            items: items(n),
          }),
      );
      first += n;
      applied.push({ n, ...used });
    }
    // Each item sent is read once and deleted once acked; each applied is a row and its index.
    expect(sent.map((s) => [s.read, s.written])).toEqual([
      [4, 1],
      [22, 10],
      [201, 100],
    ]);
    const { rows } = ViewsActor.policies["views/deliver"];
    const route = TENANT_ROUTES.find(
      (r) => r.method === "POST" && r.path === "/views/receive",
    )?.rows;
    if (route === undefined) throw new Error("no rows for /views/receive");
    for (const s of sent) {
      expect(s.read, "deliver " + String(s.n)).toBeLessThanOrEqual(
        (rows?.read ?? 0) + (rows?.each?.read ?? 0) * s.n,
      );
      expect(s.written, "deliver " + String(s.n)).toBeLessThanOrEqual(
        (rows?.written ?? 0) + (rows?.each?.written ?? 0) * s.n,
      );
    }
    for (const a of applied) {
      expect(a.read, "receive " + String(a.n)).toBeLessThanOrEqual(
        route.read + (route.each?.read ?? 0) * a.n,
      );
      expect(a.written, "receive " + String(a.n)).toBeLessThanOrEqual(
        route.written + (route.each?.written ?? 0) * a.n,
      );
    }
  });
});

describe("blocks (githost/githost#363)", () => {
  const org = (): string => tenantName("org");
  const mine = (): string => tenantName("person");
  const blocks = (id: number): string => "/blocks/" + String(id);
  /** A call's status, and the type its refusal names. */
  const said = async (res: Response): Promise<readonly unknown[]> => {
    const text = await res.text();
    return [
      res.status,
      res.status < 300 ? "ok" : field(JSON.parse(text), "type"),
    ];
  };
  const blockedIn = async (object: string, repoId: number, id: number) =>
    field(
      await ok(
        object,
        "GET",
        "/reach/role?repoId=" +
          String(repoId) +
          "&accountId=" +
          String(id) +
          "&chain=",
        repoSvc("authorize"),
      ),
      "blocked",
    );
  beforeEach(buildWorld);

  it("an owner blocks someone without a standing, lists them, and unblocks them, each audited", async () => {
    expect(
      await said(await call(mine(), "PUT", blocks(A.stranger), as("person"))),
    ).toEqual([204, "ok"]);
    // Again changes nothing.
    expect(
      await said(await call(mine(), "PUT", blocks(A.stranger), as("person"))),
    ).toEqual([204, "ok"]);
    expect(await ok(mine(), "GET", "/blocks", as("person"))).toMatchObject([
      { accountId: A.stranger, byId: A.person },
    ]);
    expect(
      await ok(mine(), "GET", blocks(A.stranger), as("person")),
    ).toMatchObject({ accountId: A.stranger });
    expect(await blockedIn(mine(), REPOS.personRepo, A.stranger)).toBe(true);
    expect(
      await said(
        await call(mine(), "DELETE", blocks(A.stranger), as("person")),
      ),
    ).toEqual([204, "ok"]);
    expect(
      await said(await call(mine(), "GET", blocks(A.stranger), as("person"))),
    ).toEqual([404, "not-found"]);
    expect(await blockedIn(mine(), REPOS.personRepo, A.stranger)).toBe(false);
    const log = (await ok(mine(), "GET", "/audit", as("person"))) as Audit.Page;
    expect(
      log.entries
        .filter((e) => e.entry.what === "block")
        .map((e) => [e.entry.who?.id, e.entry.before, e.entry.after]),
    ).toEqual([
      [A.stranger, { blocked: true }, null],
      [A.stranger, null, { blocked: true }],
    ]);
  });

  it("is its owners' alone to read or change", async () => {
    for (const who of ["stranger", "member", "agent"] as const) {
      const res = await call(org(), "PUT", blocks(A.stranger), as(who));
      expect([401, 403, 404], who).toContain(res.status);
      await res.text();
      const read = await call(org(), "GET", "/blocks", as(who));
      expect([401, 403, 404], who).toContain(read.status);
      await read.text();
    }
  });

  it("refuses itself and anyone with a standing here, and withdraws a pending invitation in the block's act", async () => {
    expect(
      await said(await call(org(), "PUT", blocks(A.person), as("person"))),
    ).toEqual([422, "validation"]);
    expect(
      await said(await call(org(), "PUT", blocks(A.org), as("person"))),
    ).toEqual([422, "validation"]);
    expect(
      await said(await call(org(), "PUT", blocks(A.member), as("person"))),
    ).toEqual([422, "has-standing"]);
    await grantByInvitation(mine(), REPOS.personRepo, "member", {
      role: "write",
    });
    // Which repository, so a page can lead to where the role is taken away.
    const held = await call(mine(), "PUT", blocks(A.member), as("person"));
    const refusal: {
      type: string;
      errors: { resource: string; field: string }[];
    } = await held.json();
    expect([held.status, refusal.type, refusal.errors[0]?.resource]).toEqual([
      422,
      "has-standing",
      "Repository",
    ]);
    expect(refusal.errors[0]?.field).toMatch(/./);
    // stranger was invited to the organization, and hasn't accepted.
    const pending = async () =>
      runInDurableObject(
        env.TenantDomain.getByName(org()),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM invitations WHERE invitee_id = ?",
              A.stranger,
            )
            .one().n,
      );
    expect(await pending()).toBe(1);
    expect(
      await said(await call(org(), "PUT", blocks(A.stranger), as("person"))),
    ).toEqual([204, "ok"]);
    expect(await pending()).toBe(0);
    expect(await blockedIn(org(), REPOS.orgRepo, A.stranger)).toBe(true);
  });

  it("takes away their roles on deleted repositories, which stand in no block's way, and a restore brings none back", async () => {
    const repoId = REPOS.personRepo;
    await grantByInvitation(mine(), repoId, "member", { role: "write" });
    const now = async <T>(
      f: (context: Tenant.Context, sql: SqlStorage) => T,
    ): Promise<T> =>
      runInDurableObject(
        env.TenantDomain.getByName(mine()),
        (instance: TenantDomain, state: DurableObjectState) => {
          const context = instance.initContext(directoryReads(env.directory));
          if (context === undefined) throw new Error("no context");
          return f(context, state.storage.sql);
        },
      );
    const roles = () =>
      now((_c, sql) =>
        sql
          .exec<{ id: number }>(
            "SELECT repo_id AS id FROM access WHERE account_id = ? ORDER BY repo_id",
            A.member,
          )
          .toArray()
          .map((r) => r.id),
      );
    // A role on a listed repository is still refused, by name, however many deleted ones they have.
    await now((context, sql) => {
      AuditActs.following(context, 1, "restored", () => {
        for (let i = 0; i < 25; i++)
          sql.exec(
            "INSERT INTO access (repo_id, account_id, role, given_at) VALUES (?, ?, 'read', 1)",
            90_000 + i,
            A.member,
          );
      });
    });
    expect(
      await said(await call(mine(), "PUT", blocks(A.member), as("person"))),
    ).toEqual([422, "has-standing"]);
    expect(await roles()).toHaveLength(26);
    // Then that one is deleted too: its row waits for a restore, and the block goes through.
    const listed = await now((_c, sql) => DirectorySql.selectRepo(sql, repoId));
    if (listed === undefined) throw new Error("no repository");
    await now((_c, sql) => {
      DirectorySql.unlistRepo(sql, repoId);
    });
    expect(await roles()).toHaveLength(26);
    expect(
      await said(await call(mine(), "PUT", blocks(A.member), as("person"))),
    ).toEqual([204, "ok"]);
    expect(await roles()).toHaveLength(6);
    const queued = () =>
      now((context, sql) => {
        const rows = sql
          .exec<{ payload: string }>(
            "DELETE FROM actor_queue WHERE type = 'reach/blocked-roles' RETURNING payload",
          )
          .toArray();
        for (const r of rows)
          ReachOps.blockedRoles(
            context,
            JSON.parse(r.payload) as ReachOps.BlockedRolesMessage,
            Date.now(),
          );
        return rows.length;
      });
    expect(await queued()).toBe(1);
    expect(await roles()).toEqual([]);
    expect(await queued()).toBe(0);
    // Each is in the audit log: the block's own act for the first page, and following from it for the rest.
    const log = (await ok(
      mine(),
      "GET",
      "/audit?limit=100",
      as("person"),
    )) as Audit.Page;
    const taken = log.entries.filter(
      (e) =>
        e.entry.what === "role" &&
        e.entry.who?.id === A.member &&
        e.entry.after === null,
    );
    expect(taken).toHaveLength(26);
    expect(taken.filter((e) => e.entry.from?.why === "blocked")).toHaveLength(
      6,
    );
    // Restored, and unblocked: nothing comes back.
    await now((_c, sql) => {
      DirectorySql.putRepo(sql, {
        repoId,
        name: listed.name,
        ownerId: A.person,
        visibility: "private",
        createdAt: 1,
      });
    });
    await ok(mine(), "DELETE", blocks(A.member), as("person"));
    expect(await roles()).toEqual([]);
  });

  it("reaches an agent through whoever it acts for", async () => {
    await ok(mine(), "PUT", blocks(A.stranger), as("person"));
    const role = await ok(
      mine(),
      "GET",
      "/reach/role?repoId=" +
        String(REPOS.personRepo) +
        "&accountId=" +
        String(A.agent) +
        "&chain=" +
        String(A.stranger) +
        "&homeId=" +
        String(A.person),
      repoSvc("authorize"),
    );
    expect(field(role, "blocked")).toBe(true);
  });

  it("reaches an agent acting alone through the person it belongs to", async () => {
    const role = async (): Promise<unknown> =>
      field(
        await ok(
          org(),
          "GET",
          "/reach/role?repoId=" +
            String(REPOS.orgRepo) +
            "&accountId=" +
            String(A.agent) +
            "&chain=&homeId=" +
            String(A.person),
          repoSvc("authorize"),
        ),
        "blocked",
      );
    expect(await role()).toBe(false);
    // Written straight in: person owns the organization, so its own route would refuse them.
    await runInDurableObject(
      env.TenantDomain.getByName(org()),
      (_i: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          state.storage.sql.exec(
            "INSERT INTO blocks (blocked_id, blocked_at, by_id) VALUES (?, 1, ?)",
            A.person,
            A.member,
          );
        });
      },
    );
    expect(await role()).toBe(true);
  });

  /** The stranger's own agent, as the directory says whose it is. */
  const THEIRS = A.agent + 60 * BLOCK_SIZE;
  const strangersAgent = async (): Promise<void> => {
    await applyDirectory(env.directory);
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    await env.directory
      .prepare("INSERT OR REPLACE INTO id_blocks (b, owner_id) VALUES (?, ?)")
      .bind(blockOf(THEIRS), A.stranger)
      .run();
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'theirs', 'theirs')",
      )
      .bind(THEIRS, A.stranger)
      .run();
  };
  const invite = (object: string, body: object): Promise<Response> =>
    call(object, "POST", "/reach/invitations", as("person"), body);
  const toMine = (inviteeId: number) => ({
    kind: "repo",
    repoId: REPOS.personRepo,
    inviteeId,
    role: "write",
    refs: null,
    paths: null,
  });

  it("nobody blocked is invited or given a role until they're unblocked, nor is their agent", async () => {
    await strangersAgent();
    await ok(mine(), "PUT", blocks(A.stranger), as("person"));
    await ok(org(), "PUT", blocks(A.stranger), as("person"));
    for (const id of [A.stranger, THEIRS])
      expect([id, ...(await said(await invite(mine(), toMine(id))))]).toEqual([
        id,
        422,
        "blocked",
      ]);
    expect(
      await said(
        await call(
          org(),
          "PUT",
          "/reach/members/" + String(A.stranger),
          as("person"),
          {
            role: "member",
          },
        ),
      ),
    ).toEqual([422, "blocked"]);
    // One of the owner's own agents, blocked by name: given nothing new.
    await ok(mine(), "PUT", blocks(A.agent), as("person"));
    expect(
      await said(
        await call(
          mine(),
          "PUT",
          "/reach/access/" + String(REPOS.personRepo) + "/" + String(A.agent),
          as("person"),
          { role: "read", refs: null, paths: null },
        ),
      ),
    ).toEqual([422, "blocked"]);
    await ok(mine(), "DELETE", blocks(A.stranger), as("person"));
    expect((await invite(mine(), toMine(A.stranger))).status).toBeLessThan(300);
  });

  it("an invitation their agent had before the block can't be accepted while it lasts", async () => {
    await strangersAgent();
    const made = await ok(
      mine(),
      "POST",
      "/reach/invitations",
      as("person"),
      toMine(THEIRS),
    );
    await ok(mine(), "PUT", blocks(A.stranger), as("person"));
    const accept = () =>
      call(
        mine(),
        "POST",
        "/reach/invitations/" + String(field(made, "inviteId")) + "/accept",
        as("stranger"),
      );
    expect(await said(await accept())).toEqual([404, "not-found"]);
    await ok(mine(), "DELETE", blocks(A.stranger), as("person"));
    expect((await accept()).status).toBeLessThan(300);
  });

  it("tells the blocked person's home of each invitation withdrawn, within the rows it declares", async () => {
    const N = 100;
    const stub = env.TenantDomain.getByName(org());
    await runInDurableObject(
      stub,
      (_i: TenantDomain, state: DurableObjectState) => {
        seeded(state, () => {
          for (let i = 0; i < N; i++)
            state.storage.sql.exec(
              "INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) " +
                "VALUES (?, 'repo', ?, ?, 'read', ?, 0, ?)",
              1_000 + i,
              900_000 + i,
              A.stranger,
              A.person,
              Date.now() + 86_400_000,
            );
        });
      },
    );
    const used = await rowsOf(stub, () =>
      ok(org(), "PUT", blocks(A.stranger), as("person")),
    );
    const told = await runInDurableObject(
      stub,
      (_i: TenantDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ item: string }>(
            "SELECT item FROM views_out WHERE home = ?",
            A.stranger,
          )
          .toArray()
          .filter((r) => field(JSON.parse(r.item), "kind") === "uninvited")
          .length,
    );
    const declared = TENANT_ROUTES.find(
      (r) => r.method === "PUT" && r.path === "/blocks/:accountId",
    )?.rows;
    // What's declared is for MAX_INVITATIONS (1,000) of theirs: 10 rows read and 9 written for each.
    expect(used.read).toBeLessThanOrEqual(
      (declared?.read ?? 0) - 10 * (1_000 - told),
    );
    expect(used.written).toBeLessThanOrEqual(
      (declared?.written ?? 0) - 9 * (1_000 - told),
    );
    // The world's own invitation to the organization, and these.
    expect(told).toBe(N + 1);
  });
});
